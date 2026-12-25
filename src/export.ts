import { entriesToMessages } from "./messages";
import type { SessionDetail } from "./types";

/** 触发浏览器下载 Blob 文件 */
export function downloadBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 触发浏览器下载文本文件 */
export function downloadTextFile(filename: string, content: string, mime: string) {
  downloadBlob(filename, new Blob([content], { type: `${mime};charset=utf-8` }));
}

export function safeExportName(name: string, fallback = "session"): string {
  const cleaned = name
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .slice(0, 80);
  return cleaned || fallback;
}

function fence(text: string, lang = ""): string {
  // 内容中已有的反引号围栏要比最长的连续反引号更长，避免截断代码块
  let ticks = "```";
  while (text.includes(ticks)) ticks += "`";
  return `${ticks}${lang}\n${text}\n${ticks}`;
}

/** 把会话详情转换为可读的 Markdown 文本（不含图片二进制，仅保留文字与工具记录） */
export function sessionMarkdown(detail: SessionDetail): string {
  const messages = entriesToMessages(detail.entries ?? []);
  const lines: string[] = [];
  lines.push(`# ${detail.name || detail.title || "会话"}`, "");
  const meta: string[] = [];
  if (detail.cwd) meta.push(`- 目录：\`${detail.cwd}\``);
  if (detail.model) meta.push(`- 模型：\`${detail.model}\``);
  if (detail.messageCount) meta.push(`- 消息数：${detail.messageCount}`);
  if (meta.length > 0) lines.push(...meta, "");

  for (const m of messages) {
    if (m.kind === "user") {
      lines.push("## 用户", "");
      if (m.text) lines.push(m.text, "");
    } else if (m.kind === "assistant") {
      lines.push("## 助手", "");
      for (const part of m.parts) {
        if (part.kind === "text") {
          if (part.text.trim()) lines.push(part.text.trim(), "");
        } else if (part.kind === "thinking") {
          if (part.text.trim()) {
            lines.push("<details>", "<summary>思考过程</summary>", "", part.text.trim(), "", "</details>", "");
          }
        } else if (part.kind === "tool") {
          const argLine = part.arg ? ` \`${part.arg.replace(/`/g, "'")}\`` : "";
          lines.push(`**工具 · ${part.name}**${argLine}`, "");
          if (part.body?.trim()) {
            lines.push(fence(part.body.trim()), "");
          }
        }
      }
    } else if (m.kind === "divider") {
      lines.push("---", "", `*${m.label}*`, "");
      if (m.detail) lines.push(fence(m.detail.trim()), "");
    }
  }
  return lines.join("\n").trimEnd() + "\n";
}

/** 导出为结构化 JSON（保留 entries 与元数据） */
export function sessionJson(detail: SessionDetail): string {
  return JSON.stringify(
    {
      id: detail.id,
      name: detail.name,
      title: detail.title,
      cwd: detail.cwd,
      model: detail.model,
      thinkingLevel: detail.thinkingLevel,
      messageCount: detail.messageCount,
      exportedAt: new Date().toISOString(),
      entries: detail.entries ?? [],
    },
    null,
    2,
  );
}
