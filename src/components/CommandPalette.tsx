import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionSummary } from "../types";
import { useT } from "../i18n";
import { SearchIcon } from "./Icons";

export interface PaletteAction {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  actions: PaletteAction[];
  sessions: SessionSummary[];
  activeId: string | null;
  onSelectSession: (session: SessionSummary) => void;
  onClose: () => void;
}

/** ⌘K 命令面板：模糊搜索会话或执行常用操作 */
export function CommandPalette({
  open,
  actions,
  sessions,
  activeId,
  onSelectSession,
  onClose,
}: CommandPaletteProps) {
  const tr = useT();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setIndex(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  const q = query.trim().toLowerCase();
  const filteredActions = useMemo(() => {
    if (!q) return actions;
    return actions.filter(
      (a) => a.label.toLowerCase().includes(q) || (a.hint ?? "").toLowerCase().includes(q),
    );
  }, [actions, q]);

  const filteredSessions = useMemo(() => {
    const sorted = [...sessions].sort((a, b) => Number(Boolean(b.running)) - Number(Boolean(a.running)));
    if (!q) return sorted.slice(0, 12);
    return sorted
      .filter((s) => `${s.name ?? ""} ${s.title ?? ""} ${s.cwd ?? ""}`.toLowerCase().includes(q))
      .slice(0, 30);
  }, [sessions, q]);

  const total = filteredActions.length + filteredSessions.length;

  useEffect(() => {
    setIndex((i) => Math.min(i, Math.max(0, total - 1)));
  }, [total]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector(".palette-item.on");
    el?.scrollIntoView({ block: "nearest" });
  }, [index, open]);

  if (!open) return null;

  const runAt = (i: number) => {
    if (i < filteredActions.length) {
      const action = filteredActions[i];
      if (!action) return;
      onClose();
      action.run();
      return;
    }
    const session = filteredSessions[i - filteredActions.length];
    if (!session) return;
    onClose();
    onSelectSession(session);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setIndex((i) => (total === 0 ? 0 : (i + 1) % total));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setIndex((i) => (total === 0 ? 0 : (i - 1 + total) % total));
    } else if (e.key === "Enter") {
      e.preventDefault();
      runAt(index);
    }
  };

  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div
        className="palette"
        role="dialog"
        aria-modal="true"
        aria-label={tr("命令面板")}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="palette-input-wrap">
          <SearchIcon size={14} />
          <input
            ref={inputRef}
            className="palette-input"
            value={query}
            placeholder={tr("搜索会话或执行操作…")}
            aria-label={tr("命令面板")}
            onChange={(e) => {
              setQuery(e.target.value);
              setIndex(0);
            }}
            onKeyDown={onKeyDown}
          />
          <kbd className="palette-kbd">Esc</kbd>
        </div>
        <div className="palette-list" ref={listRef} role="listbox">
          {filteredActions.length > 0 && <div className="palette-group">{tr("操作")}</div>}
          {filteredActions.map((action, i) => (
            <button
              key={action.id}
              type="button"
              role="option"
              aria-selected={index === i}
              className={`palette-item ${index === i ? "on" : ""}`}
              onMouseEnter={() => setIndex(i)}
              onClick={() => runAt(i)}
            >
              <span className="palette-label">{action.label}</span>
              {action.hint && <span className="palette-hint">{action.hint}</span>}
            </button>
          ))}
          {filteredSessions.length > 0 && <div className="palette-group">{tr("会话")}</div>}
          {filteredSessions.map((session, j) => {
            const i = filteredActions.length + j;
            return (
              <button
                key={session.id}
                type="button"
                role="option"
                aria-selected={index === i}
                className={`palette-item ${index === i ? "on" : ""} ${session.id === activeId ? "current" : ""}`}
                onMouseEnter={() => setIndex(i)}
                onClick={() => runAt(i)}
              >
                <span className={`palette-dot ${session.running ? "run" : ""}`} aria-hidden="true" />
                <span className="palette-label">{session.name || session.title || tr("(未命名会话)")}</span>
                <span className="palette-hint">{session.cwd ? session.cwd.split("/").filter(Boolean).slice(-2).join("/") : ""}</span>
              </button>
            );
          })}
          {total === 0 && <div className="palette-empty">{tr("没有匹配的操作或会话")}</div>}
        </div>
      </div>
    </div>
  );
}
