import { useEffect, useMemo, useRef, useState } from "react";
import { rpcAvailableModels, rpcSetModel, type ModelInfo } from "../api";

interface ModelMenuProps {
  cwd: string;
  sessionFile: string;
  /** 当前模型标识（get_state.model.id 或会话文件里的 provider/modelId） */
  label: string;
  onPicked: (modelId: string) => void;
}

export function ModelMenu({ cwd, sessionFile, label, onPicked }: ModelMenuProps) {
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    if (!models) {
      rpcAvailableModels(cwd, sessionFile)
        .then((list) => {
          if (alive) setModels(list);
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
  }, [open, models, cwd, sessionFile]);

  const filtered = useMemo(() => {
    const kw = filter.trim().toLowerCase();
    const list = models ?? [];
    if (!kw) return list;
    return list.filter((m) => `${m.name ?? ""} ${m.id} ${m.provider}`.toLowerCase().includes(kw));
  }, [models, filter]);

  async function pick(m: ModelInfo) {
    setBusy(true);
    setError(null);
    try {
      await rpcSetModel(cwd, sessionFile, m.provider, m.id);
      onPicked(m.id);
      setOpen(false);
    } catch (e: unknown) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const activeKey = label;
  const isActive = (m: ModelInfo) =>
    activeKey === m.id || activeKey === `${m.provider}/${m.id}`;

  return (
    <div className="model-menu" ref={wrapRef}>
      <button
        className="link model-btn"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title="切换模型"
      >
        {label}
      </button>
      {open && (
        <div className="model-pop">
          <input
            className="model-filter"
            autoFocus
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="搜索模型…"
          />
          <div className="model-list">
            {!models && !error && <div className="model-empty">加载中…</div>}
            {error && <div className="model-empty">{error}</div>}
            {filtered.map((m) => (
              <button
                key={`${m.provider}:${m.id}`}
                className={`model-item ${isActive(m) ? "on" : ""}`}
                disabled={busy}
                onClick={() => void pick(m)}
              >
                <span className="model-name">{m.name || m.id}</span>
                <span className="model-id">{m.provider}/{m.id}</span>
              </button>
            ))}
            {models && filtered.length === 0 && <div className="model-empty">没有匹配的模型</div>}
          </div>
        </div>
      )}
    </div>
  );
}
