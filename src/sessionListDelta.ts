// 客户端会话列表增量合并：与 server/sse-stream.mjs 的 diffSessionList 对应。
export interface SessionDelta<T> {
  upsert?: T[];
  removed?: string[];
}

/** 按 id 合并 upsert、剔除 removed，并按 mtime 降序保持侧栏顺序；无变化时返回原数组引用 */
export function applySessionDelta<T extends { id: string; mtime?: number }>(
  prev: T[],
  delta: SessionDelta<T>,
): T[] {
  const upsert = delta.upsert ?? [];
  const removed = delta.removed ?? [];
  if (upsert.length === 0 && removed.length === 0) return prev;

  const removedSet = new Set(removed);
  const map = new Map<string, T>();
  for (const item of prev) {
    if (!removedSet.has(item.id)) map.set(item.id, item);
  }
  for (const item of upsert) {
    if (item && item.id !== undefined) map.set(item.id, item);
  }
  return [...map.values()].sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
}
