import { useEffect, useMemo, useRef, useState } from "react";
import { rpcCommands, type CommandInfo } from "../api";

interface ComposerProps {
  /** 受控输入（App 需要把排队文本回填到输入框） */
  value: string;
  onChange: (value: string) => void;
  onSend: (text: string) => void | Promise<void>;
  onAbort?: () => void | Promise<void>;
  onClearQueue?: () => void | Promise<void>;
  disabled?: boolean;
  running?: boolean;
  /** 输入框下方的控件：模型选择 + 思考强度（由 App 传入，避免耦合 RPC） */
  controls?: React.ReactNode;
  /** 提示文字右侧的补充控件（如上下文用量） */
  meta?: React.ReactNode;
  queue?: QueueItem[];
  /** 加载斜杠命令补全（提供 cwd/sessionFile 时启用） */
  commandsSource?: { cwd: string; sessionFile: string } | null;
  /** 紧贴输入框上方的插槽（如新会话的目录/分支条） */
  above?: React.ReactNode;
}

export interface QueueItem {
  text: string;
  kind: "steer" | "followUp";
}

export function Composer({
  value,
  onChange,
  onSend,
  onAbort,
  onClearQueue,
  disabled = false,
  running = false,
  controls = null,
  meta = null,
  queue = [],
  commandsSource = null,
  above = null,
}: ComposerProps) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [commands, setCommands] = useState<CommandInfo[] | null>(null);
  const [cmdIndex, setCmdIndex] = useState(0);
  const [cmdDismissed, setCmdDismissed] = useState(false);
  const sourceKey = commandsSource ? `${commandsSource.cwd}\n${commandsSource.sessionFile}` : "";

  useEffect(() => {
    setCommands(null);
    setCmdDismissed(false);
    if (!commandsSource?.cwd || !commandsSource.sessionFile) return;
    let alive = true;
    const timer = setTimeout(() => {
      rpcCommands(commandsSource.cwd, commandsSource.sessionFile)
        .then((list) => {
          if (alive) setCommands(list);
        })
        .catch(() => {
          if (alive) setCommands([]);
        });
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // 只在切会话时重新拉命令
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey]);

  const slashMatch = /^\/([^\s]*)$/.exec(value);
  const slashQuery = slashMatch ? slashMatch[1]!.toLowerCase() : null;
  const suggestions = useMemo(() => {
    if (slashQuery === null || !commands) return [];
    return commands
      .filter((c) => c.name.toLowerCase().includes(slashQuery))
      .slice(0, 8);
  }, [slashQuery, commands]);
  const menuOpen = suggestions.length > 0 && !cmdDismissed;

  useEffect(() => {
    setCmdIndex(0);
  }, [slashQuery]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [value]);

  function applySuggestion(name: string) {
    onChange(`/${name} `);
    setCmdDismissed(false);
    inputRef.current?.focus();
  }

  async function submit() {
    if (disabled) return;
    const text = value.trim();
    if (!text) return;
    await onSend(text);
  }

  return (
    <div className="composer-wrap">
      {above}
      {queue.length > 0 && (
        <div className="queue" aria-label="排队的消息">
          <div className="queue-head">
            <span>排队 {queue.length} 条</span>
            {onClearQueue && (
              <button className="queue-clear" onClick={() => void onClearQueue()}>
                清空
              </button>
            )}
          </div>
          {queue.map((q, i) => (
            <div key={i} className="queue-item">
              <span className="queue-kind">{q.kind === "steer" ? "steer" : "后续"}</span>
              <span className="queue-text">{q.text}</span>
            </div>
          ))}
        </div>
      )}
      <div className="composer">
        {menuOpen && (
          <div className="slash-pop" role="listbox" aria-label="命令补全">
            {suggestions.map((c, i) => (
              <button
                key={c.name}
                className={`slash-item ${i === cmdIndex ? "on" : ""}`}
                role="option"
                aria-selected={i === cmdIndex}
                onMouseEnter={() => setCmdIndex(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applySuggestion(c.name)}
              >
                <span className="slash-name">/{c.name}</span>
                {c.description && <span className="slash-desc">{c.description}</span>}
              </button>
            ))}
          </div>
        )}
        <textarea
          ref={inputRef}
          rows={1}
          value={value}
          placeholder={running ? "正在运行，⌘Enter 排队发送…" : "继续追问，或输入 / 命令、# 引用会话、@ 文件"}
          onChange={(e) => {
            onChange(e.target.value);
            if (cmdDismissed) setCmdDismissed(false);
          }}
          onKeyDown={(e) => {
            if (menuOpen) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setCmdIndex((i) => (i + 1) % suggestions.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setCmdIndex((i) => (i - 1 + suggestions.length) % suggestions.length);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.shiftKey)) {
                e.preventDefault();
                const pick = suggestions[cmdIndex] ?? suggestions[0];
                if (pick) applySuggestion(pick.name);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setCmdDismissed(true);
                return;
              }
            }
            if (e.key === "Escape" && !menuOpen && running && onAbort) {
              e.preventDefault();
              void onAbort();
            } else if (
              e.key === "Enter" &&
              (e.metaKey || e.ctrlKey) &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        {running && onAbort ? (
          <button className="send-btn abort" aria-label="中断" title="中断 (Esc)" onClick={() => void onAbort()}>
            ■
          </button>
        ) : (
          <button
            className="send-btn"
            aria-label="发送"
            disabled={disabled || !value.trim()}
            onClick={() => void submit()}
          >
            ↑
          </button>
        )}
      </div>
      <div className="hint">
        {controls}
        <span className="grow" />
        {meta}
        <span>{running ? "运行中 · ⌘Enter 排队 · Esc 中断" : "⌘Enter 发送 · Enter 换行"}</span>
      </div>
    </div>
  );
}
