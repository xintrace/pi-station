import { useEffect, useRef, useState } from "react";
import type { SessionSummary } from "../types";
import { MoreIcon, PanelLeftIcon, PlusIcon, SearchIcon } from "./Icons";

interface SidebarProps {
  sessions: SessionSummary[];
  activeId: string | null;
  onSelect: (session: SessionSummary) => void;
  onNew: () => void;
  onNewIn: (cwd: string) => void;
  onToggleArchive: (session: SessionSummary) => void;
  onRenameSession: (session: SessionSummary) => void;
  onExportSession: (session: SessionSummary) => void;
  onCloneSession: (session: SessionSummary) => void;
  onCollapse?: () => void;
}

const COLLAPSE_KEY = "pi-station:collapsed-projects";
const ORDER_KEY = "pi-station:project-order";

function loadProjectOrder(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(ORDER_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function loadCollapsed(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? "{}") || {};
  } catch {
    return {};
  }
}

function projectOf(cwd: string | null): string {
  if (!cwd) return "未知项目";
  const parts = cwd.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

export function Sidebar({
  sessions,
  activeId,
  onSelect,
  onNew,
  onNewIn,
  onToggleArchive,
  onRenameSession,
  onExportSession,
  onCloneSession,
  onCollapse,
}: SidebarProps) {
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(loadCollapsed);
  const [showArchived, setShowArchived] = useState(false);
  const [projectOrder, setProjectOrder] = useState<string[]>(loadProjectOrder);
  const [dragCwd, setDragCwd] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ s: SessionSummary; x: number; y: number } | null>(null);
  const dragCwdRef = useRef<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ cwd: string; pos: "before" | "after" } | null>(null);

  useEffect(() => {
    try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(collapsed)); } catch {}
  }, [collapsed]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (archivedSessionsEmpty() && !query.trim()) setShowArchived(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, query]);

  const kw = query.trim().toLowerCase();
  const activeSessions = sessions.filter((s) => !s.archived);
  const archivedSessions = sessions.filter((s) => s.archived);

  const matches = (s: SessionSummary) =>
    !kw || s.name.toLowerCase().includes(kw) || (s.cwd ?? "").toLowerCase().includes(kw);

  // 按项目分组（未归档）
  const groups = new Map<string, SessionSummary[]>();
  for (const s of activeSessions) {
    if (!matches(s)) continue;
    const key = s.cwd ?? s.file;
    const list = groups.get(key);
    if (list) list.push(s);
    else groups.set(key, [s]);
  }

  function archivedSessionsEmpty() {
    return sessions.filter((s) => s.archived).length === 0;
  }

  // 自定义排序：order 中的目录优先按其顺序排列，未排过的按最近会话活跃顺序排在后面
  const orderedEntries: [string, SessionSummary[]][] = (() => {
    const entries = [...groups.entries()];
    if (projectOrder.length === 0) return entries;
    const idx = new Map(projectOrder.map((k, i) => [k, i]));
    return entries.sort((a, b) => {
      const ia = idx.get(a[0]);
      const ib = idx.get(b[0]);
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return 0;
    });
  })();

  function onDropProject(targetCwd: string, pos: "before" | "after") {
    const source = dragCwdRef.current ?? dragCwd;
    dragCwdRef.current = null;
    setDropTarget(null);
    setDragCwd(null);
    if (!source || source === targetCwd) return;
    // 基于未过滤的全部分组顺序重排，避免筛选时拖动弄乱隐藏项
    const allKeys: string[] = [];
    for (const s of activeSessions) {
      const k = s.cwd ?? s.file;
      if (!allKeys.includes(k)) allKeys.push(k);
    }
    const idxOf = new Map(projectOrder.map((k, i) => [k, i]));
    allKeys.sort((a, b) => {
      const ia = idxOf.get(a);
      const ib = idxOf.get(b);
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return 0;
    });
    const from = allKeys.indexOf(source);
    if (from === -1) return;
    allKeys.splice(from, 1);
    let to = allKeys.indexOf(targetCwd);
    if (to === -1) to = allKeys.length;
    if (pos === "after") to += 1;
    allKeys.splice(to, 0, source);
    setProjectOrder(allKeys);
    try { localStorage.setItem(ORDER_KEY, JSON.stringify(allKeys)); } catch {}
  }

  const filteredArchived = archivedSessions.filter(matches);

  function toggleProject(key: string) {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function openMenu(s: SessionSummary, x: number, y: number) {
    setMenu({ s, x, y });
  }

  function renderSessionRow(s: SessionSummary, inArchived: boolean) {
    const isActive = s.id === activeId;
    return (
      <div
        key={s.id}
        className="session-row"
        onContextMenu={(e) => {
          e.preventDefault();
          openMenu(s, e.clientX, e.clientY);
        }}
      >
        <button
          className={`session ${s.running && !inArchived ? "running" : "idle"} ${isActive ? "active" : ""}`}
          onClick={() => onSelect(s)}
          title={s.cwd ?? ""}
        >
          <span className="session-name">{s.name}</span>
          <span className="mark" />
        </button>
        <button
          className="session-more"
          title="会话菜单（也可右键）"
          aria-label={`会话菜单 ${s.name}`}
          onClick={(e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            openMenu(s, r.right, r.bottom + 2);
          }}
        >
          <MoreIcon />
        </button>
      </div>
    );
  }

  return (
    <aside className="sidebar" aria-label="会话列表">
      <div className="sb-top-row">
        <button className="new-btn" onClick={onNew}>
          <span className="plus"><PlusIcon /></span>
          新会话
        </button>
        {!searchOpen && !query && (
          <button
            className="icon-btn search-toggle"
            aria-label="筛选会话"
            title="筛选会话 (⌘F)"
            onClick={() => setSearchOpen(true)}
          >
            <SearchIcon />
          </button>
        )}
        {onCollapse && (
          <button
            className="icon-btn sb-collapse-btn"
            aria-label="收起侧边栏"
            title="收起侧边栏 (⌘B)"
            onClick={onCollapse}
          >
            <PanelLeftIcon />
          </button>
        )}
      </div>
      {(searchOpen || query) && (
        <div className="sb-search">
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onBlur={() => {
              if (!query.trim()) setSearchOpen(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setQuery("");
                setSearchOpen(false);
              } else if (e.key === "Enter" && document.querySelector('.sidebar .session')) {
                const first = document.querySelector('.sidebar .session') as HTMLButtonElement | null;
                first?.click();
              }
            }}
            placeholder="筛选会话…"
            aria-label="筛选会话"
          />
          {query && (
            <button
              className="sb-search-clear"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setQuery("");
                setSearchOpen(false);
              }}
              aria-label="清空筛选"
            >
              ×
            </button>
          )}
        </div>
      )}

      <div className="list">
        {orderedEntries.map(([cwd, list]) => {
          const project = projectOf(list[0]?.cwd ?? null);
          const isCollapsed = !kw && Boolean(collapsed[cwd]);
          const dropClass =
            dropTarget?.cwd === cwd
              ? dropTarget.pos === "before" ? " drop-before" : " drop-after"
              : "";
          return (
            <div
              key={cwd}
              className={`project-group${dropClass}`}
              onDragOver={(e) => {
                if (!dragCwdRef.current) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                const rect = e.currentTarget.getBoundingClientRect();
                const pos = e.clientY < rect.top + Math.min(rect.height / 2, 24) ? "before" : "after";
                if (dropTarget?.cwd !== cwd || dropTarget.pos !== pos) setDropTarget({ cwd, pos });
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const pos = dropTarget?.cwd === cwd ? dropTarget.pos : "before";
                onDropProject(cwd, pos);
              }}
            >
              <div
                className={`repo ${isCollapsed ? "collapsed" : ""} ${dragCwd === cwd ? "dragging" : ""}`}
                draggable
                title={`${cwd}${isCollapsed ? "（已收起，点击展开）" : "（点击收起，按住可拖动排序）"}`}
                onClick={() => toggleProject(cwd)}
                onDragStart={(e) => {
                  dragCwdRef.current = cwd;
                  setDragCwd(cwd);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", cwd);
                }}
                onDragEnd={() => {
                  dragCwdRef.current = null;
                  setDragCwd(null);
                  setDropTarget(null);
                }}
              >
                <span className="repo-caret">{isCollapsed ? "▸" : "▾"}</span>
                <span className="repo-name">{project}</span>
                <button
                  className="repo-add"
                  title={`在 ${project} 新建会话`}
                  aria-label={`在 ${project} 新建会话`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onNewIn(cwd);
                  }}
                >
                  <PlusIcon />
                </button>
              </div>
              {!isCollapsed && list.map((s) => renderSessionRow(s, false))}
            </div>
          );
        })}
        {activeSessions.length === 0 && !kw && <div className="repo">暂无会话</div>}
        {kw && groups.size === 0 && filteredArchived.length === 0 && (
          <div className="repo">没有匹配的会话</div>
        )}
      </div>

      {(archivedSessions.length > 0 || showArchived) && (
        <div className="sb-archived">
          <button className="sb-archived-head" onClick={() => setShowArchived((v) => !v)} aria-expanded={showArchived}>
            <span className="repo-caret">{showArchived ? "▾" : "▸"}</span>
            <span>已归档</span>
            <span className="sb-archived-count">{archivedSessions.length}</span>
          </button>
          {showArchived && (
            <div className="sb-archived-list">
              {filteredArchived.map((s) => renderSessionRow(s, true))}
              {filteredArchived.length === 0 && <div className="sb-archived-empty">无匹配归档</div>}
            </div>
          )}
        </div>
      )}

      {menu && (
        <div
          className="menu-backdrop"
          onMouseDown={() => setMenu(null)}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu(null);
          }}
        >
          <div
            className="ctx-menu"
            role="menu"
            style={{
              left: Math.max(8, Math.min(menu.x, window.innerWidth - 176)),
              top: Math.max(8, Math.min(menu.y, window.innerHeight - 196)),
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "Escape") setMenu(null);
            }}
          >
            <button
              className="ctx-menu-item"
              role="menuitem"
              onClick={() => {
                const s = menu.s;
                setMenu(null);
                onRenameSession(s);
              }}
            >
              重命名
            </button>
            <button
              className="ctx-menu-item"
              role="menuitem"
              onClick={() => {
                const s = menu.s;
                setMenu(null);
                onExportSession(s);
              }}
            >
              导出 HTML
            </button>
            <button
              className="ctx-menu-item"
              role="menuitem"
              onClick={() => {
                const s = menu.s;
                setMenu(null);
                onCloneSession(s);
              }}
            >
              克隆为新会话
            </button>
            <div className="ctx-menu-sep" />
            <button
              className="ctx-menu-item"
              role="menuitem"
              onClick={() => {
                const s = menu.s;
                setMenu(null);
                onToggleArchive(s);
              }}
            >
              {menu.s.archived ? "取消归档" : "归档会话"}
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}
