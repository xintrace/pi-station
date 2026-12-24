import { useEffect, useRef, useState } from "react";
import {
  rpcSetAutoCompaction,
  rpcSetAutoRetry,
  rpcSetFollowUpMode,
  rpcSetSteeringMode,
  rpcState,
} from "../api";
import { useT } from "../i18n";
import { ActivityIcon, AlertIcon, CheckIcon, RefreshIcon } from "./Icons";
import { SettingSelect, type SettingOption } from "./SettingSelect";

export interface SessionRuntimeTarget {
  cwd: string;
  file: string;
}

interface SessionRuntimeMenuProps {
  /** 已落盘的当前会话；草稿会话或未选中会话时传 null */
  session: SessionRuntimeTarget | null;
}

interface RuntimeState {
  autoCompaction: boolean;
  autoRetry: boolean;
  steeringMode: string;
  followUpMode: string;
}

const MODE_OPTIONS: SettingOption[] = [
  { value: "one-at-a-time", label: "逐条（one-at-a-time）", sub: "上一条送达后再处理下一条" },
  { value: "all", label: "全部（all）", sub: "本轮排队消息一次性全部送达" },
];

function isModified(rt: RuntimeState | null): boolean {
  if (!rt) return false;
  return (
    !rt.autoCompaction ||
    !rt.autoRetry ||
    (rt.steeringMode !== "" && rt.steeringMode !== "one-at-a-time") ||
    (rt.followUpMode !== "" && rt.followUpMode !== "one-at-a-time")
  );
}

/**
 * 顶栏「运行参数」入口：只改当前 pi 会话进程的 RPC 内存状态，不写 settings.json。
 * 注意：不要在关闭态预取 rpcState（可能会拉起 RPC host），只在打开浮层时读取。
 */
export function SessionRuntimeMenu({ session }: SessionRuntimeMenuProps) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [runtime, setRuntime] = useState<RuntimeState | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  // 切换会话时清掉旧会话的开关状态与圆点；关闭浮层时保留缓存以便继续显示非默认圆点
  useEffect(() => {
    setOpen(false);
    setRuntime(null);
    setError(null);
    setMsg(null);
    setBusy(null);
  }, [session?.cwd, session?.file]);

  // 成功提示短暂展示后自动消失，避免浮层高度一直抖动
  useEffect(() => {
    if (!msg) return;
    const timer = window.setTimeout(() => setMsg(null), 3200);
    return () => window.clearTimeout(timer);
  }, [msg]);

  function load() {
    if (!session) return;
    setLoading(true);
    setError(null);
    rpcState(session.cwd, session.file)
      .then((st) => {
        setRuntime({
          // get_state 在旧版本可能不返回 autoRetryEnabled；pi 的 retry.enabled 默认开启
          autoCompaction: typeof st.autoCompactionEnabled === "boolean" ? st.autoCompactionEnabled : true,
          autoRetry: typeof st.autoRetryEnabled === "boolean" ? st.autoRetryEnabled : true,
          steeringMode: typeof st.steeringMode === "string" ? st.steeringMode : "",
          followUpMode: typeof st.followUpMode === "string" ? st.followUpMode : "",
        });
      })
      .catch((e: unknown) => {
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    if (!open || !session) return;
    setMsg(null);
    load();

    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      // SettingSelect 的选项列表通过 portal 挂到 body，点击选项不算点击外部
      if (target instanceof Element && target.closest(".set-select-pop")) return;
      if (wrapRef.current && !wrapRef.current.contains(target)) setOpen(false);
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
  }, [open, session?.cwd, session?.file]);

  async function update(kind: "compaction" | "retry" | "steering" | "followUp", value: boolean | string) {
    if (!session || busy) return;
    setBusy(kind);
    setError(null);
    setMsg(null);
    try {
      if (kind === "compaction") {
        const enabled = Boolean(value);
        await rpcSetAutoCompaction(session.cwd, session.file, enabled);
        setRuntime((prev) => (prev ? { ...prev, autoCompaction: enabled } : prev));
        setMsg(tr("自动压缩已{state}（仅当前会话）", { state: enabled ? tr("开") : tr("关") }));
      } else if (kind === "retry") {
        const enabled = Boolean(value);
        await rpcSetAutoRetry(session.cwd, session.file, enabled);
        setRuntime((prev) => (prev ? { ...prev, autoRetry: enabled } : prev));
        setMsg(tr("自动重试已{state}（仅当前会话）", { state: enabled ? tr("开") : tr("关") }));
      } else if (kind === "steering") {
        const mode = String(value);
        await rpcSetSteeringMode(session.cwd, session.file, mode);
        setRuntime((prev) => (prev ? { ...prev, steeringMode: mode } : prev));
        setMsg(tr("Steer 投递方式已更新（仅当前会话）"));
      } else {
        const mode = String(value);
        await rpcSetFollowUpMode(session.cwd, session.file, mode);
        setRuntime((prev) => (prev ? { ...prev, followUpMode: mode } : prev));
        setMsg(tr("Follow-up 投递方式已更新（仅当前会话）"));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      load();
    } finally {
      setBusy(null);
    }
  }

  const modified = isModified(runtime);
  const disabled = !session;

  return (
    <div className="runtime-menu" ref={wrapRef}>
      <button
        type="button"
        className={`runtime-trigger ${open ? "on" : ""} ${modified ? "modified" : ""}`}
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={tr("会话运行参数")}
        disabled={disabled}
        title={
          disabled
            ? tr("发送首条消息后可调整会话运行参数")
            : modified
              ? tr("含非默认运行参数（仅当前会话）")
              : tr("会话运行参数（仅当前会话生效）")
        }
        onClick={() => setOpen((v) => !v)}
      >
        <ActivityIcon size={13} />
        <span>{tr("运行参数")}</span>
        {modified && <span className="runtime-dot" aria-hidden="true" />}
      </button>

      {open && session && (
        <div className="runtime-pop" role="dialog" aria-label={tr("会话运行参数")}>
          <div className="runtime-pop-head">
            <span className="runtime-pop-title">{tr("会话运行参数")}</span>
            <span className="runtime-scope-tag">{tr("仅当前会话")}</span>
            <button
              type="button"
              className="runtime-refresh-btn"
              onClick={load}
              disabled={loading || busy !== null}
              title={tr("刷新状态")}
              aria-label={tr("刷新状态")}
            >
              <RefreshIcon size={12} className={loading ? "spin" : undefined} />
            </button>
          </div>
          <div className="runtime-pop-note">
            {tr("立即作用于当前 pi 进程，不写 settings.json；重启 RPC host 后恢复默认。")}
          </div>

          {loading && !runtime && <div className="runtime-empty">{tr("正在读取当前会话状态…")}</div>}

          {error && !runtime && (
            <div className="runtime-error" role="alert">
              <AlertIcon size={13} />
              <span>{error}</span>
            </div>
          )}

          {runtime && (
            <div className="runtime-fields">
              <div className="runtime-field">
                <div className="runtime-field-top">
                  <span className="runtime-field-label">{tr("自动压缩上下文")}</span>
                  <div className="runtime-field-control">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={runtime.autoCompaction}
                      aria-label={tr("自动压缩上下文")}
                      className={`set-switch ${runtime.autoCompaction ? "on" : ""}`}
                      disabled={busy !== null}
                      onClick={() => void update("compaction", !runtime.autoCompaction)}
                    >
                      <span className="set-switch-knob" />
                    </button>
                    <span className="set-switch-text">{runtime.autoCompaction ? tr("开") : tr("关")}</span>
                    {busy === "compaction" && <span className="set-runtime-busy">{tr("设置中…")}</span>}
                  </div>
                </div>
                <div className="runtime-field-hint">
                  {tr("上下文接近窗口上限时自动总结较早对话；关闭后需要手动压缩。")}
                </div>
              </div>

              <div className="runtime-field">
                <div className="runtime-field-top">
                  <span className="runtime-field-label">{tr("临时失败自动重试")}</span>
                  <div className="runtime-field-control">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={runtime.autoRetry}
                      aria-label={tr("临时失败自动重试")}
                      className={`set-switch ${runtime.autoRetry ? "on" : ""}`}
                      disabled={busy !== null}
                      onClick={() => void update("retry", !runtime.autoRetry)}
                    >
                      <span className="set-switch-knob" />
                    </button>
                    <span className="set-switch-text">{runtime.autoRetry ? tr("开") : tr("关")}</span>
                    {busy === "retry" && <span className="set-runtime-busy">{tr("设置中…")}</span>}
                  </div>
                </div>
                <div className="runtime-field-hint">
                  {tr("请求遇到限流、网络抖动等临时错误时自动重试。")}
                </div>
              </div>

              <div className="runtime-field">
                <div className="runtime-field-top">
                  <span className="runtime-field-label">{tr("Steer 投递方式")}</span>
                  <div className="runtime-field-control runtime-select">
                    <SettingSelect
                      value={runtime.steeringMode}
                      options={MODE_OPTIONS}
                      onChange={(value) => void update("steering", value)}
                      ariaLabel={tr("当前会话 Steer 投递方式")}
                      disabled={busy !== null || !runtime.steeringMode}
                    />
                  </div>
                </div>
                <div className="runtime-field-hint">
                  {tr("运行中插话：模型运行中发送的消息，在工具调用之间送达。")}
                </div>
              </div>

              <div className="runtime-field">
                <div className="runtime-field-top">
                  <span className="runtime-field-label">{tr("Follow-up 投递方式")}</span>
                  <div className="runtime-field-control runtime-select">
                    <SettingSelect
                      value={runtime.followUpMode}
                      options={MODE_OPTIONS}
                      onChange={(value) => void update("followUp", value)}
                      ariaLabel={tr("当前会话 Follow-up 投递方式")}
                      disabled={busy !== null || !runtime.followUpMode}
                    />
                  </div>
                </div>
                <div className="runtime-field-hint">
                  {tr("结束后排队：等当前这一轮完全结束后再处理的排队消息。")}
                </div>
              </div>
            </div>
          )}

          {error && runtime && (
            <div className="runtime-error" role="alert">
              <AlertIcon size={13} />
              <span>{error}</span>
            </div>
          )}
          {msg && !error && (
            <div className="runtime-msg" role="status">
              <CheckIcon size={12} />
              <span>{msg}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
