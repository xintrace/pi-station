import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { ChevronDownIcon, GitBranchIcon, PencilIcon } from "./Icons";
import type { BranchView } from "./ChatThread";
import { useT } from "../i18n";

interface SessionBranchMenuProps {
  branches: BranchView[];
  viewedBranch: BranchView | null;
  viewingHistory: boolean;
  /** 当前会话标识：切换会话时自动收起菜单 */
  sessionKey: string;
  canRename: boolean;
  onSelectBranch: (leafId: string | null) => void;
  onRename: () => void;
}

/** 挂在会话标题旁的分支切换下拉：用 portal 渲染到 body，避免被标签栏 overflow 裁剪 */
export function SessionBranchMenu({
  branches,
  viewedBranch,
  viewingHistory,
  sessionKey,
  canRename,
  onSelectBranch,
  onRename,
}: SessionBranchMenuProps) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  function close(returnFocus = false) {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  }

  function showPopup() {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(320, window.innerWidth - 16);
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
    setPos({ left, top: rect.bottom + 4, width });
    setOpen(true);
  }

  useEffect(() => {
    setOpen(false);
  }, [sessionKey]);

  useEffect(() => {
    if (!open) return;
    const focusTimer = window.setTimeout(() => {
      const activeItem = popRef.current?.querySelector<HTMLButtonElement>("button.on");
      const firstItem = popRef.current?.querySelector<HTMLButtonElement>("button[role='menuitem']");
      (activeItem ?? firstItem)?.focus();
    }, 0);
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close(true);
      }
    };
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && popRef.current?.contains(target)) return;
      close();
    };
    const onResize = () => close();
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  const popStyle: CSSProperties | undefined = pos
    ? { position: "fixed", left: pos.left, top: pos.top, width: pos.width, zIndex: 320 }
    : undefined;

  return (
    <>
      <button
        type="button"
        ref={triggerRef}
        className={`main-branch-trigger ${viewingHistory ? "history" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={viewingHistory ? tr("历史分支（只读）：{name}", { name: viewedBranch?.name ?? "" }) : tr("切换查看会话分支")}
        title={
          viewingHistory
            ? `${viewedBranch?.name ?? tr("分支")} · ${tr("正在查看历史分支（只读），点击切换")}`
            : tr("切换查看会话分支")
        }
        onClick={(e) => {
          e.stopPropagation();
          if (open) close();
          else showPopup();
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            showPopup();
          }
        }}
      >
        {viewingHistory && (
          <>
            <GitBranchIcon size={11} />
            <span className="main-branch-pill-name">{viewedBranch?.name ?? tr("分支")}</span>
          </>
        )}
        <ChevronDownIcon size={12} />
      </button>
      {open &&
        pos &&
        createPortal(
          <div ref={popRef} className="main-branch-menu" role="menu" aria-label={tr("切换查看会话分支")} style={popStyle}>
            {viewingHistory && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="main-branch-menu-item return"
                  onClick={() => {
                    close();
                    onSelectBranch(null);
                  }}
                >
                  <span className="main-branch-menu-name">{tr("回到当前分支")}</span>
                </button>
                <div className="main-branch-menu-divider" />
              </>
            )}
            {branches.map((b) => (
              <button
                key={b.leafId}
                type="button"
                role="menuitem"
                title={b.name}
                className={`main-branch-menu-item ${viewedBranch?.leafId === b.leafId ? "on" : ""}`}
                onClick={() => {
                  close();
                  onSelectBranch(b.active ? null : b.leafId);
                }}
              >
                <span className="main-branch-menu-name">{b.name}</span>
                {b.active && <span className="branch-tag">{tr("当前")}</span>}
              </button>
            ))}
            {canRename && (
              <>
                <div className="main-branch-menu-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="main-branch-menu-item muted"
                  onClick={() => {
                    close();
                    onRename();
                  }}
                >
                  <PencilIcon size={12} />
                  <span className="main-branch-menu-name">{tr("重命名会话")}</span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
