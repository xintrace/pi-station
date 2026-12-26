#!/usr/bin/env node
import { createServer } from "node:http";
import { readFile, readdir, stat, writeFile, mkdir, unlink, open, rm, utimes } from "node:fs/promises";
import { existsSync, readFileSync, watch } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, extname, dirname, basename, isAbsolute, sep, relative } from "node:path";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL, fileURLToPath } from "node:url";
import { attachTerminal, listTerminals } from "./server/terminal.mjs";
import { isWithin, normalizeCwd, realpathSafe, writeTextAtomic, writeTextAtomicUnlocked, withFileLock } from "./server/paths.mjs";
import { createSkillInstaller } from "./server/skills-install.mjs";
import { testMcpServerConfig } from "./server/mcp-test.mjs";
import { parseKeybindingsInterrupt } from "./server/keybindings.mjs";
import { runGit } from "./server/git.mjs";
import { getVersions } from "./server/versions.mjs";
import { markPiUnavailable, piUnavailableMessage, probePiStatus } from "./server/pi-status.mjs";
import { listProjectFiles, rankProjectFiles } from "./server/project-files.mjs";
import { createProviderService } from "./server/providers.mjs";
import { createModelsConfigService } from "./server/models-config.mjs";
import { createSseChannel, createDeltaCoalescer, diffSessionList } from "./server/sse-stream.mjs";
import { createRadiusRemote } from "./server/radius-remote.mjs";
import { createWatchShare } from "./server/watch-share.mjs";
import {
  json,
  jsonWithEtag,
  gzipAsync,
  looksBinaryBuffer,
  parseRequestUrl,
  readBufferBody,
  readJsonBody,
  requestOriginAllowed,
  sanitizeUploadName,
} from "./server/http.mjs";
import { slimEntry, userMessagePreview } from "./server/session-shapes.mjs";
import { createSessionParser } from "./server/session-reader.mjs";
import {
  openBrowser,
  parseCli,
  readPackageVersion,
  removePidRecord,
  resolveAgentDir,
  runCliCommand,
  writePidRecordSync,
} from "./server/cli.mjs";
import {
  buildSessionTranscript,
  expandSessionReferencesText,
  extractSessionRefIds,
} from "./server/session-references.mjs";

const SIDECHAT_READONLY_EXT = fileURLToPath(new URL("./server/sidechat-readonly-ext.mjs", import.meta.url));
const PIWEB_BRANCH_EXT = fileURLToPath(new URL("./server/piweb-branch-ext.mjs", import.meta.url));

// 命令行入口：help/version/status/stop/open/update 在处理请求前直接退出
const cli = parseCli(process.argv.slice(2));
if (cli.error) {
  console.error(`[piweb] ${cli.error}`);
  console.error("Run 'piweb --help' for usage.");
  process.exit(1);
}
const STATION_VERSION = readPackageVersion();
const cliExit = await runCliCommand(cli, { version: STATION_VERSION });
if (cliExit !== null) process.exit(cliExit);

const PORT = cli.port ?? Number(process.env.PIWEB_PORT ?? process.env.PI_STATION_PORT ?? 30142);
const HOST = cli.host ?? process.env.PIWEB_HOST ?? process.env.PI_STATION_HOST ?? "127.0.0.1";
const SESSIONS_ROOT =
  cli.sessions ??
  process.env.PIWEB_SESSIONS ??
  process.env.PI_STATION_SESSIONS ??
  join(homedir(), ".pi", "agent", "sessions");
const AGENT_DIR = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
const UPLOADS_DIR = join(AGENT_DIR, "pi-station-uploads");
// 侧边聊天目录：以当前会话 fork 出的临时分支放在会话根目录之外，不进入会话列表
const SIDE_CHATS_DIR = join(AGENT_DIR, "pi-station-side-chats");
const SIDE_CHAT_BOUNDARY =
  "Side conversation boundary. Everything before this boundary is inherited history from the parent thread. It is reference context only. It is not your current task. This is a temporary side chat: answer the user's new question here without continuing the parent thread's task.";
// 生成速度计时缓存：按会话文件 + 消息 timestamp 记录首字延迟与解码耗时
const TIMINGS_FILE = join(AGENT_DIR, "pi-station-timings.json");
const TIMINGS_MAX = 20000;
let messageTimings = new Map();
try {
  if (existsSync(TIMINGS_FILE)) {
    const data = JSON.parse(readFileSync(TIMINGS_FILE, "utf8"));
    for (const [k, v] of Object.entries(data?.timings ?? {})) {
      if (v && Number.isFinite(v.ttftMs) && Number.isFinite(v.decodeMs)) {
        messageTimings.set(k, { ttftMs: v.ttftMs, decodeMs: v.decodeMs, at: v.at ?? 0 });
      }
    }
  }
} catch {
  // 损坏的计时缓存忽略，后续重新累积
}
let timingsSaveTimer = null;
function flushTimings() {
  timingsSaveTimer = null;
  if (messageTimings.size > TIMINGS_MAX) {
    const list = [...messageTimings.entries()].sort((a, b) => (a[1].at ?? 0) - (b[1].at ?? 0));
    messageTimings = new Map(list.slice(list.length - TIMINGS_MAX));
  }
  const payload = { version: 1, timings: Object.fromEntries(messageTimings) };
  writeFile(TIMINGS_FILE, JSON.stringify(payload), "utf8").catch(() => {});
}
function timingKey(sessionFile, timestamp) {
  return `${sessionFile}|${timestamp}`;
}
function recordMessageTiming(sessionFile, timestamp, ttftMs, decodeMs) {
  messageTimings.set(timingKey(sessionFile, timestamp), {
    ttftMs: Math.max(0, Math.round(ttftMs)),
    decodeMs: Math.max(0, Math.round(decodeMs)),
    at: Date.now(),
  });
  if (!timingsSaveTimer) {
    timingsSaveTimer = setTimeout(flushTimings, 1500);
    timingsSaveTimer.unref?.();
  }
}
function lookupMessageTiming(sessionFile, timestamp) {
  const t = messageTimings.get(timingKey(sessionFile, timestamp));
  return t ? { ttftMs: t.ttftMs, decodeMs: t.decodeMs } : null;
}
const UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
// RPC 命令可能携带多张 base64 图片（体积约为原图 4/3），上限与文件上传保持一致
const RPC_BODY_MAX_BYTES = 50 * 1024 * 1024;
const UPLOAD_TEXT_MAX_BYTES = 100 * 1024;
const DIST = resolve(import.meta.dirname, "dist");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png", ".ico": "image/x-icon" };




// 内存缓存：文件 mtime/size -> 解析结果；流式追加走增量续扫，按字节容量裁剪
const sessionParser = createSessionParser();

function dropCache(key) {
  sessionParser.drop(key);
}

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


async function parseSessionFile(file) {
  return sessionParser.parseSessionFile(file);
}

/**
 * 仅修改会话元数据（如标题）时恢复文件 mtime，避免会话因此被当成最新活跃会话而跳到列表最前。
 * 会话排序按文件 mtime，重命名/重新生成标题不应改变排序位置。
 */
async function restoreSessionMtime(file, prevStat) {
  if (!prevStat) return;
  try {
    await utimes(file, prevStat.atime, prevStat.mtime);
  } catch {}
}

// ===== 会话标题重新生成 =====

const TITLE_SYSTEM_PROMPT =
  "Generate a concise title for a coding-agent chat session. Return only the title, with no quotes or punctuation wrapper. Use the same language as the conversation.";

/** 清理模型返回的标题：取首行、去前缀/引号、限制长度，与 pi 的 session-naming 保持一致 */
function cleanGeneratedTitle(value) {
  const title = String(value ?? "")
    .split("\n", 1)[0]
    .replace(/^\s*(title|session title|标题|会话标题)\s*[:：]\s*/i, "")
    .replace(/^\s*["'`“”‘’《》【】]+|[\s"'`“”‘’《》【】]+$/g, "")
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60)
    .trim();
  return title || null;
}

/** 从会话条目提取用于生成标题的对话摘要：首条用户消息 + 最近若干条消息 */
function collectTitleTranscript(entries) {
  const parts = [];
  for (const e of entries) {
    if (e.type !== "message" || !e.message) continue;
    const role = e.message.role;
    if (role === "user") {
      const text = userMessagePreview(e.message);
      if (text) parts.push({ role: "user", text: text.slice(0, 1500) });
    } else if (role === "assistant") {
      const text = (Array.isArray(e.message.content) ? e.message.content : [])
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("")
        .trim();
      if (text) parts.push({ role: "assistant", text: text.slice(0, 600) });
    }
  }
  if (parts.length === 0) return "";
  const firstUser = parts.find((p) => p.role === "user");
  const picked = [];
  if (firstUser) picked.push(firstUser);
  for (const p of parts.slice(-6)) {
    if (p === firstUser) continue;
    if (picked.some((x) => x.role === p.role && x.text === p.text)) continue;
    picked.push(p);
  }
  let transcript = "";
  for (const p of picked) {
    const line = `${p.role}: ${p.text}\n`;
    if (transcript.length + line.length > 5000) {
      transcript += line.slice(0, Math.max(0, 5000 - transcript.length));
      break;
    }
    transcript += line;
  }
  return transcript.trim();
}

/** 读取 pi session-naming 配置（config.json + 环境变量覆盖），用于标题生成的模型与预算 */
async function readSessionNamingConfig() {
  let fileCfg = {};
  try {
    fileCfg = JSON.parse(await readFile(join(AGENT_DIR, "session-naming", "config.json"), "utf8"));
  } catch {}
  let envCfg = {};
  try {
    if (process.env.PI_WEB_SESSION_NAMING) envCfg = JSON.parse(process.env.PI_WEB_SESSION_NAMING);
  } catch {}
  const cfg = { ...(isPlainObject(fileCfg) ? fileCfg : {}), ...(isPlainObject(envCfg) ? envCfg : {}) };
  return {
    model: typeof cfg.model === "string" && /^[^/\s]+\/\S+$/.test(cfg.model) ? cfg.model : null,
    maxTokens: Number.isInteger(cfg.maxTokens) && cfg.maxTokens > 0 ? Math.min(cfg.maxTokens, 256) : 24,
    timeoutMs: Number.isInteger(cfg.timeoutMs) && cfg.timeoutMs > 0 ? Math.min(cfg.timeoutMs, 60_000) : 10_000,
  };
}

/** 选择生成标题使用的模型：session-naming 配置 -> 会话当前模型 -> pi 默认模型 -> 第一个可用模型 */
async function pickTitleModel(sessionModel, namingConfig) {
  const models = (await modelsConfigService.getAvailableModels()).filter(
    (m) => m && typeof m.provider === "string" && typeof m.id === "string" && !isModelDisabled(m.provider, m.id),
  );
  if (models.length === 0) return null;
  const findModel = (key) => {
    if (typeof key !== "string" || !key) return null;
    const slash = key.indexOf("/");
    if (slash <= 0) return null;
    const provider = key.slice(0, slash);
    const id = key.slice(slash + 1);
    return models.find((m) => m.provider === provider && m.id === id) ?? null;
  };
  const configured = findModel(namingConfig?.model);
  if (configured) return configured;
  const current = findModel(sessionModel);
  if (current) return current;
  try {
    const settings = JSON.parse(await readFile(join(AGENT_DIR, "settings.json"), "utf8"));
    const fallback = findModel(`${settings?.defaultProvider}/${settings?.defaultModel}`);
    if (fallback) return fallback;
  } catch {}
  return models[0];
}

// 归档状态存 piweb 自己的 JSON 文件（沿用 pi-station-* 文件名以兼容已有数据），不改 pi 的 session 文件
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

// 被 piweb 关闭的模型：存自己的 JSON（沿用 pi-station-* 文件名以兼容已有数据），不改 pi 的 models.json（内置模型也无法在其中关闭）
const DISABLED_MODELS_FILE = join(AGENT_DIR, "pi-station-disabled-models.json");
// pi CLI 可执行文件：默认从 PATH 查找，可通过 PIWEB_PI_BIN 覆盖
const PI_BIN = process.env.PIWEB_PI_BIN ?? process.env.PI_STATION_PI_BIN ?? "pi";

// 供应商配置（models.json）与首次引导状态
const providerService = createProviderService({
  agentDir: AGENT_DIR,
  piBin: PI_BIN,
});
const modelsConfigService = createModelsConfigService({
  agentDir: AGENT_DIR,
  piBin: PI_BIN,
});
const skillInstaller = createSkillInstaller({ agentDir: AGENT_DIR });
process.on("exit", () => skillInstaller.cleanupAllSync());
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
  const windowByModel = new Map();
  const getWindow = (modelKey) => {
    if (!windowByModel.has(modelKey)) windowByModel.set(modelKey, modelContextWindow(modelKey));
    return windowByModel.get(modelKey);
  };
  const perDir = await Promise.all(dirs.filter((d) => d.isDirectory()).map(async (d) => {
    const dir = join(SESSIONS_ROOT, d.name);
    const files = await readdir(dir).catch(() => []);
    const items = [];
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const full = join(dir, f);
      try {
        const s = await parseSessionFile(full);
        items.push({
          id: s.id, file: s.file, cwd: s.cwd, name: s.name, title: s.title,
          model: s.model, thinkingLevel: s.thinkingLevel,
          messageCount: s.messageCount, mtime: s.mtime,
          running: liveSessions.has(s.file),
          needsInput: Boolean(hostByFile.get(s.file)?.pendingUi),
          archived: archivedIds.has(s.id),
          contextTokens: s.contextTokens,
          contextWindow: await getWindow(s.model),
          usageTotals: s.usageTotals,
          editedFiles: s.editedFiles,
        });
      } catch {}
    }
    return items;
  }));
  const out = perDir.flat();
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

// 按会话 id（或会话文件路径）直接定位单个会话，避免详情请求先构建整份会话列表
async function findSessionDetailSource(id) {
  if (!id) return null;
  // 允许直接传会话文件路径：校验必须位于 sessions 目录内
  if (id.endsWith(".jsonl")) {
    const root = await realpathSafe(SESSIONS_ROOT).catch(() => SESSIONS_ROOT);
    const target = await realpathSafe(id).catch(() => null);
    if (target && isWithin(root, target)) {
      const parsed = await parseSessionFile(target).catch(() => null);
      if (parsed) return parsed;
    }
  }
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
  // 会话文件名通常带会话 id，先验证文件名命中的候选，未命中再逐个解析比对
  const matched = files.filter((file) => basename(file).includes(id));
  let ordered = files;
  if (matched.length > 0 && matched.length < files.length) {
    const matchedSet = new Set(matched);
    ordered = [...matched, ...files.filter((file) => !matchedSet.has(file))];
  }
  for (const file of ordered) {
    const parsed = await parseSessionFile(file).catch(() => null);
    if (!parsed) continue;
    if (parsed.id === id || parsed.file === id) return parsed;
  }
  return null;
}



// SSE 订阅：文件变化时推送 session_list 更新
const sseClients = new Set();
const sessionListChannel = createSseChannel({ clients: sseClients });
// 每个 SSE 连接各自维护已发送的会话摘要指纹，只给该连接推送它未收到的 upsert/removed
const clientListFingerprints = new WeakMap();
let lastSessionListSnapshot = null;
let listTimer = null;
function pushSessionListToClients(list) {
  lastSessionListSnapshot = list;
  for (const res of [...sseClients]) {
    let prevMap = clientListFingerprints.get(res);
    if (!prevMap) {
      prevMap = new Map();
      clientListFingerprints.set(res, prevMap);
      sessionListChannel.send(res, `event: sessions\ndata: ${JSON.stringify(list)}\n\n`);
      for (const item of list) prevMap.set(item.id, JSON.stringify(item));
      continue;
    }
    const delta = diffSessionList(prevMap, list);
    if (delta.upsert.length > 0 || delta.removed.length > 0) {
      sessionListChannel.send(res, `event: sessions_delta\ndata: ${JSON.stringify(delta)}\n\n`);
    }
  }
}
function broadcastSessionList() {
  if (listTimer) return;
  listTimer = setTimeout(async () => {
    listTimer = null;
    const list = await listSessions();
    pushSessionListToClients(list);
  }, 400);
}
try {
  watch(SESSIONS_ROOT, { recursive: true }, () => broadcastSessionList());
} catch {}


const server = createServer(async (req, res) => {
  const parsed = parseRequestUrl(req);
  if (!parsed) return json(res, 400, { error: "invalid url" });
  const { url, path } = parsed;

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

  // 删除会话：删除会话文件并清理归档记录（归档与未归档会话均可删除，前端已二次确认）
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
        if (!file) {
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
          dropCache(file);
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

  // 重新生成会话标题：读取会话内容调用模型生成短标题，并写回 pi 的 session name
  if (path === "/api/sessions/generate-title" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const file = String(body.file ?? "");
      if (!file) return json(res, 400, { error: "file required" });
      const root = await realpathSafe(SESSIONS_ROOT);
      const target = await realpathSafe(file);
      if (!isWithin(root, target) || !target.endsWith(".jsonl")) return json(res, 403, { error: "forbidden" });
      if (!existsSync(target)) return json(res, 404, { error: "session not found" });
      const detail = await parseSessionFile(target);
      let transcript = collectTitleTranscript(detail.entries ?? []);
      if (!transcript) transcript = collectTitleTranscript(detail.allEntries ?? []);
      if (!transcript) return json(res, 400, { error: "会话内容为空，无法生成标题" });
      const namingConfig = await readSessionNamingConfig();
      const picked = await pickTitleModel(detail.model, namingConfig);
      if (!picked) return json(res, 400, { error: "没有可用的模型，请先在设置中启用模型" });
      const raw = await modelsConfigService.completeText({
        provider: picked.provider,
        modelId: picked.id,
        systemPrompt: TITLE_SYSTEM_PROMPT,
        prompt: `Create a concise title (2-6 words, same language as the conversation) for this conversation:\n\n${transcript}`,
        maxTokens: namingConfig.maxTokens,
        timeoutMs: namingConfig.timeoutMs,
      });
      const name = cleanGeneratedTitle(raw);
      if (!name) return json(res, 502, { error: "模型返回了空标题" });
      const prevStat = await stat(target).catch(() => null);
      let saved = false;
      const cwd = typeof detail.cwd === "string" ? detail.cwd : "";
      if (cwd) {
        try {
          const rec = await rpcSend(cwd, target, { id: `title-${Date.now()}`, type: "set_session_name", name });
          if (rec?.success !== false) saved = true;
        } catch {
          // pi 不可用时退回直接写会话文件
        }
      }
      if (!saved) {
        const SessionManager = await loadSessionManager();
        const sm = SessionManager.open(target);
        sm.appendSessionInfo(name);
      }
      await restoreSessionMtime(target, prevStat);
      broadcastSessionList();
      return json(res, 200, { ok: true, name });
    } catch (e) {
      const status = Number.isInteger(e?.statusCode) && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 500;
      return json(res, status, { error: String(e?.message ?? e) });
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
  // 展开正文中的 `#` 会话引用 [title](#session:id)：注入只读对话摘要（跳过代码块，限制总长度）
  if (path === "/api/sessions/expand-references" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const text = String(body.text ?? "");
      if (text.length > 300000) return json(res, 413, { error: "text too large" });
      const ids = extractSessionRefIds(text, 8);
      if (ids.length === 0) return json(res, 200, { prompt: text });
      const all = await listSessions();
      const byId = new Map(all.map((s) => [s.id, s]));
      const resolved = new Map();
      let totalBudget = 60000;
      for (const id of ids) {
        const summary = byId.get(id);
        if (!summary || totalBudget <= 400) continue;
        try {
          const cap = Math.min(30000, totalBudget);
          const info = buildSessionTranscript(await parseSessionFile(summary.file), cap);
          totalBudget -= Math.min(totalBudget, cap);
          resolved.set(id, { title: summary.title || summary.name || id, ...info });
        } catch {
          // 读取失败的会话保留原始引用文本
        }
      }
      const prompt = expandSessionReferencesText(text, (id) => resolved.get(id) ?? null);
      return json(res, 200, { prompt });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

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
        const etag = `"${createHash("sha1").update(data).digest("base64url").slice(0, 16)}"`;
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { etag, "cache-control": "private, max-age=31536000, immutable" });
          res.end();
          return;
        }
        res.writeHead(200, {
          "content-type": img.mimeType || "image/png",
          "content-length": data.length,
          "cache-control": "private, max-age=31536000, immutable",
          etag,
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
    const s = await findSessionDetailSource(id);
    if (!s) return json(res, 404, { error: "session not found" });
    const host = [...new Set(rpcHosts.values())].find((h) => h.sessionFile === s.file);
    const item = {
      id: s.id,
      file: s.file,
      cwd: s.cwd,
      name: s.name,
      title: s.title,
      model: s.model,
      thinkingLevel: s.thinkingLevel,
      messageCount: s.messageCount,
      mtime: s.mtime,
      running: liveSessions.has(s.file),
      needsInput: Boolean(host?.pendingUi),
      archived: archivedIds.has(s.id),
      contextTokens: s.contextTokens,
      contextWindow: await modelContextWindow(s.model),
      usageTotals: s.usageTotals,
      editedFiles: s.editedFiles,
    };
    const slimById = new Map(s.allEntries.map((e) => [e.id, slimEntry(e, item.file, lookupMessageTiming)]));
    const branches = s.branches.map((b) => ({
      leafId: b.leafId,
      name: b.name,
      active: b.active,
      entries: b.entryIds.map((id) => slimById.get(id)).filter(Boolean),
    }));
    const payload = {
      ...item,
      thinkingLevel: s.thinkingLevel,
      contextTokens: s.contextTokens,
      entries: s.entries.map((e) => slimEntry(e, item.file, lookupMessageTiming)),
      branches,
      labels: s.labels,
    };
    return jsonWithEtag(res, 200, payload);
  }

  if (path === "/api/events" && req.method === "GET") {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    sessionListChannel.register(res, req);
    sessionListChannel.send(res, ": connected\n\n");
    // 新连接先给一次完整快照（若已有缓存），后续推送该连接的增量
    if (lastSessionListSnapshot) {
      const prevMap = new Map();
      for (const item of lastSessionListSnapshot) prevMap.set(item.id, JSON.stringify(item));
      clientListFingerprints.set(res, prevMap);
      sessionListChannel.send(res, `event: sessions\ndata: ${JSON.stringify(lastSessionListSnapshot)}\n\n`);
    }
    return;
  }

  if (path === "/api/health") {
    return json(res, 200, {
      ok: true,
      sessionsRoot: SESSIONS_ROOT,
      homeDir: homedir(),
      defaultCwd: process.cwd(),
    });
  }

  if (path === "/api/pi-status" && req.method === "GET") {
    try {
      const status = await probePiStatus(PI_BIN, { force: url.searchParams.get("force") === "1" });
      return json(res, 200, status);
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/keybindings" && req.method === "GET") {
    const raw = await readFile(join(AGENT_DIR, "keybindings.json"), "utf8").catch(() => "");
    return json(res, 200, { interrupt: parseKeybindingsInterrupt(raw) });
  }

  if (path === "/api/versions" && req.method === "GET") {
    const payload = await getVersions(import.meta.dirname, AGENT_DIR, {
      force: url.searchParams.get("force") === "1",
    });
    return json(res, 200, payload);
  }

  // 静态文件（dist），并限制在 DIST 目录内；带 hash 的资源长期缓存，文本资源 gzip
  const rel = path === "/" ? "index.html" : path.replace(/^\/+/, "");
  let file = resolve(DIST, rel);
  if (!isWithin(DIST, file) || !existsSync(file)) file = join(DIST, "index.html");
  try {
    const data = await readFile(file);
    const ext = extname(file);
    const isIndex = basename(file) === "index.html";
    const headers = {
      "content-type": MIME[ext] ?? "application/octet-stream",
      "cache-control": isIndex
        ? "no-cache"
        : rel.startsWith("assets/")
          ? "public, max-age=31536000, immutable"
          : "public, max-age=3600",
    };
    const compressible = [".html", ".js", ".css", ".svg", ".json"].includes(ext);
    const accept = String(req.headers["accept-encoding"] ?? "");
    if (compressible && data.length >= 1024 && /\bgzip\b/.test(accept)) {
      const buf = await gzipAsync(data);
      headers["content-encoding"] = "gzip";
      headers["content-length"] = String(buf.length);
      headers.vary = "Accept-Encoding";
      res.writeHead(200, headers);
      res.end(buf);
      return;
    }
    headers["content-length"] = String(data.length);
    res.writeHead(200, headers);
    res.end(data);
  } catch {
    res.writeHead(404); res.end("not found");
  }
});

server.on("error", (err) => {
  if (err?.code === "EADDRINUSE") {
    console.error(`[piweb] port ${PORT} is already in use; try --port <other>`);
  } else {
    console.error(`[piweb] ${err?.message ?? err}`);
  }
  process.exit(1);
});

// pid 文件供 `piweb status` / `stop` 定位实例；退出时清理
let pidFileCleaned = false;
function cleanupPidFile() {
  if (pidFileCleaned) return;
  pidFileCleaned = true;
  removePidRecord(resolveAgentDir(), PORT);
}
process.on("exit", cleanupPidFile);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    cleanupPidFile();
    process.exit(0);
  });
}

// Radius 远程访问（默认关闭，未登录时不发起任何外部连接）
const remoteManager = createRadiusRemote({
  agentDir: AGENT_DIR,
  getPort: () => {
    const addr = server.address();
    return addr && typeof addr === "object" ? addr.port : undefined;
  },
  openBrowserFn: openBrowser,
});

// 会话级只读围观链接（带 cookie 沙箱与按会话隔离的 SSE）
const watchShare = createWatchShare({
  agentDir: AGENT_DIR,
  buildInfo: async (link) => {
    const s = await findSessionDetailSource(link.sessionFile);
    if (!s) {
      return { missing: true, title: link.label || "会话不存在或已被删除", expiresAt: link.expiresAt, entries: [], running: false, model: null };
    }
    const stripImg = (entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const next = { ...entry };
      if (Array.isArray(next.message?.content)) {
        next.message = { ...next.message, content: next.message.content.filter((b) => b?.type !== "image") };
      } else if (Array.isArray(next.content)) {
        next.content = next.content.filter((b) => b?.type !== "image");
      }
      return next;
    };
    const host = [...new Set(rpcHosts.values())].find((h) => h.sessionFile === s.file);
    return {
      missing: false,
      title: s.title || s.name || "分享的会话",
      model: s.model || null,
      expiresAt: link.expiresAt,
      running: Boolean(liveSessions.has(s.file) || host?.running),
      entries: s.entries.map((e) => stripImg(slimEntry(e, "", lookupMessageTiming))),
    };
  },
  fetchLive: (link) => {
    const host = [...new Set(rpcHosts.values())].find((h) => h.sessionFile === link.sessionFile);
    const live = liveTurns.get(link.sessionFile);
    return {
      running: Boolean(host?.running || liveSessions.has(link.sessionFile)),
      live: live
        ? { running: Boolean(live.running), text: live.text || "", thinking: live.thinking || "", thinkingActive: Boolean(live.thinkingActive) }
        : null,
    };
  },
});

server.listen(PORT, HOST, () => {
  writePidRecordSync(resolveAgentDir(), { port: PORT, host: HOST, version: STATION_VERSION });
  void remoteManager.init().catch((err) => console.warn(`[piweb remote] init failed: ${err?.message || err}`));
  void watchShare.init().catch((err) => console.warn(`[piweb watch] init failed: ${err?.message || err}`));
  const displayHost = HOST === "0.0.0.0" || HOST === "::" ? "127.0.0.1" : HOST;
  const url = `http://${displayHost}:${PORT}`;
  console.log(`[piweb] ${url}  sessions=${SESSIONS_ROOT}`);
  if (cli.open) openBrowser(url);
  // 启动时探测 pi；缺失时在终端提示，不阻塞监听与页面访问
  void probePiStatus(PI_BIN)
    .then((status) => {
      if (!status.available) console.warn(`[piweb] ${status.error}`);
    })
    .catch(() => {});
  // 启动后后台预热 npm 最新版本缓存，打开新会话时立即返回无需等待远端查询
  void getVersions(import.meta.dirname, AGENT_DIR).catch(() => {});
});

// ===== RPC bridge =====
// 一个 sessionFile 对应一个常驻 pi --mode rpc 进程；stdin 写命令，stdout JSONL 事件转 SSE。

const rpcChannel = createSseChannel({});
const rpcHosts = new Map();            // sessionFile/cwd/new-key -> { child, pending, sessionFile, ... }
// 每个 sessionFile 当前流式输出的快照：新窗口/切回会话时恢复实时文本，不必等下一段 delta
const liveTurns = new Map();           // sessionFile -> { running, text, thinking, thinkingActive, startedAt }

/** 运行 pi 子命令（如 pi install），收集输出；超时后强制结束 */
function runPiCommand(args, cwd, timeoutMs = 180000) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(PI_BIN, args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolvePromise({ code: -1, signal: null, stdout: "", stderr: String(e?.message ?? e), errorCode: e?.code ?? null });
      return;
    }
    let stdout = "";
    let stderr = "";
    let finished = false;
    let timer = null;
    const finish = (code, signal, errorCode = null) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolvePromise({ code: typeof code === "number" ? code : -1, signal: signal ?? null, stdout, stderr, errorCode });
    };
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish(-1, "timeout");
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (e) => { stderr += String(e?.message ?? e); finish(-1, null, e?.code ?? null); });
    child.on("close", (code, signal) => finish(code, signal));
  });
}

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
  const prev = liveTurns.get(sessionFile) ?? { running: false, text: "", thinking: "", thinkingActive: false, startedAt: Date.now() };
  liveTurns.set(sessionFile, { ...prev, ...patch });
}

function resetLiveTurn(sessionFile, startedAt = Date.now()) {
  if (!sessionFile) return;
  liveTurns.set(sessionFile, { running: true, text: "", thinking: "", thinkingActive: false, startedAt });
}

function emitRpc(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  rpcChannel.broadcast(frame);
  try {
    watchShare.notifyRpcEvent(payload);
  } catch {
    // 围观推送失败不影响主会话广播
  }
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
      rpcChannel.send(res, `event: ui_event\ndata: ${JSON.stringify(payload)}\n\n`);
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
      rpcChannel.send(res, `event: ui_event\ndata: ${JSON.stringify(payload)}\n\n`);
    }
    // 重放尚未回答的扩展对话框请求（刷新页面或重连后不丢审批/输入弹窗）
    if (host.pendingUi) {
      rpcChannel.send(res, `event: ui_request\ndata: ${JSON.stringify(host.pendingUi)}\n\n`);
    }
  }
}

// 记录 host 当前实际对应的 sessionFile，并登记别名；新会话落盘前后的路径变化都能命中同一个 host
function observeSessionFile(host, rec) {
  // 侧边聊天使用 --no-session 临时会话，不写文件也不进入会话列表；
  // 其余 sideChat 使用独立目录下的临时分支文件，正常登记 sessionFile
  if (host.ephemeral) return;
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
  // `side:...` 是兜底的空白侧边聊天（无父会话历史），使用 --no-session 不落盘；
  // 放在 SIDE_CHATS_DIR 下的 .jsonl 是基于当前会话 fork 的侧边聊天临时分支
  const isSideKey = typeof sessionFile === "string" && sessionFile.startsWith("side:");
  const isSessionFile = typeof sessionFile === "string" && sessionFile.endsWith(".jsonl");
  const isSideChatFile =
    isSessionFile && typeof sessionFile === "string" && sessionFile.includes(`${sep}pi-station-side-chats${sep}`);
  const isSideChat = isSideKey || isSideChatFile;
  const args = ["--mode", "rpc"];
  if (isSessionFile) args.push("--session", sessionFile);
  else if (isSideKey) args.push("--no-session");
  const env = { ...process.env };
  if (isSideChat) {
    args.push("-e", SIDECHAT_READONLY_EXT);
    env.PIWEB_SIDECHAT = "1";
  } else {
    args.push("-e", PIWEB_BRANCH_EXT);
    delete env.PIWEB_SIDECHAT;
    delete env.PI_STATION_SIDECHAT;
  }
  const child = spawn(PI_BIN, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let settleSpawn;
  const spawnReady = new Promise((resolveSpawn) => {
    settleSpawn = resolveSpawn;
  });
  const host = {
    key,
    child,
    spawnReady,
    /** spawn 失败（例如未安装 pi）时的友好错误文案，供接口在启动阶段快速返回 */
    startError: null,
    cwd,
    ephemeral: isSideKey,
    sideChat: isSideChat,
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
    /** 当前 assistant 消息的计时：请求开始与首个输出 token 到达时间 */
    msgTiming: null,
  };
  rpcHosts.set(key, host);

  let buf = "";
  const deltaCoalescer = createDeltaCoalescer({ windowMs: 32, emit: (out) => emitRpc("rpc", out) });
  child.on("spawn", () => settleSpawn(null));
  // spawn 失败后向 stdin 写入可能触发 EPIPE；没有监听者会被当作未处理的 error 事件
  child.stdin.on("error", () => {});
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
        // 侧边聊天是临时分支：扩展的 UI 请求不广播到主界面，避免误报审批/通知
        if (host.sideChat) continue;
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
        host.msgTiming = null;
        resetLiveTurn(host.sessionFile);
        if (!host.sideChat && host.sessionFile && !liveSessions.has(host.sessionFile)) {
          liveSessions.add(host.sessionFile);
          broadcastSessionList();
        }
      } else if (rec.type === "turn_start") {
        host.running = true;
        if (!host.sideChat && host.sessionFile && !liveSessions.has(host.sessionFile)) {
          liveSessions.add(host.sessionFile);
          broadcastSessionList();
        }
      } else if (rec.type === "message_start") {
        const msg = rec.message;
        if (msg?.role === "assistant" && host.sessionFile) {
          host.msgTiming = { startAt: typeof msg.timestamp === "number" ? msg.timestamp : Date.now(), firstAt: null };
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
            thinkingActive: false,
            startedAt: prev?.startedAt || Date.now(),
          });
        }
      } else if (rec.type === "message_update" && host.sessionFile) {
        const ev = rec.assistantMessageEvent;
        if (host.msgTiming && !host.msgTiming.firstAt && typeof ev?.type === "string" && ev.type.endsWith("_delta") && ev.delta !== undefined && ev.delta !== "") {
          host.msgTiming.firstAt = Date.now();
        }
        if (ev?.type === "text_delta" && ev.delta) {
          const prev = liveTurns.get(host.sessionFile) ?? { running: true, text: "", thinking: "", thinkingActive: false, startedAt: Date.now() };
          updateLiveTurn(host.sessionFile, { running: true, text: prev.text + ev.delta, thinkingActive: false });
        } else if (ev?.type === "thinking_delta" && ev.delta) {
          const prev = liveTurns.get(host.sessionFile) ?? { running: true, text: "", thinking: "", thinkingActive: false, startedAt: Date.now() };
          updateLiveTurn(host.sessionFile, { running: true, thinking: prev.thinking + ev.delta, thinkingActive: true });
        } else if (ev?.type === "thinking_end" || ev?.type === "text_start" || ev?.type === "toolcall_start") {
          updateLiveTurn(host.sessionFile, { thinkingActive: false });
        }
      } else if (rec.type === "message_end" && host.sessionFile) {
        updateLiveTurn(host.sessionFile, { thinkingActive: false });
        // 用首 token 到达时间拆出真实解码耗时，供界面计算生成速度（不含 TTFT 与工具执行）
        const msg = rec.message;
        const timing = host.msgTiming;
        host.msgTiming = null;
        if (msg?.role === "assistant" && timing && timing.firstAt && typeof msg.timestamp === "number") {
          const ttftMs = timing.firstAt - timing.startAt;
          const totalMs = typeof msg.durationMs === "number" ? msg.durationMs : Date.now() - timing.startAt;
          const decodeMs = totalMs - ttftMs;
          if (ttftMs >= 0 && decodeMs > 0) {
            recordMessageTiming(host.sessionFile, msg.timestamp, ttftMs, decodeMs);
          }
        }
      } else if (rec.type === "agent_settled" || rec.type === "agent_end") {
        host.msgTiming = null;
        if (host.running) host.running = false;
        if (host.sessionFile && liveSessions.delete(host.sessionFile)) broadcastSessionList();
        if (rec.type === "agent_settled" && host.sessionFile) liveTurns.delete(host.sessionFile);
      }
      if (rec.type !== "response") {
        deltaCoalescer.push({ ...rec, _key: host.key, _sessionFile: host.sideChat ? null : host.sessionFile });
      }
    }
  });
  child.stderr.on("data", (d) => process.stderr.write(`[pi ${cwd}] ${d}`));
  child.on("exit", (code, signal) => {
    deltaCoalescer.flush();
    deltaCoalescer.dispose();
    for (const [k, v] of rpcHosts) if (v === host) rpcHosts.delete(k);
    // 侧边聊天是临时分支：等 pi 进程真正退出后再删会话文件（退出前进程还可能回写 pending 条目）
    if (host.sideChat && host.sessionFile) void rm(host.sessionFile, { force: true }).catch(() => {});
    if (host.pendingUiTimer) { clearTimeout(host.pendingUiTimer); host.pendingUiTimer = null; }
    host.pendingUi = null;
    if (host.sessionFile) {
      liveSessions.delete(host.sessionFile);
      liveTurns.delete(host.sessionFile);
    }
    broadcastSessionList();
    emitRpc("rpc", { type: "host_exit", key: host.key, _key: host.key, _sessionFile: host.sideChat ? null : host.sessionFile, code, signal, reason: host.closeReason ?? null });
  });
  child.on("error", (e) => {
    const friendly = piUnavailableMessage(PI_BIN, e);
    host.startError = friendly;
    markPiUnavailable(PI_BIN, e);
    settleSpawn(e);
    // 立即拒绝仍在等待响应的 RPC 调用，避免调用方一直等到 rpc timeout（30 秒）
    const hostErr = new Error(friendly);
    hostErr.code = "PI_UNAVAILABLE";
    for (const pending of host.pending.values()) {
      try { pending.reject?.(hostErr); } catch {}
    }
    host.pending.clear();
    deltaCoalescer.flush();
    deltaCoalescer.dispose();
    for (const [k, v] of rpcHosts) if (v === host) rpcHosts.delete(k);
    if (host.sideChat && host.sessionFile) void rm(host.sessionFile, { force: true }).catch(() => {});
    if (host.pendingUiTimer) { clearTimeout(host.pendingUiTimer); host.pendingUiTimer = null; }
    host.pendingUi = null;
    if (host.sessionFile) {
      liveSessions.delete(host.sessionFile);
      liveTurns.delete(host.sessionFile);
    }
    broadcastSessionList();
    emitRpc("rpc", {
      type: "host_error",
      key: host.key,
      message: friendly,
      code: "PI_UNAVAILABLE",
      detail: String(e),
    });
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
      payload.type === "compact" ? 240_000 :
      payload.type === "export_html" ? 120_000 : 30_000;
    const timer = setTimeout(() => {
      host.pending.delete(id);
      reject(new Error("rpc timeout"));
    }, timeoutMs);
    host.pending.set(id, {
      resolve: (rec) => { clearTimeout(timer); resolve({ ...rec, id: origId }); },
      reject: (err) => { clearTimeout(timer); reject(err); },
    });
    try {
      host.child.stdin.write(JSON.stringify(payload) + "\n");
    } catch (e) {
      host.pending.delete(id);
      clearTimeout(timer);
      reject(e);
    }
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
  return [...new Set(rpcHosts.values())]
    .filter((h) => !h.ephemeral && !h.sideChat)
    .map((h) => ({
      key: h.key, cwd: h.cwd, running: Boolean(h.running),
    }));
}

async function backupInfo(file) {
  const st = await stat(`${file}.bak`).catch(() => null);
  return { exists: Boolean(st?.isFile()), mtime: st?.isFile() ? st.mtimeMs : null };
}

// 用户打开设置时，如果当前项目有运行中的 pi host，优先用它的 get_available_models 校准候选；
// 超时或失败则退回 models.json / 模型缓存（离线兜底）。
// 校准结果按 host 短时缓存，避免每次打开设置都发起一次 RPC 并等满超时；
// host 正在输出时跳过校准，避免把设置页的等待叠到正在运行的会话后面。
const MODEL_CALIBRATION_TTL_MS = 60_000;
const MODEL_CALIBRATION_FAIL_TTL_MS = 10_000;
const MODEL_CALIBRATION_TIMEOUT_MS = 600;
const modelCalibrationCache = new Map(); // host key -> { at, ok, raw }

function filterEnabledRpcModels(list) {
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
  mapped.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
  return mapped;
}

async function calibratedModelOptions(cwd, fallback) {
  if (!cwd) return { models: fallback, modelsSource: "files" };
  const host = [...new Set(rpcHosts.values())].find(
    (h) => !h.ephemeral && !h.sideChat && h.cwd === cwd && h.child && !h.child.killed,
  );
  if (!host) return { models: fallback, modelsSource: "files" };
  const cacheKey = `${host.key}\u0000${host.child?.pid ?? ""}`;
  const cached = modelCalibrationCache.get(cacheKey);
  if (cached) {
    const ttl = cached.ok ? MODEL_CALIBRATION_TTL_MS : MODEL_CALIBRATION_FAIL_TTL_MS;
    if (Date.now() - cached.at < ttl) {
      if (cached.ok) {
        const models = filterEnabledRpcModels(cached.raw);
        if (models.length > 0) return { models, modelsSource: "rpc" };
      }
      return { models: fallback, modelsSource: "files" };
    }
  }
  // host 正在跑任务时 RPC 往往要排队，直接退回文件/缓存，不让设置页干等
  if (host.running) return { models: fallback, modelsSource: "files" };
  try {
    const rec = await Promise.race([
      rpcSend(cwd, host.sessionFile ?? host.key, {
        id: `models-${Date.now()}`, type: "get_available_models",
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), MODEL_CALIBRATION_TIMEOUT_MS)),
    ]);
    const raw = Array.isArray(rec?.data?.models) ? rec.data.models : [];
    const models = filterEnabledRpcModels(raw);
    if (models.length > 0) {
      modelCalibrationCache.set(cacheKey, { at: Date.now(), ok: true, raw });
      return { models, modelsSource: "rpc" };
    }
    modelCalibrationCache.set(cacheKey, { at: Date.now(), ok: false, raw: [] });
  } catch {
    modelCalibrationCache.set(cacheKey, { at: Date.now(), ok: false, raw: [] });
  }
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
  if (has(settings, "modelThinkingLevels")) {
    if (!isPlainObject(settings.modelThinkingLevels)) return "modelThinkingLevels 必须是对象";
    for (const v of Object.values(settings.modelThinkingLevels)) {
      if (!VALID_THINKING_LEVELS.includes(v)) {
        return `modelThinkingLevels 的值只能是 ${VALID_THINKING_LEVELS.join(" / ")}`;
      }
    }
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
  if (has(settings, "httpProxy") && typeof settings.httpProxy !== "string") {
    return "httpProxy 必须是字符串";
  }
  if (has(settings, "transport") && !["auto", "sse", "websocket", "websocket-cached"].includes(settings.transport)) {
    return "transport 只能是 auto / sse / websocket / websocket-cached";
  }
  if (has(settings, "httpIdleTimeoutMs")) {
    const v = settings.httpIdleTimeoutMs;
    if (!(v === "disabled" || (typeof v === "number" && Number.isFinite(v) && v >= 0))) {
      return "httpIdleTimeoutMs 必须是非负数字或 disabled";
    }
  }
  return null;
}

// 覆盖前保留最近一次 .bak；权限固定 0o600，写文本与临时文件 rename 均由 paths.mjs 保证
async function writeConfigFileUnlocked(file, settings) {
  return writeTextAtomicUnlocked(file, JSON.stringify(settings, null, 2) + "\n");
}

function writeConfigFile(file, settings) {
  return withFileLock(file, () => writeConfigFileUnlocked(file, settings));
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

const EXTENSION_FILE_RE = /\.(ts|js|mjs|cjs)$/;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 展开扩展清单里的简单 glob（如 ./extensions/*.ts），不支持跨目录 ** 与否定模式
async function expandExtensionPatterns(root, patterns) {
  const out = [];
  for (const raw of patterns) {
    const pattern = typeof raw === "string" ? raw.trim() : "";
    if (!pattern || pattern.startsWith("!")) continue;
    const resolved = resolve(root, pattern);
    const st = await stat(resolved).catch(() => null);
    if (st?.isFile()) {
      out.push(resolved);
      continue;
    }
    if (!pattern.includes("*")) continue;
    const dir = dirname(resolved);
    const base = basename(resolved);
    const re = new RegExp(`^${base.split("*").map(escapeRegExp).join(".*")}$`);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (e.isFile() && re.test(e.name) && EXTENSION_FILE_RE.test(e.name)) out.push(join(dir, e.name));
    }
  }
  return out;
}

// 按 Pi 的自动发现规则收集一个 extensions 目录下的扩展入口
async function collectExtensionDir(dir, meta, out) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const full = join(dir, e.name);
    if (e.isFile() && EXTENSION_FILE_RE.test(e.name)) {
      out.push({ ...meta, name: e.name, path: full });
      continue;
    }
    if (!e.isDirectory()) continue;
    let added = false;
    const pkgRaw = await readFile(join(full, "package.json"), "utf8").catch(() => null);
    if (pkgRaw) {
      try {
        const pkg = JSON.parse(pkgRaw);
        const manifest = isPlainObject(pkg?.pi) ? pkg.pi : null;
        if (manifest && Array.isArray(manifest.extensions)) {
          const files = await expandExtensionPatterns(full, manifest.extensions);
          for (const file of files) {
            out.push({ ...meta, name: `${e.name}/${relative(full, file)}`, path: file });
            added = true;
          }
        }
      } catch {}
    }
    if (!added) {
      for (const idx of ["index.ts", "index.js", "index.mjs", "index.cjs"]) {
        const file = join(full, idx);
        const st = await stat(file).catch(() => null);
        if (st?.isFile()) {
          out.push({ ...meta, name: e.name, path: file });
          break;
        }
      }
    }
  }
}

async function collectPackageExtensions(pkg, scope, out) {
  if (!pkg?.installPath || !pkg.exists) return;
  const pkgName = pkg.pkgName || pkg.name || basename(pkg.installPath);
  const pkgRaw = await readFile(join(pkg.installPath, "package.json"), "utf8").catch(() => null);
  let manifest = null;
  if (pkgRaw) {
    try {
      const parsed = JSON.parse(pkgRaw);
      manifest = isPlainObject(parsed?.pi) ? parsed.pi : null;
    } catch {}
  }
  if (manifest && Array.isArray(manifest.extensions)) {
    const files = await expandExtensionPatterns(pkg.installPath, manifest.extensions);
    for (const file of files) {
      out.push({
        name: `${pkgName}/${relative(pkg.installPath, file)}`,
        path: file,
        source: "package",
        scope,
        package: pkgName,
      });
    }
    return;
  }
  await collectExtensionDir(
    join(pkg.installPath, "extensions"),
    { source: "package", scope, package: pkgName },
    out,
  );
}

// pi 扩展的工具只在子代理运行时加载并注册后才知道，静态扫描无法可靠获知。
// 之前硬编码 billion-context 的压缩工具，实际在 foreground child 中并未注册，
// 导致 tools 白名单校验失败；这里不再臆测扩展工具，统一以运行时的工具注册表为准。
function subagentExtensionTools(_item) {
  return [];
}

// 汇总可供子代理 subagentOnlyExtensions 使用的扩展入口：本地扩展 + 已安装包内扩展
async function describeSubagentExtensions(cwd, userPlugins, projectPlugins) {
  const out = [];
  await collectExtensionDir(
    join(AGENT_DIR, "extensions"),
    { source: "local", scope: "user", package: null },
    out,
  );
  if (cwd) {
    await collectExtensionDir(
      join(cwd, ".pi", "extensions"),
      { source: "local", scope: "project", package: null },
      out,
    );
  }
  for (const pkg of userPlugins?.packages ?? []) await collectPackageExtensions(pkg, "user", out);
  for (const pkg of projectPlugins?.packages ?? []) await collectPackageExtensions(pkg, "project", out);
  const seen = new Set();
  return out
    .filter((item) => {
      const key = resolve(item.path);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((item) => ({ ...item, tools: subagentExtensionTools(item) }))
    .sort((a, b) => a.name.localeCompare(b.name));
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

async function handleRemoteApi(req, res, path) {
  if (!remoteManager.isOwnerRequest(req)) {
    return json(res, 403, { error: "远程管理仅对设备所有者开放", code: "REMOTE_OWNER_ONLY" });
  }
  try {
    if (path === "/api/remote/status" && req.method === "GET") {
      return json(res, 200, remoteManager.getSnapshot());
    }
    if (path === "/api/remote/diagnostics" && req.method === "GET") {
      return json(res, 200, remoteManager.getDiagnostics());
    }
    if (path === "/api/remote/events" && req.method === "GET") {
      remoteManager.registerEvents(res, req);
      return;
    }
    if (req.method === "POST") {
      if (path === "/api/remote/login/browser") {
        remoteManager.startBrowserLogin();
        return json(res, 200, remoteManager.getSnapshot());
      }
      if (path === "/api/remote/login/device") {
        remoteManager.startDeviceLogin();
        return json(res, 200, remoteManager.getSnapshot());
      }
      if (path === "/api/remote/login/cancel") {
        return json(res, 200, remoteManager.cancelLogin());
      }
      if (path === "/api/remote/logout") {
        return json(res, 200, await remoteManager.logout());
      }
      if (path === "/api/remote/toggle") {
        const body = await readJsonBody(req, 16 * 1024);
        return json(res, 200, await remoteManager.setRemote(Boolean(body?.on)));
      }
      if (path === "/api/remote/shares") {
        const body = await readJsonBody(req, 16 * 1024);
        if (body?.action === "add") return json(res, 200, await remoteManager.addShare(body));
        if (body?.action === "remove") return json(res, 200, await remoteManager.removeShare(String(body?.uid ?? "")));
        return json(res, 400, { error: "action 必须为 add 或 remove" });
      }
      if (path === "/api/remote/devices/open") {
        const body = await readJsonBody(req, 16 * 1024);
        return json(res, 200, await remoteManager.openDevice(body));
      }
    }
    if (path === "/api/remote/org-members" && req.method === "GET") {
      return json(res, 200, { members: await remoteManager.listOrgMembers() });
    }
    if (path === "/api/remote/devices" && req.method === "GET") {
      return json(res, 200, { devices: await remoteManager.listDevices() });
    }
    return json(res, 404, { error: "not found" });
  } catch (e) {
    const status = e?.statusCode ?? 500;
    const code = typeof e?.code === "string" && !/^[A-Z]{2,}$/.test(e.code) ? e.code : undefined;
    const explicitCode = e?.code === "PI_SHELL_NOT_ENABLED" ? e.code : code;
    return json(res, status, { error: String(e?.message ?? e), ...(explicitCode ? { code: explicitCode } : {}) });
  }
}

async function handleWatchPublicApi(req, res, url, path) {
  try {
    if (path === "/api/watch/redeem" && req.method === "POST") {
      const body = await readJsonBody(req, 16 * 1024);
      const token = typeof body?.token === "string" ? body.token : "";
      if (!token) return json(res, 400, { error: "缺少围观 token" });
      const isHttps = req.headers["x-forwarded-proto"] === "https" || String(req.headers.origin || "").startsWith("https:");
      const out = await watchShare.redeem(token, isHttps);
      if (!out) return json(res, 401, { error: "围观链接无效、已撤销或已过期", code: "WATCH_INVALID" });
      return json(res, 200, { ok: true, info: out.info, ticket: out.ticket }, { headers: { "set-cookie": out.setCookie, "referrer-policy": "no-referrer" } });
    }
    if (path === "/api/watch/info" && req.method === "GET") {
      const info = await watchShare.getInfo(req, url.searchParams.get("ticket"));
      if (!info) return json(res, 401, { error: "围观凭证已失效", code: "WATCH_REAUTH" });
      return json(res, 200, { info });
    }
    if (path === "/api/watch/events" && req.method === "GET") {
      const ok = watchShare.openEvents(req, res, url.searchParams.get("ticket"));
      if (!ok) return json(res, 401, { error: "围观凭证已失效", code: "WATCH_REAUTH" });
      return;
    }
    return json(res, 404, { error: "not found" });
  } catch (e) {
    return json(res, e?.statusCode ?? 500, { error: String(e?.message ?? e) });
  }
}

async function handleWatchAdminApi(req, res, path) {
  if (!remoteManager.isOwnerRequest(req)) {
    return json(res, 403, { error: "仅设备所有者可管理围观链接" });
  }
  try {
    if (path === "/api/watch-share/create" && req.method === "POST") {
      const body = await readJsonBody(req, 16 * 1024);
      const rawFile = typeof body?.sessionFile === "string" ? body.sessionFile : "";
      // findSessionDetailSource 会校验路径必须位于 sessions 目录内，防止指向任意文件
      const s = rawFile ? await findSessionDetailSource(rawFile).catch(() => null) : null;
      if (!s) return json(res, 404, { error: "会话不存在或不在会话目录内" });
      const created = await watchShare.createLink({ sessionFile: s.file, ttlSeconds: body?.ttlSeconds, label: s.title || s.name || "" });
      return json(res, 200, { id: created.id, token: created.token, urlPath: `/watch/${created.token}`, expiresAt: created.expiresAt });
    }
    if (path === "/api/watch-share/list" && req.method === "GET") {
      return json(res, 200, { links: watchShare.listLinks() });
    }
    if (path === "/api/watch-share/revoke" && req.method === "POST") {
      const body = await readJsonBody(req, 16 * 1024);
      await watchShare.revokeLink(String(body?.id || ""));
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: "not found" });
  } catch (e) {
    return json(res, e?.statusCode ?? 500, { error: String(e?.message ?? e) });
  }
}

function isWatchSandboxed(req, url) {
  const relayKind = remoteManager.relayPrincipalKind(req);
  const nonOwnerRelay = relayKind !== null && relayKind !== "owner";
  return watchShare.hasWatchCredential(req, url) || nonOwnerRelay;
}

async function handleRequest(req, res, url, path) {
  if (path === "/api/watch" || path.startsWith("/api/watch/")) {
    return handleWatchPublicApi(req, res, url, path);
  }
  if (path === "/api/watch-share" || path.startsWith("/api/watch-share/")) {
    return handleWatchAdminApi(req, res, path);
  }
  if (path === "/api/terminal/list" && req.method === "GET") {
    return json(res, 200, { terminals: listTerminals(url.searchParams.get("cwd") || undefined) });
  }
  if (path === "/api/remote" || path.startsWith("/api/remote/")) {
    return handleRemoteApi(req, res, path);
  }
  if (path === "/api/rpc/events" && req.method === "GET") {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    rpcChannel.register(res, req);
    rpcChannel.send(res, ": connected\n\n");
    replayUiState(res);
    return;
  }

  if (path === "/api/rpc/command" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, RPC_BODY_MAX_BYTES);
      if (!body.cwd || !body.command) return json(res, 400, { error: "cwd and command required" });
      const isRename = body.command?.type === "set_session_name";
      const prevStat = isRename && typeof body.sessionFile === "string" && body.sessionFile.endsWith(".jsonl")
        ? await stat(body.sessionFile).catch(() => null)
        : null;
      const rec = await rpcSend(body.cwd, body.sessionFile, body.command);
      if (prevStat) await restoreSessionMtime(body.sessionFile, prevStat);
      if (body.command?.type === "get_available_models" && Array.isArray(rec?.data?.models)) {
        const models = rec.data.models.filter(
          (m) => !(m && typeof m.provider === "string" && typeof m.id === "string" && isModelDisabled(m.provider, m.id)),
        );
        return json(res, 200, { ...rec, data: { ...rec.data, models } });
      }
      return json(res, 200, rec);
    } catch (e) {
      if (e?.statusCode === 413) return json(res, 413, { error: "请求体过大" });
      if (e?.code === "PI_UNAVAILABLE") return json(res, 503, { error: e.message, code: "PI_UNAVAILABLE" });
      return json(res, 502, { error: String(e) });
    }
  }

  // 导出会话 HTML：由 pi 的 export_html 生成到临时文件，再以附件形式返回给浏览器直接下载
  if (path === "/api/sessions/export-html" && req.method === "POST") {
    let tmpPath = null;
    try {
      const body = await readJsonBody(req);
      let cwd = "";
      try { cwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "目录不存在" }); }
      const sessionFile = typeof body.sessionFile === "string" ? body.sessionFile : "";
      if (!sessionFile.endsWith(".jsonl") || !existsSync(sessionFile)) {
        return json(res, 404, { error: "session not found" });
      }
      tmpPath = join(tmpdir(), `piweb-export-${randomUUID()}.html`);
      const rec = await rpcSend(cwd, sessionFile, {
        id: `export-${Date.now()}`,
        type: "export_html",
        outputPath: tmpPath,
      });
      if (!rec?.success) throw new Error(rec?.error || "export failed");
      const html = await readFile(tmpPath);
      const rawName = typeof body.name === "string" ? body.name.trim() : "";
      const base = (rawName || basename(sessionFile).replace(/\.jsonl$/i, ""))
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
        .slice(0, 80) || "session";
      const filename = `${base}.html`;
      const asciiName = filename.replace(/[^\x20-\x7e]/g, "_");
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-disposition": `attachment; filename="${asciiName.replace(/"/g, "_")}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
        "cache-control": "no-store",
      });
      res.end(html);
      return;
    } catch (e) {
      return json(res, 502, { error: String(e?.message ?? e) });
    } finally {
      if (tmpPath) await rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  // 新建会话：启动一个不带 --session 的独立 host，占位 key 为 new:<cwd>:<ts>
  if (path === "/api/sessions/new" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      let cwd = "";
      try { cwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "目录不存在" }); }
      if (!existsSync(cwd)) return json(res, 400, { error: "目录不存在" });
      // 不带 --session 的 pi RPC 启动时本身就是一个全新会话，直接复用它的初始 session。
      // 启动 host 后立即返回 key，不等 pi 完成初始化或模型选择（避免新会话界面被「加载模型」阻塞）；
      // 前端拿到 key 后异步 rpcState 回填 pi 真实的默认模型与思考强度。
      const key = `new:${cwd}:${Date.now()}`;
      const host = startHost(cwd, key);
      // 等待子进程真正启动（通常只需几毫秒）；未安装 pi 时立刻返回友好错误，避免前台空等
      const spawnErr = await host.spawnReady;
      if (spawnErr || host.startError) {
        return json(res, 503, { error: host.startError ?? piUnavailableMessage(PI_BIN, spawnErr), code: "PI_UNAVAILABLE" });
      }
      return json(res, 200, { key, cwd, cancelled: false });
    } catch (e) {
      return json(res, 502, { error: String(e) });
    }
  }

  // 侧边聊天：以当前会话为基准 fork 出临时分支（继承当前分支历史），存在独立目录、不进入会话列表；
  // 当前会话尚未落盘或无历史时，退回 --no-session 的空白临时会话。
  if (path === "/api/side-chat/new" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      let cwd = "";
      try { cwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "目录不存在" }); }
      if (!existsSync(cwd)) return json(res, 400, { error: "目录不存在" });
      const sourceFile = typeof body.sessionFile === "string" ? body.sessionFile : "";
      let sideFile = null;
      if (sourceFile.endsWith(".jsonl")) {
        try {
          const root = await realpathSafe(SESSIONS_ROOT).catch(() => SESSIONS_ROOT);
          const target = await realpathSafe(sourceFile);
          if (isWithin(root, target)) {
            const SessionManager = await loadSessionManager();
            // 将 fork 出来的分支写入独立目录，避免出现在会话列表
            const sm = SessionManager.open(target, SIDE_CHATS_DIR);
            const entries = sm.getEntries();
            const hasConversation = entries.some(
              (e) => e.type === "message" && (e.message?.role === "user" || e.message?.role === "assistant"),
            );
            const leafId = sm.getLeafId();
            if (hasConversation && leafId) {
              await mkdir(SIDE_CHATS_DIR, { recursive: true });
              // 清掉之前遗留且超过一天的临时分支文件
              const cutoff = Date.now() - 24 * 60 * 60 * 1000;
              for (const name of await readdir(SIDE_CHATS_DIR).catch(() => [])) {
                if (!name.endsWith(".jsonl")) continue;
                const file = join(SIDE_CHATS_DIR, name);
                const st = await stat(file).catch(() => null);
                if (st && st.mtimeMs < cutoff) await rm(file, { force: true }).catch(() => {});
              }
              const newFile = sm.createBranchedSession(leafId);
              if (newFile && existsSync(newFile)) {
                // 在继承历史末尾插入 boundary：前面的历史只是参考上下文，不是侧聊当前任务
                const side = SessionManager.open(newFile, SIDE_CHATS_DIR);
                side.appendMessage({
                  role: "user",
                  content: [{ type: "text", text: SIDE_CHAT_BOUNDARY }],
                  timestamp: Date.now(),
                });
                sideFile = newFile;
              }
            }
          }
        } catch {
          sideFile = null;
        }
      }
      const key = sideFile ?? `side:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
      const host = startHost(cwd, key);
      const spawnErr = await host.spawnReady;
      if (spawnErr || host.startError) {
        return json(res, 503, { error: host.startError ?? piUnavailableMessage(PI_BIN, spawnErr), code: "PI_UNAVAILABLE" });
      }
      return json(res, 200, { key, cwd, inherited: Boolean(sideFile) });
    } catch (e) {
      return json(res, 502, { error: String(e) });
    }
  }

  // 系统原生目录选择器（macOS osascript）
  if (path === "/api/fs/choose-dir" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
      const rawPrompt = typeof body?.prompt === "string" ? body.prompt.trim().slice(0, 80) : "";
      const promptText = rawPrompt || "选择项目目录";
      const escapedPrompt = promptText.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const script = `POSIX path of (choose folder with prompt "${escapedPrompt}")`;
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

  // ---- 模型管理（pi-web 版：models.json、OAuth/API Key 登录、enabledModels）----
  if (path.startsWith("/api/models-config") || path.startsWith("/api/auth/") || path === "/api/models/enabled" || path === "/api/models/refresh") {
    const errStatus = (e, fallback = 500) => (Number(e?.statusCode) >= 400 ? Number(e.statusCode) : fallback);
    try {
      if (path === "/api/models-config" && req.method === "GET") {
        return json(res, 200, modelsConfigService.getModelsConfig());
      }
      if (path === "/api/models-config" && req.method === "PUT") {
        const body = await readJsonBody(req, 4 * 1024 * 1024);
        return json(res, 200, await modelsConfigService.putModelsConfig(body));
      }
      if (path === "/api/models-config/discover" && req.method === "POST") {
        const body = await readJsonBody(req, 256 * 1024);
        return json(res, 200, await modelsConfigService.discoverModels(body));
      }
      if (path === "/api/models-config/test" && req.method === "POST") {
        const body = await readJsonBody(req, 256 * 1024);
        const result = await modelsConfigService.testModel(body).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
        return json(res, 200, result);
      }
      if (path === "/api/models-config/catalog" && req.method === "GET") {
        return json(res, 200, await modelsConfigService.queryCatalog({
          q: url.searchParams.get("q") ?? "",
          provider: url.searchParams.get("provider") ?? "",
          baseUrl: url.searchParams.get("baseUrl") ?? "",
          limit: url.searchParams.get("limit") ?? "50",
        }));
      }
      if (path === "/api/auth/providers" && req.method === "GET") {
        return json(res, 200, await modelsConfigService.listAuthProviders());
      }
      if (path === "/api/models/enabled" && req.method === "GET") {
        return json(res, 200, await modelsConfigService.getEnabledModels());
      }
      if (path === "/api/models/enabled" && req.method === "PUT") {
        const body = await readJsonBody(req, 256 * 1024);
        try {
          return json(res, 200, await modelsConfigService.putEnabledModels(body));
        } catch (e) {
          const bodyOut = { error: String(e?.message ?? e) };
          if (e?.reason) bodyOut.reason = e.reason;
          return json(res, errStatus(e), bodyOut);
        }
      }
      if (path === "/api/models/refresh" && req.method === "POST") {
        let provider;
        try {
          const body = await readJsonBody(req, 64 * 1024);
          if (typeof body?.provider === "string" && body.provider.trim()) provider = body.provider.trim();
        } catch {
          // 空 body 表示刷新全部 provider
        }
        return json(res, 200, await modelsConfigService.shareModelCatalogRefresh(provider ? { providers: [provider] } : {}));
      }
      const loginMatch = path.match(/^\/api\/auth\/login\/([^/]+)$/);
      if (loginMatch && req.method === "POST") {
        const provider = loginMatch[1];
        const body = await readJsonBody(req, 64 * 1024);
        return json(res, 200, modelsConfigService.resolveLoginCode(provider, body.token, body.code));
      }
      if (loginMatch && req.method === "GET") {
        const provider = loginMatch[1];
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        let closed = false;
        const abort = new AbortController();
        const send = (data) => {
          if (closed || res.writableEnded || res.destroyed) return;
          try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch { closed = true; }
        };
        req.on("close", () => { closed = true; abort.abort(); });
        const keepAlive = setInterval(() => {
          if (closed || res.writableEnded || res.destroyed) { clearInterval(keepAlive); return; }
          try { res.write(": ping\n\n"); } catch { closed = true; clearInterval(keepAlive); }
        }, 15000);
        keepAlive.unref?.();
        try {
          await modelsConfigService.startOAuthLogin(provider, { send }, abort.signal);
        } catch (e) {
          send({ type: "error", message: String(e?.message ?? e) });
        } finally {
          clearInterval(keepAlive);
          if (!closed && !res.writableEnded) res.end();
        }
        return;
      }
      const logoutMatch = path.match(/^\/api\/auth\/logout\/([^/]+)$/);
      if (logoutMatch && req.method === "POST") {
        return json(res, 200, await modelsConfigService.logoutProvider(logoutMatch[1]));
      }
      const apiKeyMatch = path.match(/^\/api\/auth\/api-key\/([^/]+)$/);
      if (apiKeyMatch && req.method === "POST") {
        const body = await readJsonBody(req, 64 * 1024);
        return json(res, 200, await modelsConfigService.saveApiKey(apiKeyMatch[1], body));
      }
      if (apiKeyMatch && req.method === "DELETE") {
        return json(res, 200, await modelsConfigService.deleteApiKey(apiKeyMatch[1]));
      }
      return json(res, 404, { error: "not found" });
    } catch (e) {
      return json(res, errStatus(e, 502), { error: String(e?.message ?? e) });
    }
  }

  // ---- 供应商配置（内置 / 自定义 / 自动拉取模型）与首次引导 ----
  if (path === "/api/providers" && req.method === "GET") {
    try {
      return json(res, 200, await providerService.listProviders());
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/providers/models" && req.method === "GET") {
    const id = String(url.searchParams.get("id") ?? "").trim();
    if (!id) return json(res, 400, { error: "缺少供应商 id" });
    try {
      return json(res, 200, await providerService.getProviderModels(id));
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/providers/fetch-models" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      return json(res, 200, await providerService.fetchModels(body));
    } catch (e) {
      return json(res, Number(e?.statusCode) >= 400 ? Number(e.statusCode) : 502, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/providers" && req.method === "PUT") {
    try {
      const body = await readJsonBody(req);
      return json(res, 200, await providerService.saveProvider(body));
    } catch (e) {
      return json(res, Number(e?.statusCode) >= 400 ? Number(e.statusCode) : 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/providers" && req.method === "DELETE") {
    try {
      const id = String(url.searchParams.get("id") ?? "").trim();
      return json(res, 200, await providerService.deleteProvider(id));
    } catch (e) {
      return json(res, Number(e?.statusCode) >= 400 ? Number(e.statusCode) : 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/onboarding" && req.method === "GET") {
    try {
      return json(res, 200, await providerService.getOnboarding());
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  if (path === "/api/onboarding" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      return json(res, 200, await providerService.saveOnboarding(body));
    } catch (e) {
      return json(res, Number(e?.statusCode) >= 400 ? Number(e.statusCode) : 500, { error: String(e?.message ?? e) });
    }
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
      const outcome = await withFileLock(file, async () => {
        if (Object.prototype.hasOwnProperty.call(body, "baseMtime")) {
          const cur = await stat(file).catch(() => null);
          const base = body.baseMtime;
          if (base === null || base === undefined) {
            if (cur) return { conflict: "配置文件已被外部创建，请先重新加载再保存" };
          } else if (!cur || Math.abs(cur.mtimeMs - Number(base)) > 1) {
            return { conflict: "配置文件已被外部修改，请先重新加载再保存" };
          }
        }
        return { saved: await writeConfigFileUnlocked(file, settings) };
      });
      if (outcome.conflict) return json(res, 409, { error: outcome.conflict, conflict: true });
      const saved = outcome.saved;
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

  if (path === "/api/config/trust" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, 64 * 1024);
      if (!body.cwd || typeof body.cwd !== "string") return json(res, 400, { error: "缺少项目目录 cwd" });
      let cwd = null;
      try { cwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "项目目录不存在" }); }
      const dirStat = await stat(cwd).catch(() => null);
      if (!dirStat?.isDirectory()) return json(res, 400, { error: "项目目录不存在" });

      const trustFile = join(AGENT_DIR, "trust.json");
      let data = {};
      try {
        const raw = await readFile(trustFile, "utf8");
        const parsed = JSON.parse(raw);
        if (!isPlainObject(parsed)) return json(res, 400, { error: "trust.json 格式异常（应为 JSON 对象），请先修复原文件" });
        data = parsed;
      } catch (e) {
        if (e?.code !== "ENOENT") return json(res, 400, { error: `trust.json 解析失败：${e?.message ?? e}` });
      }
      data[cwd] = true;
      await writeTextAtomic(trustFile, JSON.stringify(data, null, 2) + "\n");
      return json(res, 200, { ok: true, cwd, trust: true });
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
      const skippable = (h) => h.ephemeral || h.sideChat || String(h.key).startsWith("new:");
      if (body.all) {
        const allHosts = [...new Set(rpcHosts.values())];
        targets = allHosts.filter((h) => !skippable(h));
        skipped = allHosts.filter(skippable).length;
      } else {
        let cwd = "";
        try { cwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "cwd 不存在" }); }
        const allHosts = [...new Set(rpcHosts.values())].filter((h) => h.cwd === cwd);
        // 只重启已落盘会话的 host；草稿（new:）与侧边聊天（side:）临时 host 不在此列
        targets = allHosts.filter((h) => !skippable(h));
        skipped = allHosts.filter(skippable).length;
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
  // 调用 pi install 立即安装已声明的包（失败时保留 settings.json 声明，pi 下次启动会重试）
  if (path === "/api/manage/package/install" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, 64 * 1024);
      const source = typeof body.source === "string" ? body.source.trim() : "";
      if (!source) return json(res, 400, { error: "缺少包来源 source" });
      if (source.startsWith("-")) return json(res, 400, { error: "包来源格式不正确" });
      if (source.length > 512) return json(res, 400, { error: "包来源过长" });
      const scope = body.scope === "project" ? "project" : "user";
      let cwd = AGENT_DIR;
      if (scope === "project") {
        if (!body.cwd) return json(res, 400, { error: "缺少当前项目目录 cwd" });
        try { cwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "项目目录不存在" }); }
        const dirStat = await stat(cwd).catch(() => null);
        if (!dirStat?.isDirectory()) return json(res, 400, { error: "项目目录不存在" });
      }
      // 形如本地路径的来源先检查是否存在，避免 pi install 只抛出英文 Path does not exist 并留下无效配置
      const looksLocal = /^(?:\.{1,2}[\\/]|\/|~[\\/]|[A-Za-z]:[\\/])/.test(source);
      if (looksLocal) {
        const baseDir = scope === "project" ? join(cwd, ".pi") : AGENT_DIR;
        const expanded = expandHomePath(source);
        const localPath = isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
        const localStat = await stat(localPath).catch(() => null);
        if (!localStat) {
          return json(res, 400, {
            error: `本地路径不存在：${source}。如果这是远程包，请输入 npm:包名（例如 npm:pi-mcp-adapter）或 git:仓库地址`,
          });
        }
      }
      const args = scope === "project" ? ["install", "--local", source] : ["install", source];
      const result = await runPiCommand(args, cwd);
      if (result.code !== 0) {
        if (result.errorCode === "ENOENT" || result.errorCode === "EACCES") {
          markPiUnavailable(PI_BIN, { code: result.errorCode });
          return json(res, 503, {
            error: piUnavailableMessage(PI_BIN, { code: result.errorCode }),
            code: "PI_UNAVAILABLE",
          });
        }
        const detail = (result.stderr || result.stdout || "").trim().slice(-2000) || `退出码 ${result.code}`;
        return json(res, 502, { error: `pi install 失败：${detail}`, code: result.code });
      }
      return json(res, 200, { ok: true, output: (result.stdout + result.stderr).trim().slice(-2000) });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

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
      const subagentExtensions = await describeSubagentExtensions(cwd, userPlugins, projectPlugins);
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
        subagentExtensions,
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
      const outcome = await withFileLock(file, async () => {
        const conflict = await checkBaseMtime(file, body);
        if (conflict) return { conflict };
        return { saved: await writeTextAtomicUnlocked(file, JSON.stringify(parsed, null, 2) + "\n") };
      });
      if (outcome.conflict) return json(res, 409, { error: outcome.conflict, conflict: true });
      return json(res, 200, { ok: true, path: file, mtime: outcome.saved.mtime });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  // 不写入文件、直接试连一次 MCP 服务器（独立子进程复用 pi 的连接运行时，支持 OAuth 凭据复用）
  if (path === "/api/mcp/test" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, 256 * 1024);
      if (!isPlainObject(body.config)) return json(res, 400, { error: "config 必须是服务器配置对象" });
      let cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd : process.cwd();
      try { cwd = await normalizeCwd(cwd); } catch { return json(res, 400, { error: "cwd 目录不存在" }); }
      const timeoutMs = Math.min(30000, Math.max(3000, Number(body.timeoutMs) || 15000));
      const result = await testMcpServerConfig({
        name: String(body.name ?? "test").slice(0, 80),
        config: body.config,
        cwd,
        agentDir: AGENT_DIR,
        piBin: PI_BIN,
        timeoutMs,
      });
      return json(res, 200, result);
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
      const outcome = await withFileLock(file, async () => {
        const conflict = await checkBaseMtime(file, body);
        if (conflict) return { conflict };
        return { saved: await writeTextAtomicUnlocked(file, JSON.stringify(parsed, null, 2) + "\n") };
      });
      if (outcome.conflict) return json(res, 409, { error: outcome.conflict, conflict: true });
      return json(res, 200, { ok: true, scope, path: file, mtime: outcome.saved.mtime });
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
      const text = content.endsWith("\n") ? content : `${content}\n`;
      const outcome = await withFileLock(full, async () => {
        const conflict = await checkBaseMtime(full, body);
        if (conflict) return { conflict };
        return { saved: await writeTextAtomicUnlocked(full, text) };
      });
      if (outcome.conflict) return json(res, 409, { error: outcome.conflict, conflict: true });
      return json(res, 200, { ok: true, scope, path: full, file, mtime: outcome.saved.mtime });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  }

  // 扫描技能来源：GitHub 仓库（克隆到临时目录并缓存）或本地路径
  if (path === "/api/manage/skill/scan" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, 64 * 1024);
      const source = body.source === "local" ? "local" : body.source === "github" ? "github" : "";
      if (!source) return json(res, 400, { error: "不支持的技能来源" });
      const target = typeof body.target === "string" ? body.target.trim() : "";
      if (!target) {
        return json(res, 400, { error: source === "github" ? "请输入 GitHub 仓库地址" : "请输入本地技能目录路径" });
      }
      let cwd = null;
      if (body.cwd) {
        try { cwd = await normalizeCwd(body.cwd); } catch { cwd = null; }
      }
      const result = await skillInstaller.scan({ source, target, cwd });
      return json(res, 200, result);
    } catch (e) {
      return json(res, e?.statusCode ?? 500, { error: String(e?.message ?? e) });
    }
  }

  // 安装所选技能到用户级或项目级技能目录
  if (path === "/api/manage/skill/install" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, 64 * 1024);
      const source = body.source === "local" ? "local" : body.source === "github" ? "github" : "";
      if (!source) return json(res, 400, { error: "不支持的技能来源" });
      const scope = body.scope === "project" ? "project" : "user";
      let cwd = null;
      if (body.cwd) {
        try { cwd = await normalizeCwd(body.cwd); } catch { cwd = null; }
      }
      let projectCwd = null;
      if (scope === "project") {
        if (!body.cwd) return json(res, 400, { error: "缺少当前项目目录 cwd" });
        try { projectCwd = await normalizeCwd(body.cwd); } catch { return json(res, 400, { error: "项目目录不存在" }); }
      }
      const result = await skillInstaller.install({
        source,
        target: typeof body.target === "string" ? body.target.trim() : "",
        token: typeof body.token === "string" ? body.token : null,
        select: Array.isArray(body.select) ? body.select.map((x) => String(x)) : [],
        overwrite: body.overwrite === true,
        scope,
        projectCwd,
        cwd,
      });
      return json(res, 200, result);
    } catch (e) {
      const payload = { error: String(e?.message ?? e) };
      if (Array.isArray(e?.conflicts)) payload.conflicts = e.conflicts;
      return json(res, e?.statusCode ?? 500, payload);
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
      const text = content.endsWith("\n") ? content : `${content}\n`;
      const outcome = await withFileLock(file, async () => {
        const conflict = await checkBaseMtime(file, body);
        if (conflict) return { conflict };
        return { saved: await writeTextAtomicUnlocked(file, text) };
      });
      if (outcome.conflict) return json(res, 409, { error: outcome.conflict, conflict: true });
      return json(res, 200, { ok: true, scope, path: file, name, mtime: outcome.saved.mtime });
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
      const outcome = await withFileLock(full, async () => {
        const conflict = await checkBaseMtime(full, body);
        if (conflict) return { conflict };
        return { saved: await writeTextAtomicUnlocked(full, content) };
      });
      if (outcome.conflict) return json(res, 409, { error: outcome.conflict, conflict: true });
      return json(res, 200, { ok: true, path: full, mtime: outcome.saved.mtime });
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
}

// 统一入口：校验来源与 URL，并兜底所有未捕获异常，避免单个畸形请求打崩进程
server.on("request", async (req, res) => {
  const parsed = parseRequestUrl(req);
  if (!parsed) return json(res, 400, { error: "invalid url" });
  const { url, path } = parsed;
  if (path.startsWith("/api/") && !requestOriginAllowed(req, HOST)) {
    return json(res, 403, { error: "forbidden origin" });
  }
  // 围观 cookie / 非 owner 中继身份沙箱：除 /api/watch/* 外的所有 API 一律拒绝（含 RPC 指令、终端、配置、其它会话）
  if (isWatchSandboxed(req, url) && path.startsWith("/api/") && !path.startsWith("/api/watch/")) {
    return json(res, 403, { error: "只读围观身份无权访问该接口", code: "WATCH_ONLY" });
  }
  try {
    await handleRequest(req, res, url, path);
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: String(e?.message ?? e) });
    else res.end();
  }
});

// 右侧面板终端（PTY over WebSocket）
attachTerminal(server, HOST, {
  isForbidden: (req) => {
    let u = null;
    try { u = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`); } catch (e) { void e; }
    return isWatchSandboxed(req, u);
  },
});
