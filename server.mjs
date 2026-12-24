import { createServer } from "node:http";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { existsSync, watch } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, extname, relative, sep } from "node:path";
import { execFile, spawn } from "node:child_process";

const PORT = Number(process.env.PI_STATION_PORT ?? 30142);
const HOST = process.env.PI_STATION_HOST ?? "127.0.0.1";
const SESSIONS_ROOT = process.env.PI_STATION_SESSIONS ?? join(homedir(), ".pi", "agent", "sessions");
const DIST = resolve(import.meta.dirname, "dist");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" };

function realpathSafe(p) {
  return import("node:fs/promises").then((m) => m.realpath(p));
}

async function normalizeCwd(raw) {
  let p = String(raw ?? "").trim();
  if (p === "~") p = homedir();
  else if (p.startsWith("~/")) p = join(homedir(), p.slice(2));
  return realpathSafe(p);
}

function isWithin(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[a-zA-Z]:/.test(rel));
}

function runGit(cwd, args) {
  return new Promise((resolvePromise, reject) => {
    execFile("git", args, { cwd, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err && !stdout) return reject(err);
      resolvePromise(String(stdout ?? ""));
    });
  });
}

// 内存缓存：文件 mtime/size -> 解析结果
const cache = new Map();

function projectNameFromDir(dirName) {
  // --Users-ligudian-code-foo-- -> /Users/ligudian/code/foo
  const raw = dirName.replace(/^--/, "").replace(/--$/, "");
  return "/" + raw.replace(/-/g, "/");
}

let modelWindowsCache = { mtimeMs: -1, map: new Map() };

async function modelContextWindow(modelKey) {
  if (!modelKey) return null;
  const file = join(homedir(), ".pi", "agent", "models.json");
  try {
    const st = await stat(file);
    if (st.mtimeMs !== modelWindowsCache.mtimeMs) {
      const raw = JSON.parse(await readFile(file, "utf8"));
      const map = new Map();
      const providers = raw?.providers ?? {};
      for (const [p, cfg] of Object.entries(providers)) {
        for (const m of cfg?.models ?? []) {
          if (m?.id && m?.contextWindow) {
            map.set(`${p}/${m.id}`, m.contextWindow);
            // 以 modelId 本身（可能带斜杠）也建一份索引，兼容 model 写成 provider/modelId 的情况
            if (!map.has(m.id)) map.set(m.id, m.contextWindow);
          }
        }
      }
      modelWindowsCache = { mtimeMs: st.mtimeMs, map };
    }
    const found = modelWindowsCache.map.get(modelKey);
    if (found) return found;
    const bare = modelKey.split("/").pop();
    return modelWindowsCache.map.get(bare) ?? null;
  } catch {
    return null;
  }
}

function usageTokens(u) {
  if (!u) return 0;
  return u.totalTokens || ((u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0));
}

function estimateMessageChars(m) {
  const c = m?.content;
  if (typeof c === "string") return c.length;
  if (!Array.isArray(c)) return 0;
  let n = 0;
  for (const b of c) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && b.text) n += b.text.length;
    else if (b.type === "thinking" && b.thinking) n += b.thinking.length;
    else if (b.type === "image") n += 4800;
    else if (b.type === "toolCall") n += (b.name ?? "").length + JSON.stringify(b.arguments ?? {}).length;
  }
  return n;
}

// 与服务端 get_session_stats 一致的口径：最后一条有效 assistant 的 usage + 其后消息的估算
function computeContextTokens(chain) {
  let lastUsageIdx = -1;
  let lastUsageTokens = 0;
  let lastInvalidatingIdx = -1;
  chain.forEach((e, i) => {
    if (e.type === "compaction" || e.type === "context_edit") {
      lastInvalidatingIdx = i;
      return;
    }
    if (e.type !== "message") return;
    const m = e.message;
    if (m?.role === "assistant" && m.stopReason !== "aborted" && m.stopReason !== "error") {
      const t = usageTokens(m.usage);
      if (t > 0) { lastUsageIdx = i; lastUsageTokens = t; }
    }
  });
  if (lastUsageIdx === -1 || lastUsageIdx < lastInvalidatingIdx) {
    // 没有可用 usage（全新会话或刚 compaction 完）
    if (lastInvalidatingIdx >= 0) return null;
    let sum = 0;
    for (const e of chain) {
      if (e.type === "message" && e.message && e.message.role !== "system") {
        sum += Math.ceil(estimateMessageChars(e.message) / 4);
      }
    }
    return sum;
  }
  let trailing = 0;
  for (let i = lastUsageIdx + 1; i < chain.length; i += 1) {
    const e = chain[i];
    if (e.type === "message" && e.message && e.message.role !== "system") {
      trailing += Math.ceil(estimateMessageChars(e.message) / 4);
    }
  }
  return lastUsageTokens + trailing;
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
  let thinkingLevel = null;
  const entries = new Map();
  let lastId = null;
  let messageCount = 0;

  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "session") { header = e; continue; }
    // 先登记 id/parentId，再做类型分支（session_info 也有 id，跳过后会断链）
    if (e.id) {
      entries.set(e.id, e);
      lastId = e.id;
    }
    if (e.type === "session_info") { name = e.name ?? name; continue; }
    if (e.type === "model_change") { model = `${e.provider}/${e.modelId}`; continue; }
    if (e.type === "message" && e.message?.role === "user") messageCount++;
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

  // 当前分支最后一个 model_change / thinking_level_change 决定展示的模型与思考强度
  for (const e of chain) {
    if (e.type === "model_change" && e.provider && e.modelId) model = `${e.provider}/${e.modelId}`;
    else if (e.type === "thinking_level_change" && typeof e.thinkingLevel === "string") thinkingLevel = e.thinkingLevel;
  }

  // 取第一条 user 消息作为标题；纯 bash 会话退回用第一条 bash 命令作为标题
  let firstUser = null;
  for (const e of chain) {
    if (!firstUser && e.type === "message" && e.message?.role === "bashExecution" && e.message?.command) {
      firstUser = "$ " + String(e.message.command).slice(0, 38);
    }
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
    thinkingLevel,
    messageCount,
    mtime: st.mtimeMs,
    contextTokens: computeContextTokens(chain),
    entries: chain,
  };
  cache.set(key, { mtimeMs: st.mtimeMs, size: st.size, value });
  return value;
}

// 归档状态存 pi-station 自己的 JSON 文件，不改 pi 的 session 文件
const ARCHIVE_FILE = join(homedir(), ".pi", "agent", "pi-station-archived.json");
let archivedIds = new Set();

async function loadArchivedIds() {
  try {
    const raw = JSON.parse(await readFile(ARCHIVE_FILE, "utf8"));
    if (Array.isArray(raw)) archivedIds = new Set(raw.map(String));
  } catch {}
}
await loadArchivedIds();

async function saveArchivedIds() {
  await writeFile(ARCHIVE_FILE, JSON.stringify([...archivedIds], null, 2), "utf8").catch(() => {});
}

// 正在被 RPC host 执行/思考的 sessionFile 集合（由事件维护）
const liveSessions = new Set();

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
          model: s.model, thinkingLevel: s.thinkingLevel,
          messageCount: s.messageCount, mtime: s.mtime,
          running: liveSessions.has(s.file),
          archived: archivedIds.has(s.id),
          contextTokens: s.contextTokens,
          contextWindow: await modelContextWindow(s.model),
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

// 会话详情只传前端渲染需要的字段：去掉 thinking 正文/签名、图片 base64 等大块
function slimBlock(b) {
  if (!b || typeof b !== "object") return null;
  if (b.type === "image") return { type: "image" };
  if (b.type === "text") return { type: "text", text: b.text };
  if (b.type === "toolCall") return { type: "toolCall", id: b.id, name: b.name, arguments: b.arguments };
  return { type: b.type };
}

function slimMessage(msg) {
  if (!msg) return undefined;
  const content = typeof msg.content === "string"
    ? msg.content
    : Array.isArray(msg.content)
      ? msg.content.map(slimBlock).filter(Boolean)
      : [];
  return {
    role: msg.role,
    ...(msg.command ? { command: msg.command } : {}),
    ...(typeof msg.output === "string" ? { output: msg.output } : {}),
    ...(typeof msg.exitCode === "number" ? { exitCode: msg.exitCode } : {}),
    content,
    ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
    ...(msg.toolName ? { toolName: msg.toolName } : {}),
    ...(msg.isError ? { isError: true } : {}),
  };
}

function slimEntry(e) {
  return { type: e.type, id: e.id, timestamp: e.timestamp, message: slimMessage(e.message) };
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

  if (path === "/api/sessions/archive" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const id = String(body.id ?? "");
      if (!id) return json(res, 400, { error: "id required" });
      if (body.archived) archivedIds.add(id);
      else archivedIds.delete(id);
      await saveArchivedIds();
      broadcastSessionList();
      return json(res, 200, { ok: true, archived: archivedIds.has(id) });
    } catch (e) {
      return json(res, 500, { error: String(e) });
    }
  }

  if (path === "/api/sessions" && req.method === "GET") {
    return json(res, 200, await listSessions());
  }

  if (path.startsWith("/api/sessions/") && req.method === "GET") {
    const id = path.slice("/api/sessions/".length);
    const all = await listSessions();
    const item = all.find((s) => s.id === id || s.file === id);
    if (!item) return json(res, 404, { error: "session not found" });
    const s = await parseSessionFile(item.file);
    return json(res, 200, {
      ...item,
      thinkingLevel: s.thinkingLevel,
      contextTokens: s.contextTokens,
      contextWindow: await modelContextWindow(s.model),
      entries: s.entries.map(slimEntry),
    });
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

// 记录 host 当前实际对应的 sessionFile，并登记别名；新会话落盘前后的路径变化都能命中同一个 host
function observeSessionFile(host, rec) {
  const sf = rec?.data?.sessionFile ?? rec?.sessionFile;
  if (typeof sf !== "string" || !sf.endsWith(".jsonl")) return;
  host.sessionFile = sf;
  const cur = rpcHosts.get(sf);
  if (!cur || cur === host) rpcHosts.set(sf, host);
}

function closeHost(host) {
  for (const [k, v] of rpcHosts) if (v === host) rpcHosts.delete(k);
  try { host.child.stdin.end(); } catch {}
  const timer = setTimeout(() => {
    if (host.child.exitCode === null && !host.child.killed) host.child.kill();
  }, 1500);
  timer.unref?.();
}

function startHost(cwd, sessionFile) {
  const key = sessionFile ?? cwd;
  const existing = rpcHosts.get(key);
  if (existing && !existing.child.killed) return existing;

  // `new:...` 是新建会话的占位 key，不是磁盘文件；只有真实 .jsonl 才传给 --session
  const isSessionFile = typeof sessionFile === "string" && sessionFile.endsWith(".jsonl");
  const args = ["--mode", "rpc"];
  if (isSessionFile) args.push("--session", sessionFile);
  const child = spawn(PI_BIN, args, {
    cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const host = {
    key,
    child,
    cwd,
    sessionFile: isSessionFile ? sessionFile : null,
    running: false,
    nextId: 1,
    pending: new Map(),
    buffer: "",
  };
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
      observeSessionFile(host, rec);
      if (rec.type === "response" && rec.id && host.pending.has(rec.id)) {
        const { resolve } = host.pending.get(rec.id);
        host.pending.delete(rec.id);
        resolve(rec);
        continue;
      }
      if (rec.type === "extension_ui_request" && (rec.method === "select" || rec.method === "confirm" || rec.method === "input" || rec.method === "editor")) {
        emitRpc("ui_request", { ...rec, _key: host.key, _sessionFile: host.sessionFile });
        continue;
      }
      if (rec.type === "agent_start" || rec.type === "turn_start") {
        host.running = true;
        if (host.sessionFile && !liveSessions.has(host.sessionFile)) {
          liveSessions.add(host.sessionFile);
          broadcastSessionList();
        }
      } else if (rec.type === "agent_settled" || rec.type === "agent_end") {
        if (host.running) host.running = false;
        if (host.sessionFile && liveSessions.delete(host.sessionFile)) broadcastSessionList();
      }
      if (rec.type !== "response") {
        emitRpc("rpc", { ...rec, _key: host.key, _sessionFile: host.sessionFile });
      }
    }
  });
  child.stderr.on("data", (d) => process.stderr.write(`[pi ${cwd}] ${d}`));
  child.on("exit", (code, signal) => {
    for (const [k, v] of rpcHosts) if (v === host) rpcHosts.delete(k);
    if (host.sessionFile) liveSessions.delete(host.sessionFile);
    emitRpc("rpc", { type: "host_exit", key: host.key, _key: host.key, _sessionFile: host.sessionFile, code, signal });
  });
  child.on("error", (e) => {
    for (const [k, v] of rpcHosts) if (v === host) rpcHosts.delete(k);
    emitRpc("rpc", { type: "host_error", key: host.key, message: String(e) });
  });
  return host;
}

let rpcSeq = 0;
function rpcSend(cwd, sessionFile, command) {
  const host = startHost(cwd, sessionFile);
  // 使用服务端全局唯一 id 作为线协议 id，避免不同调用方/组件在同一毫秒生成相同 id 互相覆盖 pending
  const wireId = `s${++rpcSeq}`;
  const origId = command.id ?? wireId;
  const payload = { ...command, id: wireId };
  const id = wireId;
  return new Promise((resolve, reject) => {
    const timeoutMs =
      payload.type === "bash" ? 300_000 :
      payload.type === "compact" ? 240_000 : 30_000;
    const timer = setTimeout(() => {
      host.pending.delete(id);
      reject(new Error("rpc timeout"));
    }, timeoutMs);
    host.pending.set(id, {
      resolve: (rec) => { clearTimeout(timer); resolve({ ...rec, id: origId }); },
    });
    host.child.stdin.write(JSON.stringify(payload) + "\n");
    host.pending.get(id).reject = (err) => { clearTimeout(timer); reject(err); };
  });
}

function readJsonBody(req, limit = 512 * 1024) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        req.destroy();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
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

  // 新建会话：启动一个不带 --session 的独立 host，占位 key 为 new:<cwd>:<ts>
  if (path === "/api/sessions/new" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      let cwd = "";
      try { cwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "目录不存在" }); }
      if (!existsSync(cwd)) return json(res, 400, { error: "目录不存在" });
      // 不带 --session 的 pi RPC 启动时本身就是一个全新会话，直接复用它的初始 session，
      // 不再额外发 new_session / get_state（省去等扩展初始化的 1~2 秒），立即把 key 交给前端。
      const key = `new:${cwd}:${Date.now()}`;
      startHost(cwd, key);
      return json(res, 200, { key, cwd, cancelled: false });
    } catch (e) {
      return json(res, 502, { error: String(e) });
    }
  }

  // 系统原生目录选择器（macOS osascript）
  if (path === "/api/fs/choose-dir" && req.method === "POST") {
    try {
      const script = 'POSIX path of (choose folder with prompt "选择项目目录")';
      const out = await new Promise((resolveP, rejectP) => {
        execFile("osascript", ["-e", script], { timeout: 180_000 }, (err, stdout, stderr) => {
          if (err) {
            const msg = String(stderr || err.message);
            if (msg.includes("-128") || msg.toLowerCase().includes("user cancel")) {
              return resolveP({ cancelled: true });
            }
            return rejectP(new Error(msg.trim()));
          }
          resolveP({ path: String(stdout).trim() });
        });
      });
      return json(res, 200, out);
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  // 新会话前切换/创建分支（不用 --force，工作区冲突时原样返回 git 错误）
  if (path === "/api/git/checkout" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      let cwd = "";
      try { cwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "cwd 不存在" }); }
      const branch = String(body.branch ?? "").trim();
      if (!branch || branch.startsWith("-") || branch.includes("..")) {
        return json(res, 400, { error: "非法的分支名" });
      }
      const branchOut = await runGit(cwd, ["branch", "--format=%(refname:short)"]).catch(() => "");
      const existing = branchOut.split("\n").map((s) => s.trim()).includes(branch);
      const args = existing ? ["switch", branch] : ["switch", "-c", branch];
      await new Promise((resolveP, rejectP) => {
        execFile("git", args, { cwd, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
          if (err) return rejectP(new Error(String(stderr || stdout || err.message).trim()));
          resolveP(String(stdout ?? ""));
        });
      });
      const current = (await runGit(cwd, ["branch", "--show-current"]).catch(() => branch)).trim() || branch;
      return json(res, 200, { ok: true, current, created: !existing });
    } catch (e) {
      return json(res, 400, { error: String(e?.message ?? e) });
    }
  }

  // 查询某个 sessionFile 对应 host 的运行态（切换回会话时恢复 streaming/模型/思考强度）
  if (path === "/api/rpc/live" && req.method === "GET") {
    try {
      const sessionFile = url.searchParams.get("sessionFile") ?? "";
      const host = sessionFile ? rpcHosts.get(sessionFile) : null;
      if (!host) return json(res, 200, { running: false, host: false });
      // 有 host 时顺手取一次状态，顺带把真实 sessionFile 别名补上
      const st = await rpcSend(host.cwd, host.key, { id: "live-" + Date.now(), type: "get_state" }).catch(() => null);
      const d = (st?.data ?? {});
      return json(res, 200, {
        running: Boolean(host.running),
        host: true,
        key: host.key,
        sessionFile: host.sessionFile,
        model: d.model?.provider ? `${d.model.provider}/${d.model.id}` : (d.model?.id ?? ""),
        modelName: d.model?.name ?? "",
        thinkingLevel: d.thinkingLevel ?? "",
      });
    } catch (e) {
      return json(res, 500, { error: String(e) });
    }
  }

  // 关闭某个 host（例如放弃的新会话）
  if (path === "/api/rpc/close" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const host = body.key ? rpcHosts.get(body.key) : null;
      if (host) closeHost(host);
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 502, { error: String(e) });
    }
  }

  // ---- 文件系统 / Git（只读，限制在 cwd 内） ----
  if (path.startsWith("/api/fs/") && req.method === "GET") {
    try {
      let cwd = "";
      try { cwd = await normalizeCwd(url.searchParams.get("cwd")); } catch { return json(res, 400, { error: "cwd required" }); }
      const rel = url.searchParams.get("path") ?? "";
      const root = await realpathSafe(cwd);
      const target = await realpathSafe(resolve(cwd, rel));
      if (!isWithin(root, target)) return json(res, 403, { error: "path outside cwd" });

      if (path === "/api/fs/list") {
        const st = await stat(target);
        if (!st.isDirectory()) return json(res, 400, { error: "not a directory" });
        const dirEntries = await readdir(target, { withFileTypes: true });
        const entries = dirEntries
          .filter((e) => e.name !== ".git" && e.name !== "node_modules")
          .map((e) => ({ name: e.name, dir: e.isDirectory() }))
          .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
        return json(res, 200, { path: rel, entries });
      }

      if (path === "/api/fs/file") {
        const st = await stat(target);
        if (!st.isFile()) return json(res, 400, { error: "not a file" });
        const LIMIT = 256 * 1024;
        const buf = await readFile(target);
        const truncated = buf.length > LIMIT;
        const slice = truncated ? buf.subarray(0, LIMIT) : buf;
        if (slice.includes(0)) return json(res, 200, { path: rel, binary: true, size: st.size });
        return json(res, 200, { path: rel, size: st.size, truncated, content: slice.toString("utf8") });
      }
      return json(res, 404, { error: "unknown fs route" });
    } catch (e) {
      return json(res, 404, { error: String(e) });
    }
  }

  if (path.startsWith("/api/git/") && req.method === "GET") {
    try {
      let cwd = "";
      try { cwd = await normalizeCwd(url.searchParams.get("cwd")); } catch { return json(res, 200, { isRepo: false, current: "", branches: [] }); }
      const rel = url.searchParams.get("path") ?? "";
      if (path === "/api/git/branches") {
        try {
          await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
        } catch {
          return json(res, 200, { isRepo: false, current: "", branches: [] });
        }
        const listOut = await runGit(cwd, ["branch", "--format=%(refname:short)"]);
        const branches = listOut.split("\n").map((s) => s.trim()).filter(Boolean);
        let current = "";
        try { current = (await runGit(cwd, ["branch", "--show-current"])).trim(); } catch {}
        if (current && !branches.includes(current)) branches.unshift(current);
        return json(res, 200, { isRepo: true, current, branches });
      }

      if (path === "/api/git/status") {
        const out = await runGit(cwd, ["status", "--porcelain=v1", "-b"]);
        const lines = out.split("\n").filter(Boolean);
        let branch = "";
        const files = {};
        for (const line of lines) {
          if (line.startsWith("## ")) { branch = line.slice(3).split("...")[0].trim(); continue; }
          const code = line.slice(0, 2);
          const rest = line.slice(3);
          const file = rest.includes(" -> ") ? rest.split(" -> ")[1] : rest;
          files[file] = code.trim() === "??" ? "?" : code.trim()[0] ?? code.trim();
        }
        return json(res, 200, { branch, files });
      }
      if (path === "/api/git/diff") {
        if (!rel) return json(res, 400, { error: "path required" });
        let out = await runGit(cwd, ["diff", "--no-color", "-U3", "--", rel]);
        if (!out.trim()) out = await runGit(cwd, ["diff", "--no-color", "--cached", "-U3", "--", rel]);
        return json(res, 200, { path: rel, diff: out });
      }
      return json(res, 404, { error: "unknown git route" });
    } catch (e) {
      return json(res, 500, { error: String(e) });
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
