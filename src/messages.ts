import type { Message, RawBlock, RawEntry, RawMessage, ToolStatus } from "./types";

function blockText(msg: RawMessage): string {
  const c = msg.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  const text = c
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
  const imageCount = c.filter((b) => b.type === "image").length;
  const imgLabel = imageCount > 0 ? `[图片×${imageCount}]` : "";
  return [text, imgLabel].filter(Boolean).join("\n");
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim());
  return (line ?? "完成").slice(0, 40);
}

function summarizeArgs(b: RawBlock): string {
  const a = b.arguments ?? {};
  if (typeof a.command === "string") return a.command;
  if (typeof a.path === "string") return a.path;
  if (typeof a.file_path === "string") return a.file_path;
  if (typeof a.pattern === "string") return a.pattern;
  const keys = Object.keys(a);
  if (keys.length === 0) return "";
  return keys.map((k) => `${k}=${String(a[k]).slice(0, 24)}`).join(" ");
}

interface PendingTool {
  msgIndex: number;
  partIndex: number;
}

/** 把 pi 的 session entries 转成界面消息列表；assistant.toolCall 与后续 toolResult 合并为一张工具卡。 */
export function entriesToMessages(entries: RawEntry[]): Message[] {
  const out: Message[] = [];
  const pending = new Map<string, PendingTool>();

  for (const entry of entries) {
    if (entry.type !== "message" || !entry.message) continue;
    const msg = entry.message;
    const role = msg.role;

    if (role === "user") {
      const text = blockText(msg).trim();
      if (text) out.push({ kind: "user", text, ...(entry.id ? { entryId: entry.id } : {}) });
      continue;
    }

    // pi 的 `!` bash 结果以 message.role === "bashExecution" 写入 session
    if (role === "bashExecution") {
      const outText = typeof msg.output === "string" ? msg.output : "";
      const exitCode = typeof msg.exitCode === "number" ? msg.exitCode : 0;
      out.push({
        kind: "assistant",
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
      continue;
    }

    if (role === "assistant") {
      const parts: Extract<Message, { kind: "assistant" }>["parts"] = [];
      const content = Array.isArray(msg.content) ? msg.content : [];

      for (const b of content) {
        if (b.type === "text" && b.text) {
          parts.push({ kind: "text", text: b.text });
        } else if (b.type === "toolCall" && b.name) {
          const partIndex = parts.length;
          parts.push({
            kind: "tool",
            name: b.name,
            arg: summarizeArgs(b),
            status: "run",
            statusText: "运行中",
            open: false,
            body: "",
          });
          if (b.id) pending.set(b.id, { msgIndex: out.length, partIndex });
        }
      }

      if (parts.length > 0) out.push({ kind: "assistant", parts });
      continue;
    }

    if (role === "toolResult") {
      const p = msg.toolCallId ? pending.get(msg.toolCallId) : undefined;
      if (!p) continue;
      const msgOut = out[p.msgIndex];
      if (!msgOut || msgOut.kind !== "assistant") continue;
      const tool = msgOut.parts[p.partIndex];
      if (!tool || tool.kind !== "tool") continue;

      const text = blockText(msg) || "(无输出)";
      const status: ToolStatus = msg.isError ? "err" : "ok";
      tool.status = status;
      tool.statusText = status === "err" ? `✕ ${firstLine(text)}` : `✓ ${firstLine(text)}`;
      tool.body = text;
    }
  }

  return out;
}
