import type { SessionSummary } from "../types";

interface SidebarProps {
  sessions: SessionSummary[];
  activeId: string | null;
  onSelect: (session: SessionSummary) => void;
  onNew: () => void;
}

function projectOf(s: SessionSummary): string {
  if (!s.cwd) return s.file;
  const parts = s.cwd.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? s.cwd;
}

export function Sidebar({ sessions, activeId, onSelect, onNew }: SidebarProps) {
  const groups = new Map<string, SessionSummary[]>();
  for (const s of sessions) {
    const key = projectOf(s);
    const list = groups.get(key);
    if (list) list.push(s);
    else groups.set(key, [s]);
  }

  return (
    <aside className="sidebar" aria-label="会话列表">
      <button className="new-btn" onClick={onNew}>
        <span className="plus">＋</span>
        新会话
      </button>
      <div className="list">
        {[...groups.entries()].map(([project, list]) => (
          <div key={project}>
            <div className="repo">{project}</div>
            {list.map((s) => (
              <button
                key={s.id}
                className={`session idle ${s.id === activeId ? "active" : ""}`}
                onClick={() => onSelect(s)}
                title={s.cwd ?? ""}
              >
                {s.name}
                <span className="mark" />
              </button>
            ))}
          </div>
        ))}
        {sessions.length === 0 && <div className="repo">暂无会话</div>}
      </div>
    </aside>
  );
}
