import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchDisabledModels,
  MODELS_DISABLED_CHANGED_EVENT,
  rpcAvailableModels,
  rpcSetModel,
  type ModelInfo,
} from "../api";
import { CheckIcon, SparkleIcon } from "./Icons";
import { useT } from "../i18n";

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
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<ModelInfo[] | null>(() => readCachedModels());
  const [disabled, setDisabled] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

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

  // 挂载时拉取关闭列表，并监听设置页开关变更；本地缓存同步剔除已关闭模型，避免下次打开闪现
  useEffect(() => {
    let alive = true;
    const refresh = () => {
      fetchDisabledModels()
        .then((list) => {
          if (!alive) return;
          const next = new Set(list);
          setDisabled(next);
          setModels((prev) => {
            if (!prev) return prev;
            const filteredList = prev.filter((m) => !next.has(`${m.provider}/${m.id}`));
            saveCachedModels(filteredList);
            return filteredList;
          });
        })
        .catch(() => {});
    };
    refresh();
    window.addEventListener(MODELS_DISABLED_CHANGED_EVENT, refresh);
    return () => {
      alive = false;
      window.removeEventListener(MODELS_DISABLED_CHANGED_EVENT, refresh);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    Promise.all([fetchDisabledModels().catch(() => null), rpcAvailableModels(cwd, sessionFile)])
      .then(([disabledList, list]) => {
        if (!alive) return;
        const off = disabledList ? new Set(disabledList) : disabled;
        if (disabledList) setDisabled(off);
        const visible = list.filter((m) => !off.has(`${m.provider}/${m.id}`));
        if (visible.length === 0) return;
        setModels(visible);
        setError(null);
        saveCachedModels(visible);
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
    const list = (models ?? []).filter((m) => !disabled.has(`${m.provider}/${m.id}`));
    const matched = kw
      ? list.filter((m) => `${m.name ?? ""} ${m.id} ${m.provider}`.toLowerCase().includes(kw))
      : list;
    return [...matched].sort((a, b) => a.provider.localeCompare(b.provider));
  }, [models, filter, disabled]);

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
    <div className="hint-menu model-hint-menu" ref={wrapRef}>
      <button
        type="button"
        className="hint-btn with-icon"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={label ? tr("当前模型：{label}", { label }) : tr("切换模型")}
        disabled={!label}
      >
        <SparkleIcon />
        <span className="hint-btn-text">{shortLabel || tr("模型")}</span>
      </button>
      {open && (
        <div className="hint-pop model-pop model-menu-pop">
          <input
            ref={inputRef}
            className="model-filter"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={tr("搜索模型…")}
          />
          <div className="model-list">
            {!models && !error && <div className="model-empty">{tr("加载中…")}</div>}
            {error && <div className="model-empty">{error}</div>}
            {filtered.map((m, i) => (
              <Fragment key={`${m.provider}:${m.id}`}>
                {(i === 0 || filtered[i - 1].provider !== m.provider) && (
                  <div className="model-menu-group">
                    <span>{m.provider}</span>
                    <span>{filtered.filter((x) => x.provider === m.provider).length}</span>
                  </div>
                )}
                <button
                  type="button"
                  className={`model-item ${isActive(m) ? "on" : ""}`}
                  disabled={busy}
                  title={`${m.name || m.id} · ${m.provider}/${m.id}`}
                  onClick={() => void pick(m)}
                >
                  <span className="model-name">{m.name || m.id}</span>
                  <span className="model-id">{m.provider}/{m.id}</span>
                  {isActive(m) && <CheckIcon size={14} className="model-check" />}
                </button>
              </Fragment>
            ))}
            {models && filtered.length === 0 && <div className="model-empty">{tr("没有匹配的模型")}</div>}
          </div>
        </div>
      )}
    </div>
  );
}
