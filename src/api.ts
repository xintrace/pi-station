import { useEffect, useRef, useState } from "react";
import type { SessionDetail, SessionSummary } from "./types";
import { translateServerError } from "./i18n";
import { applySessionDelta, type SessionDelta } from "./sessionListDelta";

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
    es.addEventListener("sessions_delta", (ev) => {
      try {
        const delta = JSON.parse((ev as MessageEvent).data) as SessionDelta<SessionSummary>;
        if (alive) setSessions((prev) => applySessionDelta(prev, delta));
      } catch {
        // 忽略畸形增量，下一次快照或重连会校准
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
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    if (!id) {
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    fetchJson<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`)
      .then((d) => {
        // 只接受最新一次请求，避免连续刷新时序错乱覆盖新数据
        if (alive && seq === seqRef.current) setDetail(d);
      })
      .catch(() => {
        // 刷新失败保留上一次数据，避免消息流闪空
      })
      .finally(() => {
        if (alive && seq === seqRef.current) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [id, reloadTick]);

  // 切到其它会话时立刻视为无数据（不展示上一个会话的残留），刷新同一会话时保留旧数据
  const current = detail && id && detail.id === id ? detail : null;
  return { detail: current, loading };
}

export interface RpcRecord {
  type: string;
  [key: string]: unknown;
}

type RpcEventListener = (rec: RpcRecord, event: string) => void;

// 整个页面共享一个 /api/rpc/events 连接（App 与所有侧边聊天共用），避免多个 EventSource 占满连接数
const rpcEventListeners = new Set<RpcEventListener>();
let rpcEventSource: EventSource | null = null;
let rpcEventSourceHadError = false;

function ensureRpcEventSource() {
  if (rpcEventSource) return;
  const es = new EventSource("/api/rpc/events");
  const dispatch = (event: string) => (ev: Event) => {
    try {
      const rec = JSON.parse((ev as MessageEvent).data) as RpcRecord;
      for (const listener of [...rpcEventListeners]) listener(rec, event);
    } catch {
      // 忽略畸形事件，下一次事件会覆盖
    }
  };
  es.addEventListener("rpc", dispatch("rpc"));
  es.addEventListener("ui_request", dispatch("ui_request"));
  es.addEventListener("ui_event", dispatch("ui_event"));
  es.onerror = () => {
    rpcEventSourceHadError = true;
  };
  es.onopen = () => {
    // EventSource 自动重连成功后通知订阅者：可借助服务端快照补齐断连期间漏掉的流式 delta
    if (!rpcEventSourceHadError) return;
    rpcEventSourceHadError = false;
    for (const listener of [...rpcEventListeners]) {
      try {
        listener({ type: "sse_reconnect" }, "reconnect");
      } catch {
        // 单个订阅回调异常不影响其他订阅者
      }
    }
  };
  rpcEventSource = es;
}

/** 订阅全局 RPC 事件；多个订阅者共享同一个 EventSource，全部取消后自动关闭 */
export function subscribeRpcEvents(onRecord: RpcEventListener): () => void {
  rpcEventListeners.add(onRecord);
  ensureRpcEventSource();
  return () => {
    rpcEventListeners.delete(onRecord);
    if (rpcEventListeners.size === 0 && rpcEventSource) {
      rpcEventSource.close();
      rpcEventSource = null;
      rpcEventSourceHadError = false;
    }
  };
}

export function useRpcEvents(onRecord: (rec: RpcRecord, event: string) => void) {
  const handlerRef = useRef(onRecord);
  handlerRef.current = onRecord;

  useEffect(() => subscribeRpcEvents((rec, event) => handlerRef.current(rec, event)), []);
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

export interface UploadedFile {
  name: string;
  path: string;
  size: number;
  binary?: boolean;
  /** 不超过 100KB 的文本文件会附带内容，直接内联到消息里 */
  text?: string;
}

export async function uploadFile(file: File): Promise<UploadedFile> {
  const params = new URLSearchParams({ name: file.name || "file" });
  const r = await fetch(`/api/upload?${params}`, {
    method: "POST",
    headers: { "content-type": file.type || "application/octet-stream" },
    body: file,
  });
  const body = (await r.json().catch(() => ({}))) as Partial<UploadedFile> & { error?: string };
  if (!r.ok) throw new Error(translateServerError(body.error ?? "") || `upload ${r.status}`);
  if (!body.path) throw new Error("upload: invalid response");
  return {
    name: body.name ?? file.name ?? "file",
    path: body.path,
    size: typeof body.size === "number" ? body.size : file.size,
    ...(body.binary ? { binary: true } : {}),
    ...(typeof body.text === "string" ? { text: body.text } : {}),
  };
}

export async function fsProjectFiles(cwd: string, q: string): Promise<string[]> {
  const params = new URLSearchParams({ cwd, q });
  const r = await fetch(`/api/fs/files?${params}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`fs files ${r.status}`);
  const body = (await r.json()) as { files?: string[] };
  return Array.isArray(body.files) ? body.files : [];
}

const AT_REF_RE = /(^|\s)@([^\s@]+)/g;
const MAX_REF_CHARS = 100_000;
const MAX_TOTAL_REF_CHARS = 300_000;

export interface ExpandedFileRef {
  path: string;
  content: string;
  truncated?: boolean;
}

/**
 * 展开消息里的 @path 文件引用：把命中的文本文件内容以 pi 的 <file name="..."> 块附在原文之后。
 * 不存在的路径、目录、二进制或过大文件保持 @path 原文，由 agent 自行读取。
 */
export async function expandSessionReferences(text: string): Promise<string> {
  if (!text.includes("(#session:")) return text;
  try {
    const res = await fetch("/api/sessions/expand-references", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) return text;
    const data = (await res.json()) as { prompt?: string };
    return typeof data.prompt === "string" && data.prompt.trim() ? data.prompt : text;
  } catch {
    return text;
  }
}

export async function expandFileRefs(
  cwd: string,
  text: string,
): Promise<{ prompt: string; refs: ExpandedFileRef[] }> {
  if (!text.includes("@")) return { prompt: text, refs: [] };
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(AT_REF_RE)) {
    const path = (m[2] ?? "").replace(/[.,;:!?，。；：！？]+$/, "");
    if (!path || path.startsWith("/") || path.split("/").includes("..")) continue;
    if (seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
  }
  if (paths.length === 0) return { prompt: text, refs: [] };
  const refs: ExpandedFileRef[] = [];
  let total = 0;
  for (const path of paths) {
    try {
      const file = await fsFile(cwd, path);
      if (file.binary || typeof file.content !== "string" || !file.content.trim()) continue;
      if (file.content.length > MAX_REF_CHARS || total + file.content.length > MAX_TOTAL_REF_CHARS) continue;
      total += file.content.length;
      refs.push({ path, content: file.content, ...(file.truncated ? { truncated: true } : {}) });
    } catch {
      // 文件不存在或不可读：保留 @path 原文
    }
  }
  if (refs.length === 0) return { prompt: text, refs: [] };
  const blocks = refs
    .map((r) => `<file name="${r.path}">\n${r.content.replace(/\s+$/, "")}\n</file>`)
    .join("\n");
  return { prompt: `${text}\n\n${blocks}`, refs };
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
  if (!r.ok) throw new Error(translateServerError(body.error ?? "") || `git checkout ${r.status}`);
  return { current: body.current ?? branch, created: Boolean(body.created) };
}

/** 从指定 entry 之后分叉出新会话文件，返回新会话的 sessionFile */
export async function branchSessionAt(file: string, entryId: string): Promise<{ file: string; id?: string }> {
  const r = await fetch("/api/sessions/branch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ file, entryId }),
  });
  const body = (await r.json().catch(() => ({}))) as { file?: string; id?: string; error?: string };
  if (!r.ok || !body.file) throw new Error(translateServerError(body.error ?? "") || `branch session ${r.status}`);
  return { file: body.file, ...(body.id ? { id: body.id } : {}) };
}

/** 写入或清除 Pi 原生标签（label 为空字符串时清除） */
export async function setSessionLabel(file: string, targetId: string, label: string): Promise<void> {
  const r = await fetch("/api/sessions/label", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ file, targetId, label }),
  });
  const body = (await r.json().catch(() => ({}))) as { error?: string };
  if (!r.ok) throw new Error(translateServerError(body.error ?? "") || `set label ${r.status}`);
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
  steeringMode?: string;
  followUpMode?: string;
  autoCompactionEnabled?: boolean;
  autoRetryEnabled?: boolean;
}

export async function rpcState(cwd: string, sessionFile: string): Promise<SessionState> {
  const rec = await rpcCommand(cwd, sessionFile, { id: `state-${Date.now()}`, type: "get_state" });
  return (rec.data ?? {}) as SessionState;
}

export async function rpcAbort(cwd: string, sessionFile: string) {
  await rpcCommand(cwd, sessionFile, { id: `abort-${Date.now()}`, type: "abort" });
}

/** 清空 pi 端排队消息并返回被清空的文本（steering 先于 followUp） */
export async function rpcClearQueue(cwd: string, sessionFile: string): Promise<{ steering: string[]; followUp: string[] }> {
  const rec = await rpcCommand(cwd, sessionFile, { id: `clear-${Date.now()}`, type: "clear_queue" });
  if (rec.success === false) throw new Error(String(rec.error ?? "clear_queue failed"));
  const data = (rec.data ?? {}) as { steering?: unknown; followUp?: unknown };
  return {
    steering: Array.isArray(data.steering) ? data.steering.map(String) : [],
    followUp: Array.isArray(data.followUp) ? data.followUp.map(String) : [],
  };
}

/** 运行中追加一条排队消息（pi 无单条增删 API，配合 rpcClearQueue 实现队列编辑） */
export async function rpcQueueMessage(
  cwd: string,
  sessionFile: string,
  message: string,
  streamingBehavior: "steer" | "followUp",
): Promise<RpcRecord> {
  return rpcCommand(cwd, sessionFile, { id: `queue-${Date.now()}`, type: "prompt", message, streamingBehavior });
}

/** 非排队的方式直接发起一轮对话（用于“立即发送”） */
export async function rpcPrompt(cwd: string, sessionFile: string, message: string): Promise<RpcRecord> {
  return rpcCommand(cwd, sessionFile, { id: `prompt-${Date.now()}`, type: "prompt", message });
}

export async function rpcRename(cwd: string, sessionFile: string, name: string) {
  return rpcCommand(cwd, sessionFile, { id: `rename-${Date.now()}`, type: "set_session_name", name });
}

export async function rpcSetThinking(cwd: string, sessionFile: string, level: string) {
  return rpcCommand(cwd, sessionFile, { id: `think-${Date.now()}`, type: "set_thinking_level", level });
}

export async function rpcExportHtml(cwd: string, sessionFile: string, name?: string): Promise<Blob> {
  const res = await fetch("/api/sessions/export-html", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd, sessionFile, name }),
  });
  if (!res.ok) {
    let detail = "";
    try {
      const body = (await res.json()) as { error?: string };
      detail = body.error ?? "";
    } catch {
      // 错误响应不是 JSON 时忽略，退回状态码
    }
    throw new Error(detail || `export html ${res.status}`);
  }
  return await res.blob();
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

export interface SideChatSession {
  key: string;
  cwd: string;
  /** 是否继承了当前会话的历史（fork 成功） */
  inherited?: boolean;
}

/** 创建侧边聊天：以当前会话 fork 出临时分支，不写入主会话也不进入会话列表 */
export async function createSideChat(cwd: string, sessionFile?: string | null): Promise<SideChatSession> {
  const res = await fetch("/api/side-chat/new", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd, ...(sessionFile ? { sessionFile } : {}) }),
  });
  if (!res.ok) throw new Error(`side chat ${res.status}`);
  return (await res.json()) as SideChatSession;
}

export interface LiveTurnSnapshot {
  running: boolean;
  text: string;
  thinking: string;
  /** 思考是否仍在流式输出 */
  thinkingActive?: boolean;
  startedAt: number;
}

export interface RpcLive {
  running: boolean;
  host: boolean;
  key?: string;
  sessionFile?: string;
  model?: string;
  modelName?: string;
  thinkingLevel?: string;
  live?: LiveTurnSnapshot | null;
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
  const rec = await rpcCommand(cwd, sessionFile, { id: `models-${Date.now()}`, type: "get_available_models" });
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
    id: `model-${Date.now()}`,
    type: "set_model",
    provider,
    modelId,
  });
  if (rec.success === false) throw new Error(String(rec.error ?? "set_model failed"));
}

export async function rpcAvailableThinking(cwd: string, sessionFile: string): Promise<string[]> {
  const rec = await rpcCommand(cwd, sessionFile, {
    id: `levels-${Date.now()}`,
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
  const rec = await rpcCommand(cwd, sessionFile, { id: `cmds-${Date.now()}`, type: "get_commands" });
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

export async function rpcSetAutoCompaction(cwd: string, sessionFile: string, enabled: boolean) {
  const rec = await rpcCommand(cwd, sessionFile, {
    id: `autocompact-${Date.now()}`,
    type: "set_auto_compaction",
    enabled,
  });
  if (rec.success === false) throw new Error(String(rec.error ?? "set_auto_compaction failed"));
}

export async function rpcSetAutoRetry(cwd: string, sessionFile: string, enabled: boolean) {
  const rec = await rpcCommand(cwd, sessionFile, {
    id: `autoretry-${Date.now()}`,
    type: "set_auto_retry",
    enabled,
  });
  if (rec.success === false) throw new Error(String(rec.error ?? "set_auto_retry failed"));
}

export async function rpcSetSteeringMode(cwd: string, sessionFile: string, mode: string) {
  const rec = await rpcCommand(cwd, sessionFile, {
    id: `steer-${Date.now()}`,
    type: "set_steering_mode",
    mode,
  });
  if (rec.success === false) throw new Error(String(rec.error ?? "set_steering_mode failed"));
}

export async function rpcSetFollowUpMode(cwd: string, sessionFile: string, mode: string) {
  const rec = await rpcCommand(cwd, sessionFile, {
    id: `followup-${Date.now()}`,
    type: "set_follow_up_mode",
    mode,
  });
  if (rec.success === false) throw new Error(String(rec.error ?? "set_follow_up_mode failed"));
}

export async function rpcAbortRetry(cwd: string, sessionFile: string) {
  await rpcCommand(cwd, sessionFile, { id: `abortretry-${Date.now()}`, type: "abort_retry" });
}

export async function rpcSessionStats(cwd: string, sessionFile: string): Promise<SessionStats> {
  const rec = await rpcCommand(cwd, sessionFile, { id: `stats-${Date.now()}`, type: "get_session_stats" });
  if (rec.success === false) throw new Error(String(rec.error ?? "get_session_stats failed"));
  return (rec.data ?? {}) as SessionStats;
}

export async function chooseDirectory(): Promise<{ path?: string; cancelled?: boolean }> {
  const r = await fetch("/api/fs/choose-dir", { method: "POST" });
  const body = (await r.json().catch(() => ({}))) as { path?: string; cancelled?: boolean; error?: string };
  if (!r.ok) throw new Error(translateServerError(body.error ?? "") || `choose dir ${r.status}`);
  return body;
}

export interface SessionSearchMatch {
  entryId: string | null;
  role: string;
  snippet: string;
  timestamp: string;
}

export interface SessionSearchResult {
  sessionId: string | null;
  file: string;
  name: string;
  cwd: string | null;
  archived: boolean;
  matches: SessionSearchMatch[];
}

/** 跨会话全文搜索（消息内容） */
export async function searchSessions(q: string): Promise<SessionSearchResult[]> {
  const r = await fetch(`/api/sessions/search?${new URLSearchParams({ q })}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`search ${r.status}`);
  const body = (await r.json()) as { results?: SessionSearchResult[] };
  return Array.isArray(body.results) ? body.results : [];
}

export async function setSessionArchived(id: string, archived: boolean) {
  await fetch("/api/sessions/archive", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, archived }),
  });
}

/** 删除已归档会话（永久删除会话文件），返回成功与失败的 id 列表 */
export async function deleteSessions(ids: string[]): Promise<{ ok: boolean; deleted: string[]; failed: string[] }> {
  const r = await fetch("/api/sessions/delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids }),
  });
  const body = (await r.json().catch(() => ({}))) as { error?: string; deleted?: string[]; failed?: string[] };
  if (!r.ok) throw new Error(translateServerError(body.error ?? "") || `delete sessions ${r.status}`);
  return {
    ok: true,
    deleted: Array.isArray(body.deleted) ? body.deleted : [],
    failed: Array.isArray(body.failed) ? body.failed : [],
  };
}

// ===== pi 配置（settings.json） =====

export type ConfigScope = "user" | "project";

export interface ConfigFileState {
  path: string;
  exists: boolean;
  mtime: number | null;
  settings: Record<string, unknown>;
  /** 原文件 JSON 解析失败时的错误信息 */
  error?: string;
  /** 解析失败时保留的原始文本，便于在 JSON 页签修复 */
  raw?: string;
  /** 同目录 .bak 备份文件信息 */
  backup?: { exists: boolean; mtime: number | null };
}

export interface ConfigHostState {
  key: string;
  cwd: string;
  running: boolean;
}

export interface ConfigModelOption {
  provider: string;
  id: string;
  name: string;
}

export interface ConfigSettingsResponse {
  agentDir: string;
  cwd: string | null;
  user: ConfigFileState;
  project: ConfigFileState | null;
  /** true=已信任，false=已拒绝，null=无已保存决定 */
  trust: boolean | null;
  hosts: ConfigHostState[];
  /** 候选模型（有运行中 host 时来自其 get_available_models，否则来自配置文件/缓存） */
  models: ConfigModelOption[];
  /** rpc=运行中 pi 返回的准确列表；files=models.json / 模型缓存离线兜底 */
  modelsSource?: "rpc" | "files";
}

export async function fetchConfigSettings(cwd: string | null): Promise<ConfigSettingsResponse> {
  const qs = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const r = await fetch(`/api/config/settings${qs}`, { cache: "no-store" });
  const body = (await r.json().catch(() => ({}))) as ConfigSettingsResponse & { error?: string };
  if (!r.ok) throw new Error(translateServerError(body.error ?? "") || `config ${r.status}`);
  return body;
}

export async function saveConfigSettings(params: {
  scope: ConfigScope;
  cwd: string | null;
  settings: Record<string, unknown>;
  baseMtime: number | null;
}): Promise<{ ok: true; scope: ConfigScope; file: ConfigFileState; hosts?: ConfigHostState[] }> {
  const r = await fetch("/api/config/settings", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  const body = (await r.json().catch(() => ({}))) as {
    ok?: true; scope?: ConfigScope; file?: ConfigFileState; hosts?: ConfigHostState[]; error?: string;
  };
  if (!r.ok) throw new Error(translateServerError(body.error ?? "") || `config save ${r.status}`);
  if (!body.file) throw new Error("config save: invalid response");
  return { ok: true, scope: body.scope ?? params.scope, file: body.file, hosts: body.hosts };
}

export async function trustProject(cwd: string): Promise<void> {
  const r = await fetch("/api/config/trust", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  const body = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!r.ok || !body.ok) throw new Error(translateServerError(body.error ?? "") || `trust ${r.status}`);
}

export async function fetchConfigBackup(
  scope: ConfigScope,
  cwd: string | null,
): Promise<{ backup: ConfigFileState }> {
  const qs = new URLSearchParams({ scope });
  if (scope === "project" && cwd) qs.set("cwd", cwd);
  const r = await fetch(`/api/config/backup?${qs}`, { cache: "no-store" });
  const body = (await r.json().catch(() => ({}))) as { backup?: ConfigFileState; error?: string };
  if (!r.ok) throw new Error(translateServerError(body.error ?? "") || `config backup ${r.status}`);
  if (!body.backup) throw new Error("config backup: invalid response");
  return { backup: body.backup };
}

export async function restoreConfigBackup(params: {
  scope: ConfigScope;
  cwd: string | null;
  baseMtime: number | null;
}): Promise<{ ok: true; scope: ConfigScope; file: ConfigFileState; hosts?: ConfigHostState[] }> {
  const r = await fetch("/api/config/restore-backup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  const body = (await r.json().catch(() => ({}))) as {
    ok?: true; scope?: ConfigScope; file?: ConfigFileState; hosts?: ConfigHostState[]; error?: string;
  };
  if (!r.ok) throw new Error(translateServerError(body.error ?? "") || `config restore ${r.status}`);
  if (!body.file) throw new Error("config restore: invalid response");
  return { ok: true, scope: body.scope ?? params.scope, file: body.file, hosts: body.hosts };
}


// ===== 资源管理（模型 / 子代理 / MCP / 技能 / 插件） =====

export interface ManageModelInfo {
  id: string;
  name: string;
  contextWindow: number | null;
  maxTokens: number | null;
  reasoning: boolean | null;
  input: string[];
  cost: { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null } | null;
  disabled: boolean;
}

export interface ManageProviderInfo {
  id: string;
  api: string;
  baseUrl: string;
  hasApiKey: boolean;
  compatKeys: string[];
  builtin?: boolean;
  modelCount: number;
  models: ManageModelInfo[];
}

export interface ManageModelsState {
  path: string;
  exists: boolean;
  mtime: number | null;
  error: string | null;
  raw: string;
  providers: ManageProviderInfo[];
  modelCount: number;
  storeCount: number;
  disabledModels?: string[];
}

export interface ManageMcpScopeState {
  path: string;
  exists: boolean;
  mtime: number | null;
  error: string | null;
  raw: string;
  settings: Record<string, unknown>;
  mcpServers: Record<string, Record<string, unknown>>;
  autoEnableCodemode: boolean | null;
}

export interface ManageAgentInfo {
  key: string;
  file: string;
  name: string;
  description: string;
  tools: string;
  model: string;
  source: string;
  package: string | null;
  path: string;
  editable: boolean;
  content: string;
  frontmatter: Record<string, string>;
  mtime: number | null;
}

export interface ManageSkillInfo {
  name: string;
  description: string;
  disableModelInvocation: boolean;
  source: string;
  package: string | null;
  path: string;
  dir: string;
  editable: boolean;
  mtime: number | null;
}

export interface ManagePackageInfo {
  raw: unknown;
  source: string;
  kind: string;
  name: string;
  pkgName: string;
  version: string;
  installPath: string | null;
  exists: boolean;
  resources: { extensions: number | null; skills: number | null } | null;
  flags: Record<string, unknown> | null;
}

export interface ManagePackagesScopeState {
  path: string;
  exists: boolean;
  mtime: number | null;
  error: string | null;
  packages: ManagePackageInfo[];
}

export interface ManageExtensionInfo {
  name: string;
  path: string;
  size: number;
  mtime: number;
}

export interface ManageSubagentExtensionInfo {
  name: string;
  path: string;
  source: "local" | "package";
  scope: "user" | "project";
  package: string | null;
  /** 已知的扩展注册工具；未知时为空数组 */
  tools: string[];
}

export interface ManageOverview {
  agentDir: string;
  cwd: string | null;
  trust: boolean | null;
  models: ManageModelsState;
  mcp: { user: ManageMcpScopeState; project: ManageMcpScopeState | null };
  agents: ManageAgentInfo[];
  skills: ManageSkillInfo[];
  subagentExtensions: ManageSubagentExtensionInfo[];
  plugins: {
    user: ManagePackagesScopeState;
    project: ManagePackagesScopeState | null;
    extensions: ManageExtensionInfo[];
  };
}

export interface ManageFileContent {
  path: string;
  content: string;
  mtime: number;
  size: number;
}

export async function fetchManageOverview(cwd: string | null): Promise<ManageOverview> {
  const qs = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const r = await fetch(`/api/manage/overview${qs}`, { cache: "no-store" });
  const body = (await r.json().catch(() => ({}))) as ManageOverview & { error?: string };
  if (!r.ok) throw new Error(translateServerError(body.error ?? "") || `manage ${r.status}`);
  return body;
}

export async function fetchManageFile(path: string, cwd: string | null): Promise<ManageFileContent> {
  const qs = new URLSearchParams({ path });
  if (cwd) qs.set("cwd", cwd);
  const r = await fetch(`/api/manage/file?${qs}`, { cache: "no-store" });
  const body = (await r.json().catch(() => ({}))) as ManageFileContent & { error?: string };
  if (!r.ok) throw new Error(translateServerError(body.error ?? "") || `manage file ${r.status}`);
  return body;
}

async function manageWrite<T extends object>(
  url: string,
  method: "PUT" | "DELETE",
  payload: T,
): Promise<Record<string, unknown>> {
  const r = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await r.json().catch(() => ({}))) as Record<string, unknown> & { error?: string };
  if (!r.ok) throw new Error(translateServerError(body.error ?? "") || `manage ${r.status}`);
  return body;
}

export async function saveManageModels(raw: string, baseMtime: number | null) {
  return manageWrite("/api/manage/models", "PUT", { raw, baseMtime });
}

export async function setManageModelDisabled(provider: string, id: string, disabled: boolean) {
  return manageWrite("/api/manage/models/disabled", "PUT", { key: `${provider}/${id}`, disabled });
}

export async function setManyModelsDisabled(keys: string[], disabled: boolean) {
  return manageWrite("/api/manage/models/disabled", "PUT", { keys, value: disabled });
}

export async function fetchDisabledModels(): Promise<string[]> {
  const r = await fetch("/api/models/disabled", { cache: "no-store" });
  if (!r.ok) throw new Error(`disabled models ${r.status}`);
  const body = (await r.json()) as { disabled?: string[] };
  return Array.isArray(body.disabled) ? body.disabled : [];
}

export const MODELS_DISABLED_CHANGED_EVENT = "pi-station:models-disabled-changed";

export function notifyModelsDisabledChanged() {
  window.dispatchEvent(new Event(MODELS_DISABLED_CHANGED_EVENT));
}

export async function saveManageMcp(params: {
  scope: ConfigScope;
  cwd: string | null;
  raw?: string;
  settings?: Record<string, unknown>;
  baseMtime: number | null;
}) {
  return manageWrite("/api/manage/mcp", "PUT", params);
}

export async function saveManageAgent(params: {
  scope: ConfigScope;
  cwd: string | null;
  file: string;
  content: string;
  baseMtime: number | null;
}) {
  return manageWrite("/api/manage/agent", "PUT", params);
}

export async function deleteManageAgent(params: { scope: ConfigScope; cwd: string | null; file: string }) {
  return manageWrite("/api/manage/agent", "DELETE", params);
}

export async function saveManageSkill(params: {
  scope: ConfigScope;
  cwd: string | null;
  name: string;
  content: string;
  baseMtime: number | null;
}) {
  return manageWrite("/api/manage/skill", "PUT", params);
}

export async function deleteManageSkill(params: { scope: ConfigScope; cwd: string | null; name: string }) {
  return manageWrite("/api/manage/skill", "DELETE", params);
}

export async function saveManageExtension(params: {
  file: string;
  content: string;
  baseMtime: number | null;
}) {
  return manageWrite("/api/manage/extension", "PUT", params);
}

/** 调用 pi install 立即安装已写入 settings.json 的包 */
export async function installManagePackage(params: {
  scope: ConfigScope;
  cwd: string | null;
  source: string;
}): Promise<{ ok: true; output: string }> {
  const r = await fetch("/api/manage/package/install", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  const body = (await r.json().catch(() => ({}))) as { ok?: boolean; output?: string; error?: string };
  if (!r.ok || !body.ok) throw new Error(translateServerError(body.error ?? "") || `install ${r.status}`);
  return { ok: true, output: body.output ?? "" };
}

export async function restartRpcHost(cwd: string | null): Promise<{ restarted: number; skipped: number }> {
  const r = await fetch("/api/rpc/restart", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(cwd ? { cwd } : { all: true }),
  });
  const body = (await r.json().catch(() => ({}))) as { restarted?: number; skipped?: number; error?: string };
  if (!r.ok) throw new Error(translateServerError(body.error ?? "") || `restart ${r.status}`);
  return { restarted: body.restarted ?? 0, skipped: body.skipped ?? 0 };
}

// ===== 供应商配置（内置 / 自定义 / 自动拉取模型）与首次引导 =====

export interface ProviderModelBrief {
  id: string;
  name: string;
}

export interface ProviderSummary {
  id: string;
  name: string;
  builtin: boolean;
  api: string;
  defaultApi: string;
  baseUrl: string;
  defaultBaseUrl: string;
  baseUrlOverridden: boolean;
  envKeys: string[];
  envConfigured: boolean;
  envFound: string[];
  apiKeySource: "models" | "env" | "none";
  hasApiKey: boolean;
  configured: boolean;
  customModelCount: number;
  modelCount: number;
  catalogModelCount: number;
  hasCatalog: boolean;
  models: ProviderModelBrief[];
}

export interface ProvidersResponse {
  path: string;
  exists: boolean;
  mtime: number | null;
  error: string | null;
  catalogAvailable: boolean;
  catalogFile: string | null;
  popular: string[];
  apiProtocols: string[];
  providers: ProviderSummary[];
}

export interface ProviderModelDetail {
  id: string;
  name?: string;
  api?: string;
  reasoning?: boolean;
  input?: string[];
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  contextWindow?: number;
  maxTokens?: number;
  thinkingLevelMap?: Record<string, string | null>;
}

export type SaveProviderModelInput = Omit<ProviderModelDetail, "name"> & { name?: string };

export interface ProviderModelsResponse extends Omit<ProviderSummary, "models"> {
  models: ProviderModelDetail[];
  storedModels: unknown[];
  modelsFileExists: boolean;
  error: string | null;
  headers?: Record<string, string>;
}

export interface FetchModelsResponse {
  ok: true;
  models: ProviderModelDetail[];
  source: "remote" | "catalog";
  endpoint?: string;
  providerId: string | null;
  api: string;
  baseUrl: string;
  warning?: string;
}

export interface SaveProviderResponse {
  ok: true;
  id: string;
  builtin: boolean;
  path: string;
  mtime: number;
}

export interface OnboardingState {
  completed: boolean;
  skipped: boolean;
  completedAt: string | null;
  configuredProviders: number;
  credentialProviders: number;
  hasConfig: boolean;
  modelsPath: string;
}

async function providerRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { cache: "no-store", ...init });
  const body = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(translateServerError(body.error ?? "") || `providers ${r.status}`);
  return body;
}

export async function fetchProviders(): Promise<ProvidersResponse> {
  return providerRequest<ProvidersResponse>("/api/providers");
}

export async function fetchProviderModels(id: string): Promise<ProviderModelsResponse> {
  const qs = new URLSearchParams({ id });
  return providerRequest<ProviderModelsResponse>(`/api/providers/models?${qs}`);
}

export async function fetchProviderRemoteModels(params: {
  id?: string;
  baseUrl?: string;
  api?: string;
  apiKey?: string;
  headers?: Record<string, string>;
}): Promise<FetchModelsResponse> {
  return providerRequest<FetchModelsResponse>("/api/providers/fetch-models", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
}

export async function saveProviderConfig(params: {
  id: string;
  name?: string;
  baseUrl?: string;
  api?: string;
  apiKey?: string;
  keepApiKey?: boolean;
  headers?: Record<string, string>;
  models?: SaveProviderModelInput[];
  autoFetch?: boolean;
}): Promise<SaveProviderResponse> {
  return providerRequest<SaveProviderResponse>("/api/providers", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
}

export async function deleteProviderConfig(id: string): Promise<{ ok: true; id: string; removed: boolean }> {
  const qs = new URLSearchParams({ id });
  return providerRequest(`/api/providers?${qs}`, { method: "DELETE" });
}

export async function fetchOnboarding(): Promise<OnboardingState> {
  return providerRequest<OnboardingState>("/api/onboarding");
}

export async function saveOnboarding(patch: { completed?: boolean; skipped?: boolean }): Promise<OnboardingState & { ok: true }> {
  return providerRequest<OnboardingState & { ok: true }>("/api/onboarding", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
}

export interface McpTestResult {
  ok: boolean;
  state: string;
  tools: string[];
  toolCount: number;
  resources?: boolean;
  error: string | null;
  latencyMs: number;
  fingerprint?: string;
  testedAt?: number;
}

/** 不保存文件直接试连一个 MCP 服务器配置（服务端起独立子进程复用 pi 的连接运行时） */
export async function testMcpServer(config: Record<string, unknown>, cwd?: string | null): Promise<McpTestResult> {
  const res = await fetch("/api/mcp/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ config, cwd: cwd || undefined }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return (await res.json()) as McpTestResult;
}
