import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../i18n";
import { extensionStatusCommand, plainAnsiLabel } from "../ansi";
import { AnsiText } from "./AnsiText";

/**
 * 扩展状态指示器：默认只显示一个极小的圆点 + 数量，不占额外行；
 * hover 看摘要，点击弹出完整列表（支持 ANSI 颜色与 command: 命令按钮），点击外部 / Esc 关闭。
 */
export function ExtStatusBar({ items, onRunCommand }: {
  items: [string, string][];
  onRunCommand?: (command: string) => void;
}) {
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

  const sorted = useMemo(() => [...items].sort((a, b) => a[0].localeCompare(b[0])), [items]);
  const cells = useMemo(() => sorted.map(([key, value]) => {
    const command = extensionStatusCommand(key);
    const label = plainAnsiLabel(value);
    if (command) {
      return { key, command, label: label.replace(/\s+/g, " ").trim() || command };
    }
    return { key, text: label ? value : "", plain: label };
  }).filter((c) => (c.command ? Boolean(c.label) : Boolean(c.plain))), [sorted]);

  if (cells.length === 0) return null;
  const summary = cells.map((c) => (c.command ? `${c.command} (${c.label})` : `${c.key}: ${c.plain}`)).join("\n");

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
        {cells.length}
      </button>
      {open && (
        <div className="ext-status-pop" role="status">
          {cells.map((c) => (
            <div key={c.key} className="ext-status-row" title={c.command ? tr("点击执行 {cmd}", { cmd: c.command }) : `${c.key}: ${c.plain}`}>
              {c.command ? (
                <>
                  <span className="ext-status-key">{tr("扩展命令")}</span>
                  <span className="ext-status-val">
                    <button
                      type="button"
                      className="ext-status-cmd"
                      onClick={() => {
                        setOpen(false);
                        onRunCommand?.(c.command!);
                      }}
                    >
                      {c.label}
                    </button>
                  </span>
                </>
              ) : (
                <>
                  <span className="ext-status-key">{c.key}</span>
                  <span className="ext-status-val"><AnsiText text={c.text ?? ""} /></span>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </span>
  );
}
