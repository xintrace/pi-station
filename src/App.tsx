import { useEffect, useMemo, useRef, useState } from "react";
import {
  rpcAbort,
  rpcClose,
  rpcCommand,
  rpcExport,
  rpcLive,
  rpcNewSession,
  rpcRename,
  rpcState,
  rpcUiResponse,
  useRpcEvents,
  useSessionDetail,
  useSessions,
  type RpcRecord,
} from "./api";
import { ChatThread } from "./components/ChatThread";
import { Composer, type QueueItem } from "./components/Composer";
import { ContextMeter } from "./components/ContextMeter";
import { ContextPanel } from "./components/ContextPanel";
import { ModelMenu } from "./components/ModelMenu";
import { Sidebar } from "./components/Sidebar";
import { ThinkingMenu } from "./components/ThinkingMenu";
import { entriesToMessages } from "./messages";
import type { Message, SessionSummary } from "./types";

interface LiveTurn {
  sessionFile: string;
  text: string;
  thinking: string;
  running: boolean;
}

const EMPTY_TURN: LiveTurn = { sessionFile: "", text: "", thinking: "", running: false };
const DRAFT_PREFIX = "draft:";

function isDraftId(id: string | null): boolean {
  return Boolean(id && id.startsWith(DRAFT_PREFIX));
}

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
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [input, setInput] = useState("");
  const [stateModel, setStateModel] = useState<string>("");
  const [thinkingLevel, setThinkingLevel] = useState<string>("");
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<SessionSummary[]>([]);
  const [creating, setCreating] = useState(false);
  const pickedOnce = useRef(false);
  const activeRef = useRef<SessionSummary | null>(null);
  const draftsRef = useRef<SessionSummary[]>([]);
  const finalizingRef = useRef<Set<string>>(new Set());
  // 当前有 RPC host 在跑的草稿（收到过 agent_start 且未 settled）
  const runningFilesRef = useRef<Set<string>>(new Set());

  draftsRef.current = drafts;
  const activeDraft = isDraftId(activeId)
    ? (drafts.find((d) => d.id === activeId) ?? null)
    : null;
  const current = activeDraft ?? sessions.find((s) => s.id === activeId) ?? null;
  activeRef.current = current;
  const { detail, loading: detailLoading } = useSessionDetail(
    activeDraft ? null : (current?.id ?? null),
    reloadTick,
  );

  // 首次拿到会话列表后默认选中最近的一条，避免进来是空屏
  useEffect(() => {
    if (pickedOnce.current || activeId || sessions.length === 0) return;
    pickedOnce.current = true;
    setActiveId(sessions[0]!.id);
  }, [sessions, activeId]);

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
    const matchedDraft = draftsRef.current.find(
      (d) => rec._key === d.file || rec._sessionFile === d.file,
    );
    // 草稿会话无论是否激活，settled 后都要落盘切换
    if (matchedDraft) {
      if (rec.type === "agent_start") runningFilesRef.current.add(matchedDraft.file);
      if (rec.type === "agent_settled") {
        runningFilesRef.current.delete(matchedDraft.file);
        const draftKey = matchedDraft.file;
        const draftCwd = matchedDraft.cwd ?? "";
        setTimeout(() => void finalizeDraft(draftKey, draftCwd), 600);
      }
    }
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
      const steering = Array.isArray(rec.steering) ? (rec.steering as string[]) : [];
      const followUp = Array.isArray(rec.followUp) ? (rec.followUp as string[]) : [];
      setQueue([
        ...steering.map((text) => ({ text, kind: "steer" as const })),
        ...followUp.map((text) => ({ text, kind: "followUp" as const })),
      ]);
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
      setQueue([]);
      setTimeout(() => {
        setLive(EMPTY_TURN);
        setReloadTick((v) => v + 1);
      }, 600);
    }
  });

  // 草稿会话第一条消息落盘后，把草稿换成真实会话
  async function finalizeDraft(key: string, cwd: string) {
    if (!cwd || finalizingRef.current.has(key)) return;
    finalizingRef.current.add(key);
    try {
      for (let i = 0; i < 12; i += 1) {
        if (!draftsRef.current.some((d) => d.file === key)) return;
        const st = await rpcState(cwd, key).catch(() => null);
        if (st?.sessionFile) {
          const list = (await fetch("/api/sessions", { cache: "no-store" })
            .then((r) => r.json())
            .catch(() => [])) as SessionSummary[];
          const real = list.find(
            (s) => s.file === st.sessionFile || (st.sessionId && s.id === st.sessionId),
          );
          if (real) {
            setDrafts((prev) => prev.filter((d) => d.file !== key));
            setActiveId((prev) => (prev === DRAFT_PREFIX + key ? real.id : prev));
            setReloadTick((v) => v + 1);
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
    setQueue([]);
    setUiRequest(null);
    setUiInput("");
    setRpcError(null);
    setNotice(null);
    setRenaming(false);
    setStateModel("");
    setThinkingLevel("");
  }

  // 切回一个正在运行的会话时恢复运行态（显示中断按钮与运行提示）
  function restoreLive(s: SessionSummary) {
    if (!s.cwd || !s.file) return;
    void rpcLive(s.file)
      .then((lv) => {
        if (activeRef.current?.file !== s.file) return;
        if (lv.running) setStreaming(true);
        if (lv.model) setStateModel(lv.model);
        if (lv.thinkingLevel) setThinkingLevel(lv.thinkingLevel);
      })
      .catch(() => {});
  }

  function selectSession(s: SessionSummary) {
    pickedOnce.current = true;
    setActiveId(s.id);
    resetLiveState();
    restoreLive(s);
  }

  async function newSession(cwd?: string | null) {
    const target = cwd || current?.cwd || sessions[0]?.cwd || null;
    if (!target || creating) return;
    setCreating(true);
    try {
      // 清理已结束的旧草稿（无活跃 host 才关，正在跑的保留）
      const stale = draftsRef.current.filter((d) => !runningFilesRef.current.has(d.file));
      for (const d of stale) void rpcClose(d.file).catch(() => {});
      if (stale.length > 0) {
        setDrafts((prev) => prev.filter((d) => !stale.some((s) => s.file === d.file)));
      }
      const res = await rpcNewSession(target);
      if (res.cancelled) return;
      const summary: SessionSummary = {
        id: DRAFT_PREFIX + res.key,
        file: res.key,
        cwd: res.cwd,
        name: "新会话",
        title: "新会话",
        model: res.model ?? null,
        messageCount: 0,
        mtime: Date.now(),
      };
      pickedOnce.current = true;
      setDrafts((prev) => [summary, ...prev]);
      setActiveId(summary.id);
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
      if (st.model?.id) setStateModel(st.model.provider ? `${st.model.provider}/${st.model.id}` : st.model.id);
      if (st.thinkingLevel) setThinkingLevel(String(st.thinkingLevel));
      const res = await rpcCommand(cur.cwd, cur.file, {
        id: "prompt-" + Date.now(),
        type: "prompt",
        message: text,
        ...(streaming ? { streamingBehavior: "steer" } : {}),
      });
      if (res.success === false) {
        setRpcError(String(res.error ?? "提示被拒绝"));
        return;
      }
      setInput("");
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
      setQueue([]);
    } catch (e) {
      setRpcError(String(e));
    }
  }

  // 清空排队消息并把文本放回输入框（Esc 的交互语义）
  async function clearQueue() {
    const cur = activeRef.current;
    if (!cur?.cwd) return;
    try {
      const rec = await rpcCommand(cur.cwd, cur.file, { id: "clear-" + Date.now(), type: "clear_queue" });
      const data = (rec.data ?? {}) as { steering?: string[]; followUp?: string[] };
      const texts = [...(data.steering ?? []), ...(data.followUp ?? [])];
      setQueue([]);
      if (texts.length > 0) {
        setInput((prev) => (prev.trim() ? `${prev}\n${texts.join("\n")}` : texts.join("\n")));
      }
    } catch (e) {
      setRpcError(String(e));
    }
  }

  function startRename() {
    const cur = activeRef.current;
    if (!cur || isDraftId(cur.id)) return;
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
  const sidebarSessions = [...drafts, ...sessions];
  const onDraft = Boolean(current && isDraftId(current.id));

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
                onDoubleClick={onDraft ? undefined : startRename}
                title={onDraft ? "新会话" : "双击重命名"}
              >
                {current?.name ?? "Pi Station"}
              </span>
            )}
            <span className="spacer" />
            {streaming && <span className="branch">运行中…</span>}
            {current && !onDraft && (
              <button className="link" onClick={startRename} title="重命名会话">重命名</button>
            )}
            {current && !onDraft && (
              <button className="link" onClick={() => void exportHtml()} title="导出 HTML">导出</button>
            )}
            <button
              className={`link ${panelOpen ? "on" : ""}`}
              aria-expanded={panelOpen}
              onClick={() => setPanelOpen((v) => !v)}
            >
              文件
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
              : onDraft
                ? "新会话已就绪，发送第一条消息开始"
                : "这个会话还没有消息"}
          </div>
        ) : current ? (
          <ChatThread messages={messages} />
        ) : null}

        {renderUiRequest()}
        <Composer
          value={input}
          onChange={setInput}
          onSend={send}
          onAbort={abort}
          onClearQueue={clearQueue}
          disabled={!current}
          running={streaming}
          queue={queue}
          commandsSource={current?.cwd ? { cwd: current.cwd, sessionFile: current.file } : null}
          meta={
            current?.cwd ? (
              <ContextMeter
                cwd={current.cwd}
                sessionFile={current.file}
                refreshKey={reloadTick}
                running={streaming}
              />
            ) : null
          }
          controls={
            current?.cwd ? (
              <>
                <ModelMenu
                  key={current.file}
                  cwd={current.cwd}
                  sessionFile={current.file}
                  label={stateModel || current.model || ""}
                  onPicked={(m, provider) => setStateModel(provider ? `${provider}/${m}` : m)}
                />
                <ThinkingMenu
                  key={`think-${current.file}`}
                  cwd={current.cwd}
                  sessionFile={current.file}
                  level={thinkingLevel || current.thinkingLevel || ""}
                  onPicked={(lv) => setThinkingLevel(lv)}
                />
              </>
            ) : null
          }
        />
      </main>

      <ContextPanel open={panelOpen} cwd={current?.cwd ?? null} />
    </div>
  );
}
