import type { Message } from "./types";

/** 一轮对话（以 user 消息为界）里的过程项统计：思考过程与工具调用 */
export interface RoundProcessSummary {
  /** 轮次稳定 key（以该轮 user 消息的 key 为准） */
  key: string;
  thinking: number;
  tools: number;
  bash: number;
  /** 该轮是否已有持久化的助手文本回复 */
  hasText: boolean;
}

export interface RoundProcessInfo {
  /** 每条消息所属轮次的 key（divider 或首个 user 之前为 null） */
  roundKeyOf: (string | null)[];
  /** 轮次摘要（按出现顺序） */
  rounds: RoundProcessSummary[];
  /** roundKey -> 摘要 */
  byKey: Map<string, RoundProcessSummary>;
}

/** 按轮次汇总思考过程与工具调用，供轮次级折叠组使用 */
export function buildRoundProcess(messages: Message[]): RoundProcessInfo {
  const roundKeyOf: (string | null)[] = [];
  const rounds: RoundProcessSummary[] = [];
  const byKey = new Map<string, RoundProcessSummary>();
  let currentKey: string | null = null;
  let current: RoundProcessSummary | null = null;

  const openRound = (key: string): RoundProcessSummary => {
    currentKey = key;
    const next: RoundProcessSummary = { key, thinking: 0, tools: 0, bash: 0, hasText: false };
    current = next;
    rounds.push(next);
    byKey.set(key, next);
    return next;
  };

  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m.kind === "user") {
      openRound(`r:${m.key ?? m.entryId ?? i}`);
      roundKeyOf.push(currentKey);
      continue;
    }
    if (m.kind === "divider") {
      roundKeyOf.push(null);
      continue;
    }
    // 没有 user 消息的轮次（窗口截断等）：以首条 assistant 消息作为轮次起点
    const summary = current ?? openRound(`r:a:${m.key ?? m.entryId ?? i}`);
    roundKeyOf.push(currentKey);
    for (const part of m.parts) {
      if (part.kind === "thinking") {
        if (part.text.trim()) summary.thinking += 1;
      } else if (part.kind === "tool") {
        summary.tools += 1;
        if (part.name === "bash" || part.name === "powershell") summary.bash += 1;
      } else if (part.kind === "text") {
        if (part.text.trim()) summary.hasText = true;
      }
    }
  }
  return { roundKeyOf, rounds, byKey };
}

/** 轮次过程组是否折叠：手动覆盖优先；否则开启自动折叠或已有回复文本时折叠 */
export function isRoundProcessCollapsed(
  summary: RoundProcessSummary | undefined,
  autoCollapse: boolean,
  override: boolean | undefined,
): boolean {
  if (override !== undefined) return override;
  if (autoCollapse) return true;
  return Boolean(summary?.hasText);
}

const ROUND_FOLD_PREFIX = "pi-station:round-fold:";
const MAX_ROUND_FOLD_ENTRIES = 200;

function roundFoldStorageKey(sessionId: string): string {
  return `${ROUND_FOLD_PREFIX}${sessionId}`;
}

/** 读取某会话里用户手动覆盖的轮次过程组折叠状态（仅保存在当前浏览器） */
export function loadRoundFold(sessionId: string | null | undefined): Record<string, boolean> {
  if (!sessionId) return {};
  try {
    const raw = JSON.parse(localStorage.getItem(roundFoldStorageKey(sessionId)) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "boolean") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

/** 保存某会话里用户手动覆盖的轮次过程组折叠状态，超出上限时保留最近的条目 */
export function saveRoundFold(sessionId: string | null | undefined, fold: Record<string, boolean>): void {
  if (!sessionId) return;
  try {
    const entries = Object.entries(fold);
    if (entries.length === 0) {
      localStorage.removeItem(roundFoldStorageKey(sessionId));
      return;
    }
    const trimmed = Object.fromEntries(entries.slice(-MAX_ROUND_FOLD_ENTRIES));
    localStorage.setItem(roundFoldStorageKey(sessionId), JSON.stringify(trimmed));
  } catch {
    // 本地存储不可用时忽略
  }
}
