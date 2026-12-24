import { useEffect, useMemo, useRef, useState } from "react";
import { rpcAvailableModels, rpcSetModel, type ModelInfo } from "../api";
import { SparkleIcon } from "./Icons";

const STORAGE_KEY = "pi-station:models";

// 上次打开菜单时拿到的模型列表：用于初始展示可读模型名，避免每次切会话都启动 RPC host
function readCachedModels(): ModelInfo[] | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const list = JSON.parse(raw) as ModelInfo[];
    return Array.isArray(list) && list.length > 0 ? list : null;
  } catch {
    return null;
  }
}

function saveCachedModels(list: ModelInfo[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch {
    // 隐私模式或存储满时忽略
  }
}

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
  const [models, setModels] = useState<ModelInfo[] | null>(() => readCachedModels());
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  // 首次使用（还没有本地缓存）时后台拉一次模型列表，保证一开始就显示可读名称
  useEffect(() => {
    if (models || !cwd || !sessionFile) return;
    let alive = true;
    rpcAvailableModels(cwd, sessionFile)
      .then((list) => {
        if (!alive || list.length === 0) return;
        setModels(list);
        saveCachedModels(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [models, cwd, sessionFile]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    rpcAvailableModels(cwd, sessionFile)
      .then((list) => {
        if (!alive || list.length === 0) return;
        setModels(list);
        setError(null);
        saveCachedModels(list);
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

  const filtered = useMemo(() => {
    const kw = filter.trim().toLowerCase();
    const list = models ?? [];
    if (!kw) return list;
    return list.filter((m) => `${m.name ?? ""} ${m.id} ${m.provider}`.toLowerCase().includes(kw));
  }, [models, filter]);

  // 当前模型名：优先取列表里的可读 name；没有列表时显示完整 provider/modelId，避免丢掉供应商
  const shortLabel = useMemo(() => {
    const hit = models?.find((m) => label === m.id || label === `${m.provider}/${m.id}`);
    if (hit) return hit.name || hit.id;
    return label;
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
        className="hint-btn with-icon"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={label ? `当前模型：${label}` : "切换模型"}
        disabled={!label}
      >
        <SparkleIcon />
        <span className="hint-btn-text">{shortLabel || "模型"}</span>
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
