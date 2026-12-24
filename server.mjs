#!/usr/bin/env node
import { createServer } from "node:http";
import { readFile, readdir, stat, writeFile, mkdir, rename, unlink, open, rm } from "node:fs/promises";
import { chmodSync, existsSync, watch } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, extname, relative, sep, dirname, basename, isAbsolute } from "node:path";
import { execFile, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import * as pty from "node-pty";
import { WebSocket, WebSocketServer } from "ws";

const PORT = Number(process.env.PI_STATION_PORT ?? 30142);
const HOST = process.env.PI_STATION_HOST ?? "127.0.0.1";
const SESSIONS_ROOT = process.env.PI_STATION_SESSIONS ?? join(homedir(), ".pi", "agent", "sessions");
const AGENT_DIR = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
const UPLOADS_DIR = join(AGENT_DIR, "pi-station-uploads");
const UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
const UPLOAD_TEXT_MAX_BYTES = 100 * 1024;
const DIST = resolve(import.meta.dirname, "dist");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png", ".ico": "image/x-icon" };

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

// 项目文件列表（供输入框 @ 引用补全）：优先 git ls-files（遵守 .gitignore），非仓库回退目录遍历
const projectFilesCache = new Map();
const PROJECT_SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", ".nuxt", ".cache", ".turbo",
  "coverage", ".venv", "venv", "__pycache__", "target", ".idea", ".vscode",
]);
const PROJECT_MAX_FILES = 8000;

async function walkProjectFiles(root, dir = "", depth = 0, out = []) {
  if (depth > 8 || out.length >= PROJECT_MAX_FILES) return out;
  let entries;
  try {
    entries = await readdir(join(root, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (out.length >= PROJECT_MAX_FILES) break;
    if (e.name.startsWith(".") || PROJECT_SKIP_DIRS.has(e.name)) continue;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) await walkProjectFiles(root, rel, depth + 1, out);
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

async function listProjectFiles(root) {
  const hit = projectFilesCache.get(root);
  if (hit && Date.now() - hit.at < 3000) return hit.files;
  let files = [];
  try {
    const out = await runGit(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
    files = out.split("\0").filter(Boolean);
  } catch {
    files = [];
  }
  if (files.length === 0) files = await walkProjectFiles(root);
  files = [...new Set(files)].slice(0, PROJECT_MAX_FILES);
  projectFilesCache.set(root, { at: Date.now(), files });
  return files;
}

function rankProjectFiles(files, q) {
  const query = String(q ?? "").trim().replace(/^\.\//, "").toLowerCase();
  if (!query) {
    return files
      .slice()
      .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))
      .slice(0, 50);
  }
  const scored = [];
  for (const f of files) {
    const lower = f.toLowerCase();
    if (!lower.includes(query)) continue;
    const base = lower.slice(lower.lastIndexOf("/") + 1);
    const score = base.startsWith(query) ? 0 : base.includes(query) ? 1 : lower.startsWith(query) ? 2 : 3;
    scored.push({ f, score });
  }
  scored.sort((a, b) => a.score - b.score || a.f.length - b.f.length || a.f.localeCompare(b.f));
  return scored.slice(0, 50).map((x) => x.f);
}

// 内存缓存：文件 mtime/size -> 解析结果
const cache = new Map();

let modelWindowsCache = { mtimeMs: -1, storeMtimeMs: -1, map: new Map() };

async function modelContextWindow(modelKey) {
  if (!modelKey) return null;
  const file = join(AGENT_DIR, "models.json");
  const storeFile = join(AGENT_DIR, "models-store.json");
  try {
    const st = await stat(file).catch(() => null);
    const storeSt = await stat(storeFile).catch(() => null);
    const mtimeMs = st?.mtimeMs ?? -1;
    const storeMtimeMs = storeSt?.mtimeMs ?? -1;
    if (mtimeMs !== modelWindowsCache.mtimeMs || storeMtimeMs !== modelWindowsCache.storeMtimeMs) {
      const map = new Map();
      if (st) {
        try {
          const raw = JSON.parse(await readFile(file, "utf8"));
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
        } catch {}
      }
      if (storeSt) {
        try {
          const store = JSON.parse(await readFile(storeFile, "utf8"));
          if (isPlainObject(store)) {
            for (const [p, v] of Object.entries(store)) {
              if (!isPlainObject(v) || !Array.isArray(v.models)) continue;
              for (const m of v.models) {
                if (!m?.id || !m?.contextWindow) continue;
                const key = `${p}/${m.id}`;
                if (!map.has(key)) map.set(key, m.contextWindow);
                if (!map.has(m.id)) map.set(m.id, m.contextWindow);
              }
            }
          }
        } catch {}
      }
      modelWindowsCache = { mtimeMs, storeMtimeMs, map };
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

function userMessagePreview(msg) {
  const c = msg?.content;
  const rawText = typeof c === "string" ? c : Array.isArray(c) ? c.find((b) => b?.type === "text")?.text : "";
  if (!rawText) return "";
  // 剥离 @ 引用展开的 <file> 块，避免标题被文件内容占据；纯引用时用 @path 作标题
  let text = rawText.replace(/<file name="[^"]*">\n?[\s\S]*?\n?<\/file>\s*/g, "").trim();
  if (!text) {
    const m = rawText.match(/<file name="([^"]*)"/);
    if (m) text = "@" + m[1];
  }
  return text;
}

/**
 * 构建会话分支列表。pi 的 session 是树（id/parentId），label 条目只是挂在节点上的标记，
 * 这里把 label 条目从分支路径里折叠掉，只保留真正的对话节点。
 */
function buildSessionBranches(allEntries, activeLeafId) {
  const byId = new Map();
  const childCount = new Map();
  for (const e of allEntries) {
    if (e.id) byId.set(e.id, e);
  }
  for (const e of allEntries) {
    if (!e.id) continue;
    const pid = e.parentId && byId.has(e.parentId) ? e.parentId : null;
    if (pid) childCount.set(pid, (childCount.get(pid) ?? 0) + 1);
  }
  // 叶子节点：没有子节点的条目；若叶子本身是 label 条目，沿 parentId 找最近的非 label 祖先
  const leafCandidates = [];
  const seenLeaves = new Set();
  for (const e of allEntries) {
    if (!e.id) continue;
    if ((childCount.get(e.id) ?? 0) > 0) continue;
    let cur = e;
    const guard = new Set();
    while (cur && cur.type === "label" && cur.parentId && byId.has(cur.parentId) && !guard.has(cur.id)) {
      guard.add(cur.id);
      cur = byId.get(cur.parentId);
    }
    if (!cur || !cur.id || cur.type === "label" || seenLeaves.has(cur.id)) continue;
    seenLeaves.add(cur.id);
    leafCandidates.push(cur.id);
  }
  if (leafCandidates.length === 0 && activeLeafId) leafCandidates.push(activeLeafId);

  const chains = leafCandidates.map((leafId) => {
    const chain = [];
    const seen = new Set();
    let curId = leafId;
    while (curId && byId.has(curId) && !seen.has(curId)) {
      seen.add(curId);
      const e = byId.get(curId);
      if (e.type !== "label") chain.push(e);
      curId = e.parentId;
    }
    chain.reverse();
    return { leafId, chain };
  });

  // labels：后写覆盖，空 label 视为清除
  const labels = {};
  for (const e of allEntries) {
    if (e.type !== "label" || !e.targetId) continue;
    if (typeof e.label === "string" && e.label) labels[e.targetId] = e.label;
    else delete labels[e.targetId];
  }

  chains.sort((a, b) => {
    const aa = a.leafId === activeLeafId ? 0 : 1;
    const bb = b.leafId === activeLeafId ? 0 : 1;
    if (aa !== bb) return aa - bb;
    const ta = a.chain[a.chain.length - 1]?.timestamp ?? "";
    const tb = b.chain[b.chain.length - 1]?.timestamp ?? "";
    return tb.localeCompare(ta);
  });

  const idsOf = (c) => c.chain.map((e) => e.id);
  const prefixLen = (a, b) => {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
    return i;
  };
  const names = chains.map((c, i) => {
    const ids = idsOf(c);
    // 1) 分支链上最近一条 label
    for (let k = c.chain.length - 1; k >= 0; k -= 1) {
      const lab = labels[c.chain[k].id];
      if (lab) return lab;
    }
    // 2) 分叉点之后第一条 user 消息
    let diverge = 0;
    for (let j = 0; j < chains.length; j += 1) {
      if (j === i) continue;
      diverge = Math.max(diverge, prefixLen(ids, idsOf(chains[j])));
    }
    for (let k = diverge; k < c.chain.length; k += 1) {
      const e = c.chain[k];
      if (e.type !== "message" || e.message?.role !== "user") continue;
      const text = userMessagePreview(e.message).slice(0, 40);
      if (text) return text;
    }
    return chains.length > 1 ? `分支 ${i + 1}` : "当前分支";
  });

  return {
    labels,
    branches: chains.map((c, i) => ({
      leafId: c.leafId,
      name: names[i],
      active: c.leafId === activeLeafId,
      entryIds: idsOf(c),
    })),
  };
}

/** 提取当前分支中通过 edit / write 等写文件工具成功修改的文件（按首次出现顺序去重，尽量转为相对 cwd 的路径） */
function collectEditedFiles(chain, cwd) {
  const failedIds = new Set();
  for (const e of chain) {
    const m = e?.message;
    if (e?.type === "message" && m?.role === "toolResult" && m?.isError && m.toolCallId) {
      failedIds.add(String(m.toolCallId));
    }
  }
  const EDIT_TOOLS = new Set(["edit", "write", "multi_edit", "str_replace"]);
  const out = [];
  const seen = new Set();
  for (const e of chain) {
    const m = e?.message;
    if (e?.type !== "message" || m?.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (!b || b.type !== "toolCall" || !EDIT_TOOLS.has(b.name)) continue;
      if (b.id && failedIds.has(String(b.id))) continue;
      const a = b.arguments ?? {};
      let p = typeof a.path === "string" ? a.path : typeof a.file_path === "string" ? a.file_path : typeof a.filePath === "string" ? a.filePath : "";
      p = p.trim();
      if (!p) continue;
      if (cwd && isAbsolute(p)) {
        const rel = relative(cwd, p);
        if (rel && !rel.startsWith("..") && !isAbsolute(rel)) p = rel.split(sep).join("/");
      } else if (p.startsWith("./")) {
        p = p.slice(2);
      }
      if (!p || seen.has(p)) continue;
      seen.add(p);
      out.push(p);
    }
  }
  return out;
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
  const allEntries = [];
  let lastId = null;
  let messageCount = 0;

  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "session") { header = e; continue; }
    // 先登记 id/parentId，再做类型分支（session_info 也有 id，跳过后会断链）
    if (e.id) {
      entries.set(e.id, e);
      allEntries.push(e);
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
      const text = userMessagePreview(e.message);
      if (text) { firstUser = text.slice(0, 60); break; }
    }
  }

  // 当前分支的实际末端（跳过尾部可能存在的 label 条目）
  const activeNonLabel = [...chain].reverse().find((e) => e.type !== "label");
  const { branches, labels } = buildSessionBranches(allEntries, activeNonLabel?.id ?? null);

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
    allEntries,
    branches,
    labels,
    editedFiles: collectEditedFiles(chain, header?.cwd ?? null),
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

// 被 Pi Station 关闭的模型：存 pi-station 自己的 JSON，不改 pi 的 models.json（内置模型也无法在其中关闭）
const DISABLED_MODELS_FILE = join(AGENT_DIR, "pi-station-disabled-models.json");
let disabledModelKeys = new Set();

function modelKey(provider, id) {
  return `${provider}/${id}`;
}

function isModelDisabled(provider, id) {
  return disabledModelKeys.has(modelKey(provider, id));
}

async function loadDisabledModels() {
  try {
    const raw = JSON.parse(await readFile(DISABLED_MODELS_FILE, "utf8"));
    if (Array.isArray(raw)) disabledModelKeys = new Set(raw.map(String).filter(Boolean));
  } catch {}
}
await loadDisabledModels();

async function saveDisabledModels() {
  await writeTextAtomic(DISABLED_MODELS_FILE, JSON.stringify([...disabledModelKeys].sort(), null, 2) + "\n");
}

// 轻量读取会话文件首行 header 的 id，避免整文件解析（图片 base64 可能很大）
async function readSessionHeaderId(file) {
  let fh = null;
  try {
    fh = await open(file, "r");
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const firstLine = buf.toString("utf8", 0, bytesRead).split("\n", 1)[0];
    const e = JSON.parse(firstLine);
    if (e?.type === "session" && e.id) return String(e.id);
  } catch {} finally {
    if (fh) await fh.close().catch(() => {});
  }
  return null;
}

// 正在被 RPC host 执行/思考的 sessionFile 集合（由事件维护）
const liveSessions = new Set();

// 会话全文搜索的文本索引缓存：file -> { mtimeMs, size, entries }
const searchIndex = new Map();

function contentSearchText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    else if (b.type === "thinking" && typeof b.thinking === "string") parts.push(b.thinking);
    else if (b.type === "toolCall") {
      try { parts.push(JSON.stringify(b.arguments ?? {})); } catch {}
    }
  }
  return parts.join("\n");
}

const SEARCH_TEXT_LIMIT = 20000;

function extractSearchEntries(raw) {
  const parsed = [];
  // toolCallId -> 所属 assistant 消息条目 id：toolResult 在 UI 中合并进 assistant 消息的工具卡，
  // 搜索命中的 toolResult 需要定位回那条 assistant 消息的已渲染节点
  const toolCallToEntry = new Map();
  for (const line of raw.split("\n")) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || e.type === "session") continue;
    parsed.push(e);
    if (e.type === "message" && e.message?.role === "assistant" && Array.isArray(e.message.content)) {
      for (const b of e.message.content) {
        if (b && b.type === "toolCall" && b.id) toolCallToEntry.set(b.id, e.id);
      }
    }
  }
  const out = [];
  for (const e of parsed) {
    let text = "";
    let role = e.type ?? "";
    if (e.type === "message" && e.message) {
      const m = e.message;
      if (m.role === "system") continue;
      role = m.role ?? "message";
      if (m.role === "bashExecution") text = `${m.command ?? ""}\n${m.output ?? ""}`;
      else text = contentSearchText(m.content);
    } else if (e.type === "compaction" || e.type === "branch_summary") {
      text = String(e.summary ?? "");
    } else if (e.type === "custom_message") {
      text = contentSearchText(e.content);
    }
    if (!text.trim()) continue;
    if (text.length > SEARCH_TEXT_LIMIT) text = text.slice(0, SEARCH_TEXT_LIMIT);
    let anchorId = e.id ?? null;
    if (e.type === "message" && e.message?.role === "toolResult" && e.message.toolCallId) {
      anchorId = toolCallToEntry.get(e.message.toolCallId) ?? anchorId;
    }
    out.push({ id: anchorId, role, text, timestamp: e.timestamp ?? "" });
  }
  return out;
}

async function searchSessions(query, limit = 40) {
  const q = query.toLowerCase();
  const dirs = await readdir(SESSIONS_ROOT, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = join(SESSIONS_ROOT, d.name);
    const list = await readdir(dir).catch(() => []);
    for (const f of list) {
      if (f.endsWith(".jsonl")) files.push(join(dir, f));
    }
  }
  const withStat = [];
  for (const file of files) {
    try {
      const st = await stat(file);
      withStat.push({ file, st });
    } catch {}
  }
  // 最近活跃的会话优先
  withStat.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);

  const results = [];
  const present = new Set(files);
  for (const key of searchIndex.keys()) {
    if (!present.has(key)) searchIndex.delete(key);
  }
  for (const { file, st } of withStat) {
    if (results.length >= limit) break;
    let hit = searchIndex.get(file);
    if (!hit || hit.mtimeMs !== st.mtimeMs || hit.size !== st.size) {
      let raw;
      try { raw = await readFile(file, "utf8"); } catch { continue; }
      hit = { mtimeMs: st.mtimeMs, size: st.size, entries: extractSearchEntries(raw) };
      searchIndex.set(file, hit);
    }
    const matches = [];
    for (const ent of hit.entries) {
      const lower = ent.text.toLowerCase();
      const idx = lower.indexOf(q);
      if (idx === -1) continue;
      const start = Math.max(0, idx - 50);
      const end = Math.min(ent.text.length, idx + q.length + 90);
      const snippet = `${start > 0 ? "…" : ""}${ent.text.slice(start, end).replace(/\s+/g, " ")}${end < ent.text.length ? "…" : ""}`;
      matches.push({ entryId: ent.id, role: ent.role, snippet, timestamp: ent.timestamp });
      if (matches.length >= 4) break;
    }
    if (matches.length === 0) continue;
    const parsed = await parseSessionFile(file).catch(() => null);
    results.push({
      sessionId: parsed?.id ?? null,
      file,
      name: parsed?.name ?? "(未命名会话)",
      cwd: parsed?.cwd ?? null,
      archived: parsed ? archivedIds.has(parsed.id) : false,
      matches,
    });
  }
  return results;
}

async function listSessions() {
  const dirs = await readdir(SESSIONS_ROOT, { withFileTypes: true }).catch(() => []);
  const hostByFile = new Map();
  for (const h of new Set(rpcHosts.values())) {
    if (h.sessionFile) hostByFile.set(h.sessionFile, h);
  }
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
          needsInput: Boolean(hostByFile.get(s.file)?.pendingUi),
          archived: archivedIds.has(s.id),
          contextTokens: s.contextTokens,
          contextWindow: await modelContextWindow(s.model),
          editedFiles: s.editedFiles,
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

// 图片通过独立接口按 entry/序号读取，避免把 base64 塞进会话详情 JSON
function imageSrc(file, entryId, index) {
  return `/api/sessions/image?file=${encodeURIComponent(file)}&entry=${encodeURIComponent(entryId ?? "")}&i=${index}`;
}

// 会话详情只传前端渲染需要的字段：去掉 thinking 签名、图片 base64 等大块
function slimBlock(b, file, entryId, imageIndex) {
  if (!b || typeof b !== "object") return null;
  if (b.type === "image") {
    return { type: "image", src: imageSrc(file, entryId, imageIndex), mimeType: b.mimeType };
  }
  if (b.type === "text") return { type: "text", text: b.text };
  if (b.type === "thinking") return { type: "thinking", thinking: b.thinking ?? "" };
  if (b.type === "toolCall") return { type: "toolCall", id: b.id, name: b.name, arguments: b.arguments };
  return { type: b.type };
}

function slimContent(content, file, entryId) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return [];
  let imageIndex = 0;
  return content.map((b) => {
    if (b && b.type === "image") {
      const block = slimBlock(b, file, entryId, imageIndex);
      imageIndex += 1;
      return block;
    }
    return slimBlock(b, file, entryId, 0);
  }).filter(Boolean);
}

function slimMessage(msg, file, entryId) {
  if (!msg) return undefined;
  const content = slimContent(msg.content, file, entryId);
  return {
    role: msg.role,
    ...(msg.command ? { command: msg.command } : {}),
    ...(typeof msg.output === "string" ? { output: msg.output } : {}),
    ...(typeof msg.exitCode === "number" ? { exitCode: msg.exitCode } : {}),
    content,
    ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
    ...(msg.toolName ? { toolName: msg.toolName } : {}),
    ...(msg.isError ? { isError: true } : {}),
    ...(msg.model ? { model: msg.model } : {}),
    ...(msg.stopReason ? { stopReason: msg.stopReason } : {}),
    ...(typeof msg.errorMessage === "string" && msg.errorMessage ? { errorMessage: msg.errorMessage } : {}),
    ...(msg.usage ? {
      usage: {
        input: Number(msg.usage.input ?? 0),
        output: Number(msg.usage.output ?? 0),
        cacheRead: Number(msg.usage.cacheRead ?? 0),
        cacheWrite: Number(msg.usage.cacheWrite ?? 0),
        totalTokens: Number(msg.usage.totalTokens ?? 0),
        cost: { total: Number(msg.usage.cost?.total ?? 0) },
      },
    } : {}),
  };
}

function slimEntry(e, file) {
  const out = { type: e.type, id: e.id, timestamp: e.timestamp, message: slimMessage(e.message, file, e.id) };
  if (e.type === "compaction") {
    out.summary = e.summary;
    out.tokensBefore = e.tokensBefore;
    out.firstKeptEntryId = e.firstKeptEntryId;
  } else if (e.type === "branch_summary") {
    out.summary = e.summary;
    out.fromId = e.fromId;
  } else if (e.type === "custom_message") {
    out.content = slimContent(e.content, file, e.id);
    out.display = e.display;
    out.customType = e.customType;
  } else if (e.type === "context_edit") {
    out.targetId = e.targetId;
    out.replacement = e.replacement;
  } else if (e.type === "label") {
    out.targetId = e.targetId;
    out.label = e.label;
  }
  return out;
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

  // 删除会话：仅允许删除已归档会话，删除会话文件并清理归档记录
  if (path === "/api/sessions/delete" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const rawIds = Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : [];
      const ids = [...new Set(rawIds.map((x) => String(x)).filter(Boolean))];
      if (ids.length === 0) return json(res, 400, { error: "缺少会话 id" });
      const wanted = new Set(ids);
      const filesById = new Map();
      const dirs = await readdir(SESSIONS_ROOT, { withFileTypes: true }).catch(() => []);
      for (const d of dirs) {
        if (!d.isDirectory() || filesById.size >= wanted.size) continue;
        const dir = join(SESSIONS_ROOT, d.name);
        const files = await readdir(dir).catch(() => []);
        for (const f of files) {
          if (!f.endsWith(".jsonl")) continue;
          const full = join(dir, f);
          let id = await readSessionHeaderId(full);
          if (!id) {
            try { id = (await parseSessionFile(full)).id; } catch {}
          }
          if (id && wanted.has(id)) filesById.set(id, full);
        }
      }
      const root = await realpathSafe(SESSIONS_ROOT).catch(() => SESSIONS_ROOT);
      const deleted = [];
      const failed = [];
      let archivedChanged = false;
      for (const id of ids) {
        const file = filesById.get(id);
        // 只允许删除已归档的会话，避免误删活跃会话
        if (!file || !archivedIds.has(id)) {
          failed.push(id);
          continue;
        }
        try {
          const target = await realpathSafe(file);
          if (!isWithin(root, target)) {
            failed.push(id);
            continue;
          }
          // 关闭占用该会话文件的 RPC host，防止其继续写入已删除文件
          for (const host of [...rpcHosts.values()]) {
            if (
              host.sessionFile === file || host.sessionFile === target ||
              host.key === file || host.key === target
            ) {
              closeHost(host, "session_deleted");
            }
          }
          await unlink(target);
          cache.delete(file);
          if (archivedIds.delete(id)) archivedChanged = true;
          deleted.push(id);
        } catch {
          failed.push(id);
        }
      }
      if (archivedChanged) await saveArchivedIds();
      if (deleted.length > 0) broadcastSessionList();
      return json(res, 200, { ok: true, deleted, failed });
    } catch (e) {
      return json(res, 500, { error: String(e) });
    }
  }

  // 从指定 entry（通常为某轮对话末尾）之后分叉出新会话文件，不改动原会话与现有 RPC host
  if (path === "/api/sessions/branch" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const file = String(body.file ?? "");
      const entryId = String(body.entryId ?? "");
      if (!file || !entryId) return json(res, 400, { error: "file and entryId required" });
      const root = await realpathSafe(SESSIONS_ROOT);
      const target = await realpathSafe(file);
      if (!isWithin(root, target) || !target.endsWith(".jsonl")) {
        return json(res, 403, { error: "forbidden" });
      }
      const SessionManager = await loadSessionManager();
      const sm = SessionManager.open(target);
      const all = sm.getEntries();
      if (!all.some((e) => e.id === entryId)) {
        return json(res, 404, { error: "分叉点不存在于该会话中" });
      }
      // 沿该 entry 的下游子节点补齐紧邻的 toolResult / label，避免截出没有 toolResult 的 toolCall；
      // 严格按 parentId 向下走，不会串到其它分支或下一轮对话
      let leafId = entryId;
      for (;;) {
        const children = all.filter((e) => e.parentId === leafId);
        const next =
          children.find((e) => e.type === "message" && e.message?.role === "toolResult") ??
          (children.length === 1 && children[0].type === "label" ? children[0] : null);
        if (!next) break;
        leafId = next.id;
      }
      const origName = sm.getSessionName();
      const newFile = sm.createBranchedSession(leafId);
      if (!newFile) return json(res, 500, { error: "创建分支会话失败" });
      if (!existsSync(newFile) && typeof sm._rewriteFile === "function") sm._rewriteFile();
      // 给新分支一个易区分且不重复的标题（支持自定义名称；默认在原会话名/首条用户消息后加“· 分支”，冲突时递增序号）
      const branchPath = sm.getBranch(leafId);
      const firstUserEntry = branchPath.find((e) => e.type === "message" && e.message?.role === "user");
      const baseTitle = origName || (firstUserEntry ? userMessagePreview(firstUserEntry.message) : "");
      const cleanBase = baseTitle.replace(/\s*·\s*分支\s*\d*$/, "").trim().slice(0, 50);
      const base = cleanBase ? `${cleanBase} · 分支` : "分叉分支";
      const existingNames = new Set((await listSessions()).map((s) => s.name));
      let finalName = base;
      for (let seq = 2; existingNames.has(finalName); seq += 1) finalName = `${base} ${seq}`;
      sm.appendSessionInfo(finalName);
      if (!existsSync(newFile) && typeof sm._rewriteFile === "function") sm._rewriteFile();
      broadcastSessionList();
      // 与 listSessions 的 file 路径拼接方式保持一致（避免 realpath 前后 /private 前缀差异），并附上会话 UUID 便于精确匹配
      const listedFile = join(dirname(file), basename(newFile));
      return json(res, 200, { ok: true, file: listedFile, id: sm.getSessionId?.() });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  // 写入/清除 Pi 原生标签（label entry 追加到 session 文件末尾，按 targetId 全局生效，CLI /tree 同样可见）
  if (path === "/api/sessions/label" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const file = String(body.file ?? "");
      const targetId = String(body.targetId ?? "");
      const label = String(body.label ?? "").trim().slice(0, 80);
      if (!file || !targetId) return json(res, 400, { error: "file and targetId required" });
      const root = await realpathSafe(SESSIONS_ROOT);
      const target = await realpathSafe(file);
      if (!isWithin(root, target) || !target.endsWith(".jsonl")) {
        return json(res, 403, { error: "forbidden" });
      }
      const SessionManager = await loadSessionManager();
      const sm = SessionManager.open(target);
      sm.appendLabelChange(targetId, label);
      broadcastSessionList();
      return json(res, 200, { ok: true, label: label || null });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/sessions" && req.method === "GET") {
    return json(res, 200, await listSessions());
  }

  // 会话全文搜索：按行解析 JSONL 并缓存文本索引（按 mtime/size 失效），仅返回命中片段
  if (path === "/api/sessions/search" && req.method === "GET") {
    try {
      const q = (url.searchParams.get("q") ?? "").trim();
      if (!q) return json(res, 200, { results: [] });
      return json(res, 200, { results: await searchSessions(q) });
    } catch (e) {
      return json(res, 500, { error: String(e) });
    }
  }

  if (path === "/api/sessions/image" && req.method === "GET") {
    try {
      const file = url.searchParams.get("file") ?? "";
      const entryId = url.searchParams.get("entry") ?? "";
      const idx = Math.max(0, Number(url.searchParams.get("i") ?? 0) || 0);
      const root = await realpathSafe(SESSIONS_ROOT);
      const target = await realpathSafe(file);
      if (!isWithin(root, target)) return json(res, 403, { error: "forbidden" });
      const raw = await readFile(target, "utf8");
      for (const line of raw.split("\n")) {
        if (!line) continue;
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        if (e.id !== entryId) continue;
        const content = e.message?.content ?? e.content;
        if (!Array.isArray(content)) break;
        const images = content.filter((b) => b && b.type === "image" && typeof b.data === "string");
        const img = images[idx];
        if (!img) break;
        const data = Buffer.from(img.data, "base64");
        res.writeHead(200, {
          "content-type": img.mimeType || "image/png",
          "content-length": data.length,
          "cache-control": "private, max-age=3600",
        });
        res.end(data);
        return;
      }
      return json(res, 404, { error: "image not found" });
    } catch (e) {
      return json(res, 404, { error: String(e) });
    }
  }

  if (path.startsWith("/api/sessions/") && req.method === "GET") {
    const id = path.slice("/api/sessions/".length);
    const all = await listSessions();
    const item = all.find((s) => s.id === id || s.file === id);
    if (!item) return json(res, 404, { error: "session not found" });
    const s = await parseSessionFile(item.file);
    const slimById = new Map(s.allEntries.map((e) => [e.id, slimEntry(e, item.file)]));
    const branches = s.branches.map((b) => ({
      leafId: b.leafId,
      name: b.name,
      active: b.active,
      entries: b.entryIds.map((id) => slimById.get(id)).filter(Boolean),
    }));
    return json(res, 200, {
      ...item,
      thinkingLevel: s.thinkingLevel,
      contextTokens: s.contextTokens,
      contextWindow: await modelContextWindow(s.model),
      entries: s.entries.map((e) => slimEntry(e, item.file)),
      branches,
      labels: s.labels,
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
// 一个 sessionFile 对应一个常驻 pi --mode rpc 进程；stdin 写命令，stdout JSONL 事件转 SSE。

const rpcClients = new Set();          // SSE 订阅者
const rpcHosts = new Map();            // sessionFile/cwd/new-key -> { child, pending, sessionFile, ... }
// 每个 sessionFile 当前流式输出的快照：新窗口/切回会话时恢复实时文本，不必等下一段 delta
const liveTurns = new Map();           // sessionFile -> { running, text, thinking, startedAt }
const PI_BIN = process.env.PI_STATION_PI_BIN ?? "pi";

// 动态定位并加载 Pi 自带的 SessionManager（用于官方 createBranchedSession，保证 entry/label/compaction 处理一致）
let sessionManagerClassPromise = null;
function loadSessionManager() {
  sessionManagerClassPromise ??= (async () => {
    const candidates = [];
    try {
      const ver = (await readFile(join(AGENT_DIR, "install", "current-version"), "utf8")).trim();
      if (ver) {
        candidates.push(join(AGENT_DIR, "install", "releases", ver, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"));
      }
    } catch {}
    try {
      let dir = dirname(await realpathSafe(PI_BIN));
      for (let i = 0; i < 8; i += 1) {
        candidates.push(join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"));
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch {}
    for (const p of candidates) {
      if (!existsSync(p)) continue;
      const mod = await import(pathToFileURL(p).href);
      if (mod.SessionManager) return mod.SessionManager;
    }
    throw new Error("无法加载 Pi 的 SessionManager 模块");
  })().catch((e) => {
    sessionManagerClassPromise = null;
    throw e;
  });
  return sessionManagerClassPromise;
}

function updateLiveTurn(sessionFile, patch) {
  if (!sessionFile) return;
  const prev = liveTurns.get(sessionFile) ?? { running: false, text: "", thinking: "", startedAt: Date.now() };
  liveTurns.set(sessionFile, { ...prev, ...patch });
}

function resetLiveTurn(sessionFile, startedAt = Date.now()) {
  if (!sessionFile) return;
  liveTurns.set(sessionFile, { running: true, text: "", thinking: "", startedAt });
}

function emitRpc(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of rpcClients) res.write(frame);
}

/** 回放所有存活 host 的扩展状态，避免刷新页面或重连后提示条消失 */
function replayUiState(res) {
  const seen = new Set();
  for (const host of rpcHosts.values()) {
    if (seen.has(host)) continue;
    seen.add(host);
    for (const [statusKey, statusText] of host.uiStatus) {
      const payload = {
        type: "extension_ui_request",
        method: "setStatus",
        statusKey,
        statusText,
        _key: host.key,
        _sessionFile: host.sessionFile,
      };
      res.write(`event: ui_event\ndata: ${JSON.stringify(payload)}\n\n`);
    }
    for (const [widgetKey, w] of host.uiWidgets) {
      const payload = {
        type: "extension_ui_request",
        method: "setWidget",
        widgetKey,
        widgetLines: w.lines,
        widgetPlacement: w.placement,
        _key: host.key,
        _sessionFile: host.sessionFile,
      };
      res.write(`event: ui_event\ndata: ${JSON.stringify(payload)}\n\n`);
    }
    // 重放尚未回答的扩展对话框请求（刷新页面或重连后不丢审批/输入弹窗）
    if (host.pendingUi) {
      res.write(`event: ui_request\ndata: ${JSON.stringify(host.pendingUi)}\n\n`);
    }
  }
}

// 记录 host 当前实际对应的 sessionFile，并登记别名；新会话落盘前后的路径变化都能命中同一个 host
function observeSessionFile(host, rec) {
  const sf = rec?.data?.sessionFile ?? rec?.sessionFile;
  if (typeof sf !== "string" || !sf.endsWith(".jsonl")) return;
  host.sessionFile = sf;
  const cur = rpcHosts.get(sf);
  if (!cur || cur === host) rpcHosts.set(sf, host);
}

function closeHost(host, reason = null) {
  host.closeReason = reason;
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
    lastUsed: Date.now(),
    /** 扩展 setStatus / setWidget 的最近一次状态，供新连接/刷新页面回放 */
    uiStatus: new Map(),
    uiWidgets: new Map(),
    /** 尚未回答的扩展对话框请求（select/confirm/input/editor），供会话列表标记「等待确认」 */
    pendingUi: null,
    pendingUiTimer: null,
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
      host.lastUsed = Date.now();
      if (rec.type === "extension_ui_request") {
        const method = rec.method;
        if (method === "select" || method === "confirm" || method === "input" || method === "editor") {
          host.pendingUi = { ...rec, _key: host.key, _sessionFile: host.sessionFile };
          if (host.pendingUiTimer) clearTimeout(host.pendingUiTimer);
          // 扩展请求可能带超时（pi 内部会回默认值），这里做一次兜底清理避免「等待确认」长期残留
          host.pendingUiTimer = setTimeout(() => {
            host.pendingUiTimer = null;
            if (host.pendingUi?.id === rec.id) {
              host.pendingUi = null;
              broadcastSessionList();
            }
          }, 10 * 60 * 1000);
          host.pendingUiTimer.unref?.();
          emitRpc("ui_request", host.pendingUi);
          broadcastSessionList();
        } else if (method === "notify" || method === "setStatus" || method === "setWidget" || method === "setTitle" || method === "set_editor_text") {
          // 缓存扩展状态，便于新订阅者（刷新页面/重连）回放
          if (method === "setStatus") {
            const sk = String(rec.statusKey ?? "ext");
            if (typeof rec.statusText === "string" && rec.statusText) host.uiStatus.set(sk, rec.statusText);
            else host.uiStatus.delete(sk);
          } else if (method === "setWidget") {
            const wk = String(rec.widgetKey ?? "ext");
            const lines = Array.isArray(rec.widgetLines) ? rec.widgetLines.map(String) : [];
            if (lines.length > 0) host.uiWidgets.set(wk, { lines, placement: String(rec.widgetPlacement ?? "aboveEditor") });
            else host.uiWidgets.delete(wk);
          }
          emitRpc("ui_event", { ...rec, _key: host.key, _sessionFile: host.sessionFile });
        }
        continue;
      }
      if (rec.type === "agent_start") {
        host.running = true;
        resetLiveTurn(host.sessionFile);
        if (host.sessionFile && !liveSessions.has(host.sessionFile)) {
          liveSessions.add(host.sessionFile);
          broadcastSessionList();
        }
      } else if (rec.type === "turn_start") {
        host.running = true;
        if (host.sessionFile && !liveSessions.has(host.sessionFile)) {
          liveSessions.add(host.sessionFile);
          broadcastSessionList();
        }
      } else if (rec.type === "message_start") {
        const msg = rec.message;
        if (msg?.role === "assistant" && host.sessionFile) {
          const blocks = Array.isArray(msg.content) ? msg.content : [];
          const initialText = blocks
            .filter((b) => b && b.type === "text")
            .map((b) => b.text ?? "")
            .join("");
          const initialThinking = blocks
            .filter((b) => b && b.type === "thinking")
            .map((b) => b.thinking ?? "")
            .join("");
          const prev = liveTurns.get(host.sessionFile);
          updateLiveTurn(host.sessionFile, {
            running: true,
            text: initialText,
            thinking: initialThinking,
            startedAt: prev?.startedAt || Date.now(),
          });
        }
      } else if (rec.type === "message_update" && host.sessionFile) {
        const ev = rec.assistantMessageEvent;
        if (ev?.type === "text_delta" && ev.delta) {
          const prev = liveTurns.get(host.sessionFile) ?? { running: true, text: "", thinking: "", startedAt: Date.now() };
          updateLiveTurn(host.sessionFile, { running: true, text: prev.text + ev.delta });
        } else if (ev?.type === "thinking_delta" && ev.delta) {
          const prev = liveTurns.get(host.sessionFile) ?? { running: true, text: "", thinking: "", startedAt: Date.now() };
          updateLiveTurn(host.sessionFile, { running: true, thinking: prev.thinking + ev.delta });
        }
      } else if (rec.type === "agent_settled" || rec.type === "agent_end") {
        if (host.running) host.running = false;
        if (host.sessionFile && liveSessions.delete(host.sessionFile)) broadcastSessionList();
        if (rec.type === "agent_settled" && host.sessionFile) liveTurns.delete(host.sessionFile);
      }
      if (rec.type !== "response") {
        emitRpc("rpc", { ...rec, _key: host.key, _sessionFile: host.sessionFile });
      }
    }
  });
  child.stderr.on("data", (d) => process.stderr.write(`[pi ${cwd}] ${d}`));
  child.on("exit", (code, signal) => {
    for (const [k, v] of rpcHosts) if (v === host) rpcHosts.delete(k);
    if (host.pendingUiTimer) { clearTimeout(host.pendingUiTimer); host.pendingUiTimer = null; }
    host.pendingUi = null;
    if (host.sessionFile) {
      liveSessions.delete(host.sessionFile);
      liveTurns.delete(host.sessionFile);
    }
    broadcastSessionList();
    emitRpc("rpc", { type: "host_exit", key: host.key, _key: host.key, _sessionFile: host.sessionFile, code, signal, reason: host.closeReason ?? null });
  });
  child.on("error", (e) => {
    for (const [k, v] of rpcHosts) if (v === host) rpcHosts.delete(k);
    if (host.pendingUiTimer) { clearTimeout(host.pendingUiTimer); host.pendingUiTimer = null; }
    host.pendingUi = null;
    if (host.sessionFile) {
      liveSessions.delete(host.sessionFile);
      liveTurns.delete(host.sessionFile);
    }
    broadcastSessionList();
    emitRpc("rpc", { type: "host_error", key: host.key, message: String(e) });
  });
  return host;
}

let rpcSeq = 0;
function rpcSend(cwd, sessionFile, command) {
  const host = startHost(cwd, sessionFile);
  host.lastUsed = Date.now();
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

// 空闲 host 回收：超过 10 分钟没有交互且不在运行的 pi RPC 进程自动关闭，避免常驻进程堆积
const HOST_IDLE_MS = 10 * 60 * 1000;
const hostReaper = setInterval(() => {
  const now = Date.now();
  for (const host of new Set(rpcHosts.values())) {
    if (host.running || host.pending.size > 0) continue;
    if (now - (host.lastUsed ?? 0) < HOST_IDLE_MS) continue;
    closeHost(host);
  }
}, 60 * 1000);
hostReaper.unref?.();

function readBufferBody(req, limit) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        req.resume();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) resolvePromise(Buffer.concat(chunks));
    });
    req.on("error", (e) => {
      if (!settled) reject(e);
    });
  });
}

function sanitizeUploadName(raw) {
  const base = basename(String(raw ?? "").replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  const cleaned = base.replace(/[\\/:*?"<>|]/g, "_") || "file";
  return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned;
}

function looksBinaryBuffer(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  if (sample.includes(0)) return true;
  let suspicious = 0;
  for (const b of sample) {
    if (b < 7 || (b > 14 && b < 32)) suspicious += 1;
  }
  return sample.length > 0 && suspicious / sample.length > 0.05;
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


// ===== pi 配置读写（settings.json：用户级 + 项目级） =====

const SETTINGS_FILENAME = "settings.json";
const PROJECT_FORBIDDEN_SETTINGS = ["httpProxy", "defaultProjectTrust", "selfUpdateCommand"];
const VALID_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function userSettingsPath() {
  return join(AGENT_DIR, SETTINGS_FILENAME);
}

function projectSettingsPath(cwd) {
  return join(cwd, ".pi", SETTINGS_FILENAME);
}

// 读取 cwd 及其父目录中最近的 trust.json 决定（与 pi 的项目信任规则一致）
async function readProjectTrustDecision(cwd) {
  let trust = null;
  try {
    const raw = await readFile(join(AGENT_DIR, "trust.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed)) trust = parsed;
  } catch {
    return null;
  }
  let dir = cwd;
  while (dir) {
    const val = trust[dir];
    if (typeof val === "boolean") return val;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// 模型候选：models.json（自定义 provider/model）与会话模型缓存 models-store.json（pi 自带的模型目录缓存）
async function readModelOptions() {
  const seen = new Map();
  async function absorb(file, storeShape) {
    try {
      const raw = JSON.parse(await readFile(file, "utf8"));
      const providers = storeShape ? raw : raw?.providers;
      if (!isPlainObject(providers)) return;
      for (const [provider, cfg] of Object.entries(providers)) {
        if (!isPlainObject(cfg) || !Array.isArray(cfg.models)) continue;
        for (const model of cfg.models) {
          if (!isPlainObject(model) || typeof model.id !== "string" || !model.id) continue;
          if (typeof model.type === "string" && model.type !== "chat") continue;
          if (isModelDisabled(provider, model.id)) continue;
          const key = `${provider}\u0000${model.id}`;
          if (seen.has(key)) continue;
          seen.set(key, {
            provider,
            id: model.id,
            name: typeof model.name === "string" && model.name ? model.name : model.id,
          });
        }
      }
    } catch {}
  }
  await absorb(join(AGENT_DIR, "models.json"), false);
  await absorb(join(AGENT_DIR, "models-store.json"), true);
  return [...seen.values()].sort(
    (a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id),
  );
}

function hostSummary() {
  return [...new Set(rpcHosts.values())].map((h) => ({
    key: h.key, cwd: h.cwd, running: Boolean(h.running),
  }));
}

async function backupInfo(file) {
  const st = await stat(`${file}.bak`).catch(() => null);
  return { exists: Boolean(st?.isFile()), mtime: st?.isFile() ? st.mtimeMs : null };
}

// 用户打开设置时，如果当前项目有运行中的 pi host，优先用它的 get_available_models 校准候选；
// 超时或失败则退回 models.json / 模型缓存（离线兜底）
async function calibratedModelOptions(cwd, fallback) {
  if (!cwd) return { models: fallback, modelsSource: "files" };
  const host = [...new Set(rpcHosts.values())].find(
    (h) => h.cwd === cwd && h.child && !h.child.killed,
  );
  if (!host) return { models: fallback, modelsSource: "files" };
  try {
    const rec = await Promise.race([
      rpcSend(cwd, host.sessionFile ?? host.key, {
        id: `models-${Date.now()}`, type: "get_available_models",
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 1200)),
    ]);
    const list = Array.isArray(rec?.data?.models) ? rec.data.models : [];
    const seen = new Set();
    const mapped = [];
    for (const m of list) {
      if (!m || typeof m.id !== "string" || !m.id) continue;
      const provider = typeof m.provider === "string" ? m.provider : "";
      if (!provider) continue;
      if (typeof m.type === "string" && m.type !== "chat") continue;
      if (isModelDisabled(provider, m.id)) continue;
      const key = `${provider}\u0000${m.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      mapped.push({
        provider,
        id: m.id,
        name: typeof m.name === "string" && m.name ? m.name : m.id,
      });
    }
    if (mapped.length > 0) {
      mapped.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
      return { models: mapped, modelsSource: "rpc" };
    }
  } catch {}
  return { models: fallback, modelsSource: "files" };
}

async function readConfigFile(file) {
  try {
    const st = await stat(file);
    const raw = await readFile(file, "utf8");
    if (!raw.trim()) return { path: file, exists: true, mtime: st.mtimeMs, settings: {} };
    try {
      const parsed = JSON.parse(raw);
      if (!isPlainObject(parsed)) {
        return { path: file, exists: true, mtime: st.mtimeMs, settings: {}, error: "顶层必须是 JSON 对象", raw };
      }
      return { path: file, exists: true, mtime: st.mtimeMs, settings: parsed };
    } catch (e) {
      return { path: file, exists: true, mtime: st.mtimeMs, settings: {}, error: `JSON 解析失败：${e.message}`, raw };
    }
  } catch (e) {
    if (e?.code === "ENOENT") return { path: file, exists: false, mtime: null, settings: {} };
    return { path: file, exists: false, mtime: null, settings: {}, error: String(e?.message ?? e) };
  }
}

function validateSettingsObject(settings, scope) {
  if (!isPlainObject(settings)) return "设置必须是 JSON 对象";
  const has = (obj, key) => isPlainObject(obj) && Object.prototype.hasOwnProperty.call(obj, key);

  if (scope === "project") {
    for (const key of PROJECT_FORBIDDEN_SETTINGS) {
      if (has(settings, key)) return `项目级配置不能包含 ${key}（该设置只能写入用户级 settings.json）`;
    }
  }
  if (has(settings, "defaultThinkingLevel") && !VALID_THINKING_LEVELS.includes(settings.defaultThinkingLevel)) {
    return `defaultThinkingLevel 只能是 ${VALID_THINKING_LEVELS.join(" / ")}`;
  }
  for (const key of ["steeringMode", "followUpMode"]) {
    if (has(settings, key) && !["all", "one-at-a-time"].includes(settings[key])) {
      return `${key} 只能是 all 或 one-at-a-time`;
    }
  }
  for (const key of ["defaultProvider", "defaultModel"]) {
    if (has(settings, key) && typeof settings[key] !== "string") return `${key} 必须是字符串`;
  }
  for (const key of ["hideThinkingBlock", "enableSkillCommands"]) {
    if (has(settings, key) && typeof settings[key] !== "boolean") return `${key} 必须是布尔值`;
  }
  if (has(settings, "defaultTools")) {
    if (!Array.isArray(settings.defaultTools) || !settings.defaultTools.every((x) => typeof x === "string")) {
      return "defaultTools 必须是字符串数组";
    }
  }
  for (const key of ["extensions", "skills", "prompts", "themes", "packages"]) {
    if (has(settings, key) && !Array.isArray(settings[key])) return `${key} 必须是数组`;
  }
  for (const [group, keys] of Object.entries({
    notices: ["cacheMisses", "cacheWarming", "compactionCosts", "reasoningDrops"],
    images: ["autoResize", "blockImages"],
  })) {
    if (!has(settings, group)) continue;
    if (!isPlainObject(settings[group])) return `${group} 必须是对象`;
    for (const key of keys) {
      if (has(settings[group], key) && typeof settings[group][key] !== "boolean") {
        return `${group}.${key} 必须是布尔值`;
      }
    }
  }
  if (has(settings, "compaction")) {
    const c = settings.compaction;
    if (!isPlainObject(c)) return "compaction 必须是对象";
    if (has(c, "enabled") && typeof c.enabled !== "boolean") return "compaction.enabled 必须是布尔值";
    for (const key of ["reserveTokens", "keepRecentTokens"]) {
      if (has(c, key) && !(typeof c[key] === "number" && Number.isFinite(c[key]) && c[key] >= 0)) {
        return `compaction.${key} 必须是非负数字`;
      }
    }
  }
  if (has(settings, "retry")) {
    const r = settings.retry;
    if (!isPlainObject(r)) return "retry 必须是对象";
    if (has(r, "enabled") && typeof r.enabled !== "boolean") return "retry.enabled 必须是布尔值";
    if (has(r, "maxRetries") && !(typeof r.maxRetries === "number" && Number.isFinite(r.maxRetries) && r.maxRetries >= 0)) {
      return "retry.maxRetries 必须是非负数字";
    }
  }
  if (has(settings, "codemode")) {
    const cm = settings.codemode;
    if (!isPlainObject(cm)) return "codemode 必须是对象";
    if (has(cm, "mode") && !["on", "only"].includes(cm.mode)) return "codemode.mode 只能是 on 或 only";
  }
  return null;
}

async function writeConfigFile(file, settings) {
  await mkdir(dirname(file), { recursive: true });
  let prevRaw = null;
  try {
    prevRaw = await readFile(file, "utf8");
  } catch {}
  if (prevRaw !== null) {
    // 覆盖前保留最近一次内容；与 pi 自身生成的 .bak-* 并存，不覆盖它们
    await writeFile(`${file}.bak`, prevRaw, "utf8").catch(() => {});
  }
  const tmp = join(dirname(file), `.${basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const text = JSON.stringify(settings, null, 2) + "\n";
  try {
    await writeFile(tmp, text, "utf8");
    await rename(tmp, file);
  } catch (e) {
    try { await unlink(tmp); } catch {}
    throw e;
  }
  const st = await stat(file);
  return { mtime: st.mtimeMs };
}

// ===== 资源管理（模型 / 子代理 / MCP / 技能 / 插件） =====

const MAX_MANAGE_TEXT = 1024 * 1024;

function expandHomePath(p) {
  const s = String(p ?? "").trim();
  if (s === "~") return homedir();
  if (s.startsWith("~/")) return join(homedir(), s.slice(2));
  return s;
}

// 解析 Markdown frontmatter（name / description 等简单键值；支持 > / | 多行块）
function parseFrontmatter(raw) {
  const text = String(raw ?? "");
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!m) return { data: {}, body: text };
  const data = {};
  let key = null;
  let blockMode = null;
  for (const line of m[1].split(/\r?\n/)) {
    const indent = /^\s/.test(line);
    const trimmed = line.trim();
    if (!indent && trimmed && trimmed.includes(":")) {
      const idx = trimmed.indexOf(":");
      key = trimmed.slice(0, idx).trim();
      let val = trimmed.slice(idx + 1).trim();
      blockMode = val === ">" || val === ">-" || val === "|" || val === "|-" ? val : null;
      if (blockMode) {
        data[key] = "";
        continue;
      }
      if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
        val = val.slice(1, -1);
      }
      data[key] = val;
    } else if (key && indent && trimmed) {
      if (blockMode) data[key] = data[key] ? `${data[key]} ${trimmed}` : trimmed;
      else if (typeof data[key] === "string" && data[key]) data[key] = `${data[key]} ${trimmed}`;
    }
  }
  return { data, body: text.slice(m[0].length) };
}

// 读取 JSON 对象文件并保留原始文本（用于模型 / MCP 的 JSON 编辑器）
async function readRawJsonFile(file) {
  try {
    const st = await stat(file);
    const raw = await readFile(file, "utf8");
    if (!raw.trim()) return { path: file, exists: true, mtime: st.mtimeMs, raw, data: {}, error: null };
    try {
      const parsed = JSON.parse(raw);
      if (!isPlainObject(parsed)) {
        return { path: file, exists: true, mtime: st.mtimeMs, raw, data: null, error: "顶层必须是 JSON 对象" };
      }
      return { path: file, exists: true, mtime: st.mtimeMs, raw, data: parsed, error: null };
    } catch (e) {
      return { path: file, exists: true, mtime: st.mtimeMs, raw, data: null, error: `JSON 解析失败：${e.message}` };
    }
  } catch (e) {
    if (e?.code === "ENOENT") return { path: file, exists: false, mtime: null, raw: "", data: {}, error: null };
    return { path: file, exists: false, mtime: null, raw: "", data: null, error: String(e?.message ?? e) };
  }
}

async function checkBaseMtime(file, body) {
  if (!Object.prototype.hasOwnProperty.call(body ?? {}, "baseMtime")) return null;
  const cur = await stat(file).catch(() => null);
  const base = body.baseMtime;
  if (base === null || base === undefined) {
    if (cur) return "文件已被外部创建，请先重新加载再保存";
  } else if (!cur || Math.abs(cur.mtimeMs - Number(base)) > 1) {
    return "文件已被外部修改，请先重新加载再保存";
  }
  return null;
}

// 原子写入文本文件，覆盖前保留最近一次内容为 .bak
async function writeTextAtomic(file, text) {
  await mkdir(dirname(file), { recursive: true });
  let prevRaw = null;
  try {
    prevRaw = await readFile(file, "utf8");
  } catch {}
  if (prevRaw !== null) await writeFile(`${file}.bak`, prevRaw, "utf8").catch(() => {});
  const tmp = join(dirname(file), `.${basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    await writeFile(tmp, text, "utf8");
    await rename(tmp, file);
  } catch (e) {
    try { await unlink(tmp); } catch {}
    throw e;
  }
  const st = await stat(file);
  return { mtime: st.mtimeMs };
}

function parseNpmSpec(spec) {
  let name = spec;
  let version = "";
  if (spec.startsWith("@")) {
    const slash = spec.indexOf("/");
    if (slash !== -1) {
      const at = spec.indexOf("@", slash);
      if (at !== -1) {
        name = spec.slice(0, at);
        version = spec.slice(at + 1);
      }
    }
  } else {
    const at = spec.indexOf("@");
    if (at > 0) {
      name = spec.slice(0, at);
      version = spec.slice(at + 1);
    }
  }
  return { name, version };
}

// 解析 settings.json 中的 packages 条目（字符串或 { source, ... } 过滤对象）
async function describePackageEntry(entry, settingsDir) {
  let source = "";
  let flags = null;
  if (typeof entry === "string") source = entry.trim();
  else if (isPlainObject(entry) && typeof entry.source === "string") {
    source = entry.source.trim();
    flags = entry;
  }
  if (!source) return null;
  let kind = "unknown";
  let name = source;
  let requestedVersion = "";
  let installPath = null;
  if (source.startsWith("npm:")) {
    kind = "npm";
    const parsed = parseNpmSpec(source.slice(4));
    name = parsed.name;
    requestedVersion = parsed.version;
    installPath = join(AGENT_DIR, "npm", "node_modules", name);
  } else if (source.startsWith("git:") || /^https?:\/\//.test(source)) {
    kind = "git";
  } else {
    kind = "local";
    const p = expandHomePath(source);
    installPath = isAbsolute(p) ? p : resolve(settingsDir, p);
    name = basename(installPath);
  }
  let version = "";
  let pkgName = name;
  let exists = false;
  let resources = null;
  if (installPath) {
    const st = await stat(installPath).catch(() => null);
    exists = Boolean(st);
    if (exists) {
      const pkgRaw = await readFile(join(installPath, "package.json"), "utf8").catch(() => null);
      if (pkgRaw) {
        try {
          const pkg = JSON.parse(pkgRaw);
          if (typeof pkg.name === "string" && pkg.name) pkgName = pkg.name;
          if (typeof pkg.version === "string") version = pkg.version;
          const manifest = isPlainObject(pkg.pi) ? pkg.pi : null;
          resources = {
            extensions: manifest && Array.isArray(manifest.extensions) ? manifest.extensions.length : null,
            skills: manifest && Array.isArray(manifest.skills) ? manifest.skills.length : null,
          };
        } catch {}
      }
    }
  }
  return {
    raw: entry,
    source,
    kind,
    name,
    pkgName,
    version: version || requestedVersion,
    installPath,
    exists,
    resources,
    flags,
  };
}

async function packageRootsFor(cwd) {
  const roots = [];
  const seen = new Set();
  const files = [userSettingsPath()];
  if (cwd) files.push(projectSettingsPath(cwd));
  for (const file of files) {
    const cfg = await readRawJsonFile(file).catch(() => null);
    const packages = Array.isArray(cfg?.data?.packages) ? cfg.data.packages : [];
    for (const entry of packages) {
      const info = await describePackageEntry(entry, dirname(file));
      if (!info?.exists || !info.installPath) continue;
      let real = info.installPath;
      try { real = await realpathSafe(info.installPath); } catch {}
      if (seen.has(real)) continue;
      seen.add(real);
      roots.push({ root: real, name: info.pkgName || info.name });
    }
  }
  return roots;
}

async function readAgentDir(dir, source, packageName, out) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith(".md") || e.name.startsWith(".")) continue;
    const file = join(dir, e.name);
    const raw = await readFile(file, "utf8").catch(() => null);
    if (raw === null || raw.length > 512 * 1024) continue;
    const fm = parseFrontmatter(raw);
    const name = typeof fm.data.name === "string" && fm.data.name.trim() ? fm.data.name.trim() : basename(e.name, ".md");
    const st = await stat(file).catch(() => null);
    out.push({
      key: `${source}:${packageName ?? ""}:${e.name}`,
      mtime: st?.mtimeMs ?? null,
      file: e.name,
      name,
      description: typeof fm.data.description === "string" ? fm.data.description : "",
      tools: typeof fm.data.tools === "string" ? fm.data.tools : "",
      model: typeof fm.data.model === "string" ? fm.data.model : "",
      source,
      package: packageName ?? null,
      path: file,
      editable: source === "user" || source === "project",
      content: raw,
      frontmatter: fm.data,
    });
  }
}

async function collectSkillDirs(dir, source, packageName, out, depth = 0) {
  if (depth > 4 || out.length > 500) return;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  if (entries.length === 0) return;
  const hasSkillMd = entries.some((e) => e.isFile() && e.name === "SKILL.md");
  if (hasSkillMd) {
    const file = join(dir, "SKILL.md");
    const raw = await readFile(file, "utf8").catch(() => null);
    if (raw !== null) {
      const fm = parseFrontmatter(raw);
      const st = await stat(file).catch(() => null);
      out.push({
        mtime: st?.mtimeMs ?? null,
        name: typeof fm.data.name === "string" && fm.data.name.trim() ? fm.data.name.trim() : basename(dir),
        description: typeof fm.data.description === "string" ? fm.data.description : "",
        disableModelInvocation: String(fm.data["disable-model-invocation"] ?? "").toLowerCase() === "true",
        source,
        package: packageName ?? null,
        path: file,
        dir,
        editable: source === "user" || source === "project",
      });
    }
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
    await collectSkillDirs(join(dir, e.name), source, packageName, out, depth + 1);
  }
}

async function describeModels() {
  const file = join(AGENT_DIR, "models.json");
  const f = await readRawJsonFile(file);
  const providers = [];
  const byId = new Map();
  let rawModelCount = 0;

  const mapModel = (providerId, m) => ({
    id: typeof m.id === "string" ? m.id : "",
    name: typeof m.name === "string" ? m.name : "",
    contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : null,
    maxTokens: typeof m.maxTokens === "number" ? m.maxTokens : null,
    reasoning: typeof m.reasoning === "boolean" ? m.reasoning : null,
    input: Array.isArray(m.input) ? m.input.filter((x) => typeof x === "string") : [],
    cost: isPlainObject(m.cost)
      ? {
          input: typeof m.cost.input === "number" ? m.cost.input : null,
          output: typeof m.cost.output === "number" ? m.cost.output : null,
          cacheRead: typeof m.cost.cacheRead === "number" ? m.cost.cacheRead : null,
          cacheWrite: typeof m.cost.cacheWrite === "number" ? m.cost.cacheWrite : null,
        }
      : null,
    disabled: Boolean(m.id) && isModelDisabled(providerId, m.id),
  });

  if (isPlainObject(f.data) && isPlainObject(f.data.providers)) {
    for (const [id, cfg] of Object.entries(f.data.providers)) {
      if (!isPlainObject(cfg)) continue;
      const models = (Array.isArray(cfg.models) ? cfg.models.filter(isPlainObject) : []).filter(
        (m) => typeof m.type !== "string" || m.type === "chat",
      );
      rawModelCount += models.length;
      const provider = {
        id,
        api: typeof cfg.api === "string" ? cfg.api : "",
        baseUrl: typeof cfg.baseUrl === "string" ? cfg.baseUrl : "",
        hasApiKey: typeof cfg.apiKey === "string" ? cfg.apiKey.length > 0 : Boolean(cfg.apiKey),
        compatKeys: isPlainObject(cfg.compat) ? Object.keys(cfg.compat) : [],
        builtin: false,
        modelCount: models.length,
        models: models.map((m) => mapModel(id, m)),
      };
      providers.push(provider);
      byId.set(id, provider);
    }
  }

  let storeCount = 0;
  try {
    const store = JSON.parse(await readFile(join(AGENT_DIR, "models-store.json"), "utf8"));
    if (isPlainObject(store)) {
      for (const [id, v] of Object.entries(store)) {
        if (!isPlainObject(v) || !Array.isArray(v.models)) continue;
        const models = v.models.filter(isPlainObject).filter(
          (m) => typeof m.id === "string" && m.id && (typeof m.type !== "string" || m.type === "chat"),
        );
        if (models.length === 0) continue;
        storeCount += models.length;
        const existing = byId.get(id);
        if (existing) {
          const have = new Set(existing.models.map((m) => m.id));
          for (const m of models) {
            if (have.has(m.id)) continue;
            existing.models.push(mapModel(id, m));
          }
          existing.modelCount = existing.models.length;
          continue;
        }
        const first = models[0];
        const compatKeys = new Set();
        for (const m of models) {
          if (isPlainObject(m.compat)) for (const k of Object.keys(m.compat)) compatKeys.add(k);
        }
        const provider = {
          id,
          api: typeof first.api === "string" ? first.api : "",
          baseUrl: typeof first.baseUrl === "string" ? first.baseUrl : "",
          hasApiKey: false,
          compatKeys: [...compatKeys],
          builtin: true,
          modelCount: models.length,
          models: models.map((m) => mapModel(id, m)),
        };
        providers.push(provider);
        byId.set(id, provider);
      }
    }
  } catch {}
  return {
    path: file,
    exists: f.exists,
    mtime: f.mtime,
    error: f.error,
    raw: f.raw,
    providers,
    modelCount: rawModelCount,
    storeCount,
    disabledModels: [...disabledModelKeys].sort(),
  };
}

async function describeMcpScope(file) {
  const f = await readRawJsonFile(file);
  const servers = isPlainObject(f.data?.mcpServers) ? f.data.mcpServers : {};
  return {
    path: f.path,
    exists: f.exists,
    mtime: f.mtime,
    error: f.error,
    raw: f.raw,
    settings: isPlainObject(f.data) ? f.data : {},
    mcpServers: servers,
    autoEnableCodemode: isPlainObject(f.data) && typeof f.data.autoEnableCodemode === "boolean" ? f.data.autoEnableCodemode : null,
  };
}

async function describeExtensions() {
  const dir = join(AGENT_DIR, "extensions");
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out = [];
  for (const e of entries) {
    if (!e.isFile() || !/\.(ts|js|mjs|cjs)$/.test(e.name)) continue;
    const file = join(dir, e.name);
    const st = await stat(file).catch(() => null);
    if (!st) continue;
    out.push({ name: e.name, path: file, size: st.size, mtime: st.mtimeMs });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

async function describePackagesScope(file) {
  const f = await readRawJsonFile(file);
  const list = Array.isArray(f.data?.packages) ? f.data.packages : [];
  const packages = [];
  for (const entry of list) {
    const info = await describePackageEntry(entry, dirname(file));
    if (info) packages.push(info);
  }
  return { path: f.path, exists: f.exists, mtime: f.mtime, error: f.error, packages };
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
    replayUiState(res);
    req.on("close", () => rpcClients.delete(res));
    return;
  }

  if (path === "/api/rpc/command" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      if (!body.cwd || !body.command) return json(res, 400, { error: "cwd and command required" });
      const rec = await rpcSend(body.cwd, body.sessionFile, body.command);
      if (body.command?.type === "get_available_models" && Array.isArray(rec?.data?.models)) {
        const models = rec.data.models.filter(
          (m) => !(m && typeof m.provider === "string" && typeof m.id === "string" && isModelDisabled(m.provider, m.id)),
        );
        return json(res, 200, { ...rec, data: { ...rec.data, models } });
      }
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
      const live = host.sessionFile ? liveTurns.get(host.sessionFile) : null;
      return json(res, 200, {
        running: Boolean(host.running),
        host: true,
        key: host.key,
        sessionFile: host.sessionFile,
        model: d.model?.provider ? `${d.model.provider}/${d.model.id}` : (d.model?.id ?? ""),
        modelName: d.model?.name ?? "",
        thinkingLevel: d.thinkingLevel ?? "",
        live: live ?? null,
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


  if (path === "/api/models/disabled" && req.method === "GET") {
    return json(res, 200, { disabled: [...disabledModelKeys].sort() });
  }

  // ---- pi 配置（settings.json）与 RPC host 重启 ----
  if (path === "/api/config/settings" && req.method === "GET") {
    try {
      let cwd = null;
      const rawCwd = url.searchParams.get("cwd");
      if (rawCwd) {
        try { cwd = await normalizeCwd(rawCwd); } catch { cwd = null; }
      }
      const user = await readConfigFile(userSettingsPath());
      user.backup = await backupInfo(userSettingsPath());
      const project = cwd ? await readConfigFile(projectSettingsPath(cwd)) : null;
      if (project) project.backup = await backupInfo(projectSettingsPath(cwd));
      const trust = cwd ? await readProjectTrustDecision(cwd) : null;
      const hosts = hostSummary();
      const fileModels = await readModelOptions();
      const { models, modelsSource } = await calibratedModelOptions(cwd, fileModels);
      return json(res, 200, { agentDir: AGENT_DIR, cwd, user, project, trust, hosts, models, modelsSource });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/config/settings" && req.method === "PUT") {
    try {
      const body = await readJsonBody(req, 1024 * 1024);
      const scope = body.scope === "project" ? "project" : body.scope === "user" ? "user" : "";
      if (!scope) return json(res, 400, { error: "scope 必须是 user 或 project" });
      let cwd = null;
      if (scope === "project") {
        if (!body.cwd) return json(res, 400, { error: "缺少当前项目目录 cwd" });
        try { cwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "项目目录不存在" }); }
        const dirStat = await stat(cwd).catch(() => null);
        if (!dirStat?.isDirectory()) return json(res, 400, { error: "项目目录不存在" });
      }
      const settings = body.settings;
      const invalid = validateSettingsObject(settings, scope);
      if (invalid) return json(res, 400, { error: invalid });

      const file = scope === "project" ? projectSettingsPath(cwd) : userSettingsPath();
      if (Object.prototype.hasOwnProperty.call(body, "baseMtime")) {
        const cur = await stat(file).catch(() => null);
        const base = body.baseMtime;
        if (base === null || base === undefined) {
          if (cur) return json(res, 409, { error: "配置文件已被外部创建，请先重新加载再保存", conflict: true });
        } else if (!cur || Math.abs(cur.mtimeMs - Number(base)) > 1) {
          return json(res, 409, { error: "配置文件已被外部修改，请先重新加载再保存", conflict: true });
        }
      }
      const saved = await writeConfigFile(file, settings);
      return json(res, 200, {
        ok: true, scope,
        file: {
          path: file, exists: true, mtime: saved.mtime, settings,
          backup: await backupInfo(file),
        },
        hosts: hostSummary(),
      });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/config/backup" && req.method === "GET") {
    try {
      const scope = url.searchParams.get("scope") === "project" ? "project" : "user";
      let cwd = null;
      if (scope === "project") {
        const rawCwd = url.searchParams.get("cwd");
        if (!rawCwd) return json(res, 400, { error: "缺少当前项目目录 cwd" });
        try { cwd = await normalizeCwd(rawCwd); } catch { return json(res, 400, { error: "项目目录不存在" }); }
      }
      const file = scope === "project" ? projectSettingsPath(cwd) : userSettingsPath();
      const backup = await readConfigFile(`${file}.bak`);
      return json(res, 200, { scope, cwd, backup });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/config/restore-backup" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, 1024 * 1024);
      const scope = body.scope === "project" ? "project" : body.scope === "user" ? "user" : "";
      if (!scope) return json(res, 400, { error: "scope 必须是 user 或 project" });
      let cwd = null;
      if (scope === "project") {
        if (!body.cwd) return json(res, 400, { error: "缺少当前项目目录 cwd" });
        try { cwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "项目目录不存在" }); }
      }
      const file = scope === "project" ? projectSettingsPath(cwd) : userSettingsPath();
      if (Object.prototype.hasOwnProperty.call(body, "baseMtime")) {
        const cur = await stat(file).catch(() => null);
        const base = body.baseMtime;
        if (base === null || base === undefined) {
          if (cur) return json(res, 409, { error: "配置文件已被外部修改，请先重新加载再恢复", conflict: true });
        } else if (!cur || Math.abs(cur.mtimeMs - Number(base)) > 1) {
          return json(res, 409, { error: "配置文件已被外部修改，请先重新加载再恢复", conflict: true });
        }
      }
      const backup = await readConfigFile(`${file}.bak`);
      if (!backup.exists) return json(res, 404, { error: "没有可恢复的备份文件（.bak）" });
      if (backup.error) return json(res, 400, { error: `备份文件无法解析：${backup.error}` });
      const invalid = validateSettingsObject(backup.settings, scope);
      if (invalid) return json(res, 400, { error: `备份内容无法写入当前作用域：${invalid}` });
      const saved = await writeConfigFile(file, backup.settings);
      return json(res, 200, {
        ok: true, scope,
        file: {
          path: file, exists: true, mtime: saved.mtime, settings: backup.settings,
          backup: await backupInfo(file),
        },
        hosts: hostSummary(),
      });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/rpc/restart" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      let targets;
      let skipped = 0;
      if (body.all) {
        const allHosts = [...new Set(rpcHosts.values())];
        targets = allHosts.filter((h) => !String(h.key).startsWith("new:"));
        skipped = allHosts.filter((h) => String(h.key).startsWith("new:")).length;
      } else {
        let cwd = "";
        try { cwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "cwd 不存在" }); }
        const allHosts = [...new Set(rpcHosts.values())].filter((h) => h.cwd === cwd);
        // 只重启已落盘会话的 host；new: 开头的是尚未发送消息的新会话草稿 host，关闭会让草稿输入失效
        targets = allHosts.filter((h) => !String(h.key).startsWith("new:"));
        skipped = allHosts.filter((h) => String(h.key).startsWith("new:")).length;
      }
      for (const host of targets) closeHost(host, "restart");
      return json(res, 200, { ok: true, restarted: targets.length, skipped });
    } catch (e) {
      return json(res, 502, { error: String(e?.message ?? e) });
    }
  }

  // ---- 文件上传：保存到 agent 目录，供 agent 用工具读取 ----
  if (path === "/api/upload" && req.method === "POST") {
    try {
      const name = sanitizeUploadName(url.searchParams.get("name") ?? req.headers["x-file-name"] ?? "file");
      let buf;
      try {
        buf = await readBufferBody(req, UPLOAD_MAX_BYTES);
      } catch (e) {
        if (String(e?.message ?? e) === "body too large") {
          return json(res, 413, { error: "文件超过 50MB 上限" });
        }
        throw e;
      }
      if (buf.length === 0) return json(res, 400, { error: "文件为空" });
      await mkdir(UPLOADS_DIR, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
      const unique = `${stamp}-${Math.random().toString(36).slice(2, 8)}-${name}`;
      const dest = join(UPLOADS_DIR, unique);
      await writeFile(dest, buf);
      const binary = looksBinaryBuffer(buf);
      const text = !binary && buf.length <= UPLOAD_TEXT_MAX_BYTES ? buf.toString("utf8") : undefined;
      return json(res, 200, {
        name,
        path: dest,
        size: buf.length,
        binary,
        ...(text !== undefined ? { text } : {}),
      });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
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

      if (path === "/api/fs/files") {
        const files = await listProjectFiles(root);
        return json(res, 200, { files: rankProjectFiles(files, url.searchParams.get("q") ?? "") });
      }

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
        if (!out.trim()) {
          // 新建但未跟踪的文件：用 /dev/null 生成全量新增 diff，避免显示成“无差异”
          try {
            const st = await runGit(cwd, ["status", "--porcelain", "--", rel]);
            if (st.trim().startsWith("??")) {
              out = await runGit(cwd, ["diff", "--no-color", "--no-index", "-U3", "--", "/dev/null", rel]);
            }
          } catch {}
        }
        return json(res, 200, { path: rel, diff: out });
      }
      return json(res, 404, { error: "unknown git route" });
    } catch (e) {
      return json(res, 500, { error: String(e) });
    }
  }

  // ---- 资源管理（模型 / 子代理 / MCP / 技能 / 插件） ----
  if (path === "/api/manage/overview" && req.method === "GET") {
    try {
      let cwd = null;
      const rawCwd = url.searchParams.get("cwd");
      if (rawCwd) {
        try { cwd = await normalizeCwd(rawCwd); } catch { cwd = null; }
      }
      const [models, userMcp, projectMcp, extensions, userPlugins, projectPlugins] = await Promise.all([
        describeModels(),
        describeMcpScope(join(AGENT_DIR, "mcp.json")),
        cwd ? describeMcpScope(join(cwd, ".pi", "mcp.json")) : Promise.resolve(null),
        describeExtensions(),
        describePackagesScope(userSettingsPath()),
        cwd ? describePackagesScope(projectSettingsPath(cwd)) : Promise.resolve(null),
      ]);
      const packageRoots = await packageRootsFor(cwd);
      const agents = [];
      const skills = [];
      await readAgentDir(join(AGENT_DIR, "agents"), "user", null, agents);
      if (cwd) await readAgentDir(join(cwd, ".pi", "agents"), "project", null, agents);
      await collectSkillDirs(join(AGENT_DIR, "skills"), "user", null, skills);
      await collectSkillDirs(join(homedir(), ".agents", "skills"), "agents", null, skills);
      if (cwd) {
        await collectSkillDirs(join(cwd, ".pi", "skills"), "project", null, skills);
        await collectSkillDirs(join(cwd, ".agents", "skills"), "project", null, skills);
      }
      for (const pkg of packageRoots) {
        await readAgentDir(join(pkg.root, "agents"), "package", pkg.name, agents);
        await collectSkillDirs(join(pkg.root, "skills"), "package", pkg.name, skills);
      }
      const trust = cwd ? await readProjectTrustDecision(cwd) : null;
      return json(res, 200, {
        agentDir: AGENT_DIR,
        cwd,
        trust,
        models,
        mcp: { user: userMcp, project: projectMcp },
        agents,
        skills,
        plugins: { user: userPlugins, project: projectPlugins, extensions },
      });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/manage/file" && req.method === "GET") {
    try {
      let cwd = null;
      const rawCwd = url.searchParams.get("cwd");
      if (rawCwd) {
        try { cwd = await normalizeCwd(rawCwd); } catch { cwd = null; }
      }
      const target = String(url.searchParams.get("path") ?? "").trim();
      if (!target) return json(res, 400, { error: "缺少 path 参数" });
      let real;
      try { real = await realpathSafe(target); } catch { return json(res, 404, { error: "文件不存在" }); }
      const roots = [AGENT_DIR, join(homedir(), ".agents")];
      if (cwd) roots.push(join(cwd, ".pi"), join(cwd, ".agents"));
      for (const pkg of await packageRootsFor(cwd)) roots.push(pkg.root);
      let allowed = false;
      for (const root of roots) {
        let rootReal = root;
        try { rootReal = await realpathSafe(root); } catch {}
        if (isWithin(rootReal, real)) { allowed = true; break; }
      }
      if (!allowed) return json(res, 403, { error: "不允许读取该路径" });
      const st = await stat(real);
      if (!st.isFile()) return json(res, 400, { error: "不是普通文件" });
      if (st.size > MAX_MANAGE_TEXT) return json(res, 400, { error: "文件超过 1MB 上限" });
      const content = await readFile(real, "utf8");
      return json(res, 200, { path: real, content, mtime: st.mtimeMs, size: st.size });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/manage/models/disabled" && req.method === "PUT") {
    try {
      const body = await readJsonBody(req);
      if (Array.isArray(body.disabled)) {
        disabledModelKeys = new Set(body.disabled.map(String).filter(Boolean));
      } else if (Array.isArray(body.keys)) {
        if (body.keys.length > 10000) return json(res, 400, { error: "单次批量操作数量过多" });
        const disable = body.disabled === true || body.value === true;
        for (const raw of body.keys) {
          const key = String(raw ?? "").trim();
          if (!key || !key.includes("/")) continue;
          if (disable) disabledModelKeys.add(key);
          else disabledModelKeys.delete(key);
        }
      } else {
        const key = String(body.key ?? "").trim();
        if (!key || !key.includes("/")) return json(res, 400, { error: "缺少模型标识（provider/model）" });
        if (body.disabled === true) disabledModelKeys.add(key);
        else disabledModelKeys.delete(key);
      }
      await saveDisabledModels();
      return json(res, 200, { ok: true, disabled: [...disabledModelKeys].sort() });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/manage/models" && req.method === "PUT") {
    try {
      const body = await readJsonBody(req, 2 * 1024 * 1024);
      let parsed;
      if (typeof body.raw === "string") {
        try {
          parsed = JSON.parse(body.raw);
        } catch (e) {
          return json(res, 400, { error: `JSON 解析失败：${e.message}` });
        }
      } else {
        parsed = body.settings;
      }
      if (!isPlainObject(parsed)) return json(res, 400, { error: "models.json 顶层必须是 JSON 对象" });
      if (Object.prototype.hasOwnProperty.call(parsed, "providers") && !isPlainObject(parsed.providers)) {
        return json(res, 400, { error: "providers 必须是对象" });
      }
      if (isPlainObject(parsed.providers)) {
        for (const [pid, cfg] of Object.entries(parsed.providers)) {
          if (!isPlainObject(cfg)) return json(res, 400, { error: `provider「${pid}」必须是对象` });
          if (cfg.models !== undefined && !Array.isArray(cfg.models)) {
            return json(res, 400, { error: `provider「${pid}」的 models 必须是数组` });
          }
          if (Array.isArray(cfg.models)) {
            for (const m of cfg.models) {
              if (!isPlainObject(m) || typeof m.id !== "string" || !m.id.trim()) {
                return json(res, 400, { error: `provider「${pid}」存在缺少 id 的模型` });
              }
            }
          }
        }
      }
      const file = join(AGENT_DIR, "models.json");
      const conflict = await checkBaseMtime(file, body);
      if (conflict) return json(res, 409, { error: conflict, conflict: true });
      const saved = await writeTextAtomic(file, JSON.stringify(parsed, null, 2) + "\n");
      return json(res, 200, { ok: true, path: file, mtime: saved.mtime });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/manage/mcp" && req.method === "PUT") {
    try {
      const body = await readJsonBody(req, 1024 * 1024);
      const scope = body.scope === "project" ? "project" : "user";
      let cwd = null;
      if (scope === "project") {
        if (!body.cwd) return json(res, 400, { error: "缺少当前项目目录 cwd" });
        try { cwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "项目目录不存在" }); }
      }
      let parsed;
      if (typeof body.raw === "string") {
        try {
          parsed = JSON.parse(body.raw);
        } catch (e) {
          return json(res, 400, { error: `JSON 解析失败：${e.message}` });
        }
      } else {
        parsed = body.settings;
      }
      if (!isPlainObject(parsed)) return json(res, 400, { error: "mcp.json 顶层必须是 JSON 对象" });
      if (Object.prototype.hasOwnProperty.call(parsed, "mcpServers")) {
        if (!isPlainObject(parsed.mcpServers)) return json(res, 400, { error: "mcpServers 必须是对象" });
        for (const [name, cfg] of Object.entries(parsed.mcpServers)) {
          if (!/^[A-Za-z0-9_-]+$/.test(name)) {
            return json(res, 400, { error: `服务器名「${name}」只能包含字母、数字、_ 和 -` });
          }
          if (!isPlainObject(cfg)) return json(res, 400, { error: `服务器「${name}」配置必须是对象` });
          if (cfg.command !== undefined && typeof cfg.command !== "string") {
            return json(res, 400, { error: `服务器「${name}」的 command 必须是字符串` });
          }
          if (cfg.args !== undefined && (!Array.isArray(cfg.args) || !cfg.args.every((x) => typeof x === "string"))) {
            return json(res, 400, { error: `服务器「${name}」的 args 必须是字符串数组` });
          }
          if (cfg.url !== undefined && typeof cfg.url !== "string") {
            return json(res, 400, { error: `服务器「${name}」的 url 必须是字符串` });
          }
          if (cfg.type !== undefined && !["stdio", "http", "streamable-http"].includes(cfg.type)) {
            return json(res, 400, { error: `服务器「${name}」的 type 只能是 stdio / http / streamable-http` });
          }
        }
      }
      const file = scope === "project" ? join(cwd, ".pi", "mcp.json") : join(AGENT_DIR, "mcp.json");
      const conflict = await checkBaseMtime(file, body);
      if (conflict) return json(res, 409, { error: conflict, conflict: true });
      const saved = await writeTextAtomic(file, JSON.stringify(parsed, null, 2) + "\n");
      return json(res, 200, { ok: true, scope, path: file, mtime: saved.mtime });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/manage/agent" && (req.method === "PUT" || req.method === "DELETE")) {
    try {
      const body = await readJsonBody(req, 1024 * 1024);
      const scope = body.scope === "project" ? "project" : "user";
      let cwd = null;
      if (scope === "project") {
        if (!body.cwd) return json(res, 400, { error: "缺少当前项目目录 cwd" });
        try { cwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "项目目录不存在" }); }
      }
      const dir = scope === "project" ? join(cwd, ".pi", "agents") : join(AGENT_DIR, "agents");
      if (req.method === "DELETE") {
        const file = String(body.file ?? "").trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(file) || file.includes("..")) {
          return json(res, 400, { error: "非法的 agent 文件名" });
        }
        const full = join(dir, file);
        if (!isWithin(dir, full)) return json(res, 400, { error: "非法的 agent 路径" });
        const raw = await readFile(full, "utf8").catch(() => null);
        if (raw === null) return json(res, 404, { error: "agent 文件不存在" });
        await writeFile(`${full}.bak`, raw, "utf8").catch(() => {});
        await unlink(full);
        return json(res, 200, { ok: true, deleted: full });
      }
      const content = typeof body.content === "string" ? body.content : "";
      if (!content.trim()) return json(res, 400, { error: "agent 内容不能为空" });
      if (Buffer.byteLength(content, "utf8") > 512 * 1024) return json(res, 400, { error: "agent 内容超过 512KB 上限" });
      const fm = parseFrontmatter(content);
      const name = typeof fm.data.name === "string" ? fm.data.name.trim() : "";
      const description = typeof fm.data.description === "string" ? fm.data.description.trim() : "";
      if (!name) return json(res, 400, { error: "frontmatter 缺少 name 字段" });
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
        return json(res, 400, { error: "agent 的 name 只能包含字母、数字、._-" });
      }
      if (!description) return json(res, 400, { error: "frontmatter 缺少 description 字段" });
      let file = String(body.file || `${name}.md`).trim();
      if (!file.endsWith(".md")) file += ".md";
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(file) || file.includes("..")) {
        return json(res, 400, { error: "非法的 agent 文件名" });
      }
      const full = join(dir, file);
      if (!isWithin(dir, full)) return json(res, 400, { error: "非法的 agent 路径" });
      const conflict = await checkBaseMtime(full, body);
      if (conflict) return json(res, 409, { error: conflict, conflict: true });
      const saved = await writeTextAtomic(full, content.endsWith("\n") ? content : `${content}\n`);
      return json(res, 200, { ok: true, scope, path: full, file, mtime: saved.mtime });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/manage/skill" && (req.method === "PUT" || req.method === "DELETE")) {
    try {
      const body = await readJsonBody(req, 1024 * 1024);
      const scope = body.scope === "project" ? "project" : "user";
      let cwd = null;
      if (scope === "project") {
        if (!body.cwd) return json(res, 400, { error: "缺少当前项目目录 cwd" });
        try { cwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "项目目录不存在" }); }
      }
      const root = scope === "project" ? join(cwd, ".pi", "skills") : join(AGENT_DIR, "skills");
      const name = String(body.name ?? "").trim();
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
        return json(res, 400, { error: "技能名需为小写字母、数字和连字符，且不超过 64 个字符" });
      }
      const dir = join(root, name);
      if (!isWithin(root, dir)) return json(res, 400, { error: "非法的技能路径" });
      if (req.method === "DELETE") {
        const st = await stat(dir).catch(() => null);
        if (!st?.isDirectory()) return json(res, 404, { error: "技能目录不存在" });
        const skillMd = join(dir, "SKILL.md");
        const existing = await readFile(skillMd, "utf8").catch(() => null);
        if (existing !== null) await writeFile(`${skillMd}.bak`, existing, "utf8").catch(() => {});
        await rm(dir, { recursive: true, force: true });
        return json(res, 200, { ok: true, deleted: dir });
      }
      const content = typeof body.content === "string" ? body.content : "";
      if (!content.trim()) return json(res, 400, { error: "技能内容不能为空" });
      if (Buffer.byteLength(content, "utf8") > 512 * 1024) return json(res, 400, { error: "技能内容超过 512KB 上限" });
      const fm = parseFrontmatter(content);
      if (typeof fm.data.name !== "string" || !fm.data.name.trim()) {
        return json(res, 400, { error: "frontmatter 缺少 name 字段" });
      }
      if (fm.data.name.trim() !== name) {
        return json(res, 400, { error: `frontmatter name「${fm.data.name.trim()}」必须与目录名「${name}」一致` });
      }
      if (typeof fm.data.description !== "string" || !fm.data.description.trim()) {
        return json(res, 400, { error: "frontmatter 缺少 description 字段" });
      }
      const file = join(dir, "SKILL.md");
      const conflict = await checkBaseMtime(file, body);
      if (conflict) return json(res, 409, { error: conflict, conflict: true });
      const saved = await writeTextAtomic(file, content.endsWith("\n") ? content : `${content}\n`);
      return json(res, 200, { ok: true, scope, path: file, name, mtime: saved.mtime });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/manage/extension" && req.method === "PUT") {
    try {
      const body = await readJsonBody(req, 1024 * 1024);
      const file = String(body.file ?? "").trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.(ts|js|mjs|cjs)$/.test(file) || file.includes("..")) {
        return json(res, 400, { error: "非法的扩展文件名" });
      }
      const dir = join(AGENT_DIR, "extensions");
      const full = join(dir, file);
      if (!isWithin(dir, full)) return json(res, 400, { error: "非法的扩展路径" });
      const st = await stat(full).catch(() => null);
      if (!st?.isFile()) return json(res, 404, { error: "扩展文件不存在" });
      const content = typeof body.content === "string" ? body.content : "";
      if (Buffer.byteLength(content, "utf8") > 512 * 1024) {
        return json(res, 400, { error: "内容超过 512KB 上限" });
      }
      const conflict = await checkBaseMtime(full, body);
      if (conflict) return json(res, 409, { error: conflict, conflict: true });
      const saved = await writeTextAtomic(full, content);
      return json(res, 200, { ok: true, path: full, mtime: saved.mtime });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/rpc/ui-response" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const host = body.key ? rpcHosts.get(body.key) : [...rpcHosts.values()][0];
      if (!host) return json(res, 404, { error: "no host" });
      host.child.stdin.write(JSON.stringify({ type: "extension_ui_response", ...body.response }) + "\n");
      if (host.pendingUi && host.pendingUi.id === body.response?.id) {
        if (host.pendingUiTimer) { clearTimeout(host.pendingUiTimer); host.pendingUiTimer = null; }
        host.pendingUi = null;
        broadcastSessionList();
      }
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 502, { error: String(e) });
    }
  }

  return origHandler(req, res);
});

// ===== 右侧面板终端（PTY over WebSocket） =====
const defaultShell = process.platform === "win32"
  ? "powershell.exe"
  : existsSync("/bin/zsh")
    ? "/bin/zsh"
    : "/bin/bash";
const SHELL_BIN = process.env.SHELL || defaultShell;
const SHELL_ARGS = process.platform === "win32" ? [] : ["-l"];
const TERMINAL_BUFFER_LIMIT = 200_000;
const terminals = new Map();
let terminalSeq = 0;

// node-pty 的 npm 包在部分环境会丢失 spawn-helper 的可执行位，启动时兜底修复
if (process.platform !== "win32") {
  try {
    const require = createRequire(import.meta.url);
    const nodePtyDir = dirname(require.resolve("node-pty/package.json"));
    const helper = join(
      nodePtyDir,
      "prebuilds",
      `${process.platform}-${process.arch}`,
      "spawn-helper",
    );
    chmodSync(helper, 0o755);
  } catch {}
}

function clampTermDim(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function sendTerminal(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {}
  }
}

function broadcastTerminal(rec, payload) {
  const text = JSON.stringify(payload);
  for (const ws of rec.clients) {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(text);
      } catch {}
    }
  }
}

function disposeTerminal(rec) {
  if (rec.disposed) return;
  rec.disposed = true;
  terminals.delete(rec.id);
  const proc = rec.pty;
  rec.pty = null;
  if (proc) {
    try {
      proc.kill();
    } catch {}
  }
  for (const ws of rec.clients) {
    try {
      ws.close(1000, "terminal closed");
    } catch {}
  }
  rec.clients.clear();
}

function spawnTerminalPty(rec, cols, rows) {
  const proc = pty.spawn(SHELL_BIN, SHELL_ARGS, {
    name: "xterm-256color",
    cols,
    rows,
    cwd: rec.cwd,
    env: {
      ...process.env,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      PI_STATION_TERMINAL: "1",
    },
  });
  rec.pty = proc;
  rec.exited = false;
  proc.onData((data) => {
    if (rec.disposed || rec.pty !== proc) return;
    rec.buffer += data;
    if (rec.buffer.length > TERMINAL_BUFFER_LIMIT) {
      rec.buffer = rec.buffer.slice(rec.buffer.length - TERMINAL_BUFFER_LIMIT);
    }
    broadcastTerminal(rec, { type: "data", data });
  });
  proc.onExit(({ exitCode, signal }) => {
    if (rec.disposed || rec.pty !== proc) return;
    rec.pty = null;
    rec.exited = true;
    broadcastTerminal(rec, { type: "exit", exitCode, signal });
  });
}

function createTerminal(cwd, cols, rows) {
  const id = `t${++terminalSeq}-${Date.now().toString(36)}`;
  const rec = {
    id,
    cwd,
    cols,
    rows,
    pty: null,
    buffer: "",
    clients: new Set(),
    exited: false,
    disposed: false,
  };
  terminals.set(id, rec);
  spawnTerminalPty(rec, cols, rows);
  return rec;
}

async function handleTerminalSocket(ws, params) {
  let cwd;
  try {
    cwd = await normalizeCwd(params.get("cwd") || homedir());
    const st = await stat(cwd);
    if (!st.isDirectory()) throw new Error("not a directory");
  } catch {
    sendTerminal(ws, { type: "error", message: "工作目录不存在" });
    try {
      ws.close(1008, "invalid cwd");
    } catch {}
    return;
  }
  if (ws.readyState !== WebSocket.OPEN) return;

  const cols = clampTermDim(params.get("cols"), 80, 20, 500);
  const rows = clampTermDim(params.get("rows"), 24, 5, 200);

  let rec = null;
  const wantId = params.get("id");
  if (wantId) {
    const existing = terminals.get(wantId);
    if (existing && !existing.exited && !existing.disposed) rec = existing;
  }
  if (!rec) {
    try {
      rec = createTerminal(cwd, cols, rows);
    } catch (e) {
      sendTerminal(ws, { type: "error", message: `终端启动失败：${e?.message ?? e}` });
      try {
        ws.close(1011, "spawn failed");
      } catch {}
      return;
    }
  }
  rec.clients.add(ws);
  sendTerminal(ws, {
    type: "ready",
    id: rec.id,
    cwd: rec.cwd,
    shell: SHELL_BIN,
    cols: rec.cols,
    rows: rec.rows,
  });
  if (rec.buffer) sendTerminal(ws, { type: "data", data: rec.buffer });

  ws.on("message", (raw) => {
    if (rec.disposed) return;
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "input") {
      if (rec.pty) {
        try {
          rec.pty.write(String(msg.data ?? ""));
        } catch {}
      }
      return;
    }
    if (msg.type === "resize") {
      const nextCols = clampTermDim(msg.cols, rec.cols, 20, 500);
      const nextRows = clampTermDim(msg.rows, rec.rows, 5, 200);
      rec.cols = nextCols;
      rec.rows = nextRows;
      if (rec.pty) {
        try {
          rec.pty.resize(nextCols, nextRows);
        } catch {}
      }
      return;
    }
    if (msg.type === "restart") {
      const old = rec.pty;
      rec.pty = null;
      if (old) {
        try {
          old.kill();
        } catch {}
      }
      rec.buffer = "";
      rec.exited = false;
      rec.cols = clampTermDim(msg.cols, rec.cols, 20, 500);
      rec.rows = clampTermDim(msg.rows, rec.rows, 5, 200);
      broadcastTerminal(rec, { type: "reset" });
      try {
        spawnTerminalPty(rec, rec.cols, rec.rows);
      } catch (e) {
        broadcastTerminal(rec, { type: "error", message: `终端启动失败：${e?.message ?? e}` });
        return;
      }
      broadcastTerminal(rec, {
        type: "ready",
        id: rec.id,
        cwd: rec.cwd,
        shell: SHELL_BIN,
        cols: rec.cols,
        rows: rec.rows,
      });
      return;
    }
    if (msg.type === "kill") {
      disposeTerminal(rec);
    }
  });

  const detach = () => {
    rec.clients.delete(ws);
    if (rec.clients.size === 0) disposeTerminal(rec);
  };
  ws.on("close", detach);
  ws.on("error", detach);
}

const terminalWss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  } catch {
    socket.destroy();
    return;
  }
  if (url.pathname !== "/api/terminal") {
    socket.destroy();
    return;
  }
  terminalWss.handleUpgrade(req, socket, head, (ws) => {
    void handleTerminalSocket(ws, url.searchParams);
  });
});
