import { useEffect, useRef, useState } from "react";
import type { SessionDetail, SessionSummary } from "./types";

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return (await res.json()) as T;
}

export function useSessions() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;

    fetchJson<SessionSummary[]>("/api/sessions")
      .then((list) => {
        if (alive) setSessions(list);
      })
      .catch((e: unknown) => {
        if (alive) setError(String(e));
      });

    const es = new EventSource("/api/events");
    es.addEventListener("sessions", (ev) => {
      try {
        const list = JSON.parse((ev as MessageEvent).data) as SessionSummary[];
        if (alive) setSessions(list);
      } catch {
        // 忽略畸形事件，下一次快照会覆盖
      }
    });
    es.onerror = () => {
      // EventSource 会自动重连，这里不打断界面
    };

    return () => {
      alive = false;
      es.close();
    };
  }, []);

  return { sessions, error };
}

export function useSessionDetail(id: string | null, reloadTick = 0) {
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setDetail(null);
    if (!id) return;
    let alive = true;
    setLoading(true);
    fetchJson<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`)
      .then((d) => {
        if (alive) setDetail(d);
      })
      .catch(() => {
        if (alive) setDetail(null);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [id, reloadTick]);

  return { detail, loading };
}

export interface RpcRecord {
  type: string;
  [key: string]: unknown;
}

export function useRpcEvents(onRecord: (rec: RpcRecord, event: string) => void) {
  const handlerRef = useRef(onRecord);
  handlerRef.current = onRecord;

  useEffect(() => {
    const es = new EventSource("/api/rpc/events");
    es.addEventListener("rpc", (ev) => {
      try {
        handlerRef.current(JSON.parse((ev as MessageEvent).data) as RpcRecord, "rpc");
      } catch {}
    });
    es.addEventListener("ui_request", (ev) => {
      try {
        handlerRef.current(JSON.parse((ev as MessageEvent).data) as RpcRecord, "ui_request");
      } catch {}
    });
    es.onerror = () => {};
    return () => es.close();
  }, []);
}

export async function rpcCommand(
  cwd: string,
  sessionFile: string,
  command: Record<string, unknown>,
): Promise<RpcRecord> {
  const res = await fetch("/api/rpc/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd, sessionFile, command }),
  });
  if (!res.ok) throw new Error(`rpc ${res.status}`);
  return (await res.json()) as RpcRecord;
}

export async function rpcUiResponse(key: string, response: Record<string, unknown>) {
  await fetch("/api/rpc/ui-response", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key, response }),
  });
}
