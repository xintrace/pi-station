import { useRef, useEffect, useState } from "react";

interface ComposerProps {
  onSend: (text: string) => void | Promise<void>;
  disabled?: boolean;
  running?: boolean;
}

export function Composer({ onSend, disabled = false, running = false }: ComposerProps) {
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
            }
          }}
        />
        <button
          className="send-btn"
          aria-label="发送"
          disabled={disabled || !value.trim()}
          onClick={() => void submit()}
        >
          ↑
        </button>
      </div>
      <div className="hint">
        <span>gpt-5.2</span>
        <span>ctx 41%</span>
        <span className="grow" />
        <span>{running ? "运行中 · Enter 排队" : "Enter 发送 · Shift+Enter 换行"}</span>
      </div>
    </div>
  );
}
