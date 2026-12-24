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

export interface FsEntry {
  name: string;
  dir: boolean;
}

export async function fsList(cwd: string, path: string): Promise<FsEntry[]> {
  const q = new URLSearchParams({ cwd, path });
  const r = await fetch(`/api/fs/list?${q}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`fs list ${r.status}`);
  return ((await r.json()) as { entries: FsEntry[] }).entries;
}

export interface FsFile {
  path: string;
  size: number;
  truncated?: boolean;
  binary?: boolean;
  content?: string;
}

export async function fsFile(cwd: string, path: string): Promise<FsFile> {
  const q = new URLSearchParams({ cwd, path });
  const r = await fetch(`/api/fs/file?${q}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`fs file ${r.status}`);
  return (await r.json()) as FsFile;
}

export interface GitStatus {
  branch: string;
  files: Record<string, string>;
}

export async function gitStatus(cwd: string): Promise<GitStatus> {
  const r = await fetch(`/api/git/status?${new URLSearchParams({ cwd })}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`git status ${r.status}`);
  return (await r.json()) as GitStatus;
}

export interface GitBranches {
  isRepo: boolean;
  current: string;
  branches: string[];
}

export async function gitBranches(cwd: string): Promise<GitBranches> {
  const r = await fetch(`/api/git/branches?${new URLSearchParams({ cwd })}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`git branches ${r.status}`);
  return (await r.json()) as GitBranches;
}

export async function gitCheckout(cwd: string, branch: string): Promise<{ current: string; created: boolean }> {
  const r = await fetch("/api/git/checkout", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd, branch }),
  });
  const body = (await r.json().catch(() => ({}))) as { current?: string; created?: boolean; error?: string };
  if (!r.ok) throw new Error(body.error || `git checkout ${r.status}`);
  return { current: body.current ?? branch, created: Boolean(body.created) };
}

export async function gitDiff(cwd: string, path: string): Promise<string> {
  const r = await fetch(`/api/git/diff?${new URLSearchParams({ cwd, path })}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`git diff ${r.status}`);
  return ((await r.json()) as { diff: string }).diff;
}

export interface SessionState {
  sessionId?: string;
  sessionFile?: string;
  sessionName?: string;
  isStreaming?: boolean;
  isCompacting?: boolean;
  model?: { id?: string; name?: string; provider?: string; modelId?: string };
  thinkingLevel?: string;
  pendingMessageCount?: number;
}

export async function rpcState(cwd: string, sessionFile: string): Promise<SessionState> {
  const rec = await rpcCommand(cwd, sessionFile, { id: "state-" + Date.now(), type: "get_state" });
  return (rec.data ?? {}) as SessionState;
}

export async function rpcAbort(cwd: string, sessionFile: string) {
  await rpcCommand(cwd, sessionFile, { id: "abort-" + Date.now(), type: "abort" });
}

export async function rpcRename(cwd: string, sessionFile: string, name: string) {
  return rpcCommand(cwd, sessionFile, { id: "rename-" + Date.now(), type: "set_session_name", name });
}

export async function rpcSetThinking(cwd: string, sessionFile: string, level: string) {
  return rpcCommand(cwd, sessionFile, { id: "think-" + Date.now(), type: "set_thinking_level", level });
}

export async function rpcExport(cwd: string, sessionFile: string): Promise<string> {
  const rec = await rpcCommand(cwd, sessionFile, { id: "export-" + Date.now(), type: "export_html" });
  const data = (rec.data ?? {}) as { path?: string };
  return data.path ?? "";
}

export interface NewSessionResult {
  key: string;
  cwd: string;
  cancelled?: boolean;
  model?: string;
  modelName?: string;
  thinkingLevel?: string;
}

export async function rpcNewSession(cwd: string): Promise<NewSessionResult> {
  const res = await fetch("/api/sessions/new", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  if (!res.ok) throw new Error(`new session ${res.status}`);
  return (await res.json()) as NewSessionResult;
}

export interface RpcLive {
  running: boolean;
  host: boolean;
  key?: string;
  sessionFile?: string;
  model?: string;
  modelName?: string;
  thinkingLevel?: string;
}

export async function rpcLive(sessionFile: string): Promise<RpcLive> {
  const r = await fetch(`/api/rpc/live?${new URLSearchParams({ sessionFile })}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`rpc live ${r.status}`);
  return (await r.json()) as RpcLive;
}

export async function rpcClose(key: string) {
  await fetch("/api/rpc/close", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key }),
  });
}

export interface ModelInfo {
  id: string;
  name?: string;
  provider: string;
  reasoning?: boolean;
  contextWindow?: number;
}

export async function rpcAvailableModels(cwd: string, sessionFile: string): Promise<ModelInfo[]> {
  const rec = await rpcCommand(cwd, sessionFile, { id: "models-" + Date.now(), type: "get_available_models" });
  const data = (rec.data ?? {}) as { models?: ModelInfo[] };
  return data.models ?? [];
}

export async function rpcSetModel(
  cwd: string,
  sessionFile: string,
  provider: string,
  modelId: string,
): Promise<void> {
  const rec = await rpcCommand(cwd, sessionFile, {
    id: "model-" + Date.now(),
    type: "set_model",
    provider,
    modelId,
  });
  if (rec.success === false) throw new Error(String(rec.error ?? "set_model failed"));
}

export async function rpcAvailableThinking(cwd: string, sessionFile: string): Promise<string[]> {
  const rec = await rpcCommand(cwd, sessionFile, {
    id: "levels-" + Date.now(),
    type: "get_available_thinking_levels",
  });
  const data = (rec.data ?? {}) as { levels?: string[] };
  return Array.isArray(data.levels) ? data.levels : [];
}

export interface CommandInfo {
  name: string;
  description?: string;
  source?: string;
}

export async function rpcCommands(cwd: string, sessionFile: string): Promise<CommandInfo[]> {
  const rec = await rpcCommand(cwd, sessionFile, { id: "cmds-" + Date.now(), type: "get_commands" });
  const data = (rec.data ?? {}) as { commands?: CommandInfo[] };
  return Array.isArray(data.commands) ? data.commands : [];
}

export interface SessionStats {
  sessionFile?: string;
  sessionId?: string;
  userMessages?: number;
  assistantMessages?: number;
  toolCalls?: number;
  toolResults?: number;
  totalMessages?: number;
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
  cost?: number;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
}

export async function rpcSessionStats(cwd: string, sessionFile: string): Promise<SessionStats> {
  const rec = await rpcCommand(cwd, sessionFile, { id: "stats-" + Date.now(), type: "get_session_stats" });
  if (rec.success === false) throw new Error(String(rec.error ?? "get_session_stats failed"));
  return (rec.data ?? {}) as SessionStats;
}

export async function chooseDirectory(): Promise<{ path?: string; cancelled?: boolean }> {
  const r = await fetch("/api/fs/choose-dir", { method: "POST" });
  const body = (await r.json().catch(() => ({}))) as { path?: string; cancelled?: boolean; error?: string };
  if (!r.ok) throw new Error(body.error || `choose dir ${r.status}`);
  return body;
}

export async function setSessionArchived(id: string, archived: boolean) {
  await fetch("/api/sessions/archive", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, archived }),
  });
}
