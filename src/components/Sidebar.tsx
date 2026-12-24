import { useEffect, useState } from "react";
import type { SessionSummary } from "../types";
import { ArchiveIcon, PlusIcon } from "./Icons";

interface SidebarProps {
  sessions: SessionSummary[];
  activeId: string | null;
  onSelect: (session: SessionSummary) => void;
  onNew: () => void;
  onNewIn: (cwd: string) => void;
  onToggleArchive: (session: SessionSummary) => void;
}

const COLLAPSE_KEY = "pi-station:collapsed-projects";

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
}: SidebarProps) {
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(loadCollapsed);
  const [showArchived, setShowArchived] = useState(false);

  useEffect(() => {
    try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(collapsed)); } catch {}
  }, [collapsed]);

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

  const filteredArchived = archivedSessions.filter(matches);

  function toggleProject(key: string) {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  return (
    <aside className="sidebar" aria-label="会话列表">
      <button className="new-btn" onClick={onNew}>
        <span className="plus"><PlusIcon /></span>
        新会话
      </button>
      <div className="sb-search">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="筛选会话…"
          aria-label="筛选会话"
        />
        {query && (
          <button className="sb-search-clear" onClick={() => setQuery("")} aria-label="清空筛选">×</button>
        )}
      </div>

      <div className="list">
        {[...groups.entries()].map(([cwd, list]) => {
          const project = projectOf(list[0]?.cwd ?? null);
          const isCollapsed = !kw && Boolean(collapsed[cwd]);
          return (
            <div key={cwd}>
              <div
                className={`repo ${isCollapsed ? "collapsed" : ""}`}
                title={`${cwd}${isCollapsed ? "（已收起，点击展开）" : "（点击收起）"}`}
                onClick={() => toggleProject(cwd)}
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
              {!isCollapsed &&
                list.map((s) => (
                  <div key={s.id} className="session-row">
                    <button
                      className={`session ${s.running ? "running" : "idle"} ${s.id === activeId ? "active" : ""}`}
                      onClick={() => onSelect(s)}
                      title={s.cwd ?? ""}
                    >
                      <span className="session-name">{s.name}</span>
                      <span className="mark" />
                    </button>
                    <button
                      className="session-archive"
                      title="归档会话（移入下方「已归档」，不删除会话文件）"
                      aria-label={`归档 ${s.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleArchive(s);
                      }}
                    >
                      <ArchiveIcon />
                    </button>
                  </div>
                ))}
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
              {filteredArchived.map((s) => (
                <div key={s.id} className="session-row">
                  <button
                    className={`session ${s.id === activeId ? "active" : ""}`}
                    onClick={() => onSelect(s)}
                    title={s.cwd ?? ""}
                  >
                    <span className="session-name">{s.name}</span>
                  </button>
                  <button
                    className="session-archive unarchive"
                    title="取消归档（恢复到项目列表）"
                    aria-label={`恢复 ${s.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleArchive(s);
                    }}
                  >
                    ↺
                  </button>
                </div>
              ))}
              {filteredArchived.length === 0 && <div className="sb-archived-empty">无匹配归档</div>}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
