#!/usr/bin/env node
/**
 * FurlPay MobileCloud — Windows Primary PC Sync Agent (`pc-sync-agent`)
 * ===========================================================================
 *
 * Node role:  "primary"  (Windows 11 PC)
 * node_id:    pc-win11-primary-01
 * platform:   windows-11
 *
 * Responsibilities
 * ----------------
 *  1. Maintain an OUTBOUND mTLS WebSocket to the Sync Coordinator Durable Object
 *     (`wss://edge.furlpay.example/api/v1/sync`), authenticated with a TPM-backed
 *     client certificate.
 *  2. On connect, send `SYNC_HELLO {last_seq}`; apply `SYNC_DELTAS` strictly in
 *     order (advancing `local_seq`); honour `SYNC_CAUGHT_UP`; push queued outbox
 *     mutations via `MUTATION_PUSH` (idempotency keys); process `MUTATION_ACK`
 *     and `SYNC_EVENT_LIVE`.
 *  3. Reconnect with exponential backoff + jitter.
 *  4. Expose the LOCAL HEALTH GATE consumed by the Docker healthcheck and the
 *     Cloudflare load-balancer monitor:
 *
 *       GET  /healthz      200 {"status":"healthy","local_seq":N,"head_seq":N}
 *                          503 {"status":"catching_up","local_seq":N,"head_seq":M}
 *                          503 {"status":"draining","local_seq":N,"head_seq":N}
 *       POST /ops/drain    {"drain":true|false} -> {"draining":bool}  (Bearer OPS_TOKEN)
 *       POST /ops/enqueue  {"kind":...,"payload":...} -> {"idempotency_key":...} (Bearer OPS_TOKEN)
 *
 *     The readiness gate is the anti-split-brain guard: the PC must NEVER report
 *     healthy (and thus accept Cloudflare-routed traffic) until it has replayed
 *     every missed delta, i.e. `local_seq >= head_seq`.
 *
 * TLS / TPM note
 * --------------
 *  The production private key lives in the TPM (Microsoft Platform Crypto
 *  Provider) and is NonExportable. Node's TLS stack is OpenSSL-based and cannot
 *  bind a Windows CNG/TPM key handle directly, so ship the agent the certificate
 *  as PEM/PFX material produced from the TPM cert (public cert export + a
 *  documented key bridge). Configure ONE of:
 *     * TLS_CERT_PATH + TLS_KEY_PATH (+ optional TLS_CA_PATH)  — PEM files
 *     * TLS_PFX_PATH (+ TLS_PFX_PASSPHRASE)                    — PKCS#12 bundle
 *     * TLS_CERT_THUMBPRINT (+ TLS_MATERIAL_DIR)               — <thumbprint>.crt/.key/.pfx
 *  All are resolved by loadTlsMaterial() below. Never commit key material.
 *
 * Dependencies: Node built-ins (node:http, node:fs, node:path, node:crypto) + `ws`
 * (the built-in global WebSocket does not accept custom TLS client certificates).
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import WebSocket from 'ws';
import type { RawData } from 'ws';

/* ==========================================================================
 * Configuration
 * ======================================================================== */

type NodeRole = 'primary' | 'secondary' | 'cloud-ledger';

const NODE_ID: string = process.env['NODE_ID'] ?? 'pc-win11-primary-01';
const NODE_ROLE: NodeRole = 'primary';

const SYNC_WS_URL: string =
  process.env['SYNC_WS_URL'] ?? 'wss://edge.furlpay.example/api/v1/sync';

const HEALTH_HOST: string = process.env['HEALTH_HOST'] ?? '127.0.0.1';
const HEALTH_PORT: number = Number(process.env['HEALTH_PORT'] ?? '8443');

const OPS_TOKEN: string | undefined = process.env['OPS_TOKEN'];

const STATE_DIR: string = process.env['STATE_DIR'] ?? path.join(process.cwd(), 'state');
const TLS_MATERIAL_DIR: string =
  process.env['TLS_MATERIAL_DIR'] ?? path.join(STATE_DIR, 'mtls');

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const RECONNECT_JITTER_RATIO = 0.3;

// The DO pages deltas with `WHERE seq > last_seq ORDER BY seq ASC LIMIT 500`;
// the client simply re-HELLOs until local_seq >= head_seq (see advanceOrCaughtUp).
const STATE_FILE = path.join(STATE_DIR, 'sync-state.json');
const EVENT_LOG_FILE = path.join(STATE_DIR, 'applied-events.jsonl');

/* ==========================================================================
 * Wire protocol types
 * ======================================================================== */

interface SyncEvent {
  seq: number;
  idempotency_key: string;
  origin_node: string;
  kind: string;
  entity_id: string;
  payload_json: string;
  authoritative: number | boolean;
  created_at: number;
}

interface SyncHello {
  type: 'SYNC_HELLO';
  node_id: string;
  role: NodeRole;
  last_seq: number;
}

interface MutationPush {
  type: 'MUTATION_PUSH';
  idempotency_key: string;
  kind: string;
  payload: unknown;
  origin_node: string;
  base_seq: number;
}

type ClientEnvelope = SyncHello | MutationPush;

interface SyncDeltas {
  type: 'SYNC_DELTAS';
  events: SyncEvent[];
  head_seq: number;
}

interface SyncCaughtUp {
  type: 'SYNC_CAUGHT_UP';
  head_seq: number;
}

interface MutationAck {
  type: 'MUTATION_ACK';
  idempotency_key: string;
  seq: number;
  authoritative: number | boolean;
}

interface SyncEventLive {
  type: 'SYNC_EVENT_LIVE';
  event: SyncEvent;
}

interface ErrorFrame {
  type: 'ERROR';
  code: string;
  message: string;
}

type ServerEnvelope =
  | SyncDeltas
  | SyncCaughtUp
  | MutationAck
  | SyncEventLive
  | ErrorFrame;

/* ==========================================================================
 * Persistent local state
 * ======================================================================== */

interface OutboxEntry {
  idempotency_key: string;
  kind: string;
  payload: unknown;
  origin_node: string;
  base_seq: number;
  created_at: number;
}

interface PersistentState {
  /** Highest seq durably applied to the local read cache. */
  last_seq: number;
  /** Handled but not-yet-acked mutations waiting to be pushed to the DO. */
  outbox: OutboxEntry[];
}

/* ==========================================================================
 * Module-level runtime state
 * ======================================================================== */

let localSeq = 0;
let headSeq = -1;
let hasHead = false;
let connected = false;
let draining = false;

let state: PersistentState = { last_seq: 0, outbox: [] };
const inFlight = new Set<string>();

let socket: WebSocket | null = null;
let reconnectAttempt = 0;
let reconnectTimer: NodeJS.Timeout | null = null;
let shuttingDown = false;

/* ==========================================================================
 * Logging helpers
 * ======================================================================== */

type LogLevel = 'info' | 'warn' | 'error';

function log(level: LogLevel, message: string, extra?: Record<string, unknown>): void {
  const line = {
    ts: new Date().toISOString(),
    level,
    node_id: NODE_ID,
    msg: message,
    ...(extra ?? {}),
  };
  const text = JSON.stringify(line);
  if (level === 'error') process.stderr.write(text + '\n');
  else process.stdout.write(text + '\n');
}

/* ==========================================================================
 * TLS material resolution
 * ======================================================================== */

interface TlsMaterial {
  cert?: Buffer;
  key?: Buffer;
  ca?: Buffer;
  pfx?: Buffer;
  passphrase?: string;
}

function readIfExists(filePath: string): Buffer | undefined {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath) : undefined;
}

/**
 * Resolves client TLS material from PEM files, a PKCS#12 bundle, or a thumbprint
 * directory. Throws with actionable guidance if nothing usable is found.
 */
function loadTlsMaterial(): TlsMaterial {
  const pfxPath = process.env['TLS_PFX_PATH'];
  if (pfxPath) {
    const pfx = readIfExists(pfxPath);
    if (!pfx) throw new Error(`TLS_PFX_PATH set but not readable: ${pfxPath}`);
    const material: TlsMaterial = { pfx };
    const pass = process.env['TLS_PFX_PASSPHRASE'];
    if (pass) material.passphrase = pass;
    log('info', 'Loaded client TLS material from PKCS#12 bundle', { pfxPath });
    return material;
  }

  const certPath = process.env['TLS_CERT_PATH'];
  const keyPath = process.env['TLS_KEY_PATH'];
  if (certPath && keyPath) {
    const cert = readIfExists(certPath);
    const key = readIfExists(keyPath);
    if (!cert) throw new Error(`TLS_CERT_PATH not readable: ${certPath}`);
    if (!key) throw new Error(`TLS_KEY_PATH not readable: ${keyPath}`);
    const material: TlsMaterial = { cert, key };
    const caPath = process.env['TLS_CA_PATH'];
    if (caPath) {
      const ca = readIfExists(caPath);
      if (!ca) throw new Error(`TLS_CA_PATH not readable: ${caPath}`);
      material.ca = ca;
    }
    log('info', 'Loaded client TLS material from PEM files', { certPath, keyPath });
    return material;
  }

  const thumbprint = process.env['TLS_CERT_THUMBPRINT'];
  if (thumbprint) {
    const stem = path.join(TLS_MATERIAL_DIR, thumbprint);
    const pfx = readIfExists(`${stem}.pfx`);
    if (pfx) {
      const material: TlsMaterial = { pfx };
      const pass = process.env['TLS_PFX_PASSPHRASE'];
      if (pass) material.passphrase = pass;
      log('info', 'Loaded client TLS material from thumbprint PKCS#12', { stem });
      return material;
    }
    const cert = readIfExists(`${stem}.crt`);
    const key = readIfExists(`${stem}.key`);
    if (cert && key) {
      const material: TlsMaterial = { cert, key };
      const ca = readIfExists(`${stem}.ca`);
      if (ca) material.ca = ca;
      log('info', 'Loaded client TLS material from thumbprint PEM', { stem });
      return material;
    }
    throw new Error(
      `TLS_CERT_THUMBPRINT=${thumbprint} set but no material found under ${TLS_MATERIAL_DIR} ` +
        `(${thumbprint}.pfx or ${thumbprint}.crt + ${thumbprint}.key). Export the TPM ` +
        `certificate into this directory (the TPM private key itself is NonExportable).`,
    );
  }

  throw new Error(
    'No client TLS material configured. Set TLS_PFX_PATH, or TLS_CERT_PATH + TLS_KEY_PATH, ' +
      'or TLS_CERT_THUMBPRINT. The TPM (Microsoft Platform Crypto Provider) private key is ' +
      'NonExportable and cannot be read by OpenSSL directly; export the certificate/public ' +
      'material and provide the configured key bridge.',
  );
}

/* ==========================================================================
 * State persistence
 * ======================================================================== */

function ensureDirs(): void {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.mkdirSync(TLS_MATERIAL_DIR, { recursive: true });
}

function loadState(): void {
  if (!fs.existsSync(STATE_FILE)) {
    state = { last_seq: 0, outbox: [] };
    localSeq = 0;
    return;
  }
  const raw = fs.readFileSync(STATE_FILE, 'utf8');
  const parsed = JSON.parse(raw) as Partial<PersistentState>;
  state = {
    last_seq: typeof parsed.last_seq === 'number' ? parsed.last_seq : 0,
    outbox: Array.isArray(parsed.outbox) ? parsed.outbox : [],
  };
  localSeq = state.last_seq;
  log('info', 'Loaded persisted sync state', {
    last_seq: localSeq,
    outbox_pending: state.outbox.length,
  });
}

function persistState(): void {
  state.last_seq = localSeq;
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, STATE_FILE);
}

function appendEventLog(event: SyncEvent): void {
  fs.appendFileSync(EVENT_LOG_FILE, JSON.stringify(event) + '\n', 'utf8');
}

/* ==========================================================================
 * Delta application
 * ======================================================================== */

function applyLocalEvent(event: SyncEvent): void {
  // A real deployment would fold this event into the local read cache / SQLite.
  appendEventLog(event);
}

/** Applies deltas in seq order, advancing local_seq monotonically. */
function applyDeltas(events: SyncEvent[]): void {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  let applied = 0;
  for (const event of ordered) {
    if (event.seq > localSeq) {
      applyLocalEvent(event);
      localSeq = event.seq;
      applied += 1;
    }
  }
  if (applied > 0) persistState();
  log('info', 'Applied deltas', {
    received: events.length,
    applied,
    local_seq: localSeq,
    head_seq: headSeq,
  });
}

/* ==========================================================================
 * Health gate
 * ======================================================================== */

interface HealthResult {
  httpStatus: number;
  body: string;
}

function healthResult(): HealthResult {
  const reportedHead = hasHead ? headSeq : -1;
  if (draining) {
    return {
      httpStatus: 503,
      body: JSON.stringify({ status: 'draining', local_seq: localSeq, head_seq: reportedHead }),
    };
  }
  const caughtUp = connected && hasHead && localSeq >= headSeq;
  if (!caughtUp) {
    return {
      httpStatus: 503,
      body: JSON.stringify({
        status: 'catching_up',
        local_seq: localSeq,
        head_seq: reportedHead,
      }),
    };
  }
  return {
    httpStatus: 200,
    body: JSON.stringify({ status: 'healthy', local_seq: localSeq, head_seq: reportedHead }),
  };
}

/* ==========================================================================
 * WebSocket client
 * ======================================================================== */

function send(frame: ClientEnvelope): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(frame));
  return true;
}

function sendHello(): void {
  send({ type: 'SYNC_HELLO', node_id: NODE_ID, role: NODE_ROLE, last_seq: localSeq });
}

function flushOutbox(): void {
  if (!connected) return;
  for (const entry of state.outbox) {
    if (inFlight.has(entry.idempotency_key)) continue;
    const frame: MutationPush = {
      type: 'MUTATION_PUSH',
      idempotency_key: entry.idempotency_key,
      kind: entry.kind,
      payload: entry.payload,
      origin_node: entry.origin_node,
      base_seq: entry.base_seq,
    };
    if (send(frame)) inFlight.add(entry.idempotency_key);
  }
}

/**
 * After applying deltas we may still be behind head_seq (paged delivery).
 * Re-HELLO to pull the next page; when caught up, flush the outbox.
 */
function advanceOrCaughtUp(): void {
  if (hasHead && localSeq < headSeq) {
    sendHello();
    return;
  }
  flushOutbox();
}

function handleServerFrame(frame: ServerEnvelope): void {
  switch (frame.type) {
    case 'SYNC_DELTAS': {
      headSeq = frame.head_seq;
      hasHead = true;
      applyDeltas(frame.events);
      advanceOrCaughtUp();
      return;
    }
    case 'SYNC_CAUGHT_UP': {
      headSeq = frame.head_seq;
      hasHead = true;
      if (localSeq < headSeq) {
        sendHello();
      } else {
        flushOutbox();
      }
      return;
    }
    case 'MUTATION_ACK': {
      inFlight.delete(frame.idempotency_key);
      state.outbox = state.outbox.filter(
        (e) => e.idempotency_key !== frame.idempotency_key,
      );
      if (frame.seq > localSeq) localSeq = frame.seq;
      if (!hasHead || frame.seq > headSeq) {
        headSeq = Math.max(headSeq, frame.seq);
        hasHead = true;
      }
      persistState();
      log('info', 'Mutation acked', {
        idempotency_key: frame.idempotency_key,
        seq: frame.seq,
        authoritative: frame.authoritative,
      });
      advanceOrCaughtUp();
      return;
    }
    case 'SYNC_EVENT_LIVE': {
      if (frame.event.seq > localSeq) {
        applyLocalEvent(frame.event);
        localSeq = frame.event.seq;
      }
      if (!hasHead || frame.event.seq > headSeq) {
        headSeq = Math.max(headSeq, frame.event.seq);
        hasHead = true;
      }
      persistState();
      return;
    }
    case 'ERROR': {
      log('error', 'Sync coordinator returned ERROR', {
        code: frame.code,
        message: frame.message,
      });
      return;
    }
    default: {
      log('warn', 'Unknown frame type received');
      return;
    }
  }
}

function toText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function scheduleReconnect(): void {
  if (shuttingDown || reconnectTimer) return;
  const capped = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** reconnectAttempt);
  const jitter = capped * RECONNECT_JITTER_RATIO * Math.random();
  const delay = Math.round(capped + jitter);
  reconnectAttempt += 1;
  log('warn', 'Scheduling reconnect', { attempt: reconnectAttempt, delay_ms: delay });
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function connect(): void {
  if (shuttingDown) return;

  let material: TlsMaterial;
  try {
    material = loadTlsMaterial();
  } catch (err) {
    log('error', 'Cannot connect: TLS material unavailable', {
      error: err instanceof Error ? err.message : String(err),
    });
    scheduleReconnect();
    return;
  }

  const options: WebSocket.ClientOptions = {
    rejectUnauthorized: true,
    handshakeTimeout: 10_000,
  };
  if (material.cert) options.cert = material.cert;
  if (material.key) options.key = material.key;
  if (material.ca) options.ca = material.ca;
  if (material.pfx) options.pfx = material.pfx;
  if (material.passphrase) options.passphrase = material.passphrase;

  log('info', 'Connecting to sync coordinator', { url: SYNC_WS_URL, node_id: NODE_ID });
  const ws = new WebSocket(SYNC_WS_URL, options);
  socket = ws;

  ws.on('open', () => {
    connected = true;
    reconnectAttempt = 0;
    inFlight.clear();
    log('info', 'WebSocket open; sending SYNC_HELLO', { last_seq: localSeq });
    sendHello();
  });

  ws.on('message', (data: RawData) => {
    let frame: ServerEnvelope;
    try {
      frame = JSON.parse(toText(data)) as ServerEnvelope;
    } catch {
      log('warn', 'Received non-JSON frame from coordinator');
      return;
    }
    handleServerFrame(frame);
  });

  ws.on('close', (code: number, reason: Buffer) => {
    connected = false;
    inFlight.clear();
    log('warn', 'WebSocket closed', { code, reason: reason.toString('utf8') });
    scheduleReconnect();
  });

  ws.on('error', (err: Error) => {
    connected = false;
    log('error', 'WebSocket error', { error: err.message });
    // 'close' follows 'error'; reconnect is scheduled there.
  });
}

/* ==========================================================================
 * Outbox ingestion
 * ======================================================================== */

function enqueueMutation(kind: string, payload: unknown, baseSeq: number): OutboxEntry {
  const entry: OutboxEntry = {
    idempotency_key: randomUUID(),
    kind,
    payload,
    origin_node: NODE_ID,
    base_seq: baseSeq,
    created_at: Date.now(),
  };
  state.outbox.push(entry);
  persistState();
  flushOutbox();
  return entry;
}

/* ==========================================================================
 * HTTP server: readiness gate + ops surface
 * ======================================================================== */

function bearerAuthorized(req: http.IncomingMessage): boolean {
  if (!OPS_TOKEN) return false;
  const header = req.headers['authorization'];
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const presented = Buffer.from(header.slice('Bearer '.length), 'utf8');
  const expected = Buffer.from(OPS_TOKEN, 'utf8');
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(presented, expected);
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on('error', reject);
  });
}

function respond(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = req.url ?? '/';
  const method = req.method ?? 'GET';

  if (method === 'GET' && url === '/healthz') {
    const result = healthResult();
    respond(res, result.httpStatus, result.body);
    return;
  }

  if (method === 'POST' && url === '/ops/drain') {
    if (!bearerAuthorized(req)) {
      respond(res, 401, JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    void readJsonBody(req)
      .then((body) => {
        const parsed = (body ?? {}) as { drain?: unknown };
        draining = parsed.drain === true;
        log('warn', 'Drain flag toggled', { draining });
        respond(res, 200, JSON.stringify({ draining }));
      })
      .catch(() => respond(res, 400, JSON.stringify({ error: 'invalid_json' })));
    return;
  }

  if (method === 'POST' && url === '/ops/enqueue') {
    if (!bearerAuthorized(req)) {
      respond(res, 401, JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    void readJsonBody(req)
      .then((body) => {
        const parsed = (body ?? {}) as { kind?: unknown; payload?: unknown };
        if (typeof parsed.kind !== 'string' || parsed.kind.length === 0) {
          respond(res, 400, JSON.stringify({ error: 'kind_required' }));
          return;
        }
        const entry = enqueueMutation(parsed.kind, parsed.payload ?? null, localSeq);
        respond(res, 202, JSON.stringify({ idempotency_key: entry.idempotency_key }));
      })
      .catch(() => respond(res, 400, JSON.stringify({ error: 'invalid_json' })));
    return;
  }

  respond(res, 404, JSON.stringify({ error: 'not_found' }));
});

/* ==========================================================================
 * Bootstrap
 * ======================================================================== */

function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log('info', 'Shutting down', { signal });

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  persistState();

  server.close();
  if (socket) {
    try {
      socket.close(1001, 'agent shutdown');
    } catch {
      /* ignore */
    }
  }
  setTimeout(() => process.exit(0), 250);
}

function main(): void {
  ensureDirs();
  loadState();

  server.listen(HEALTH_PORT, HEALTH_HOST, () => {
    log('info', 'Readiness gate listening', { url: `http://${HEALTH_HOST}:${HEALTH_PORT}` });
  });

  if (!OPS_TOKEN) {
    log('warn', 'OPS_TOKEN not set; /ops/drain and /ops/enqueue will reject all requests');
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    log('error', 'Unhandled rejection', { reason: String(reason) });
  });

  connect();
}

main();
