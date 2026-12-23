import type { SessionSummary } from "../types";

interface SidebarProps {
  sessions: SessionSummary[];
  activeId: string | null;
  onSelect: (session: SessionSummary) => void;
  onNew: () => void;
  onNewIn: (cwd: string) => void;
  creating?: boolean;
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
  creating = false,
}: SidebarProps) {
  // 按 cwd 分组，项目名只是显示用
  const groups = new Map<string, SessionSummary[]>();
  for (const s of sessions) {
    const key = s.cwd ?? s.file;
    const list = groups.get(key);
    if (list) list.push(s);
    else groups.set(key, [s]);
  }

  return (
    <aside className="sidebar" aria-label="会话列表">
      <button className="new-btn" disabled={creating} onClick={onNew}>
        <span className="plus">＋</span>
        {creating ? "新建中…" : "新会话"}
      </button>
      <div className="list">
        {[...groups.entries()].map(([cwd, list]) => {
          const project = projectOf(list[0]?.cwd ?? null);
          return (
            <div key={cwd}>
              <div className="repo" title={cwd}>
                <span className="repo-name">{project}</span>
                <button
                  className="repo-add"
                  title={`在 ${project} 新建会话`}
                  aria-label={`在 ${project} 新建会话`}
                  onClick={() => onNewIn(cwd)}
                >
                  ＋
                </button>
              </div>
              {list.map((s) => (
                <button
                  key={s.id}
                  className={`session ${s.running ? "running" : "idle"} ${s.id === activeId ? "active" : ""}`}
                  onClick={() => onSelect(s)}
                  title={s.cwd ?? ""}
                >
                  {s.name}
                  <span className="mark" />
                </button>
              ))}
            </div>
          );
        })}
        {sessions.length === 0 && <div className="repo">暂无会话</div>}
      </div>
    </aside>
  );
}
