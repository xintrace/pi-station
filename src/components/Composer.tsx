import { useEffect, useRef } from "react";

export interface QueueItem {
  text: string;
  kind: "steer" | "followUp";
}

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
  queue?: QueueItem[];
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
  queue = [],
}: ComposerProps) {
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [value]);

  async function submit() {
    if (disabled) return;
    const text = value.trim();
    if (!text) return;
    await onSend(text);
  }

  return (
    <div className="composer-wrap">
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
        <textarea
          ref={inputRef}
          rows={1}
          value={value}
          placeholder={running ? "正在运行，⌘Enter 排队发送…" : "继续追问，或输入 / 命令、# 引用会话、@ 文件"}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            } else if (e.key === "Escape" && running && onAbort) {
              e.preventDefault();
              void onAbort();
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
        <span>{running ? "运行中 · ⌘Enter 排队 · Esc 中断" : "⌘Enter 发送 · Enter 换行"}</span>
      </div>
    </div>
  );
}
