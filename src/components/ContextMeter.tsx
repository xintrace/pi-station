import { useEffect, useMemo, useRef, useState } from "react";
import { rpcLive, rpcSessionStats, type ModelInfo, type SessionStats } from "../api";

interface ContextMeterProps {
  cwd: string;
  sessionFile: string;
  /** 模型标识（provider/modelId），用于兜底查 contextWindow */
  modelLabel?: string;
  /** 服务端从 session JSONL 解析出的当前上下文 tokens（无需启动 RPC 进程） */
  initialTokens?: number | null;
  /** 服务端解析出的 contextWindow */
  initialWindow?: number | null;
  /** 外部触发刷新（如 agent_settled 后 reloadTick 变化） */
  refreshKey?: number;
  running?: boolean;
  compacting?: boolean;
  onCompact?: () => void | Promise<void>;
}

const MODELS_CACHE_KEY = "pi-station:models";

function lookupWindowFromCache(label?: string): number | undefined {
  if (!label) return undefined;
  try {
    const raw = localStorage.getItem(MODELS_CACHE_KEY);
    if (!raw) return undefined;
    const list = JSON.parse(raw) as ModelInfo[];
    const hit = list.find((m) => label === `${m.provider}/${m.id}` || label === m.id);
    return hit?.contextWindow;
  } catch {
    return undefined;
  }
}

function fmtTokens(n: number | null | undefined): string {
  if (n == null) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function ContextMeter({
  cwd,
  sessionFile,
  modelLabel = "",
  initialTokens = null,
  initialWindow = null,
  refreshKey = 0,
  running = false,
  compacting = false,
  onCompact,
}: ContextMeterProps) {
  const [open, setOpen] = useState(false);
  const [stats, setStats] = useState<SessionStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  async function load() {
    setLoading(true);
    try {
      const data = await rpcSessionStats(cwd, sessionFile);
      setStats(data);
      setError(null);
    } catch (e: unknown) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  // 切换会话时清掉上个会话的 RPC 统计（随后自动回退到本地解析的 initialTokens）
  useEffect(() => {
    setStats(null);
    setError(null);
  }, [cwd, sessionFile]);

  // 卡片打开时，轮次结束后顺手刷新精确值
  useEffect(() => {
    if (!open || refreshKey === 0) return;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  // 首次挂载 / 切会话时：若已有 RPC host 则静默取一次精确值覆盖本地估算；没有 host 就只靠本地值，不额外起进程
  useEffect(() => {
    let alive = true;
    const timer = setTimeout(() => {
      rpcLive(sessionFile)
        .then((lv) => {
          if (!alive || !lv.host) return;
          return rpcSessionStats(cwd, sessionFile);
        })
        .then((data) => {
          if (alive && data) setStats(data);
        })
        .catch(() => {
          // 本地估算值仍然可用，忽略预热失败
        });
    }, 200);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [cwd, sessionFile]);

  useEffect(() => {
    if (!open) return;
    void load();
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 本地解析（来自 JSONL）+ RPC 精确值：哪个新用哪个
  const cu = stats?.contextUsage;
  const contextWindow = useMemo(
    () => cu?.contextWindow ?? initialWindow ?? lookupWindowFromCache(modelLabel) ?? null,
    [cu?.contextWindow, initialWindow, modelLabel],
  );
  const tokens = cu?.tokens !== undefined ? cu.tokens : initialTokens;
  const percent =
    tokens != null && contextWindow
      ? Math.round((tokens / contextWindow) * 100)
      : null;
  const label = percent != null ? `上下文 ${percent}%` : "上下文";

  return (
    <div className="hint-menu" ref={wrapRef}>
      <button
        className="hint-btn"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title="上下文窗口占用与会话统计"
      >
        {label}
      </button>
      {open && (
        <div className="hint-pop ctx-pop">
          <div className="ctx-head">
            <span>上下文窗口</span>
            <span className="ctx-head-btns">
              {onCompact && (
                <button
                  className="ctx-refresh"
                  disabled={compacting || loading || running}
                  title="压缩历史为摘要，释放上下文窗口"
                  onClick={() => void onCompact()}
                >
                  {compacting ? "压缩中…" : "压缩"}
                </button>
              )}
              <button className="ctx-refresh" onClick={() => void load()} disabled={loading || running || compacting}>
                {loading ? "…" : "刷新"}
              </button>
            </span>
          </div>
          <div className="ctx-bar">
            <div
              className={`ctx-bar-fill ${percent != null && percent >= 80 ? "warn" : ""}`}
              style={{ width: `${Math.min(100, Math.max(0, percent ?? 0))}%` }}
            />
          </div>
          <div className="ctx-nums">
            {tokens != null && contextWindow
              ? `${fmtTokens(tokens)} / ${fmtTokens(contextWindow)}（${percent ?? "—"}%）`
              : contextWindow
                ? `上限 ${fmtTokens(contextWindow)}`
                : "暂不可用"}
          </div>
          {stats && (
            <div className="ctx-grid">
              <span>输入</span><span>{fmtTokens(stats.tokens?.input)}</span>
              <span>输出</span><span>{fmtTokens(stats.tokens?.output)}</span>
              <span>缓存读取</span><span>{fmtTokens(stats.tokens?.cacheRead)}</span>
              <span>费用</span><span>${(stats.cost ?? 0).toFixed(4)}</span>
              <span>消息</span><span>{stats.totalMessages ?? 0}</span>
              <span>工具调用</span><span>{stats.toolCalls ?? 0}</span>
            </div>
          )}
          {error && <div className="model-empty">{error}</div>}
        </div>
      )}
    </div>
  );
}
