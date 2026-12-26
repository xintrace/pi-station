import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../i18n";
import { extensionStatusCommand, plainAnsiLabel } from "../ansi";
import { AnsiText } from "./AnsiText";
import { PluginIcon } from "./Icons";

/** 自动弹出后的收起延时（毫秒）；悬停时暂停计时 */
const AUTO_CLOSE_MS = 4500;
/** 切换会话后的静默窗口（毫秒）：期间扩展状态回放只更新基线，不自动弹出 */
const SWITCH_QUIET_MS = 2500;
/** 静默窗口最长顺延上限（毫秒），避免持续变化导致永不提醒 */
const SWITCH_QUIET_MAX_MS = 5000;

/**
 * 扩展状态指示器：右下角显示一个「扩展图标 + 数量」；
 * 扩展状态有更新时自动弹出列表提示，几秒后自动收起（悬停暂停）；
 * 点击可手动固定展开/收起，点击外部 / Esc 关闭；支持 ANSI 颜色与 command: 命令按钮。
 */
export function ExtStatusBar({ items, scopeKey, onRunCommand }: {
  items: [string, string][];
  /** 当前会话标识：切换会话时只重建基线，不触发「状态更新」自动弹出 */
  scopeKey?: string | null;
  onRunCommand?: (command: string) => void;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  /** 手动点击展开时为 true：不自动收起，直到用户再次点击或点击外部关闭 */
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);

  const sorted = useMemo(() => [...items].sort((a, b) => a[0].localeCompare(b[0])), [items]);
  const cells = useMemo(() => sorted.map(([key, value]) => {
    const command = extensionStatusCommand(key);
    const label = plainAnsiLabel(value);
    if (command) {
      return { key, command, label: label.replace(/\s+/g, " ").trim() || command };
    }
    return { key, text: label ? value : "", plain: label };
  }).filter((c) => (c.command ? Boolean(c.label) : Boolean(c.plain))), [sorted]);

  // 用纯文本签名识别「状态真的变了」，避免 items 每次渲染新数组导致重复弹出
  const signature = useMemo(
    () => cells.map((c) => `${c.key}\u0000${c.command ? c.label : c.plain}`).join("\u0001"),
    [cells],
  );
  const lastSignatureRef = useRef<string | null>(null);
  const lastScopeRef = useRef<string | null | undefined>(scopeKey);
  /** 静默窗口截止时间：切换会话后状态回放期间不自动弹出 */
  const quietUntilRef = useRef(0);
  const quietStartRef = useRef(0);
  const hasCells = cells.length > 0;

  // 状态变化时自动弹出提示；首次挂载 / 切换会话时只记录基线，不主动打扰
  useEffect(() => {
    const now = Date.now();
    if (lastScopeRef.current !== scopeKey) {
      lastScopeRef.current = scopeKey;
      lastSignatureRef.current = null;
      quietStartRef.current = now;
      quietUntilRef.current = now + SWITCH_QUIET_MS;
      setOpen(false);
      setPinned(false);
    }
    if (!hasCells) return;
    const inQuiet = now < quietUntilRef.current;
    if (lastSignatureRef.current === null || inQuiet) {
      lastSignatureRef.current = signature;
      // 静默期内每次状态到达都顺延窗口（受上限约束），直到回放稳定
      if (inQuiet) quietUntilRef.current = Math.min(now + SWITCH_QUIET_MS, quietStartRef.current + SWITCH_QUIET_MAX_MS);
      return;
    }
    if (lastSignatureRef.current === signature) return;
    lastSignatureRef.current = signature;
    setPinned(false);
    setOpen(true);
  }, [signature, hasCells, scopeKey]);

  // 自动收起：手动固定展开、鼠标悬停时不关闭；状态变化时通过 signature 重新计时
  useEffect(() => {
    if (!open || pinned || hovered) return;
    void signature; // 新状态到达会改变 signature，从而重置下方定时器
    const timer = window.setTimeout(() => setOpen(false), AUTO_CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [open, pinned, hovered, signature]);

  // 点击外部 / Esc 关闭（手动展开与自动弹出均适用）
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setPinned(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        setPinned(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (cells.length === 0) return null;
  const summary = cells.map((c) => (c.command ? `${c.command} (${c.label})` : `${c.key}: ${c.plain}`)).join("\n");

  return (
    <span
      className="ext-status-wrap"
      ref={wrapRef}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        className={`ext-status-btn ${open ? "on" : ""}`}
        title={`${tr("扩展状态（{n} 项）", { n: cells.length })}\n${tr(pinned ? "点击固定展开 / 收起扩展状态" : "点击查看扩展状态")}\n\n${summary}`}
        aria-label={tr("扩展状态")}
        aria-expanded={open}
        onClick={() => {
          setOpen((prev) => {
            const next = !prev;
            setPinned(next);
            return next;
          });
        }}
      >
        <PluginIcon size={13} />
        <span className="ext-status-count">{cells.length}</span>
      </button>
      {open && (
        <div className="ext-status-pop auto" role="status">
          {cells.map((c) => (
            <div key={c.key} className="ext-status-row" title={c.command ? tr("点击执行 {cmd}", { cmd: c.command }) : `${c.key}: ${c.plain}`}>
              {c.command ? (
                <>
                  <span className="ext-status-key">{tr("扩展命令")}</span>
                  <span className="ext-status-val">
                    <button
                      type="button"
                      className="ext-status-cmd"
                      onClick={() => {
                        setOpen(false);
                        setPinned(false);
                        onRunCommand?.(c.command!);
                      }}
                    >
                      {c.label}
                    </button>
                  </span>
                </>
              ) : (
                <>
                  <span className="ext-status-key">{c.key}</span>
                  <span className="ext-status-val"><AnsiText text={c.text ?? ""} /></span>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </span>
  );
}
