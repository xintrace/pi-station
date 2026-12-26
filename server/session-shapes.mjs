import { isAbsolute, relative, sep } from "node:path";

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

// 当前分支累计模型用量：所有带 usage 的 assistant 消息求和
function computeUsageTotals(chain) {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
  for (const e of chain) {
    if (e.type !== "message" || e.message?.role !== "assistant" || !e.message.usage) continue;
    const u = e.message.usage;
    totals.input += Number(u.input ?? 0) || 0;
    totals.output += Number(u.output ?? 0) || 0;
    totals.cacheRead += Number(u.cacheRead ?? 0) || 0;
    totals.cacheWrite += Number(u.cacheWrite ?? 0) || 0;
    totals.totalTokens += usageTokens(u);
    totals.cost += Number(u.cost?.total ?? 0) || 0;
  }
  return totals;
}

// 与 pi 的 messages.ts 保持一致：压缩摘要会以带前后缀的 user 消息注入上下文
const COMPACTION_SUMMARY_PREFIX = "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const COMPACTION_SUMMARY_SUFFIX = "\n</summary>";

// 单条会话条目进入上下文时的 tokens 估算（约 4 字符/token，图片按固定字符数计）
function estimateEntryTokens(e) {
  if (!e) return 0;
  if (e.type === "message") {
    const m = e.message;
    if (!m || m.role === "system") return 0;
    return Math.ceil(estimateMessageChars(m) / 4);
  }
  if (e.type === "custom_message") {
    const c = e.content;
    if (typeof c === "string") return Math.ceil(c.length / 4);
    if (Array.isArray(c)) {
      let n = 0;
      for (const b of c) {
        if (b?.type === "text" && b.text) n += b.text.length;
        else if (b?.type === "image") n += 4800;
      }
      return Math.ceil(n / 4);
    }
    return 0;
  }
  if (e.type === "branch_summary") {
    return typeof e.summary === "string" ? Math.ceil((e.summary.length + 120) / 4) : 0;
  }
  return 0;
}

// 压缩后的有效上下文估算：最新 compaction 摘要 + 从 firstKeptEntryId 起保留的条目 + 压缩之后的新条目
function estimateCompactedTokens(chain, compactionIdx) {
  const comp = chain[compactionIdx];
  const summary = typeof comp?.summary === "string" ? comp.summary : "";
  let total = Math.ceil((COMPACTION_SUMMARY_PREFIX.length + summary.length + COMPACTION_SUMMARY_SUFFIX.length) / 4);
  if (comp?.firstKeptEntryId) {
    const keptStart = chain.findIndex((e) => e.id === comp.firstKeptEntryId);
    if (keptStart >= 0 && keptStart < compactionIdx) {
      for (let i = keptStart; i < compactionIdx; i += 1) total += estimateEntryTokens(chain[i]);
    }
  }
  for (let i = compactionIdx + 1; i < chain.length; i += 1) total += estimateEntryTokens(chain[i]);
  return total;
}

// 与服务端 get_session_stats 一致的口径：最后一条有效 assistant 的 usage + 其后消息的估算；
// 压缩/上下文编辑之后还没有新的 assistant usage 时，按当前有效上下文估算（而不是返回空）
function computeContextTokens(chain) {
  let lastUsageIdx = -1;
  let lastUsageTokens = 0;
  let lastInvalidatingIdx = -1;
  let lastCompactionIdx = -1;
  chain.forEach((e, i) => {
    if (e.type === "compaction") {
      lastInvalidatingIdx = i;
      lastCompactionIdx = i;
      return;
    }
    if (e.type === "context_edit") {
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
  if (lastUsageIdx > lastInvalidatingIdx) {
    let trailing = 0;
    for (let i = lastUsageIdx + 1; i < chain.length; i += 1) {
      trailing += estimateEntryTokens(chain[i]);
    }
    return lastUsageTokens + trailing;
  }
  // 没有可用 usage（全新会话或刚 compaction 完）：按当前有效上下文估算
  if (lastCompactionIdx >= 0) return estimateCompactedTokens(chain, lastCompactionIdx);
  let sum = 0;
  for (const e of chain) {
    sum += estimateEntryTokens(e);
  }
  return sum;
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

function slimMessage(msg, file, entryId, timingLookup) {
  if (!msg) return undefined;
  const content = slimContent(msg.content, file, entryId);
  const timing = msg.role === "assistant" && typeof msg.timestamp === "number" && timingLookup
    ? timingLookup(file, msg.timestamp)
    : null;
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
    ...(typeof msg.durationMs === "number" ? { durationMs: msg.durationMs } : {}),
    ...(timing ? { ttftMs: timing.ttftMs, decodeMs: timing.decodeMs } : {}),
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

function slimEntry(e, file, timingLookup) {
  const out = { type: e.type, id: e.id, timestamp: e.timestamp, message: slimMessage(e.message, file, e.id, timingLookup) };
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

export {
  buildSessionBranches,
  collectEditedFiles,
  computeContextTokens,
  computeUsageTotals,
  slimContent,
  slimEntry,
  slimMessage,
  userMessagePreview,
};
