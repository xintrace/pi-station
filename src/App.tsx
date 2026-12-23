import { useEffect, useMemo, useRef, useState } from "react";
import { rpcCommand, rpcUiResponse, useRpcEvents, useSessionDetail, useSessions, type RpcRecord } from "./api";
import { ChatThread } from "./components/ChatThread";
import { Composer } from "./components/Composer";
import { ContextPanel } from "./components/ContextPanel";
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
  const pickedOnce = useRef(false);
  const activeRef = useRef<SessionSummary | null>(null);

  const current = sessions.find((s) => s.id === activeId) ?? null;
  activeRef.current = current;
  const { detail } = useSessionDetail(current?.id ?? null, reloadTick);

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
    if (rec._key && rec._key !== cur.file) return;
    if (rec.type === "host_exit" || rec.type === "host_error") {
      setRpcError(String(rec.message ?? `退出 ${rec.code ?? ""}`));
      setStreaming(false);
      return;
    }
    if (rec.type === "session" || rec.type === "agent_start") {
      if (rec.type === "agent_start") setStreaming(true);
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
      setTimeout(() => {
        setLive(EMPTY_TURN);
        setReloadTick((v) => v + 1);
      }, 600);
    }
  });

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
      await rpcCommand(cur.cwd, cur.file, { id: "state", type: "get_state" });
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

  const liveMessage: Message | null =
    live.text
      ? { kind: "assistant", parts: [{ kind: "text", text: live.text }] }
      : null;

  const messages = liveMessage ? [...persisted, liveMessage] : persisted;

  return (
    <div className="app">
      <Sidebar
        sessions={sessions}
        activeId={current?.id ?? null}
        onSelect={(s) => {
          pickedOnce.current = true;
          setActiveId(s.id);
          setLive(EMPTY_TURN);
        }}
        onNew={() => {
          pickedOnce.current = true;
          setActiveId(null);
        }}
      />

      <main className="main">
        <header className="head">
          <div className="head-inner">
            <span className="title">{current?.name ?? "Pi Station"}</span>
            {current?.model && <span className="branch">{current.model}</span>}
            <span className="spacer" />
            {streaming && <span className="branch">运行中…</span>}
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
        {!error && !rpcError && !current ? (
          <div className="placeholder">
            {sessions.length === 0 ? "没有找到会话，先在终端里运行 pi。" : "从左侧选择一个会话"}
          </div>
        ) : (
          current && <ChatThread messages={messages} />
        )}

        {renderUiRequest()}
        <Composer onSend={send} disabled={!current || streaming} running={streaming} />
      </main>

      <ContextPanel open={panelOpen} />
    </div>
  );
}
