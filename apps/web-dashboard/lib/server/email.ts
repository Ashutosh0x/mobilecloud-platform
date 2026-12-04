import { createHash, randomBytes } from "node:crypto";
import { connect as tcpConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";

/**
 * Outbound email for the control plane.
 *
 * There is deliberately no mail library here: the dependency set of the
 * console is stdlib-only, and the two flows that send email (email
 * verification and password reset) need plain RFC 5321 SMTP with one
 * recipient. The client speaks EHLO, STARTTLS, AUTH PLAIN/LOGIN, and DATA,
 * and fails closed: without a configured server the senders above the API
 * return an explicit configuration error instead of pretending an OTP left
 * the building.
 *
 * The server comes from `MOBILECLOUD_SMTP_URL`, the same variable the magic
 * link feature already declared in config.ts:
 *
 *     smtp://user:pass@smtp.example.com:587    STARTTLS (or plain on loopback)
 *     smtps://user:pass@smtp.example.com:465   implicit TLS from the first byte
 *
 * A recipient that is not a mail host, a refused credential, or any other
 * delivery failure surfaces as an error to the caller — the API turns that
 * into a 502 with a safe message and logs the detail without the message
 * content.
 */

export type OutgoingEmail = {
  to: string;
  subject: string;
  text: string;
  html: string;
};

export type EmailTransport = {
  send: (email: OutgoingEmail) => Promise<{ messageId: string }>;
};

const CONNECT_TIMEOUT_MS = 15_000;
const RESPONSE_TIMEOUT_MS = 20_000;
const MAX_LINE = 8_000;

/**
 * A test seam. The route layer only ever asks `emailTransport()`, so a test
 * can install a capture transport instead of a network client and read the
 * OTP the way the user's inbox would. `null` restores the real transport.
 */
let transportOverride: EmailTransport | null = null;

export function setEmailTransport(transport: EmailTransport | null): void {
  transportOverride = transport;
}

/** True when a real SMTP server is configured, independent of test overrides. */
export function smtpConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean((env.MOBILECLOUD_SMTP_URL ?? "").trim());
}

/** The transport to use right now: the test override, or SMTP, or nothing. */
export function emailTransport(env: NodeJS.ProcessEnv = process.env): EmailTransport | null {
  if (transportOverride) return transportOverride;
  if (!smtpConfigured(env)) return null;
  return smtpTransport(env);
}

type SmtpConfig = {
  host: string;
  port: number;
  user: string | null;
  password: string | null;
  implicitTls: boolean;
};

/** Parses MOBILECLOUD_SMTP_URL, or throws when the operator's value is unusable. */
export function parseSmtpUrl(raw: string): SmtpConfig {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("MOBILECLOUD_SMTP_URL is not a valid URL");
  }
  const secure = url.protocol === "smtps:" || url.protocol === "smtp+ssl:" || url.protocol === "smtp+tls:";
  if (url.protocol !== "smtp:" && !secure) {
    throw new Error("MOBILECLOUD_SMTP_URL must use the smtp: or smtps: scheme");
  }
  const host = url.hostname;
  if (!host) throw new Error("MOBILECLOUD_SMTP_URL is missing the SMTP host");
  const port = url.port
    ? Number(url.port)
    : secure
      ? 465
      : 587;
  if (!Number.isFinite(port) || port <= 0 || port > 65_535) {
    throw new Error("MOBILECLOUD_SMTP_URL has an invalid port");
  }
  const user = url.username ? decodeURIComponent(url.username) : null;
  const password = url.password ? decodeURIComponent(url.password) : null;
  return { host, port, user, password, implicitTls: secure };
}

function isLoopback(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, "").toLowerCase();
  return name === "localhost" || name === "::1" || name.endsWith(".localhost") || /^127(\.\d{1,3}){3}$/.test(name);
}

class SmtpError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** One multiline SMTP reply: `250-a` … `250 final`. */
type Reply = { code: number; lines: string[] };

function readReply(socket: Socket): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const lines: string[] = [];
    let done = false;
    const finish = (reply: Reply | null, error?: Error) => {
      if (done) return;
      done = true;
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
      clearTimeout(timer);
      if (error) reject(error);
      else if (reply) resolve(reply);
    };
    const timer = setTimeout(() => finish(null, new SmtpError("timeout", "The SMTP server did not respond in time")), RESPONSE_TIMEOUT_MS);
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 512 * 1024) {
        finish(null, new SmtpError("protocol", "The SMTP server sent an unexpectedly large reply"));
        return;
      }
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline === -1) break;
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line.length > MAX_LINE) {
          finish(null, new SmtpError("protocol", "The SMTP server sent an oversized reply line"));
          return;
        }
        // "250-..." continues, "250 ..." is the last line of the reply.
        if (/^\d{3}-/.test(line)) {
          lines.push(line.slice(4));
          continue;
        }
        if (/^\d{3}(\s|$)/.test(line)) {
          lines.push(line.slice(4));
          finish({ code: Number(line.slice(0, 3)), lines });
          return;
        }
        finish(null, new SmtpError("protocol", "The SMTP server sent a malformed reply"));
        return;
      }
    };
    const onError = (error: Error) => finish(null, error);
    const onClose = () => finish(null, new SmtpError("closed", "The SMTP server closed the connection"));
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

/** Sends one command and accepts only the expected reply class (`2` for 2xx, `3` for 3xx). */
async function command(socket: Socket, text: string, expect: [number, number]): Promise<Reply> {
  await new Promise<void>((resolve, reject) => {
    socket.write(`${text}\r\n`, (error) => (error ? reject(error) : resolve()));
  });
  const reply = await readReply(socket);
  // The expected range names reply CLASSES (2 -> 2xx), not literal codes.
  const replyClass = Math.floor(reply.code / 100);
  if (replyClass < expect[0] || replyClass > expect[1]) {
    const detail = reply.lines.join(" ").slice(0, 200);
    throw new SmtpError(String(reply.code), `The SMTP server rejected ${text.split(" ")[0]}: ${detail}`);
  }
  return reply;
}

/** Base64 body chunks wrapped at 76 columns, per MIME. */
function base64Body(text: string): string {
  const encoded = Buffer.from(text, "utf8").toString("base64");
  return (encoded.match(/.{1,76}/g) ?? []).join("\r\n");
}

/** Strips the characters a header value must never contain. */
function headerValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function domainOf(address: string): string {
  const at = address.lastIndexOf("@");
  return at === -1 ? "mobilecloud.local" : address.slice(at + 1) || "mobilecloud.local";
}

/** Builds the RFC 5322 message: one alternative part in plain text, one in HTML. */
export function buildMimeMessage(email: OutgoingEmail, from: string): string {
  const boundary = `mc_${randomBytes(16).toString("hex")}`;
  const messageId = `<${randomBytes(16).toString("hex")}@${domainOf(from)}>`;
  const headers = [
    `From: ${from}`,
    `To: ${headerValue(email.to)}`,
    `Subject: ${headerValue(email.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
  ].join("\r\n");
  const plain = [
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Body(email.text),
    "",
  ].join("\r\n");
  const html = [
    `--${boundary}`,
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Body(email.html),
    "",
    `--${boundary}--`,
    "",
  ].join("\r\n");
  return `${headers}${plain}${html}`;
}

/**
 * The real SMTP client.
 *
 * On a loopback host (a developer's MailHog or similar) a server that does
 * not offer STARTTLS is allowed to stay plaintext; anywhere else a STARTTLS
 * failure is a hard error, so credentials and message bodies never cross the
 * public internet unencrypted.
 */
export function smtpTransport(env: NodeJS.ProcessEnv = process.env): EmailTransport {
  const config = parseSmtpUrl((env.MOBILECLOUD_SMTP_URL ?? "").trim());
  const from = (env.MOBILECLOUD_SMTP_FROM ?? "").trim() || (config.user && config.user.includes("@") ? config.user : `no-reply@${config.host}`);
  const allowPlainLoopback = isLoopback(config.host);

  async function send(email: OutgoingEmail): Promise<{ messageId: string }> {
    let socket = await new Promise<Socket>((resolve, reject) => {
      const raw = tcpConnect({ host: config.host, port: config.port }, () => resolve(raw));
      raw.setTimeout(CONNECT_TIMEOUT_MS, () => raw.destroy(new SmtpError("timeout", "Connecting to the SMTP server timed out")));
      raw.once("error", reject);
    });
    try {
      let greeting = await readReply(socket);
      if (greeting.code !== 220) throw new SmtpError(String(greeting.code), "The SMTP server greeted with an error");
      const ehloHost = domainOf(from);
      let features = await ehlo(socket, ehloHost);
      if (!features && !config.implicitTls) {
        // Very old servers want HELO. Nothing else about the session changes.
        await command(socket, `HELO ${ehloHost}`, [2, 2]);
      }
      const recipient = headerValue(email.to);
      if (!recipient || /[<>,;"\\\s]/.test(recipient) || /[\r\n]/.test(email.to)) {
        throw new SmtpError("invalid_recipient", "The recipient email address is not valid");
      }
      if (!config.implicitTls) {
        const advertise = features?.some((line) => line.toUpperCase().startsWith("STARTTLS")) ?? false;
        if (advertise) {
          await command(socket, "STARTTLS", [2, 2]);
          const upgraded = await new Promise<Socket>((resolve, reject) => {
            const secure = tlsConnect(
              { socket, servername: config.host, rejectUnauthorized: true },
              () => resolve(secure),
            );
            secure.once("error", reject);
          });
          // Keep the upgraded TLS wrapper bound to the live TCP socket without destroying it.
          socket = upgraded;
          await ehlo(socket, ehloHost); // capability list restarts after the handshake
        } else if (!allowPlainLoopback) {
          throw new SmtpError("tls", "The SMTP server does not offer STARTTLS and the host is not loopback");
        }
      }
      if (config.user && config.password) {
        const initial = Buffer.from(`\u0000${config.user}\u0000${config.password}`).toString("base64");
        try {
          await command(socket, `AUTH PLAIN ${initial}`, [2, 2]);
        } catch {
          // Some servers only implement the two-step LOGIN form.
          await command(socket, "AUTH LOGIN", [3, 3]);
          await command(socket, Buffer.from(config.user).toString("base64"), [3, 3]);
          await command(socket, Buffer.from(config.password).toString("base64"), [2, 2]);
        }
      }
      await command(socket, `MAIL FROM:<${from}>`, [2, 2]);
      await command(socket, `RCPT TO:<${headerValue(email.to)}>`, [2, 2]);
      await command(socket, "DATA", [3, 3]);
      // Dot-stuffing: a line that starts with "." gains another "." so the
      // terminator is unambiguous.
      const message = buildMimeMessage(email, from)
        .split("\r\n")
        .map((line) => (line.startsWith(".") ? `.${line}` : line))
        .join("\r\n");
      socket.write(`${message}\r\n.\r\n`);
      const accepted = await readReply(socket);
      if (accepted.code !== 250) {
        throw new SmtpError(String(accepted.code), "The SMTP server did not accept the message");
      }
      const messageIdLine = accepted.lines.find((line) => line.trim().length > 0)?.trim();
      await command(socket, "QUIT", [2, 2]).catch(() => undefined);
      return { messageId: messageIdLine || createHash("sha256").update(message).digest("hex").slice(0, 24) };
    } finally {
      socket.destroy();
    }
  }

  return { send };
}

/** EHLO with the capability list, or null when the server refuses the verb. */
async function ehlo(socket: Socket, hostname: string): Promise<string[] | null> {
  try {
    const reply = await command(socket, `EHLO ${hostname}`, [2, 2]);
    return reply.lines;
  } catch {
    return null;
  }
}
