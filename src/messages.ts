import type { Message, RawBlock, RawEntry, RawMessage, ToolPart, ToolStatus } from "./types";

function blockText(msg: RawMessage, includeImageLabel = true): string {
  const c = msg.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  const text = c
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
  const imageCount = c.filter((b) => b.type === "image").length;
  const imgLabel = includeImageLabel && imageCount > 0 ? `[图片×${imageCount}]` : "";
  return [text, imgLabel].filter(Boolean).join("\n");
}

function contentImages(content: string | RawBlock[] | undefined): string[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter((b): b is RawBlock & { src: string } => b.type === "image" && typeof b.src === "string")
    .map((b) => b.src);
}

// pi 会把图片缩放/转换的内部提示追加到用户消息正文（给模型看的坐标换算说明）；
// 界面已渲染图片缩略图，这里去掉这些提示行，避免在气泡里显示英文说明
const IMAGE_HINT_LINE = /^\[Image(?:: original \d+x\d+, displayed at \d+x\d+[^\]]*| converted from [^\]]*)\]$/;

function stripImageHints(text: string): string {
  return text
    .split("\n")
    .filter((line) => !IMAGE_HINT_LINE.test(line.trim()))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim());
  return (line ?? "完成").slice(0, 40);
}

export function summarizeArgs(b: RawBlock): string {
  const a = b.arguments ?? {};
  if (typeof a.command === "string") return a.command;
  if (typeof a.path === "string") return a.path;
  if (typeof a.file_path === "string") return a.file_path;
  if (typeof a.pattern === "string") return a.pattern;
  const keys = Object.keys(a);
  if (keys.length === 0) return "";
  return keys.map((k) => `${k}=${String(a[k]).slice(0, 24)}`).join(" ");
}

/** 从工具调用参数中提取结构化信息，供工具卡渲染 diff / 写入预览 */
export function toolDetails(b: RawBlock): Partial<Pick<ToolPart, "edit" | "write">> {
  const a = b.arguments;
  if (!a) return {};
  if (b.name === "edit" && Array.isArray(a.edits)) {
    const edits: { oldText: string; newText: string }[] = [];
    for (const item of a.edits) {
      if (!item || typeof item !== "object") continue;
      const rec = item as { oldText?: unknown; newText?: unknown };
      edits.push({ oldText: String(rec.oldText ?? ""), newText: String(rec.newText ?? "") });
    }
    if (edits.length > 0) return { edit: { path: String(a.path ?? ""), edits } };
  }
  if (b.name === "write" && typeof a.content === "string") {
    return { write: { path: String(a.path ?? ""), content: a.content } };
  }
  return {};
}

function customText(content: string | RawBlock[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

interface PendingTool {
  msgIndex: number;
  partIndex: number;
}

/** 把 pi 的 session entries 转成界面消息列表；assistant.toolCall 与后续 toolResult 合并为一张工具卡。 */
export function entriesToMessages(entries: RawEntry[]): Message[] {
  const out: Message[] = [];
  const pending = new Map<string, PendingTool>();

  entries.forEach((entry, entryIndex) => {
    const entryKey = entry.id ?? `idx-${entryIndex}`;

    // 非 message 条目：压缩点、分支摘要、扩展注入消息、上下文编辑
    if (entry.type === "compaction") {
      const kb = typeof entry.tokensBefore === "number" ? Math.round(entry.tokensBefore / 1000) : null;
      out.push({
        kind: "divider",
        key: `c:${entryKey}`,
        ...(entry.id ? { entryId: entry.id } : {}),
        label: kb ? `上下文已压缩（${kb}k tokens）` : "上下文已压缩",
        ...(entry.summary ? { detail: entry.summary } : {}),
        tone: "info",
      });
      return;
    }
    if (entry.type === "branch_summary") {
      out.push({
        kind: "divider",
        key: `bs:${entryKey}`,
        ...(entry.id ? { entryId: entry.id } : {}),
        label: "分支摘要",
        ...(entry.summary ? { detail: entry.summary } : {}),
        tone: "info",
      });
      return;
    }
    if (entry.type === "context_edit") {
      out.push({
        kind: "divider",
        key: `ce:${entryKey}`,
        ...(entry.id ? { entryId: entry.id } : {}),
        label: entry.replacement === null || entry.replacement === undefined ? "上下文已编辑（省略一条消息）" : "上下文已编辑（替换一条消息）",
        tone: "warn",
      });
      return;
    }
    if (entry.type === "custom_message") {
      if (entry.display === false) return;
      const text = customText(entry.content).trim();
      if (!text) return;
      out.push({
        kind: "assistant",
        key: `cm:${entryKey}`,
        parts: [{ kind: "text", text }],
      });
      return;
    }
    if (entry.type !== "message" || !entry.message) return;
    const msg = entry.message;
    const role = msg.role;

    if (role === "user") {
      const images = contentImages(msg.content);
      const rawText = blockText(msg, false).trim();
      const bodyText = images.length > 0 ? stripImageHints(rawText) : rawText;
      const imgLabel = images.length > 0 ? `[图片×${images.length}]` : "";
      const text = [bodyText, imgLabel].filter(Boolean).join("\n");
      if (text || images.length > 0) {
        out.push({
          kind: "user",
          text,
          ...(images.length > 0 ? { images } : {}),
          key: `u:${entryKey}`,
          ...(entry.id ? { entryId: entry.id } : {}),
          ...(entry.timestamp ? { timestamp: entry.timestamp } : {}),
        });
      }
      return;
    }

    // pi 的 `!` bash 结果以 message.role === "bashExecution" 写入 session
    if (role === "bashExecution") {
      const outText = typeof msg.output === "string" ? msg.output : "";
      const exitCode = typeof msg.exitCode === "number" ? msg.exitCode : 0;
      out.push({
        kind: "assistant",
        key: `a:${entryKey}`,
        parts: [{
          kind: "tool",
          name: "bash",
          arg: msg.command ?? "",
          status: msg.isError || exitCode !== 0 ? "err" : "ok",
          statusText: exitCode === 0 ? "✓ 完成" : `exit ${exitCode}`,
          open: false,
          body: outText.trim() || "(无输出)",
        }],
      });
      return;
    }

    if (role === "assistant") {
      const parts: Extract<Message, { kind: "assistant" }>["parts"] = [];
      const content = Array.isArray(msg.content) ? msg.content : [];

      for (const b of content) {
        if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          parts.push({ kind: "thinking", text: b.thinking });
        } else if (b.type === "text" && b.text) {
          parts.push({ kind: "text", text: b.text });
        } else if (b.type === "toolCall" && b.name) {
          const partIndex = parts.length;
          parts.push({
            kind: "tool",
            ...(b.id ? { id: b.id } : {}),
            name: b.name,
            arg: summarizeArgs(b),
            status: "run",
            statusText: "运行中",
            open: false,
            body: "",
            ...toolDetails(b),
          });
          if (b.id) pending.set(b.id, { msgIndex: out.length, partIndex });
        }
      }

      const hasError = typeof msg.errorMessage === "string" && msg.errorMessage.length > 0;
      // 出错的 assistant 消息通常 content 为空，仍需保留一条消息，便于界面展示错误原因
      if (parts.length > 0 || hasError || msg.stopReason === "error") {
        out.push({
          kind: "assistant",
          key: `a:${entryKey}`,
          ...(entry.id ? { entryId: entry.id } : {}),
          ...(entry.timestamp ? { timestamp: entry.timestamp } : {}),
          ...(msg.usage ? { usage: msg.usage } : {}),
          ...(typeof msg.durationMs === "number" ? { durationMs: msg.durationMs } : {}),
          ...(typeof msg.ttftMs === "number" ? { ttftMs: msg.ttftMs } : {}),
          ...(typeof msg.decodeMs === "number" ? { decodeMs: msg.decodeMs } : {}),
          ...(msg.model ? { model: msg.model } : {}),
          ...(msg.stopReason ? { stopReason: msg.stopReason } : {}),
          ...(hasError ? { errorMessage: msg.errorMessage } : {}),
          parts,
        });
      }
      return;
    }

    if (role === "toolResult") {
      const p = msg.toolCallId ? pending.get(msg.toolCallId) : undefined;
      if (!p) return;
      const msgOut = out[p.msgIndex];
      if (!msgOut || msgOut.kind !== "assistant") return;
      const tool = msgOut.parts[p.partIndex];
      if (!tool || tool.kind !== "tool") return;

      const images = contentImages(msg.content);
      const text = blockText(msg, false).trim();
      const status: ToolStatus = msg.isError ? "err" : "ok";
      tool.status = status;
      tool.statusText = status === "err" ? `✕ ${firstLine(text || "[图片]")}` : `✓ ${firstLine(text || "[图片]")}`;
      tool.body = text || (images.length > 0 ? "" : "(无输出)");
      if (images.length > 0) tool.images = images;
    }
  });

  return out;
}
