import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";

/**
 * 扩展状态指示器：默认只显示一个极小的圆点 + 数量，不占额外行；
 * hover 看摘要，点击弹出完整列表，点击外部 / Esc 关闭。
 */
export function ExtStatusBar({ items }: { items: [string, string][] }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (items.length === 0) return null;
  const summary = items.map(([key, value]) => `${key}: ${value}`).join("\n");

  return (
    <span className="ext-status-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`ext-status-btn ${open ? "on" : ""}`}
        title={summary}
        aria-label={tr("扩展状态")}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ext-status-dot" />
        {items.length}
      </button>
      {open && (
        <div className="ext-status-pop" role="status">
          {items.map(([key, value]) => (
            <div key={key} className="ext-status-row" title={`${key}: ${value}`}>
              <span className="ext-status-key">{key}</span>
              <span className="ext-status-val">{value}</span>
            </div>
          ))}
        </div>
      )}
    </span>
  );
}
