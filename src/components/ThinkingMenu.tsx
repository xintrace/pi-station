import { useEffect, useRef, useState } from "react";
import { rpcAvailableThinking, rpcSetThinking } from "../api";
import { BulbIcon, CheckIcon } from "./Icons";
import { useT } from "../i18n";

interface ThinkingMenuProps {
  cwd: string;
  sessionFile: string;
  level: string;
  onPicked: (level: string) => void;
}

export function ThinkingMenu({ cwd, sessionFile, level, onPicked }: ThinkingMenuProps) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [levels, setLevels] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    // 每次打开都重新拉取：思考强度可用档位取决于当前模型，切模型后会变化
    setError(null);
    rpcAvailableThinking(cwd, sessionFile)
      .then((list) => {
        if (alive) setLevels(list);
      })
      .catch((e: unknown) => {
        if (alive) setError(String(e));
      });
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
  }, [open, cwd, sessionFile]);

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
        type="button"
        className="hint-btn with-icon"
        aria-expanded={open}
        disabled={!level}
        onClick={() => setOpen((v) => !v)}
        title={tr("思考强度")}
      >
        <BulbIcon />
        <span className="hint-btn-label">{tr("思考")}</span>
        <span className="hint-btn-value">{level || "—"}</span>
      </button>
      {open && (
        <div className="hint-pop">
          {!levels && !error && <div className="model-empty">{tr("加载中…")}</div>}
          {error && <div className="model-empty">{error}</div>}
          {(levels ?? (level ? [level] : [])).map((lv) => (
            <button
              type="button"
              key={lv}
              className={`model-item ${lv === level ? "on" : ""}`}
              onClick={() => void pick(lv)}
            >
              <span className="model-name">{lv}</span>
              {lv === level && <CheckIcon size={14} className="model-check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
