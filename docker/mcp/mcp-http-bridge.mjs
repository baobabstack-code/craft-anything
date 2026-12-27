import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createInterface } from "node:readline";

const PORT = Number(process.env.PORT || "8080");
const HOST = process.env.HOST || "0.0.0.0";
const API_KEY = (process.env.CRAFT_MCP_API_KEY || "").trim();
const CLI_BIN = process.env.CRAFT_CLI_BIN || "craft-anything-cli";
const EXTRA_ARGS = (process.env.CRAFT_MCP_ARGS || "")
  .split(/\s+/)
  .map((s) => s.trim())
  .filter(Boolean);
const REQUEST_TIMEOUT_MS = Number(process.env.MCP_REQUEST_TIMEOUT_MS || "120000");
const SESSION_IDLE_MS = 30 * 60 * 1000;

function authOk(req) {
  if (!API_KEY) return true;
  const auth = req.headers.authorization || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const headerKey =
    typeof req.headers["x-api-key"] === "string"
      ? req.headers["x-api-key"].trim()
      : "";
  const candidate = bearer || headerKey;
  if (!candidate) return false;
  const a = Buffer.from(API_KEY);
  const b = Buffer.from(candidate);
  return a.length === b.length && timingSafeEqual(a, b);
}

class McpSession {
  constructor(id) {
    this.id = id;
    this.lastActive = Date.now();
    this.pending = new Map();
    this.closed = false;

    const args = ["mcp", ...EXTRA_ARGS];
    this.proc = spawn(CLI_BIN, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        HOME: process.env.HOME || "/data/craft",
      },
    });

    this.rl = createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.id !== undefined && msg.id !== null) {
        const key = String(msg.id);
        const waiter = this.pending.get(key);
        if (waiter) {
          this.pending.delete(key);
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
        }
      }
    });

    this.proc.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) console.error(`[craft-mcp:${this.id.slice(0, 8)}] ${text}`);
    });

    this.proc.on("exit", (code) => {
      this.closed = true;
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`craft-anything-cli exited (${code ?? "signal"})`));
      }
      this.pending.clear();
      sessions.delete(this.id);
    });
  }

  send(payload) {
    this.lastActive = Date.now();
    if (this.closed || !this.proc.stdin.writable) {
      return Promise.reject(new Error("MCP session is closed"));
    }

    const line = `${JSON.stringify(payload)}\n`;

    // Notifications (no id) do not produce a JSON-RPC response.
    if (payload.id === undefined || payload.id === null) {
      this.proc.stdin.write(line);
      return Promise.resolve(null);
    }

    const key = String(payload.id);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new Error("MCP tool call timed out"));
      }, REQUEST_TIMEOUT_MS);

      this.pending.set(key, { resolve, reject, timer });
      this.proc.stdin.write(line);
    });
  }

  close() {
    this.closed = true;
    try {
      this.rl.close();
      this.proc.kill("SIGTERM");
    } catch {
      // Ignore
    }
    sessions.delete(this.id);
  }
}

const sessions = new Map();

// Reap idle sessions periodically.
setInterval(() => {
  const now = Date.now();
  for (const [, session] of sessions) {
    if (now - session.lastActive > SESSION_IDLE_MS) {
      session.close();
    }
  }
}, 60_000).unref();

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/health" || url.pathname === "/alive") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "craft-anything-mcp", sessions: sessions.size }));
    return;
  }

  if (url.pathname !== "/mcp") {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
    return;
  }

  if (!authOk(req)) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Unauthorized" }));
    return;
  }

  const incomingSessionId =
    typeof req.headers["mcp-session-id"] === "string"
      ? req.headers["mcp-session-id"].trim()
      : "";

  if (req.method === "DELETE") {
    if (incomingSessionId && sessions.has(incomingSessionId)) {
      sessions.get(incomingSessionId).close();
    }
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  let payload;
  try {
    const raw = await readBody(req);
    payload = JSON.parse(raw);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
    return;
  }

  let session = incomingSessionId ? sessions.get(incomingSessionId) : null;
  if (!session) {
    const id = incomingSessionId || randomUUID();
    session = new McpSession(id);
    sessions.set(id, session);
  }

  try {
    const response = await session.send(payload);
    if (response === null) {
      res.writeHead(202, { "Mcp-Session-Id": session.id });
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Mcp-Session-Id": session.id,
    });
    res.end(JSON.stringify(response));
  } catch (err) {
    res.writeHead(500, {
      "Content-Type": "application/json",
      "Mcp-Session-Id": session.id,
    });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: payload.id ?? null,
        error: { code: -32000, message: err instanceof Error ? err.message : "MCP error" },
      }),
    );
  }
});

server.listen(PORT, HOST, () => {
  console.log(`craft-anything HTTP MCP bridge listening on http://${HOST}:${PORT}/mcp`);
});
