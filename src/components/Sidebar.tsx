import type { Session } from "../demo-data";

interface SidebarProps {
  sessions: Session[];
  activeId: string | null;
  onSelect: (session: Session) => void;
  onNew: () => void;
}

export function Sidebar({ sessions, activeId, onSelect, onNew }: SidebarProps) {
  const repos = [...new Set(sessions.map((s) => s.repo))];

  return (
    <aside className="sidebar" aria-label="会话列表">
      <button className="new-btn" onClick={onNew}>
        <span className="plus">＋</span>
        新会话
      </button>
      <div className="list">
        {repos.map((repo) => (
          <div key={repo}>
            <div className="repo">{repo}</div>
            {sessions
              .filter((s) => s.repo === repo)
              .map((s) => (
                <button
                  key={s.id}
                  className={`session ${s.state} ${s.id === activeId ? "active" : ""}`}
                  onClick={() => onSelect(s)}
                >
                  {s.title}
                  <span className="mark" />
                </button>
              ))}
          </div>
        ))}
      </div>
    </aside>
  );
}
