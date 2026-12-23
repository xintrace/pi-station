import { createServer } from "node:http";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { existsSync, watch } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, extname } from "node:path";
import { execFile, spawn } from "node:child_process";

const PORT = Number(process.env.PI_STATION_PORT ?? 30142);
const HOST = process.env.PI_STATION_HOST ?? "127.0.0.1";
const SESSIONS_ROOT = process.env.PI_STATION_SESSIONS ?? join(homedir(), ".pi", "agent", "sessions");
const DIST = resolve(import.meta.dirname, "dist");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" };

// 内存缓存：文件 mtime/size -> 解析结果
const cache = new Map();

function projectNameFromDir(dirName) {
  // --Users-ligudian-code-foo-- -> /Users/ligudian/code/foo
  const raw = dirName.replace(/^--/, "").replace(/--$/, "");
  return "/" + raw.replace(/-/g, "/");
}

function shortTitle(cwd) {
  const parts = String(cwd).split("/").filter(Boolean);
  return parts.length ? parts.slice(-1)[0] : "/";
}

async function parseSessionFile(file) {
  const st = await stat(file);
  const key = file;
  const cached = cache.get(key);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.value;

  const raw = await readFile(file, "utf8");
  const lines = raw.split("\n").filter(Boolean);
  let header = null;
  let name = null;
  let model = null;
  const entries = new Map();
  let lastId = null;
  let messageCount = 0;

  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "session") { header = e; continue; }
    if (e.type === "session_info") { name = e.name ?? name; continue; }
    if (e.type === "model_change") { model = `${e.provider}/${e.modelId}`; continue; }
    if (e.type === "message" && e.message?.role === "user") messageCount++;
    if (e.id) {
      entries.set(e.id, e);
      lastId = e.id;
    }
  }

  // 沿 parentId 从 leaf 回溯，得到当前分支；再正序恢复
  const chain = [];
  let cur = lastId;
  const seen = new Set();
  while (cur && entries.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    const e = entries.get(cur);
    chain.push(e);
    cur = e.parentId;
  }
  chain.reverse();

  // 取第一条 user 消息作为标题
  let firstUser = null;
  for (const e of chain) {
    if (e.type === "message" && e.message?.role === "user") {
      const c = e.message.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.find((b) => b.type === "text")?.text : "";
      if (text) { firstUser = text.slice(0, 60); break; }
    }
  }

  const value = {
    id: header?.id ?? file,
    file,
    cwd: header?.cwd ?? null,
    name: name ?? firstUser ?? "(未命名会话)",
    title: name ?? firstUser ?? "(未命名会话)",
    model,
    messageCount,
    mtime: st.mtimeMs,
    entries: chain,
  };
  cache.set(key, { mtimeMs: st.mtimeMs, size: st.size, value });
  return value;
}

async function listSessions() {
  const dirs = await readdir(SESSIONS_ROOT, { withFileTypes: true }).catch(() => []);
  const out = [];
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = join(SESSIONS_ROOT, d.name);
    const files = await readdir(dir).catch(() => []);
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const full = join(dir, f);
      try {
        const s = await parseSessionFile(full);
        out.push({
          id: s.id, file: s.file, cwd: s.cwd, name: s.name, title: s.title,
          model: s.model, messageCount: s.messageCount, mtime: s.mtime,
        });
      } catch {}
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
}

// SSE 订阅：文件变化时推送 session_list 更新
const sseClients = new Set();
let listTimer = null;
function broadcastSessionList() {
  if (listTimer) return;
  listTimer = setTimeout(async () => {
    listTimer = null;
    const list = await listSessions();
    const payload = `event: sessions\ndata: ${JSON.stringify(list)}\n\n`;
    for (const res of sseClients) res.write(payload);
  }, 400);
}
try {
  watch(SESSIONS_ROOT, { recursive: true }, () => broadcastSessionList());
} catch {}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  const path = decodeURIComponent(url.pathname);

  if (path === "/api/sessions" && req.method === "GET") {
    return json(res, 200, await listSessions());
  }

  if (path.startsWith("/api/sessions/") && req.method === "GET") {
    const id = path.slice("/api/sessions/".length);
    const all = await listSessions();
    const item = all.find((s) => s.id === id || s.file === id);
    if (!item) return json(res, 404, { error: "session not found" });
    const s = await parseSessionFile(item.file);
    return json(res, 200, { ...item, entries: s.entries.map((e) => ({ type: e.type, timestamp: e.timestamp, message: e.message })) });
  }

  if (path === "/api/events" && req.method === "GET") {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.write(": connected\n\n");
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  if (path === "/api/health") return json(res, 200, { ok: true, sessionsRoot: SESSIONS_ROOT });

  // 静态文件（dist）
  let file = join(DIST, path === "/" ? "index.html" : path);
  if (!existsSync(file)) file = join(DIST, "index.html");
  try {
    const data = await readFile(file);
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(data);
  } catch {
    res.writeHead(404); res.end("not found");
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[pi-station] http://${HOST}:${PORT}  sessions=${SESSIONS_ROOT}`);
});

// ===== RPC bridge =====
// 一个 cwd 对应一个常驻 pi --mode rpc 进程；stdin 写命令，stdout JSONL 事件转 SSE。

const rpcClients = new Set();          // SSE 订阅者
const rpcHosts = new Map();            // cwd -> { child, nextId, pending, lastBuffer }
const PI_BIN = process.env.PI_STATION_PI_BIN ?? "pi";

function emitRpc(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of rpcClients) res.write(frame);
}

function startHost(cwd, sessionFile) {
  const key = sessionFile ?? cwd;
  const existing = rpcHosts.get(key);
  if (existing && !existing.child.killed) return existing;

  const args = ["--mode", "rpc"];
  if (sessionFile) args.push("--session", sessionFile);
  const child = spawn(PI_BIN, args, {
    cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const host = { key, child, cwd, nextId: 1, pending: new Map(), buffer: "" };
  rpcHosts.set(key, host);

  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, "");
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec.type === "response" && rec.id && host.pending.has(rec.id)) {
        const { resolve } = host.pending.get(rec.id);
        host.pending.delete(rec.id);
        resolve(rec);
        continue;
      }
      if (rec.type === "extension_ui_request" && (rec.method === "select" || rec.method === "confirm" || rec.method === "input" || rec.method === "editor")) {
        emitRpc("ui_request", { ...rec, _key: host.key });
        continue;
      }
      if (rec.type !== "response") emitRpc("rpc", { ...rec, _key: host.key });
    }
  });
  child.stderr.on("data", (d) => process.stderr.write(`[pi ${cwd}] ${d}`));
  child.on("exit", (code, signal) => {
    rpcHosts.delete(key);
    emitRpc("rpc", { type: "host_exit", key, code, signal });
  });
  child.on("error", (e) => {
    rpcHosts.delete(key);
    emitRpc("rpc", { type: "host_error", key, message: String(e) });
  });
  return host;
}

function rpcSend(cwd, sessionFile, command) {
  const host = startHost(cwd, sessionFile);
  const id = command.id ?? `c${host.nextId++}`;
  const payload = { ...command, id };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      host.pending.delete(id);
      reject(new Error("rpc timeout"));
    }, 30_000);
    host.pending.set(id, {
      resolve: (rec) => { clearTimeout(timer); resolve(rec); },
    });
    host.child.stdin.write(JSON.stringify(payload) + "\n");
    host.pending.get(id).reject = (err) => { clearTimeout(timer); reject(err); };
  });
}

async function readJsonBody(req, limit = 512 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("body too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

// RPC 路由（放在静态文件之前）
const origHandler = server.listeners("request")[0];
server.removeAllListeners("request");
server.on("request", async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  const path = decodeURIComponent(url.pathname);

  if (path === "/api/rpc/events" && req.method === "GET") {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.write(": connected\n\n");
    rpcClients.add(res);
    req.on("close", () => rpcClients.delete(res));
    return;
  }

  if (path === "/api/rpc/command" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      if (!body.cwd || !body.command) return json(res, 400, { error: "cwd and command required" });
      const rec = await rpcSend(body.cwd, body.sessionFile, body.command);
      return json(res, 200, rec);
    } catch (e) {
      return json(res, 502, { error: String(e) });
    }
  }

  if (path === "/api/rpc/ui-response" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const host = body.key ? rpcHosts.get(body.key) : [...rpcHosts.values()][0];
      if (!host) return json(res, 404, { error: "no host" });
      host.child.stdin.write(JSON.stringify({ type: "extension_ui_response", ...body.response }) + "\n");
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 502, { error: String(e) });
    }
  }

  return origHandler(req, res);
});
