import type { ToolPart } from "./types";

export interface StreamTurnState {
  text: string;
  thinking: string;
  thinkingActive: boolean;
  running: boolean;
  /** 本轮助手回复开始时间：0 表示未在回复；用于乐观消息排序 */
  startedAt: number;
  tools: ToolPart[];
}

export const EMPTY_STREAM_TURN: StreamTurnState = {
  text: "",
  thinking: "",
  thinkingActive: false,
  running: false,
  startedAt: 0,
  tools: [],
};

export function createStreamTurn(patch: Partial<StreamTurnState> = {}): StreamTurnState {
  return { ...EMPTY_STREAM_TURN, ...patch };
}

/** 追加 text/thinking delta；无 delta 时返回原引用以便 React 跳过更新 */
export function appendStreamDelta(
  state: StreamTurnState,
  kind: "text" | "thinking",
  delta: string,
): StreamTurnState {
  if (!delta) return state;
  if (kind === "text") {
    return { ...state, text: state.text + delta, thinkingActive: false };
  }
  return { ...state, thinking: state.thinking + delta, thinkingActive: true };
}

export type StreamListener = () => void;
export type StreamScheduler = (cb: () => void) => void;

/**
 * 按 key 隔离的流式外部 store 核心（纯 TS，零运行时依赖，可直接单测）。
 * 高频 delta 写入 draft，通过 scheduler（浏览器中为 rAF）合帧后统一通知 committed 订阅者。
 */
export function createStreamTurnStore(schedule?: StreamScheduler) {
  const runLater: StreamScheduler =
    schedule ??
    ((cb) => {
      const raf = globalThis.requestAnimationFrame;
      if (raf) raf(() => cb());
      else setTimeout(cb, 16);
    });

  const drafts = new Map<string, StreamTurnState>();
  const committed = new Map<string, StreamTurnState>();
  const listeners = new Map<string, Set<StreamListener>>();
  const dirty = new Set<string>();
  let scheduled = false;

  function getCommitted(key: string): StreamTurnState {
    return committed.get(key) ?? EMPTY_STREAM_TURN;
  }

  function flushNow(keys?: Iterable<string>) {
    const batch = keys ? [...keys] : [...dirty];
    for (const key of batch) {
      dirty.delete(key);
      const next = drafts.get(key) ?? EMPTY_STREAM_TURN;
      if (getCommitted(key) !== next) {
        committed.set(key, next);
        const set = listeners.get(key);
        if (set) for (const l of [...set]) l();
      }
    }
  }

  function ensureScheduled() {
    if (scheduled) return;
    scheduled = true;
    runLater(() => {
      scheduled = false;
      flushNow();
    });
  }

  function commitImmediate(key: string, next: StreamTurnState) {
    drafts.set(key, next);
    dirty.delete(key);
    flushNow([key]);
  }

  function updateDraft(key: string, fn: (prev: StreamTurnState) => StreamTurnState) {
    const prev = drafts.get(key) ?? EMPTY_STREAM_TURN;
    const next = fn(prev);
    if (next === prev) return;
    drafts.set(key, next);
    dirty.add(key);
    ensureScheduled();
  }

  function subscribe(key: string, listener: StreamListener): () => void {
    let set = listeners.get(key);
    if (!set) {
      set = new Set();
      listeners.set(key, set);
    }
    const target = set;
    target.add(listener);
    return () => {
      target.delete(listener);
      if (target.size === 0) listeners.delete(key);
    };
  }

  return {
    getDraft: (key: string) => drafts.get(key) ?? EMPTY_STREAM_TURN,
    getCommitted,
    subscribe,
    reset(key: string, patch: Partial<StreamTurnState> = {}) {
      commitImmediate(key, createStreamTurn(patch));
    },
    patch(key: string, patch: Partial<StreamTurnState>) {
      updateDraft(key, (prev) => ({ ...prev, ...patch }));
    },
    patchImmediate(key: string, patch: Partial<StreamTurnState>) {
      commitImmediate(key, { ...(drafts.get(key) ?? EMPTY_STREAM_TURN), ...patch });
    },
    appendDelta(key: string, kind: "text" | "thinking", delta: string) {
      updateDraft(key, (prev) => appendStreamDelta(prev, kind, delta));
    },
    upsertTool(key: string, tool: ToolPart) {
      updateDraft(key, (prev) =>
        prev.tools.some((t) => t.id === tool.id) ? prev : { ...prev, tools: [...prev.tools, tool] },
      );
    },
    updateToolBody(key: string, id: string, body: string) {
      updateDraft(key, (prev) => {
        let changed = false;
        const tools = prev.tools.map((t) => {
          if (t.id !== id) return t;
          changed = true;
          return { ...t, body: body || t.body };
        });
        return changed ? { ...prev, tools } : prev;
      });
    },
    removeTools(key: string, keep: (t: ToolPart) => boolean) {
      updateDraft(key, (prev) => {
        if (!prev.tools.some((t) => !keep(t))) return prev;
        return { ...prev, tools: prev.tools.filter(keep) };
      });
    },
    clearTools(key: string) {
      updateDraft(key, (prev) => (prev.tools.length === 0 ? prev : { ...prev, tools: [] }));
    },
    flushAll() {
      flushNow();
    },
  };
}

export type StreamTurnStore = ReturnType<typeof createStreamTurnStore>;
