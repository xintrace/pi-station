import { useEffect, useRef, useState } from "react";
import { rpcAvailableThinking, rpcSetThinking } from "../api";
import { BulbIcon } from "./Icons";

interface ThinkingMenuProps {
  cwd: string;
  sessionFile: string;
  level: string;
  onPicked: (level: string) => void;
}

export function ThinkingMenu({ cwd, sessionFile, level, onPicked }: ThinkingMenuProps) {
  const [open, setOpen] = useState(false);
  const [levels, setLevels] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    if (!levels) {
      rpcAvailableThinking(cwd, sessionFile)
        .then((list) => {
          if (alive) setLevels(list);
        })
        .catch((e: unknown) => {
          if (alive) setError(String(e));
        });
    }
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      alive = false;
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, levels, cwd, sessionFile]);

  async function pick(next: string) {
    try {
      await rpcSetThinking(cwd, sessionFile, next);
      onPicked(next);
      setOpen(false);
    } catch (e: unknown) {
      setError(String(e));
    }
  }

  return (
    <div className="hint-menu" ref={wrapRef}>
      <button
        className="hint-btn with-icon"
        aria-expanded={open}
        disabled={!level}
        onClick={() => setOpen((v) => !v)}
        title="思考强度"
      >
        <BulbIcon />
        <span>思考 {level || "—"}</span>
      </button>
      {open && (
        <div className="hint-pop">
          {!levels && !error && <div className="model-empty">加载中…</div>}
          {error && <div className="model-empty">{error}</div>}
          {(levels ?? (level ? [level] : [])).map((lv) => (
            <button
              key={lv}
              className={`model-item ${lv === level ? "on" : ""}`}
              onClick={() => void pick(lv)}
            >
              <span className="model-name">{lv}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
