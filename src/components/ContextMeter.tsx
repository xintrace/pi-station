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
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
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

  // 切换会话时清掉上个会话的 RPC 统计（随后自动回退到本地解析的 initialTokens）
  useEffect(() => {
    setStats(null);
    setError(null);
    setInstructions("");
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
  const tokens = cu?.tokens !== undefined ? cu.tokens : initialTokens;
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
  const label = percent != null ? tr("上下文 {percent}%", { percent }) : tr("上下文");

  return (
    <div className="hint-menu" ref={wrapRef}>
      <button
        type="button"
        className="hint-btn with-icon"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={tr("上下文窗口占用与会话统计")}
      >
        <GaugeIcon size={13} />
        {label}
        {usage && <span className="ctx-cost">{fmtCost(usage.cost)}</span>}
      </button>
      {open && (
        <div className="hint-pop ctx-pop">
          <div className="ctx-head">
            <span>{tr("上下文窗口")}</span>
            <span className="ctx-head-btns">
              {onCompact && (
                <button
                  type="button"
                  className="ctx-refresh with-icon"
                  disabled={compacting || loading || running}
                  title={tr("压缩历史为摘要，释放上下文窗口")}
                  onClick={() => void onCompact(instructions.trim() || undefined)}
                >
                  <CompressIcon size={12} />
                  {compacting ? tr("压缩中…") : tr("压缩")}
                </button>
              )}
              <button type="button" className="ctx-refresh with-icon" onClick={() => void load()} disabled={loading || running || compacting}>
                <RefreshIcon size={12} />
                {loading ? "…" : tr("刷新")}
              </button>
            </span>
          </div>
          {onCompact && (
            <input
              className="ctx-input"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder={tr("压缩关注点（可选，如：保留代码改动）")}
            />
          )}
          <div className="ctx-bar">
            <div
              className={`ctx-bar-fill ${percent != null && percent >= 80 ? "warn" : ""}`}
              style={{ width: `${Math.min(100, Math.max(0, percent ?? 0))}%` }}
            />
          </div>
          <div className="ctx-nums">
            {tokens != null && contextWindow
              ? tr("{used} / {total}（{percent}%）", { used: fmtTokens(tokens), total: fmtTokens(contextWindow), percent: percent ?? "—" })
              : contextWindow
                ? tr("上限 {total}", { total: fmtTokens(contextWindow) })
                : tr("暂不可用")}
          </div>
          {usage && (
            <div className="ctx-grid">
              <span>{tr("输入")}</span><span>{fmtTokens(usage.input)}</span>
              <span>{tr("输出")}</span><span>{fmtTokens(usage.output)}</span>
              <span>{tr("缓存读取")}</span><span>{fmtTokens(usage.cacheRead)}</span>
              <span>{tr("缓存写入")}</span><span>{fmtTokens(usage.cacheWrite)}</span>
              <span>{tr("总 tokens")}</span><span>{fmtTokens(usage.totalTokens)}</span>
              <span>{tr("费用")}</span><span title={`$${usage.cost.toFixed(6)}`}>{fmtCost(usage.cost)}</span>
              {stats && (
                <>
                  <span>{tr("消息")}</span><span>{stats.totalMessages ?? 0}</span>
                  <span>{tr("工具调用")}</span><span>{stats.toolCalls ?? 0}</span>
                </>
              )}
            </div>
          )}
          <div className="ctx-toggles">
            <button
              type="button"
              className="ctx-toggle"
              disabled={autoCompaction === null}
              onClick={() => void toggleAutoCompaction()}
              title={tr("上下文接近上限时由 pi 自动压缩")}
            >
              {tr("自动压缩：{state}", { state: autoCompaction === null ? "—" : autoCompaction ? tr("开") : tr("关") })}
            </button>
            <button
              type="button"
              className="ctx-toggle"
              disabled={autoRetry === null}
              onClick={() => void toggleAutoRetry()}
              title={tr("模型请求失败时由 pi 自动重试")}
            >
              {tr("自动重试：{state}", { state: autoRetry === null ? "—" : autoRetry ? tr("开") : tr("关") })}
            </button>
          </div>
          {error && <div className="model-empty">{error}</div>}
        </div>
      )}
    </div>
  );
}
