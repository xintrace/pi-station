import { useRef, useEffect, useState } from "react";

interface ComposerProps {
  onSend: (text: string) => void | Promise<void>;
  onAbort?: () => void | Promise<void>;
  disabled?: boolean;
  running?: boolean;
  model?: string;
  thinking?: string;
  queueCount?: number;
}

export function Composer({
  onSend,
  onAbort,
  disabled = false,
  running = false,
  model = "",
  thinking = "",
  queueCount = 0,
}: ComposerProps) {
  const [value, setValue] = useState("");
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
    setValue("");
    await onSend(text);
  }

  return (
    <div className="composer-wrap">
      <div className="composer">
        <textarea
          ref={inputRef}
          rows={1}
          value={value}
          placeholder={running ? "正在运行，Enter 排队发送…" : "继续追问，或输入 / 命令、# 引用会话、@ 文件"}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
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
        {model && <span>{model}</span>}
        {thinking && <span>思考 {thinking}</span>}
        {queueCount > 0 && <span className="queue-badge">排队 ×{queueCount}</span>}
        <span className="grow" />
        <span>{running ? "运行中 · Enter 排队 · Esc 中断" : "Enter 发送 · Shift+Enter 换行"}</span>
      </div>
    </div>
  );
}
