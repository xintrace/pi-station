// `#` 引用会话：把正文中的 [title](#session:<id>) 展开为只读历史摘要标签，排除代码块内匹配。

const LINK_RE = /\[([^\]\r\n]*)\]\(#session:([0-9A-Za-z_-]{1,80})\)/g;
const FILE_REF_RE = /<file name="([^"]*)">[\s\S]*?<\/file>/g;

export function escapeXmlAttr(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 仅对非代码片段应用 transform：跳过 ``` / ~~~ 围栏代码块与行内 `code`。
 */
export function mapOutsideCode(text, transform) {
  const lines = String(text ?? "").split("\n");
  const out = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.trimStart();
    const marker = /^(`{3,}|~{3,})/.exec(trimmed);
    if (marker) {
      const fence = marker[1];
      if (!inFence) {
        inFence = true;
        fenceChar = fence[0];
        fenceLen = fence.length;
      } else if (fence[0] === fenceChar && fence.length >= fenceLen && trimmed.slice(fence.length).trim() === "") {
        inFence = false;
      }
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    // 行内代码切分（保留分隔符原样），只在偶数下标的普通文本段替换
    const parts = line.split(/(`+[^`]*`+)/g);
    for (let i = 0; i < parts.length; i += 2) {
      parts[i] = transform(parts[i]);
    }
    out.push(parts.join(""));
  }
  return out.join("\n");
}

function replaceOutsideCode(text, replacer) {
  return mapOutsideCode(text, (seg) =>
    seg.replace(LINK_RE, (full, title, id, offset, whole) => {
      // 跳过 \[title\]\(#session:id) 这类转义写法
      if (offset > 0 && whole[offset - 1] === "\\") return full;
      return replacer(title, id, full);
    }),
  );
}

export function extractSessionRefIds(text, maxCount = 8) {
  const ids = [];
  const seen = new Set();
  replaceOutsideCode(text, (_title, id, full) => {
    if (!seen.has(id) && ids.length < maxCount) {
      seen.add(id);
      ids.push(id);
    }
    return full;
  });
  return ids;
}

function extractPlainText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const chunks = [];
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string") chunks.push(block.text);
  }
  return chunks.join("\n");
}

function compactTurnText(raw) {
  return String(raw ?? "")
    .replace(FILE_REF_RE, (_m, name) => `[引用文件 ${name}]`)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

/**
 * 从 parseSessionFile 结果生成紧凑对话文本；超出 budget 时保留最新内容并记录 omitted。
 * 所有 `<`/`>` 转义为 HTML 实体，避免嵌套 session-reference 标签或闭合外部标签。
 */
export function buildSessionTranscript(parsed, budget = 30000) {
  const cap = Math.max(200, Math.floor(budget));
  const turns = [];
  for (const e of parsed?.entries ?? []) {
    if (e?.type !== "message") continue;
    const role = e.message?.role;
    if (role !== "user" && role !== "assistant") continue;
    const body = compactTurnText(extractPlainText(e.message?.content));
    if (!body) continue;
    const label = role === "user" ? "User" : "Assistant";
    turns.push(`${label}: ${body.replace(/</g, "&lt;").replace(/>/g, "&gt;")}`);
  }
  if (turns.length === 0) {
    return { body: "(This session has no text messages yet.)", count: 0, omitted: 0 };
  }
  const selected = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    const extra = selected.length > 0 ? 2 : 0;
    if (used + extra + t.length <= cap) {
      selected.push(t);
      used += extra + t.length;
    } else {
      const remain = cap - used - extra;
      if (remain >= 200 || selected.length === 0) {
        selected.push(t.slice(0, Math.max(200, remain)) + "…");
      }
      break;
    }
  }
  selected.reverse();
  return {
    body: selected.join("\n\n"),
    count: selected.length,
    omitted: Math.max(0, turns.length - selected.length),
  };
}

export function wrapSessionReference({ title, id, body, count, omitted }) {
  const cleanTitle = String(title ?? "").replace(/[\r\n]+/g, " ").trim() || id;
  return `<session-reference title="${escapeXmlAttr(cleanTitle)}" id="${escapeXmlAttr(id)}" count="${Number(count) || 0}" omitted="${Number(omitted) || 0}">\n${body}\n</session-reference>`;
}

/**
 * 把正文中的 [title](#session:id) 替换为 <session-reference> 块；不在列表中的会话保留原始 token。
 */
export function expandSessionReferencesText(text, resolveTranscript) {
  return replaceOutsideCode(text, (title, id, full) => {
    const info = resolveTranscript(id, title);
    if (!info) return full;
    return wrapSessionReference({ title: info.title || title || id, id, ...info });
  });
}
