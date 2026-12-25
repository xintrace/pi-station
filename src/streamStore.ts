import { useCallback, useSyncExternalStore } from "react";
import { EMPTY_STREAM_TURN, createStreamTurnStore, type StreamTurnState } from "./streamTurn";

/**
 * 全局流式 store 单例 + React 绑定。
 * App 不直接订阅 text/thinking/tools，仅由 LiveStreamTail 订阅，避免 token 流重渲染整个 App。
 */
export const streamTurnStore = createStreamTurnStore();

export function useStreamTurn(key: string | null): StreamTurnState {
  const subscribeCb = useCallback(
    (onStoreChange: () => void) => (key ? streamTurnStore.subscribe(key, onStoreChange) : () => {}),
    [key],
  );
  const getSnapshot = useCallback(
    () => (key ? streamTurnStore.getCommitted(key) : EMPTY_STREAM_TURN),
    [key],
  );
  return useSyncExternalStore(subscribeCb, getSnapshot, getSnapshot);
}

export type { StreamTurnState };
