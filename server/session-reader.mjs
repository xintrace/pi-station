// 会话 JSONL 增量解析缓存：流式追加时只读取并 JSON.parse 新增完整行，避免频繁全量重扫。
import { open, readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  buildSessionBranches,
  collectEditedFiles,
  computeContextTokens,
  computeUsageTotals,
  userMessagePreview,
} from "./session-shapes.mjs";

const HEAD_WINDOW_BYTES = 65536;
const TAIL_WINDOW_BYTES = 8192;
const NEWLINE = 0x0a;

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function createAccumState() {
  return {
    header: null,
    name: null,
    fileModel: null,
    entries: new Map(),
    allEntries: [],
    lastId: null,
    messageCount: 0,
  };
}

function applyLine(state, line) {
  if (!line) return;
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return;
  }
  if (!e || typeof e !== "object") return;
  if (e.type === "session") {
    state.header = e;
    return;
  }
  // 与全量逻辑一致：先登记 id/parentId（含 session_info），再做类型分支
  if (e.id) {
    state.entries.set(e.id, e);
    state.allEntries.push(e);
    state.lastId = e.id;
  }
  if (e.type === "session_info") {
    state.name = e.name ?? state.name;
    return;
  }
  if (e.type === "model_change") {
    state.fileModel = `${e.provider}/${e.modelId}`;
    return;
  }
  if (e.type === "message" && e.message?.role === "user") state.messageCount++;
}

function applyCompleteText(state, text) {
  if (!text) return;
  const lines = text.split("\n");
  for (const line of lines) applyLine(state, line);
}

async function readRange(fh, position, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await fh.read(buf, total, length - total, position + total);
    if (!bytesRead) break;
    total += bytesRead;
  }
  return total === length ? buf : buf.subarray(0, total);
}

function buildValueFromState(state, file, mtimeMs) {
  // 沿 parentId 从 leaf 回溯当前分支；再正序恢复
  const chain = [];
  let cur = state.lastId;
  const seen = new Set();
  while (cur && state.entries.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    const e = state.entries.get(cur);
    chain.push(e);
    cur = e.parentId;
  }
  chain.reverse();

  // 全局最后 model_change 兜底，当前分支最后一个 model_change / thinking_level_change 优先
  let model = state.fileModel;
  let thinkingLevel = null;
  for (const e of chain) {
    if (e.type === "model_change" && e.provider && e.modelId) model = `${e.provider}/${e.modelId}`;
    else if (e.type === "thinking_level_change" && typeof e.thinkingLevel === "string") thinkingLevel = e.thinkingLevel;
  }

  let firstUser = null;
  for (const e of chain) {
    if (!firstUser && e.type === "message" && e.message?.role === "bashExecution" && e.message?.command) {
      firstUser = "$ " + String(e.message.command).slice(0, 38);
    }
    if (e.type === "message" && e.message?.role === "user") {
      const text = userMessagePreview(e.message);
      if (text) {
        firstUser = text.slice(0, 60);
        break;
      }
    }
  }

  const activeNonLabel = [...chain].reverse().find((e) => e.type !== "label");
  const { branches, labels } = buildSessionBranches(state.allEntries, activeNonLabel?.id ?? null);
  const cwd = state.header?.cwd ?? null;
  const name = state.name ?? firstUser ?? "(未命名会话)";

  return {
    id: state.header?.id ?? file,
    file,
    cwd,
    name,
    title: name,
    model,
    thinkingLevel,
    messageCount: state.messageCount,
    mtime: mtimeMs,
    contextTokens: computeContextTokens(chain),
    usageTotals: computeUsageTotals(chain),
    entries: chain,
    allEntries: state.allEntries.slice(),
    branches,
    labels,
    editedFiles: collectEditedFiles(chain, cwd),
  };
}

export function createSessionParser({ maxCacheBytes = 200 * 1024 * 1024, openFile = open } = {}) {
  const cache = new Map();
  let cacheBytes = 0;

  function drop(key) {
    const entry = cache.get(key);
    if (!entry) return;
    cacheBytes -= entry.bytes ?? 0;
    cache.delete(key);
  }

  function store(key, entry) {
    const old = cache.get(key);
    if (old) {
      cacheBytes -= old.bytes ?? 0;
      cache.delete(key);
    }
    cache.set(key, entry);
    cacheBytes += entry.bytes ?? 0;
    while (cacheBytes > maxCacheBytes && cache.size > 1) {
      const oldestKey = cache.keys().next().value;
      drop(oldestKey);
    }
  }

  async function fullScan(file, st, key) {
    const buf = await readFile(file);
    const lastNl = buf.lastIndexOf(NEWLINE);
    const offset = lastNl >= 0 ? lastNl + 1 : 0;
    const state = createAccumState();
    if (offset > 0) applyCompleteText(state, buf.subarray(0, offset).toString("utf8"));
    const headLen = Math.min(offset, HEAD_WINDOW_BYTES);
    const tailStart = Math.max(0, offset - TAIL_WINDOW_BYTES);
    const value = buildValueFromState(state, file, st.mtimeMs);
    store(key, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      ino: st.ino,
      offset,
      headLen,
      headHash: sha256(buf.subarray(0, headLen)),
      tailHash: sha256(buf.subarray(tailStart, offset)),
      state,
      bytes: Math.max(st.size, offset),
      value,
    });
    return value;
  }

  async function canIncrement(prev, fh) {
    if (prev.headLen > 0) {
      const headBuf = await readRange(fh, 0, prev.headLen);
      if (headBuf.length !== prev.headLen || sha256(headBuf) !== prev.headHash) return false;
    }
    const tailStart = Math.max(0, prev.offset - TAIL_WINDOW_BYTES);
    const tailLen = prev.offset - tailStart;
    if (tailLen > 0) {
      const tailBuf = await readRange(fh, tailStart, tailLen);
      if (tailBuf.length !== tailLen || sha256(tailBuf) !== prev.tailHash) return false;
    }
    return true;
  }

  async function parseSessionFile(file) {
    const st = await stat(file);
    const prev = cache.get(file);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) return prev.value;
    if (!st.isFile() || st.size === 0) return fullScan(file, st, file);

    // 增量条件：同一 inode、文件未缩短、且头/尾锚点窗口哈希一致（排除重写/截断后追加）
    if (prev && prev.ino === st.ino && st.size >= prev.offset) {
      let fh = null;
      try {
        fh = await openFile(file, "r");
        if (await canIncrement(prev, fh)) {
          const sliceLen = st.size - prev.offset;
          const slice = sliceLen > 0 ? await readRange(fh, prev.offset, sliceLen) : Buffer.alloc(0);
          const lastNl = slice.lastIndexOf(NEWLINE);
          // 只消费最后一个换行符之前的完整行，未写完的半行留到下次
          const state = prev.state;
          if (lastNl >= 0) applyCompleteText(state, slice.subarray(0, lastNl + 1).toString("utf8"));
          const newOffset = lastNl >= 0 ? prev.offset + lastNl + 1 : prev.offset;
          const headLen = Math.min(newOffset, HEAD_WINDOW_BYTES);
          const tailStart = Math.max(0, newOffset - TAIL_WINDOW_BYTES);
          const tailBuf = await readRange(fh, tailStart, newOffset - tailStart);
          const value = buildValueFromState(state, file, st.mtimeMs);
          store(file, {
            mtimeMs: st.mtimeMs,
            size: st.size,
            ino: st.ino,
            offset: newOffset,
            headLen,
            headHash: prev.headLen === headLen ? prev.headHash : sha256(await readRange(fh, 0, headLen)),
            tailHash: sha256(tailBuf),
            state,
            bytes: Math.max(st.size, newOffset),
            value,
          });
          return value;
        }
      } catch {
        // 增量失败自动回退全量
      } finally {
        if (fh) await fh.close().catch(() => {});
      }
    }

    return fullScan(file, st, file);
  }

  return { parseSessionFile, drop, clear: () => { cache.clear(); cacheBytes = 0; }, cacheSize: () => cache.size };
}
