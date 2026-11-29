#!/usr/bin/env node
/**
 * A local SMTP inbox for development: accepts real SMTP deliveries on one
 * port and shows what arrived on another.
 *
 *   node server/dev-smtp-inbox.mjs                 SMTP :8025, inbox UI :8026
 *   SMTP_PORT=2500 HTTP_PORT=2501 node ...         custom ports
 *
 * Point the control plane at it and the verification and password-reset
 * emails land in a real SMTP conversation (EHLO, MAIL FROM, RCPT TO, DATA)
 * without any external service:
 *
 *   MOBILECLOUD_SMTP_URL=smtp://127.0.0.1:8025 npm run dev
 *
 * Messages are kept in memory and mirrored to .tmp/dev-inbox.jsonl next to
 * the repository root, so a test can read them back. This is a development
 * aid only: it holds mail in plain text and exits with the process.
 */
import { createServer as createTcpServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SMTP_PORT = Number(process.env.SMTP_PORT ?? 8025);
const HTTP_PORT = Number(process.env.HTTP_PORT ?? 8026);
const here = dirname(fileURLToPath(import.meta.url));
const LOG_FILE = join(here, "..", "..", "..", ".tmp", "dev-inbox.jsonl");

mkdirSync(dirname(LOG_FILE), { recursive: true });

const messages = [];

function handleSession(socket) {
  const state = { phase: "greet", from: null, to: [], buffer: [], dataMode: false };
  const reply = (text) => socket.write(`${text}\r\n`);
  reply("220 dev-inbox MobileCloud development SMTP");
  socket.on("data", (chunk) => {
    for (const rawLine of chunk.toString("utf8").split("\r\n")) {
      if (!rawLine) continue;
      if (state.dataMode) {
        if (rawLine === ".") {
          const record = {
            id: messages.length + 1,
            from: state.from,
            to: state.to,
            receivedAt: new Date().toISOString(),
            message: state.buffer.join("\r\n"),
          };
          messages.push(record);
          try { appendFileSync(LOG_FILE, `${JSON.stringify(record)}\n`); } catch { /* best effort */ }
          console.log(`[inbox] #${record.id} from ${record.from} to ${record.to.join(", ")} (${record.message.length} bytes)`);
          state.dataMode = false;
          state.buffer = [];
          state.from = null;
          state.to = [];
          reply("250 OK stored");
          continue;
        }
        state.buffer.push(rawLine.startsWith("..") ? rawLine.slice(1) : rawLine);
        continue;
      }
      const [verb, ...rest] = rawLine.split(" ");
      const argument = rest.join(" ");
      switch (verb.toUpperCase()) {
        case "EHLO":
          reply("250-dev-inbox greets you");
          reply("250 OK");
          break;
        case "HELO":
          reply("250 OK");
          break;
        case "MAIL":
          state.from = (argument.match(/<([^>]*)>/) ?? [])[1] ?? argument;
          reply("250 OK");
          break;
        case "RCPT":
          state.to.push((argument.match(/<([^>]*)>/) ?? [])[1] ?? argument);
          reply("250 OK");
          break;
        case "DATA":
          state.dataMode = true;
          reply("354 end with <CRLF>.<CRLF>");
          break;
        case "RSET":
          state.from = null;
          state.to = [];
          state.buffer = [];
          reply("250 OK");
          break;
        case "NOOP":
          reply("250 OK");
          break;
        case "QUIT":
          reply("221 bye");
          socket.end();
          break;
        default:
          reply("250 OK");
      }
    }
  });
  socket.on("error", () => socket.destroy());
}

createTcpServer(handleSession).listen(SMTP_PORT, "127.0.0.1", () => {
  console.log(`[inbox] SMTP listening on 127.0.0.1:${SMTP_PORT}`);
});
// A tiny read-only inbox API: every delivered message, newest last.
createHttpServer((request, response) => {
  response.setHeader("content-type", "application/json");
  response.setHeader("access-control-allow-origin", "*");
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/clear") {
    messages.length = 0;
    response.end(JSON.stringify({ cleared: true }));
    return;
  }
  response.end(JSON.stringify({ messages }, null, 1));
}).listen(HTTP_PORT, "127.0.0.1", () => {
  console.log(`[inbox] messages at http://127.0.0.1:${HTTP_PORT}/`);
});
