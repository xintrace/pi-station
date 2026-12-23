import { useEffect, useMemo, useRef, useState } from "react";
import {
  rpcAbort,
  rpcClose,
  rpcCommand,
  rpcExport,
  rpcNewSession,
  rpcRename,
  rpcState,
  rpcSetThinking,
  rpcUiResponse,
  useRpcEvents,
  useSessionDetail,
  useSessions,
  type RpcRecord,
} from "./api";
import { ChatThread } from "./components/ChatThread";
import { Composer } from "./components/Composer";
import { ContextPanel } from "./components/ContextPanel";
import { ModelMenu } from "./components/ModelMenu";
import { Sidebar } from "./components/Sidebar";
import { entriesToMessages } from "./messages";
import type { Message, SessionSummary } from "./types";

interface LiveTurn {
  sessionFile: string;
  text: string;
  thinking: string;
  running: boolean;
}

const EMPTY_TURN: LiveTurn = { sessionFile: "", text: "", thinking: "", running: false };

export function App() {
  const { sessions, error } = useSessions();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [live, setLive] = useState<LiveTurn>(EMPTY_TURN);
  const [streaming, setStreaming] = useState(false);
  const [rpcError, setRpcError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [uiRequest, setUiRequest] = useState<RpcRecord | null>(null);
  const [uiInput, setUiInput] = useState("");
  const [queueCount, setQueueCount] = useState(0);
  const [stateModel, setStateModel] = useState<string>("");
  const [thinkingLevel, setThinkingLevel] = useState<string>("");
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState<SessionSummary | null>(null);
  const [creating, setCreating] = useState(false);
  const pickedOnce = useRef(false);
  const activeRef = useRef<SessionSummary | null>(null);
  const draftRef = useRef<SessionSummary | null>(null);
  const finalizingRef = useRef<Set<string>>(new Set());

  // 草稿（新建但还没落盘的）会话优先于列表里选中的会话
  const current = draft ?? sessions.find((s) => s.id === activeId) ?? null;
  activeRef.current = current;
  draftRef.current = draft;
  const { detail, loading: detailLoading } = useSessionDetail(draft ? null : (current?.id ?? null), reloadTick);

  // 首次拿到会话列表后默认选中最近的一条，避免进来是空屏
  useEffect(() => {
    if (pickedOnce.current || sessions.length === 0) return;
    pickedOnce.current = true;
    setActiveId(sessions[0]!.id);
  }, [sessions]);

  const persisted = useMemo(
    () => (detail ? entriesToMessages(detail.entries) : []),
    [detail],
  );

  // 实时事件：累积当前会话的助手文本
  useRpcEvents((rec, event) => {
    if (event === "ui_request") {
      setUiRequest(rec);
      setUiInput("");
      return;
    }
    const cur = activeRef.current;
    if (!cur) return;
    // 事件可能来自真实 sessionFile，也可能来自新建会话的占位 key
    if (rec._key && rec._key !== cur.file && rec._sessionFile !== cur.file) return;
    if (rec.type === "host_exit" || rec.type === "host_error") {
      setRpcError(String(rec.message ?? `退出 ${rec.code ?? ""}`));
      setStreaming(false);
      return;
    }
    if (rec.type === "session" || rec.type === "agent_start") {
      if (rec.type === "agent_start") setStreaming(true);
      return;
    }
    if (rec.type === "queue_update") {
      const steering = Array.isArray(rec.steering) ? rec.steering.length : 0;
      const followUp = Array.isArray(rec.followUp) ? rec.followUp.length : 0;
      setQueueCount(steering + followUp);
      return;
    }
    if (rec.type === "thinking_level_changed" && typeof rec.level === "string") {
      setThinkingLevel(rec.level);
      return;
    }
    if (rec.type === "message_update") {
      const ev = rec.assistantMessageEvent as { type?: string; delta?: string } | undefined;
      if (ev?.type === "text_delta" && ev.delta) {
        setLive((prev) => ({ ...prev, sessionFile: cur.file, text: prev.text + ev.delta, running: true }));
      }
      return;
    }
    if (rec.type === "agent_settled") {
      setStreaming(false);
      setQueueCount(0);
      const isDraft = Boolean(draftRef.current && draftRef.current.file === cur.file);
      const draftKey = isDraft ? cur.file : "";
      const draftCwd = cur.cwd ?? "";
      setTimeout(() => {
        setLive(EMPTY_TURN);
        setReloadTick((v) => v + 1);
        if (isDraft) void finalizeDraft(draftKey, draftCwd);
      }, 600);
    }
  });

  // 草稿会话第一条消息落盘后，把草稿换成真实会话
  async function finalizeDraft(key: string, cwd: string) {
    if (!cwd || finalizingRef.current.has(key)) return;
    finalizingRef.current.add(key);
    try {
      for (let i = 0; i < 10; i += 1) {
        if (draftRef.current?.file !== key) return;
        const st = await rpcState(cwd, key).catch(() => null);
        if (st?.sessionFile) {
          const list = (await fetch("/api/sessions", { cache: "no-store" })
            .then((r) => r.json())
            .catch(() => [])) as SessionSummary[];
          const real = list.find(
            (s) => s.file === st.sessionFile || (st.sessionId && s.id === st.sessionId),
          );
          if (real) {
            if (draftRef.current?.file === key) {
              draftRef.current = null;
              setDraft(null);
              setActiveId(real.id);
              setReloadTick((v) => v + 1);
            }
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 350));
      }
    } finally {
      finalizingRef.current.delete(key);
    }
  }

  // 切换/离开会话时清掉上一个会话的运行态
  function resetLiveState() {
    setLive(EMPTY_TURN);
    setStreaming(false);
    setQueueCount(0);
    setUiRequest(null);
    setUiInput("");
    setRpcError(null);
    setNotice(null);
    setStateModel("");
    setThinkingLevel("");
    setRenaming(false);
  }

  function selectSession(s: SessionSummary) {
    const prevDraft = draftRef.current;
    if (prevDraft && prevDraft.file === s.file) return; // 点的就是当前草稿
    pickedOnce.current = true;
    if (prevDraft) {
      // 放弃未使用的草稿 host；正在运行的留给它自己结束
      if (!streaming) void rpcClose(prevDraft.file).catch(() => {});
      draftRef.current = null;
      setDraft(null);
    }
    setActiveId(s.id);
    resetLiveState();
  }

  async function newSession(cwd?: string | null) {
    const target = cwd || current?.cwd || sessions[0]?.cwd || null;
    if (!target || creating) return;
    setCreating(true);
    try {
      const prevDraft = draftRef.current;
      if (prevDraft && !streaming) void rpcClose(prevDraft.file).catch(() => {});
      const res = await rpcNewSession(target);
      if (res.cancelled) return;
      const summary: SessionSummary = {
        id: `draft:${res.key}`,
        file: res.key,
        cwd: res.cwd,
        name: "新会话",
        title: "新会话",
        model: res.model ?? null,
        messageCount: 0,
        mtime: Date.now(),
      };
      pickedOnce.current = true;
      draftRef.current = summary;
      setDraft(summary);
      setActiveId(null);
      resetLiveState();
      if (res.model) setStateModel(res.model);
      if (res.thinkingLevel) setThinkingLevel(res.thinkingLevel);
    } catch (e) {
      setRpcError(String(e));
    } finally {
      setCreating(false);
    }
  }

  async function answerUi(answer: Record<string, unknown>) {
    if (!uiRequest) return;
    const key = String(uiRequest._key ?? current?.file ?? "");
    await rpcUiResponse(key, { id: uiRequest.id, ...answer });
    setUiRequest(null);
    setUiInput("");
  }

  function renderUiRequest() {
    if (!uiRequest) return null;
    const method = String(uiRequest.method ?? "");
    const title = String(uiRequest.title ?? "");
    const message = String(uiRequest.message ?? "");
    if (method === "confirm") {
      return (
        <div className="ui-request">
          <span className="ui-request-text">{title || "是否允许？"} {message}</span>
          <button className="btn" onClick={() => void answerUi({ cancelled: true })}>拒绝</button>
          <button className="btn primary" onClick={() => void answerUi({ confirmed: true })}>允许</button>
        </div>
      );
    }
    if (method === "select") {
      const options = Array.isArray(uiRequest.options) ? (uiRequest.options as string[]) : [];
      return (
        <div className="ui-request">
          <span className="ui-request-text">{title}</span>
          {options.map((opt) => (
            <button key={opt} className="btn" onClick={() => void answerUi({ value: opt })}>{opt}</button>
          ))}
        </div>
      );
    }
    if (method === "input" || method === "editor") {
      return (
        <div className="ui-request">
          <span className="ui-request-text">{title}</span>
          <input
            value={uiInput}
            onChange={(e) => setUiInput(e.target.value)}
            placeholder={String(uiRequest.placeholder ?? "")}
          />
          <button className="btn" onClick={() => void answerUi({ cancelled: true })}>取消</button>
          <button className="btn primary" onClick={() => void answerUi({ value: uiInput })}>确定</button>
        </div>
      );
    }
    return null;
  }

  async function send(text: string) {
    const cur = activeRef.current;
    if (!cur?.cwd) return;
    setRpcError(null);
    setLive({ sessionFile: cur.file, text: "", thinking: "", running: true });

    // 确保 RPC 进程指向当前会话文件，并取回状态
    try {
      const st = await rpcState(cur.cwd, cur.file);
      if (st.model?.id) setStateModel(st.model.id);
      if (st.thinkingLevel) setThinkingLevel(String(st.thinkingLevel));
      const res = await rpcCommand(cur.cwd, cur.file, {
        id: "prompt-" + Date.now(),
        type: "prompt",
        message: text,
        ...(streaming ? { streamingBehavior: "steer" } : {}),
      });
      if (res.success === false) setRpcError(String(res.error ?? "提示被拒绝"));
    } catch (e) {
      setRpcError(String(e));
      setLive(EMPTY_TURN);
      setStreaming(false);
    }
  }

  async function abort() {
    const cur = activeRef.current;
    if (!cur?.cwd) return;
    try {
      await rpcAbort(cur.cwd, cur.file);
      setStreaming(false);
      setQueueCount(0);
    } catch (e) {
      setRpcError(String(e));
    }
  }

  async function toggleThinking() {
    const cur = activeRef.current;
    if (!cur?.cwd) return;
    const order = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    const next = order[(order.indexOf(thinkingLevel) + 1) % order.length] ?? "medium";
    try {
      await rpcSetThinking(cur.cwd, cur.file, next);
      setThinkingLevel(next);
    } catch (e) {
      setRpcError(String(e));
    }
  }

  function startRename() {
    const cur = activeRef.current;
    if (!cur) return;
    setRenameValue(cur.name ?? "");
    setRenaming(true);
  }

  async function confirmRename() {
    const cur = activeRef.current;
    const name = renameValue.trim();
    setRenaming(false);
    if (!cur?.cwd || !name) return;
    try {
      await rpcRename(cur.cwd, cur.file, name);
      setReloadTick((v) => v + 1);
    } catch (e) {
      setRpcError(String(e));
    }
  }

  async function exportHtml() {
    const cur = activeRef.current;
    if (!cur?.cwd) return;
    try {
      const out = await rpcExport(cur.cwd, cur.file);
      setNotice(out ? `已导出：${out}` : "已导出");
      setTimeout(() => setNotice(null), 6000);
    } catch (e) {
      setRpcError(String(e));
    }
  }

  const liveMessage: Message | null =
    live.text
      ? { kind: "assistant", parts: [{ kind: "text", text: live.text }] }
      : null;

  const messages = liveMessage ? [...persisted, liveMessage] : persisted;
  const sidebarSessions = draft ? [draft, ...sessions] : sessions;

  return (
    <div className="app">
      <Sidebar
        sessions={sidebarSessions}
        activeId={current?.id ?? null}
        onSelect={selectSession}
        onNew={() => void newSession()}
        onNewIn={(cwd) => void newSession(cwd)}
        creating={creating}
      />

      <main className="main">
        <header className="head">
          <div className="head-inner">
            {renaming ? (
              <input
                className="rename-input"
                value={renameValue}
                autoFocus
                onChange={(e) => setRenameValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void confirmRename();
                  else if (e.key === "Escape") setRenaming(false);
                }}
                onBlur={() => void confirmRename()}
              />
            ) : (
              <span
                className="title"
                onDoubleClick={draft ? undefined : startRename}
                title={draft ? "新会话" : "双击重命名"}
              >
                {current?.name ?? "Pi Station"}
              </span>
            )}
            {current?.cwd && (stateModel || current.model) ? (
              <ModelMenu
                key={current.file}
                cwd={current.cwd}
                sessionFile={current.file}
                label={stateModel || current.model || ""}
                onPicked={(m) => setStateModel(m)}
              />
            ) : (
              (stateModel || current?.model) && (
                <span className="branch">{stateModel || current?.model}</span>
              )
            )}
            <span className="spacer" />
            {streaming && <span className="branch">运行中…</span>}
            {current && thinkingLevel && (
              <button className="link" onClick={() => void toggleThinking()} title="切换思考等级">
                思考 {thinkingLevel}
              </button>
            )}
            {current && !draft && (
              <button className="link" onClick={startRename} title="重命名会话">重命名</button>
            )}
            {current && !draft && (
              <button className="link" onClick={() => void exportHtml()} title="导出 HTML">导出</button>
            )}
            <button
              className={`link ${panelOpen ? "on" : ""}`}
              aria-expanded={panelOpen}
              onClick={() => setPanelOpen((v) => !v)}
            >
              上下文
            </button>
          </div>
        </header>

        {(error || rpcError) && <div className="placeholder">{error ?? `RPC 错误：${rpcError}`}</div>}
        {notice && <div className="notice">{notice}</div>}
        {!error && !rpcError && !current ? (
          <div className="placeholder">
            {sessions.length === 0 ? "没有找到会话，先在终端里运行 pi。" : "从左侧选择一个会话"}
          </div>
        ) : current && messages.length === 0 && !streaming ? (
          <div className="placeholder">
            {detailLoading
              ? "加载中…"
              : draft
                ? "新会话已就绪，发送第一条消息开始"
                : "这个会话还没有消息"}
          </div>
        ) : current ? (
          <ChatThread messages={messages} />
        ) : null}

        {renderUiRequest()}
        <Composer
          onSend={send}
          onAbort={abort}
          disabled={!current}
          running={streaming}
          model={stateModel || (current?.model ?? "")}
          thinking={thinkingLevel}
          queueCount={queueCount}
        />
      </main>

      <ContextPanel open={panelOpen} cwd={current?.cwd ?? null} />
    </div>
  );
}
