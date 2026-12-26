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

// ===== 排队消息 =====

export type QueueKind = "steer" | "followUp";

export interface QueueEntry {
  id: string;
  text: string;
  kind: QueueKind;
}

let queueIdSeq = 0;

export function nextQueueId(): string {
  queueIdSeq += 1;
  return `q-${Date.now().toString(36)}-${queueIdSeq.toString(36)}`;
}

/** 把服务端 queue_update 的文本数组映射为带稳定 id 的列表；相同 kind+text 按出现次数复用旧 id */
export function reconcileQueue(prev: QueueEntry[], steering: string[], followUp: string[]): QueueEntry[] {
  const pool = prev.map((item) => ({ item, used: false }));
  const pick = (text: string, kind: QueueKind): QueueEntry => {
    const hit = pool.find((entry) => !entry.used && entry.item.kind === kind && entry.item.text === text);
    if (hit) {
      hit.used = true;
      return hit.item;
    }
    return { id: nextQueueId(), text, kind };
  };
  const next = [...steering.map((text) => pick(text, "steer")), ...followUp.map((text) => pick(text, "followUp"))];
  const same = next.length === prev.length && next.every((item, index) => item === prev[index]);
  return same ? prev : next;
}

/** 上移/下移一条排队消息；跨 kind 移动后按原顺序归一为 steer→followUp，保证显示顺序即实际投递顺序 */
export function moveQueueEntry(items: QueueEntry[], id: string, direction: -1 | 1): QueueEntry[] {  const index = items.findIndex((item) => item.id === id);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= items.length) return items;
  const next = items.slice();
  const moved = next[index]!;
  next[index] = next[target]!;
  next[target] = moved;
  // 投递顺序固定为 steer 先于 followUp：移动后按位置重排 kind（steer 数量保持不变）
  let steerLeft = items.filter((item) => item.kind === "steer").length;
  let changed = false;
  const normalized = next.map((item) => {
    const kind: QueueKind = steerLeft > 0 ? "steer" : "followUp";
    if (kind === "steer") steerLeft -= 1;
    if (kind === item.kind) return item;
    changed = true;
    return { ...item, kind };
  });
  return changed ? normalized : next;
}

/** 匹配排队条目与乐观消息：排队文本是发送原文，乐观展示文本可能带 [图片×n] 后缀或引用块 */
export function queueMatchesOutgoing(queueText: string, outgoingText: string): boolean {
  return outgoingText === queueText || outgoingText.startsWith(`${queueText}\n`);
}

/**
 * 找出已被远端队列接管的乐观消息 id：
 * 排队卡片是待投递消息的权威展示（可排序/编辑/删除/立即发送），这类消息不应同时出现在消息流里。
 * 同文本按出现次数一一对应，保留尚未进入队列的乐观消息。
 */
/** 把会话目录中的用户主目录前缀缩成 `~`，便于展示（自定义路径保持原样） */
export function formatSessionsPath(sessionsRoot: string, homeDir: string | null): string {
  if (!sessionsRoot) return "";
  if (!homeDir) return sessionsRoot;
  const home = homeDir.replace(/\/+$/, "");
  if (!home) return sessionsRoot;
  if (sessionsRoot === home) return "~";
  if (sessionsRoot.startsWith(`${home}/`)) return `~${sessionsRoot.slice(home.length)}`;
  return sessionsRoot;
}

export function queuedOutgoingIds(outgoing: { id: string; text: string }[], queue: QueueEntry[]): Set<string> {
  const ids = new Set<string>();
  if (queue.length === 0 || outgoing.length === 0) return ids;
  const remaining = queue.map((q) => ({ text: q.text, used: false }));
  for (const o of outgoing) {
    const hit = remaining.find((q) => !q.used && queueMatchesOutgoing(q.text, o.text));
    if (hit) {
      hit.used = true;
      ids.add(o.id);
    }
  }
  return ids;
}
