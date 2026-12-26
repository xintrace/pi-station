import type { Message } from "./types";

export type OutlineRole = "user" | "assistant";

export interface OutlineItem {
  key: string;
  role: OutlineRole;
  /** 可跳转的 entry id；实时/乐观消息尚未落盘，没有 entryId，不可跳转 */
  entryId: string | null;
  /** 单行截断后的预览 */
  preview: string;
  /** 完整纯文本，用于筛选与 tooltip */
  text: string;
  timestamp?: string;
}

const FILE_REF_RE = /<file name="[^"]*">\n?[\s\S]*?\n?<\/file>\s*/g;

function cleanUserText(text: string): string {
  return text
    .replace(FILE_REF_RE, "")
    .replace(/\[图片×\d+\]/g, "")
    .trim();
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 助手消息的纯文本回复；thinking / 工具调用不算回复 */
function assistantReplyText(m: Extract<Message, { kind: "assistant" }>): string {
  return m.parts
    .filter((p): p is Extract<typeof p, { kind: "text" }> => p.kind === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();
}

/**
 * 把当前显示的消息列表转换成导航线使用的条目：
 * 只收录用户消息和助手有文本回复的消息，忽略工具调用、思考过程与分隔事件。
 */
export function buildOutline(messages: Message[]): OutlineItem[] {
  const items: OutlineItem[] = [];
  const push = (role: OutlineRole, key: string, entryId: string | null, text: string, timestamp?: string) => {
    const flat = singleLine(text);
    items.push({
      key,
      role,
      entryId,
      preview: flat.slice(0, 200),
      text: flat.slice(0, 600),
      ...(timestamp ? { timestamp } : {}),
    });
  };

  messages.forEach((m, index) => {
    const key = m.key ?? `${m.kind}-${index}`;
    const entryId = m.entryId ?? null;
    if (m.kind === "user") {
      push("user", key, entryId, cleanUserText(m.text), m.timestamp);
      return;
    }
    if (m.kind !== "assistant") return;
    const text = assistantReplyText(m);
    if (!text) return;
    push("assistant", key, entryId, text, m.timestamp);
  });

  return items;
}

/**
 * 拆分会话导航数据：菜单列出完整会话中可跳转的条目（含尚未加载进渲染窗口的）；
 * 导航线只使用已渲染进 DOM（有 railTops 定位）的条目。
 */
export function splitOutlineRail(
  items: OutlineItem[],
  railTops: Record<string, number>,
): { navigable: (OutlineItem & { entryId: string })[]; located: (OutlineItem & { entryId: string })[] } {
  const navigable = items.filter((item): item is OutlineItem & { entryId: string } => Boolean(item.entryId));
  const located = navigable.filter((item) => item.entryId in railTops);
  return { navigable, located };
}

/** 按文本片段筛选导航条目（不区分大小写） */
export function filterOutline(items: OutlineItem[], query: string): OutlineItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter((i) => i.preview.toLowerCase().includes(q) || i.text.toLowerCase().includes(q));
}

/** 把时间戳格式化为 HH:MM；无效时间返回空字符串 */
export function formatOutlineTime(timestamp: string | undefined, lang: "zh" | "en" = "zh"): string {
  if (!timestamp) return "";
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString(lang === "en" ? "en-US" : "zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}
