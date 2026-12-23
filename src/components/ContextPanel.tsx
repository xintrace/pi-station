import { useState } from "react";

type TabId = "files" | "diff" | "terminal";

const TABS: { id: TabId; label: string }[] = [
  { id: "files", label: "文件" },
  { id: "diff", label: "Diff" },
  { id: "terminal", label: "终端" },
];

type FileEntry =
  | { folder: string; name?: undefined; tag?: undefined; active?: undefined }
  | { folder?: undefined; name: string; tag?: string; active?: boolean };

const FILES: FileEntry[] = [
  { folder: "src/" },
  { name: "auth/middleware.ts", tag: "M", active: true },
  { name: "auth/session.ts", tag: "M" },
  { name: "routes.ts" },
  { folder: "test/" },
  { name: "auth.test.ts", tag: "M" },
  { folder: "根目录" },
  { name: "package.json" },
  { name: "README.md" },
];

const DIFF_LINES: { n?: string; cls: "ctx" | "add" | "del"; text: string }[] = [
  { cls: "ctx", text: "  const token = extractToken(req);" },
  { n: "25", cls: "del", text: "- if (!token) { throw new UnauthorizedError(); }" },
  { n: "25", cls: "add", text: "+ if (!token) {" },
  { n: "26", cls: "add", text: '+   return res.status(401).json({ error: "unauthorized" });' },
  { n: "27", cls: "add", text: "+ }" },
  { n: "28", cls: "ctx", text: "  const payload = verifySession(token);" },
  { n: "26", cls: "del", text: "- req.user = payload;" },
  { n: "29", cls: "add", text: "+ if (!payload) {" },
  { n: "30", cls: "add", text: '+   return res.status(401).json({ error: "session_expired" });' },
  { n: "31", cls: "add", text: "+ }" },
  { n: "32", cls: "add", text: "+ req.user = payload;" },
];

export function ContextPanel({ open }: { open: boolean }) {
  const [tab, setTab] = useState<TabId>("files");
  const [activeFile, setActiveFile] = useState("auth/middleware.ts");

  return (
    <aside className={`panel ${open ? "open" : ""}`} aria-label="上下文面板">
      <div className="tabs">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={`tab ${tab === t.id ? "active" : ""}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="panel-body">
        {tab === "files" && (
          <div className="pane active">
            {FILES.map((f) =>
              f.folder !== undefined ? (
                <div key={f.folder} className="folder">
                  {f.folder}
                </div>
              ) : (
                <button
                  key={f.name}
                  className={`file-row ${activeFile === f.name ? "active" : ""}`}
                  onClick={() => setActiveFile(f.name)}
                >
                  {f.name}
                  {f.tag && <span className="tag">{f.tag}</span>}
                </button>
              ),
            )}
          </div>
        )}

        {tab === "diff" && (
          <div className="pane active">
            <div className="diff-head">
              <span>auth/middleware.ts</span>
              <span className="add">+12</span>
              <span className="del">−4</span>
            </div>
            <div className="diff">
              <div className="hunk">@@ -24,7 +24,10 @@</div>
              {DIFF_LINES.map((line, i) => (
                <div key={i} className={`ln ${line.cls}`}>
                  <span className="n">{line.n}</span>
                  {line.text}
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === "terminal" && (
          <div className="pane active">
            <div className="empty">
              <div className="code">acme/console · zsh</div>
              <div>终端连接后在此显示</div>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
