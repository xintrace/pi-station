import { useEffect, useMemo, useRef, useState } from "react";
import {
  rpcLive,
  rpcSessionStats,
  rpcSetAutoCompaction,
  rpcSetAutoRetry,
  rpcState,
  type ModelInfo,
  type SessionStats,
} from "../api";
import type { UsageTotals } from "../types";
import {
  CompressIcon,
  GaugeIcon,
  RefreshIcon,
} from "./Icons";
import { useT } from "../i18n";

interface ContextMeterProps {
  cwd: string;
  sessionFile: string;
  /** 模型标识（provider/modelId），用于兜底查 contextWindow */
  modelLabel?: string;
  /** 服务端从 session JSONL 解析出的当前上下文 tokens（无需启动 RPC 进程） */
  initialTokens?: number | null;
  /** 服务端解析出的 contextWindow */
  initialWindow?: number | null;
  /** 服务端从 JSONL 聚合的当前分支累计用量（无需 RPC 即可展示费用） */
  initialUsage?: UsageTotals | null;
  /** 外部触发刷新（如 agent_settled 后 reloadTick 变化） */
  refreshKey?: number;
  running?: boolean;
  compacting?: boolean;
  onCompact?: (instructions?: string) => void | Promise<void>;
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
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (n >= 100_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function fmtCost(n: number | null | undefined): string {
  if (n == null) return "—";
  if (n === 0) return "$0.00";
  if (n < 0.0001) return "<$0.0001";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

export function ContextMeter({
  cwd,
  sessionFile,
  modelLabel = "",
  initialTokens = null,
  initialWindow = null,
  initialUsage = null,
  refreshKey = 0,
  running = false,
  compacting = false,
  onCompact,
}: ContextMeterProps) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [stats, setStats] = useState<SessionStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [instructions, setInstructions] = useState("");
  const [compactFormOpen, setCompactFormOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [autoCompaction, setAutoCompaction] = useState<boolean | null>(null);
  const [autoRetry, setAutoRetry] = useState<boolean | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  async function load() {
    setLoading(true);
    try {
      const [data, st] = await Promise.all([
        rpcSessionStats(cwd, sessionFile),
        rpcState(cwd, sessionFile).catch(() => null),
      ]);
      setStats(data);
      if (st && typeof st.autoCompactionEnabled === "boolean") setAutoCompaction(st.autoCompactionEnabled);
      // pi 的 get_state 不返回 autoRetryEnabled（但支持 set_auto_retry）：按默认开启兜底为可点状态；已手动切换的本地状态不被刷新覆盖
      if (st && typeof st.autoRetryEnabled === "boolean") setAutoRetry(st.autoRetryEnabled);
      else setAutoRetry((prev) => prev ?? true);
      setError(null);
    } catch (e: unknown) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  async function toggleAutoCompaction() {
    if (autoCompaction === null) return;
    const next = !autoCompaction;
    setAutoCompaction(next);
    try {
      await rpcSetAutoCompaction(cwd, sessionFile, next);
    } catch (e: unknown) {
      setAutoCompaction(!next);
      setError(String(e));
    }
  }

  async function toggleAutoRetry() {
    if (autoRetry === null) return;
    const next = !autoRetry;
    setAutoRetry(next);
    try {
      await rpcSetAutoRetry(cwd, sessionFile, next);
    } catch (e: unknown) {
      setAutoRetry(!next);
      setError(String(e));
    }
  }

  // 压缩表单：确认后才发送，成功后收起并清空关注点
  async function submitCompact() {
    if (!onCompact || submitting || compacting || running) return;
    setSubmitting(true);
    try {
      await onCompact(instructions.trim() || undefined);
      setInstructions("");
      setCompactFormOpen(false);
    } finally {
      setSubmitting(false);
    }
  }

  function cancelCompact() {
    if (submitting || compacting) return;
    setCompactFormOpen(false);
  }

  // 切换会话时清掉上个会话的 RPC 统计（随后自动回退到本地解析的 initialTokens）
  useEffect(() => {
    setStats(null);
    setError(null);
    setInstructions("");
    setCompactFormOpen(false);
    setSubmitting(false);
    setAutoCompaction(null);
    setAutoRetry(null);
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
  // pi 在压缩后、下一次 assistant 响应前会返回 tokens: null，此时回退到服务端按 JSONL 估算的大小
  const tokens = cu?.tokens ?? initialTokens;
  // 会话累计用量：优先 RPC 的 get_session_stats（含消息/工具数），否则用 JSONL 聚合值
  const usage: UsageTotals | null = stats
    ? {
        input: stats.tokens?.input ?? 0,
        output: stats.tokens?.output ?? 0,
        cacheRead: stats.tokens?.cacheRead ?? 0,
        cacheWrite: stats.tokens?.cacheWrite ?? 0,
        totalTokens:
          stats.tokens?.total ??
          (stats.tokens?.input ?? 0) + (stats.tokens?.output ?? 0) + (stats.tokens?.cacheRead ?? 0) + (stats.tokens?.cacheWrite ?? 0),
        cost: stats.cost ?? 0,
      }
    : initialUsage;
  const percent =
    tokens != null && contextWindow
      ? Math.round((tokens / contextWindow) * 100)
      : null;
  const level: "ok" | "warn" | "danger" =
    percent != null && percent >= 80 ? "danger" : percent != null && percent >= 60 ? "warn" : "ok";
  const remaining = tokens != null && contextWindow != null ? Math.max(0, contextWindow - tokens) : null;
  const cacheDenom = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0;
  const cacheHit = usage && cacheDenom > 0 ? Math.round((usage.cacheRead / cacheDenom) * 100) : null;
  const compactBusy = compacting || submitting;
  const compactDisabled = compactBusy || loading || running;

  return (
    <div className="hint-menu" ref={wrapRef}>
      <button
        type="button"
        className="hint-btn with-icon"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={tr("上下文窗口占用与会话统计")}
      >
        <GaugeIcon size={14} />
        <span className="hint-btn-label">{tr("上下文")}</span>
        {percent != null && <span className="hint-btn-value">{percent}%</span>}
      </button>
      {open && (
        <div className="hint-pop ctx-pop" role="dialog" aria-label={tr("上下文窗口")}>
          <div className="ctx-head">
            <span>{tr("上下文窗口")}</span>
            <span className="ctx-head-btns">
              <button
                type="button"
                className="ctx-refresh"
                onClick={() => void load()}
                disabled={loading || running || compacting}
                title={tr("刷新统计数据")}
              >
                <RefreshIcon size={12} className={loading ? "ctx-spin" : undefined} />
                {tr("刷新")}
              </button>
            </span>
          </div>

          <div className="ctx-numline">
            <span className="ctx-num-main">
              {tokens != null && contextWindow ? (
                <>
                  {fmtTokens(tokens)}
                  <span className="ctx-num-den"> / {fmtTokens(contextWindow)}</span>
                </>
              ) : contextWindow ? (
                tr("上限 {total}", { total: fmtTokens(contextWindow) })
              ) : (
                tr("暂不可用")
              )}
            </span>
            {percent != null && <span className={`ctx-chip ${level}`}>{tr("已用 {percent}%", { percent })}</span>}
          </div>
          <div
            className="ctx-bar"
            role="progressbar"
            aria-label={tr("上下文占用")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? 0}
          >
            <div
              className={`ctx-bar-fill ${level}`}
              style={{
                width: `${Math.min(100, Math.max(0, percent ?? 0))}%`,
                minWidth: tokens != null && tokens > 0 ? 6 : undefined,
              }}
            />
          </div>
          <div className="ctx-bar-meta">
            <span>{remaining != null ? tr("剩余 {tokens}", { tokens: fmtTokens(remaining) }) : ""}</span>
            {percent != null && percent >= 80 && <span className="ctx-warn">{tr("接近上限，建议压缩")}</span>}
          </div>

          {usage && (
            <>
              <div className="ctx-divider" />
              <div className="ctx-sec-head">
                <span className="ctx-sec-title">{tr("本会话累计")}</span>
                <span className="ctx-cost" title={`$${usage.cost.toFixed(6)}`}>
                  {fmtCost(usage.cost)}
                </span>
              </div>
              <div className="ctx-metrics">
                <div className="ctx-metric"><span className="k">{tr("输入")}</span><span className="v">{fmtTokens(usage.input)}</span></div>
                <div className="ctx-metric"><span className="k">{tr("输出")}</span><span className="v">{fmtTokens(usage.output)}</span></div>
                <div className="ctx-metric"><span className="k">{tr("缓存读取")}</span><span className="v">{fmtTokens(usage.cacheRead)}</span></div>
                <div className="ctx-metric"><span className="k">{tr("缓存写入")}</span><span className="v">{fmtTokens(usage.cacheWrite)}</span></div>
                <div className="ctx-metric"><span className="k">{tr("总 tokens")}</span><span className="v">{fmtTokens(usage.totalTokens)}</span></div>
                <div className="ctx-metric">
                  <span className="k">{tr("缓存命中")}</span>
                  <span className={`v${cacheHit != null && cacheHit >= 50 ? " good" : ""}`}>
                    {cacheHit != null ? `${cacheHit}%` : "—"}
                  </span>
                </div>
                <div className="ctx-metric">
                  <span className="k">{tr("消息")}</span>
                  <span className="v">{stats ? (stats.totalMessages ?? 0) : "—"}</span>
                </div>
                <div className="ctx-metric">
                  <span className="k">{tr("工具调用")}</span>
                  <span className="v">{stats ? (stats.toolCalls ?? 0) : "—"}</span>
                </div>
              </div>
            </>
          )}

          <div className="ctx-divider" />
          <div className="ctx-switches">
            <div className="ctx-switch-row">
              <span>{tr("自动压缩")}</span>
              <button
                type="button"
                role="switch"
                className="ctx-switch"
                aria-checked={autoCompaction === true}
                aria-label={tr("自动压缩")}
                disabled={autoCompaction === null}
                onClick={() => void toggleAutoCompaction()}
                title={tr("上下文接近上限时由 pi 自动压缩（仅当前会话）")}
              >
                <span className="ctx-switch-thumb" />
              </button>
            </div>
            <div className="ctx-switch-row">
              <span>{tr("自动重试")}</span>
              <button
                type="button"
                role="switch"
                className="ctx-switch"
                aria-checked={autoRetry === true}
                aria-label={tr("自动重试")}
                disabled={autoRetry === null}
                onClick={() => void toggleAutoRetry()}
                title={tr("模型请求失败时由 pi 自动重试（仅当前会话）")}
              >
                <span className="ctx-switch-thumb" />
              </button>
            </div>
          </div>

          {onCompact && (
            <div className="ctx-compact">
              {compactFormOpen ? (
                <div className="ctx-compact-form">
                  <input
                    className="ctx-input"
                    value={instructions}
                    onChange={(e) => setInstructions(e.target.value)}
                    placeholder={tr("压缩关注点（可选，如：保留代码改动）")}
                    aria-label={tr("压缩关注点")}
                    disabled={compactBusy}
                    autoFocus
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void submitCompact();
                      }
                    }}
                  />
                  <div className="ctx-compact-actions">
                    <button type="button" className="ctx-btn-ghost" disabled={compactBusy} onClick={cancelCompact}>
                      {tr("取消")}
                    </button>
                    <button type="button" className="ctx-btn-primary" disabled={compactDisabled} onClick={() => void submitCompact()}>
                      {compactBusy ? tr("压缩中…") : tr("开始压缩")}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className="ctx-compact-btn"
                  disabled={compactDisabled}
                  onClick={() => setCompactFormOpen(true)}
                  title={tr("压缩历史为摘要，释放上下文窗口")}
                >
                  <CompressIcon size={12} />
                  {compactBusy ? tr("压缩中…") : tr("压缩上下文…")}
                </button>
              )}
            </div>
          )}

          {error && <div className="model-empty">{error}</div>}
        </div>
      )}
    </div>
  );
}
