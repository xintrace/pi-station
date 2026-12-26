import { useSyncExternalStore } from "react";
import { fetchRemoteStatus } from "../api";
import type { RemoteSnapshot } from "../types";

interface RemoteStoreState {
  data: RemoteSnapshot | null;
  /** 非所有者通过分享链接访问时，服务端会拒绝 /api/remote/*，此时隐藏远程账户菜单 */
  restricted: boolean;
  loaded: boolean;
}

let state: RemoteStoreState = { data: null, restricted: false, loaded: false };
const listeners = new Set<() => void>();
let refCount = 0;
let eventSource: EventSource | null = null;

function setState(next: RemoteStoreState) {
  if (next.data === state.data && next.restricted === state.restricted && next.loaded === state.loaded) return;
  state = next;
  for (const listener of listeners) listener();
}

/** 变更接口返回最新快照后立即写入本地 store，无需等待下一次 SSE 推送 */
function publishRemoteSnapshot(data: RemoteSnapshot) {
  setState({ data, restricted: false, loaded: true });
}

/** 执行返回 RemoteSnapshot 的变更请求，并把结果直接发布到共享 store */
export async function runRemoteAction(promise: Promise<RemoteSnapshot>): Promise<RemoteSnapshot> {
  const snap = await promise;
  publishRemoteSnapshot(snap);
  return snap;
}

async function refreshStatus() {
  try {
    const data = await fetchRemoteStatus();
    publishRemoteSnapshot(data);
    return true;
  } catch (err) {
    const status = (err as { status?: number })?.status;
    const code = (err as { code?: string })?.code;
    if (status === 403 && code === "REMOTE_OWNER_ONLY") {
      setState({ data: null, restricted: true, loaded: true });
      return false;
    }
    setState({ ...state, loaded: true });
    return true;
  }
}

function startStream() {
  refCount += 1;
  if (refCount > 1) return;
  void refreshStatus().then((ok) => {
    if (!ok || refCount === 0 || eventSource) return;
    const es = new EventSource("/api/remote/events");
    es.addEventListener("remote", (ev) => {
      try {
        const snap = JSON.parse((ev as MessageEvent).data) as RemoteSnapshot;
        publishRemoteSnapshot(snap);
      } catch {
        // 忽略畸形推送，下一次快照会覆盖
      }
    });
    es.onerror = () => {
      // EventSource 自动重连，服务端会在重连后主动推送最新快照
    };
    eventSource = es;
  });
}

function stopStream() {
  refCount = Math.max(0, refCount - 1);
  if (refCount === 0 && eventSource) {
    eventSource.close();
    eventSource = null;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  startStream();
  return () => {
    listeners.delete(listener);
    stopStream();
  };
}

function getSnapshot(): RemoteStoreState {
  return state;
}

export function useRemoteSnapshot(): RemoteStoreState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
