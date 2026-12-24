import { useEffect, useRef, useState } from "react";
import { rpcSessionStats, type SessionStats } from "../api";

interface ContextMeterProps {
  cwd: string;
  sessionFile: string;
  /** 外部触发刷新（如 agent_settled 后 reloadTick 变化） */
  refreshKey?: number;
  running?: boolean;
}

function fmtTokens(n: number | null | undefined): string {
  if (n == null) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function ContextMeter({ cwd, sessionFile, refreshKey = 0, running = false }: ContextMeterProps) {
  const [open, setOpen] = useState(false);
  const [stats, setStats] = useState<SessionStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const dirtyRef = useRef(true);

  async function load() {
    setLoading(true);
    try {
      const data = await rpcSessionStats(cwd, sessionFile);
      setStats(data);
      setError(null);
      dirtyRef.current = false;
    } catch (e: unknown) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  // 切换会话时清空旧数据
  useEffect(() => {
    setStats(null);
    setError(null);
    dirtyRef.current = true;
  }, [cwd, sessionFile]);

  // 轮次结束后，如果卡片开着就顺手刷新
  useEffect(() => {
    if (!open || dirtyRef.current) return;
    dirtyRef.current = true;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  useEffect(() => {
    if (!open) return;
    if (dirtyRef.current) void load();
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

  const cu = stats?.contextUsage;
  const percent = cu?.percent != null ? Math.round(cu.percent) : null;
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
            <button className="ctx-refresh" onClick={() => void load()} disabled={loading || running}>
              {loading ? "…" : "刷新"}
            </button>
          </div>
          <div className="ctx-bar">
            <div
              className={`ctx-bar-fill ${percent != null && percent >= 80 ? "warn" : ""}`}
              style={{ width: `${Math.min(100, Math.max(0, percent ?? 0))}%` }}
            />
          </div>
          <div className="ctx-nums">
            {cu && cu.tokens != null
              ? `${fmtTokens(cu.tokens)} / ${fmtTokens(cu.contextWindow)}（${percent ?? "—"}%）`
              : `上限 ${fmtTokens(cu?.contextWindow)}`}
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
