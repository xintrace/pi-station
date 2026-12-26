import { useEffect, useRef, useState } from "react";
import { createSideChat, rpcAbort, rpcClose, rpcCommand, subscribeRpcEvents, type RpcRecord } from "../api";
import { useT } from "../i18n";
import { Markdown } from "../markdown";
import { ArrowUpIcon, ChatIcon, StopIcon } from "./Icons";

interface SideTool {
  id: string;
  name: string;
}

interface SideMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  thinking?: string;
  tools?: SideTool[];
  error?: string;
}

interface SideChatProps {
  cwd: string | null;
  /** 当前主会话的会话文件（.jsonl）；侧边聊天以它为基准 fork 出临时分支 */
  sessionFile?: string | null;
  /** 当前是否为选中的对话标签（非选中时保持挂载、隐藏显示，运行中的回答不中断） */
  active: boolean;
  /** 递增时聚焦输入框（新建标签 / 切回标签） */
  focusSignal?: number;
  /** 首条消息发出时上报标题，供主会话标签栏显示 */
  onTitle?: (title: string) => void;
  /** 运行状态变化（供标签栏显示 loading 点） */
  onBusy?: (busy: boolean) => void;
}

let sideSeq = 0;
function nextId(prefix: string) {
  sideSeq += 1;
  return `${prefix}-${Date.now()}-${sideSeq}`;
}

function isEmptyAssistant(m: SideMessage | undefined): boolean {
  return Boolean(m && m.role === "assistant" && !m.text && !m.thinking && !m.tools?.length && !m.error);
}

function initialAssistantParts(content: unknown): { text: string; thinking: string } {
  const blocks = Array.isArray(content) ? content : [];
  const text = blocks
    .filter((b): b is { type?: string; text?: string } => Boolean(b) && typeof b === "object" && (b as { type?: string }).type === "text")
    .map((b) => b.text ?? "")
    .join("");
  const thinking = blocks
    .filter((b): b is { type?: string; thinking?: string } => Boolean(b) && typeof b === "object" && (b as { type?: string }).type === "thinking")
    .map((b) => b.thinking ?? "")
    .join("");
  return { text, thinking };
}

/**
 * 临时对话（原侧边聊天）：在主会话窗口内以标签页形式打开的临时分支。
 * 服务端以当前会话为基准 fork 出临时会话（继承当前分支历史并附加 boundary），
 * 放在独立目录，不写入主会话、不进入会话列表；无历史时退回 --no-session 的空白会话。
 */
export function SideChat({ cwd, sessionFile = null, active, focusSignal = 0, onTitle, onBusy }: SideChatProps) {
  const tr = useT();
  const [messages, setMessages] = useState<SideMessage[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  /** 当前临时对话是否继承了父会话历史；null 表示尚未创建 */
  const [inherited, setInherited] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  const keyRef = useRef("");
  const contextKey = `${cwd ?? ""}\u0000${sessionFile ?? ""}`;
  const contextRef = useRef(contextKey);
  contextRef.current = contextKey;
  /** 当前正在流式写入的助手消息 id */
  const assistantIdRef = useRef<string | null>(null);
  const streamingRef = useRef(false);
  streamingRef.current = streaming;
  const listRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const onBusyRef = useRef(onBusy);
  onBusyRef.current = onBusy;

  // 切换会话（cwd 或主会话文件变化）时关闭旧临时 host 并清空
  const prevContextRef = useRef(contextKey);
  useEffect(() => {
    if (prevContextRef.current === contextKey) return;
    prevContextRef.current = contextKey;
    const oldKey = keyRef.current;
    keyRef.current = "";
    assistantIdRef.current = null;
    setInherited(null);
    setMessages([]);
    setInput("");
    setError(null);
    setStreaming(false);
    streamingRef.current = false;
    if (oldKey) void rpcClose(oldKey).catch(() => {});
  }, [contextKey]);

  // 组件卸载（关闭临时对话标签 / 切换主会话重置标签）时关闭并清理临时分支 host
  useEffect(
    () => () => {
      const oldKey = keyRef.current;
      keyRef.current = "";
      if (oldKey) void rpcClose(oldKey).catch(() => {});
    },
    [],
  );

  // 选中时上报运行态，并在激活/新建时聚焦输入框
  useEffect(() => {
    if (!active) return;
    onBusyRef.current?.(streamingRef.current);
    if (focusSignal >= 0) textareaRef.current?.focus();
  }, [active, focusSignal]);

  // 订阅共享的全局 RPC 事件，只处理当前临时对话 host 的事件
  const handlerRef = useRef<(rec: RpcRecord) => void>(() => {});
  useEffect(
    () =>
      subscribeRpcEvents((rec) => {
        const activeKey = keyRef.current;
        if (!activeKey || rec._key !== activeKey) return;
        handlerRef.current(rec);
      }),
    [],
  );

  handlerRef.current = (rec: RpcRecord) => {
    const type = String(rec.type ?? "");
    if (type === "message_start" || type === "agent_start" || type === "agent_settled" || type === "host_exit" || type === "host_error") {
      onBusyRef.current?.(true);
    }
    if (type === "host_exit" || type === "host_error") {
      keyRef.current = "";
      assistantIdRef.current = null;
      setStreaming(false);
      streamingRef.current = false;
      onBusyRef.current?.(false);
      if (type === "host_error") {
        setError(tr("临时对话启动失败：{error}", { error: String(rec.message ?? "") }));
      } else if (String(rec.reason ?? "") === "restart") {
        setError(tr("临时对话已重启，下一条消息将开启新的临时上下文"));
      } else {
        setError(tr("临时对话已断开，下一条消息将开启新的临时上下文"));
      }
      return;
    }
    if (type === "agent_start") {
      setStreaming(true);
      streamingRef.current = true;
      return;
    }
    if (type === "message_start") {
      const msg = rec.message as { role?: string; content?: unknown } | undefined;
      if (msg?.role !== "assistant") return;
      const { text, thinking } = initialAssistantParts(msg.content);
      setMessages((prev) => {
        const last = prev[prev.length - 1];
        if (isEmptyAssistant(last)) {
          assistantIdRef.current = last!.id;
          if (!text && !thinking) return prev;
          return prev.map((m) => (m.id === last!.id ? { ...m, text, thinking: thinking || undefined } : m));
        }
        const id = nextId("a");
        assistantIdRef.current = id;
        return [...prev, { id, role: "assistant", text, thinking: thinking || undefined }];
      });
      return;
    }
    if (type === "message_update") {
      const ev = rec.assistantMessageEvent as { type?: string; delta?: string } | undefined;
      const id = assistantIdRef.current;
      if (!id || !ev?.delta) return;
      if (ev.type === "text_delta") {
        setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, text: m.text + ev.delta } : m)));
      } else if (ev.type === "thinking_delta") {
        setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, thinking: (m.thinking ?? "") + ev.delta } : m)));
      }
      return;
    }
    if (type === "tool_execution_start") {
      const toolName = String(rec.toolName ?? "tool");
      const tool: SideTool = { id: nextId("t"), name: toolName };
      const id = assistantIdRef.current;
      setMessages((prev) => {
        if (id && prev.some((m) => m.id === id)) {
          return prev.map((m) => (m.id === id ? { ...m, tools: [...(m.tools ?? []), tool] } : m));
        }
        const newId = nextId("a");
        assistantIdRef.current = newId;
        return [...prev, { id: newId, role: "assistant", text: "", tools: [tool] }];
      });
      return;
    }
    if (type === "message_end") {
      const msg = rec.message as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
      if (msg?.role === "assistant" && msg.stopReason === "error") {
        const message = String(msg.errorMessage ?? tr("模型调用出错"));
        setError(message);
        const id = assistantIdRef.current;
        if (id) {
          setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, error: message } : m)));
        }
      }
      return;
    }
    if (type === "agent_settled" || type === "agent_end") {
      if (type === "agent_end") return;
      assistantIdRef.current = null;
      setStreaming(false);
      streamingRef.current = false;
      onBusyRef.current?.(false);
      setMessages((prev) => (isEmptyAssistant(prev[prev.length - 1]) ? prev.slice(0, -1) : prev));
    }
  };

  // 新消息/流式输出时自动滚动到底部
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (messages.length === 0 && !streaming) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, streaming]);

  async function send() {
    const text = input.trim();
    const cwdNow = cwd;
    const sessionFileNow = sessionFile ?? null;
    const contextNow = `${cwdNow ?? ""}\u0000${sessionFileNow ?? ""}`;
    if (!text || streamingRef.current || !cwdNow) return;
    if (messages.length === 0) {
      const clean = text.replace(/\s+/g, " ");
      onTitle?.(clean.length > 18 ? `${clean.slice(0, 18)}…` : clean);
    }
    setError(null);
    setInput("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
    const userId = nextId("u");
    const placeholderId = nextId("a");
    assistantIdRef.current = placeholderId;
    setMessages((prev) => [...prev, { id: userId, role: "user", text }, { id: placeholderId, role: "assistant", text: "" }]);
    setStreaming(true);
    streamingRef.current = true;
    onBusyRef.current?.(true);
    try {
      let key = keyRef.current;
      if (!key) {
        const created = await createSideChat(cwdNow, sessionFileNow);
        if (contextRef.current !== contextNow) {
          void rpcClose(created.key).catch(() => {});
          return;
        }
        key = created.key;
        keyRef.current = key;
        setInherited(Boolean(created.inherited));
      }
      const res = await rpcCommand(cwdNow, key, {
        id: `side-${Date.now()}`,
        type: "prompt",
        message: text,
      });
      if (res.success === false) {
        throw new Error(String(res.error ?? tr("提示被拒绝")));
      }
    } catch (e) {
      if (contextRef.current !== contextNow) return;
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      assistantIdRef.current = null;
      setStreaming(false);
      streamingRef.current = false;
      onBusyRef.current?.(false);
      setMessages((prev) => prev.map((m) => (m.id === placeholderId ? { ...m, error: message } : m)));
    }
  }

  async function stop() {
    const key = keyRef.current;
    if (!key || !cwd) return;
    try {
      await rpcAbort(cwd, key);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function autoResize(el: HTMLTextAreaElement) {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }

  const busy = streaming;
  const empty = messages.length === 0;

  return (
    <div className={`side-chat ${active ? "active" : ""}`} role="tabpanel" aria-label={tr("临时对话")}>
      <div className="side-chat-banner">
        <span className="side-chat-note" title={tr("基于当前会话的临时分支，回答不会写入主会话")}>
          <ChatIcon size={13} />
          {tr("临时对话")} · {tr("基于当前会话的临时分支，回答不会写入主会话")}
        </span>
        <span
          className="side-chat-readonly-badge"
          title={tr("临时对话为只读模式：可读文件与执行只读命令，修改文件或写操作会被拦截")}
        >
          {tr("只读")}
        </span>
      </div>

      <div className="side-chat-list" ref={listRef}>
        <div className="side-chat-stream">
        {!cwd && <div className="empty">{tr("未选择会话")}</div>}
        {cwd && empty && (
          <div className="side-chat-empty">
            <ChatIcon size={20} />
            <p>{tr("临时对话")}</p>
            <span>
              {sessionFile
                ? tr("以当前会话的历史为起点提问，回答不会写入主会话。")
                : tr("当前会话尚未保存历史，将从空白上下文开始；回答不会写入主会话。")}
            </span>
          </div>
        )}
        {cwd && sessionFile && inherited === false && messages.length > 0 && (
          <div className="side-chat-notice">{tr("未找到可继承的会话历史，已从空白上下文开始")}</div>
        )}
        {messages.map((m) =>
          m.role === "user" ? (
            <div key={m.id} className="side-msg user">
              <div className="side-bubble">{m.text}</div>
            </div>
          ) : (
            <div key={m.id} className="side-msg assistant">
              {m.thinking && (
                <details className="side-thinking">
                  <summary>{tr("思考过程")}</summary>
                  <div className="side-thinking-body">{m.thinking}</div>
                </details>
              )}
              {m.tools && m.tools.length > 0 && (
                <div className="side-tools">
                  {m.tools.map((tool) => (
                    <span key={tool.id} className="side-tool">
                      {tool.name}
                    </span>
                  ))}
                </div>
              )}
              {m.text && (
                <div className="side-md">
                  <Markdown text={m.text} />
                </div>
              )}
              {!m.text && busy && m.id === assistantIdRef.current && (
                <span className="side-typing">
                  <span className="spinner" />
                  {tr("正在思考…")}
                </span>
              )}
              {m.error && <div className="side-msg-error">{m.error}</div>}
            </div>
          )
        )}
        </div>
      </div>

      {error && <div className="side-chat-error">{error}</div>}

      <div className="side-chat-composer-wrap">
        <div className="side-chat-composer">
          <textarea
            ref={textareaRef}
            className="side-chat-input"
            rows={1}
            value={input}
            placeholder={cwd ? tr("向临时对话提问（只读模式）…") : tr("未选择会话")}
            disabled={!cwd}
            onChange={(e) => {
              setInput(e.target.value);
              autoResize(e.target);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                if (input.trim()) {
                  e.preventDefault();
                  void send();
                }
              }
            }}
          />
          {busy ? (
            <button
              type="button"
              className="send-btn side-send abort"
              aria-label={tr("停止")}
              title={tr("停止")}
              onClick={() => void stop()}
            >
              <StopIcon size={14} />
            </button>
          ) : (
            <button
              type="button"
              className="send-btn side-send"
              aria-label={tr("发送")}
              title={tr("发送")}
              disabled={!cwd || !input.trim()}
              onClick={() => void send()}
            >
              <ArrowUpIcon size={14} />
            </button>
          )}
        </div>
        <div className="side-chat-hint">{tr("Enter 发送 · Shift+Enter 换行")}</div>
      </div>
    </div>
  );
}
