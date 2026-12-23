import { useEffect, useMemo, useRef, useState } from "react";
import { rpcAvailableModels, rpcSetModel, type ModelInfo } from "../api";

interface ModelMenuProps {
  cwd: string;
  sessionFile: string;
  /** 当前模型标识（get_state.model.id 或会话文件里的 provider/modelId） */
  label: string;
  onPicked: (modelId: string, provider: string) => void;
}

/** 输入框下方左下角的模型选择器：向上弹出，只显示当前模型的短名 */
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

  // 当前模型短名：优先取列表里的 name，没有再退回 id 的末段
  const shortLabel = useMemo(() => {
    const hit = models?.find((m) => label === m.id || label === `${m.provider}/${m.id}`);
    if (hit) return hit.name || hit.id;
    return label.split("/").pop() || label;
  }, [models, label]);

  async function pick(m: ModelInfo) {
    setBusy(true);
    setError(null);
    try {
      await rpcSetModel(cwd, sessionFile, m.provider, m.id);
      onPicked(m.id, m.provider);
      setOpen(false);
    } catch (e: unknown) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const isActive = (m: ModelInfo) =>
    label === m.id || label === `${m.provider}/${m.id}`;

  return (
    <div className="hint-menu" ref={wrapRef}>
      <button
        className="hint-btn"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={label ? `当前模型：${label}` : "切换模型"}
        disabled={!label}
      >
        {shortLabel || "模型"}
      </button>
      {open && (
        <div className="hint-pop model-pop">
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
