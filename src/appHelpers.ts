/** App 内的纯工具函数与常量（与组件状态无关，便于单测与复用）。 */

export const DRAFT_PREFIX = "draft:";

export function isDraftId(id: string | null): boolean {
  return Boolean(id && id.startsWith(DRAFT_PREFIX));
}

/** 草稿落盘换 id 时，把按会话存储的附件一起迁移到真实会话 id */
export function migrateAttachmentMap<T>(
  prev: Record<string, T[]>,
  pairs: [string, string][],
): Record<string, T[]> {
  let next: Record<string, T[]> | null = null;
  for (const [fromId, toId] of pairs) {
    if (fromId === toId || !(fromId in prev)) continue;
    next ??= { ...prev };
    const val = next[fromId]!;
    delete next[fromId];
    if (val.length > 0 && !(toId in next)) next[toId] = val;
  }
  return next ?? prev;
}

/** 编辑重发回填输入框时，把开头连续的 ">" 引用块抽出来还原成引用卡片 */
export function splitLeadingQuotes(text: string): { quotes: string[]; rest: string } {
  const lines = text.split("\n");
  const quotes: string[] = [];
  let i = 0;
  // 跳过开头的空行
  while (i < lines.length && !lines[i]!.trim()) i += 1;
  while (i < lines.length && lines[i]!.startsWith(">")) {
    const block: string[] = [];
    while (i < lines.length && lines[i]!.startsWith(">")) {
      block.push(lines[i]!.replace(/^>\s?/, ""));
      i += 1;
    }
    const quote = block.join("\n").trim();
    if (quote) quotes.push(quote);
    // 多个引用块之间允许有空行分隔
    while (i < lines.length && !lines[i]!.trim()) i += 1;
  }
  if (quotes.length === 0) return { quotes: [], rest: text };
  return { quotes, rest: lines.slice(i).join("\n").trim() };
}

export function emptyStateText(
  detailLoading: boolean,
  onDraft: boolean,
  hasFile: boolean,
  tr: (s: string) => string,
): string {
  if (detailLoading) return tr("加载中…");
  if (onDraft) {
    if (hasFile) return tr("分叉已就绪，确认或修改输入框中的内容后发送");
    return tr("开始新的对话");
  }
  return tr("这个会话还没有消息");
}

/** 清洗扩展状态文本：去掉 ANSI 颜色/样式转义序列与控制字符，合并多行 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: 清洗 ANSI 序列与控制字符需匹配控制字符本身
const ANSI_CSI_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 清洗 ANSI 残留与控制字符需匹配控制字符本身
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f]/g;

export function cleanStatusText(raw: string): string {
  return (
    raw
      // 标准 CSI 序列（ESC[...m 等）
      .replace(ANSI_CSI_RE, "")
      // ESC 字节被剥离后残留的 SGR 片段（如 [39m、[2m）
      .replace(/\[\d+(?:;\d+)*m/g, "")
      // 其余控制字符（保留换行稍后合并）
      .replace(CONTROL_CHARS_RE, "")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/** 浏览器桌面通知：未授权或环境不支持时静默跳过 */
export function desktopNotify(title: string, body: string, tag?: string, onOpen?: () => void) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    const n = new Notification(title, { body, tag });
    n.onclick = () => {
      window.focus();
      n.close();
      onOpen?.();
    };
  } catch {
    // 部分环境（如无权限的 iframe）会抛错，忽略
  }
}

/** 首次发送消息时顺手请求通知权限（需用户手势） */
export function ensureNotificationPermission() {
  if (typeof Notification === "undefined" || Notification.permission !== "default") return;
  try {
    void Notification.requestPermission().catch(() => {});
  } catch (e) {
    void e;
  }
}

export function partialResultText(partialResult: unknown): string {
  const content = (partialResult as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (b): b is { type?: string; text?: string } =>
        Boolean(b) && typeof b === "object" && (b as { type?: string }).type === "text",
    )
    .map((b) => b.text ?? "")
    .join("");
}
