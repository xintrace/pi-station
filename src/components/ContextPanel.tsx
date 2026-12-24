import { useEffect, useState } from "react";
import { fsList, gitDiff, gitStatus, type FsEntry, type GitStatus } from "../api";
import { FileViewer } from "./FileViewer";
import { DownloadIcon, PencilIcon } from "./Icons";

type TabId = "files" | "diff" | "terminal";

const TABS: { id: TabId; label: string }[] = [
  { id: "files", label: "文件" },
  { id: "diff", label: "Diff" },
  { id: "terminal", label: "终端" },
];

interface FileRowProps {
  name: string;
  path: string;
  dir?: boolean;
  tag?: string;
  active?: boolean;
  onOpen: (path: string) => void;
}

function FileRow({ name, path, dir, tag, active, onOpen }: FileRowProps) {
  return (
    <button
      className={`file-row ${active ? "active" : ""}`}
      onClick={() => onOpen(path)}
    >
      <span className="file-name">
        {dir ? `${name}/` : name}
      </span>
      {tag && <span className="tag">{tag}</span>}
    </button>
  );
}

interface ContextPanelProps {
  open: boolean;
  cwd: string | null;
  onRename?: () => void;
  onExport?: () => void;
  canRename?: boolean;
}

export function ContextPanel({ open, cwd, onRename, onExport, canRename = false }: ContextPanelProps) {
  const [tab, setTab] = useState<TabId>("files");
  const [dir, setDir] = useState("");
  const [entries, setEntries] = useState<FsEntry[] | null>(null);
  const [fsError, setFsError] = useState<string | null>(null);
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [diff, setDiff] = useState<string | null>(null);
  const [diffPath, setDiffPath] = useState<string | null>(null);

  // 目录内容
  useEffect(() => {
    if (!cwd) return;
    let alive = true;
    fsList(cwd, dir)
      .then((list) => {
        if (alive) {
          setEntries(list);
          setFsError(null);
        }
      })
      .catch((e: unknown) => {
        if (alive) {
          setEntries([]);
          setFsError(String(e));
        }
      });
    return () => {
      alive = false;
    };
  }, [cwd, dir]);

  // git 状态
  useEffect(() => {
    if (!cwd) return;
    let alive = true;
    gitStatus(cwd)
      .then((s) => {
        if (alive) setStatus(s);
      })
      .catch(() => {
        if (alive) setStatus(null);
      });
    return () => {
      alive = false;
    };
  }, [cwd]);

  // diff 内容
  useEffect(() => {
    if (!cwd || tab !== "diff" || !diffPath) return;
    let alive = true;
    gitDiff(cwd, diffPath)
      .then((d) => {
        if (alive) setDiff(d);
      })
      .catch(() => {
        if (alive) setDiff("");
      });
    return () => {
      alive = false;
    };
  }, [cwd, tab, diffPath]);

  function openRow(path: string, isDir: boolean) {
    if (isDir) {
      setDir(path);
      return;
    }
    setDiffPath(path);
    if (tab === "diff") setDiff(null);
  }

  const parentDir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
  const changedFiles = status ? Object.entries(status.files) : [];
  const currentDiffFile = diffPath ?? (changedFiles[0]?.[0] ?? null);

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
            {t.id === "diff" && changedFiles.length > 0 && (
              <span className="tab-count">{changedFiles.length}</span>
            )}
          </button>
        ))}
        <span className="tabs-spacer" />
        {canRename && onRename && (
          <button className="icon-btn sm" onClick={onRename} title="重命名会话" aria-label="重命名会话">
            <PencilIcon />
          </button>
        )}
        {onExport && (
          <button className="icon-btn sm" onClick={onExport} title="导出 HTML" aria-label="导出 HTML">
            <DownloadIcon />
          </button>
        )}
      </div>
      <div className="panel-body">
        {tab === "files" && (
          <div className="pane active">
            {!cwd && <div className="empty">未选择会话</div>}
            {cwd && (
              <>
                <div className="path-bar">
                  {dir ? (
                    <button className="path-up" onClick={() => setDir(parentDir)} aria-label="上一级">
                      ↑
                    </button>
                  ) : (
                    <span className="path-root">/</span>
                  )}
                  <span className="path-text">{dir || "."}</span>
                </div>
                {fsError && <div className="empty">{fsError}</div>}
                {!fsError &&
                  entries?.map((e) => (
                    <FileRow
                      key={e.name}
                      name={e.name}
                      path={dir ? `${dir}/${e.name}` : e.name}
                      dir={e.dir}
                      tag={status?.files[dir ? `${dir}/${e.name}` : e.name]}
                      active={diffPath === (dir ? `${dir}/${e.name}` : e.name)}
                      onOpen={(p) => openRow(p, e.dir)}
                    />
                  ))}
                {entries && entries.length === 0 && <div className="empty">空目录</div>}
                {diffPath && <FileViewer cwd={cwd} path={diffPath} />}
              </>
            )}
          </div>
        )}

        {tab === "diff" && (
          <div className="pane active">
            {!cwd && <div className="empty">未选择会话</div>}
            {cwd && changedFiles.length === 0 && (
              <div className="empty">工作区干净{status?.branch ? `（${status.branch}）` : ""}</div>
            )}
            {cwd && changedFiles.length > 0 && (
              <>
                <div className="change-list">
                  {changedFiles.map(([p, code]) => (
                    <button
                      key={p}
                      className={`change-row ${diffPath === p ? "active" : ""}`}
                      onClick={() => {
                        setDiffPath(p);
                        setDiff(null);
                      }}
                    >
                      <span className="change-code">{code}</span>
                      <span className="change-path">{p}</span>
                    </button>
                  ))}
                </div>
                <div className="diff-head">
                  <span>{currentDiffFile}</span>
                </div>
                <div className="diff-view">
                  {diff === null ? (
                    <div className="empty">加载中…</div>
                  ) : diff.trim() === "" ? (
                    <div className="empty">无差异</div>
                  ) : (
                    diff.split("\n").map((line, i) => (
                      <div
                        key={i}
                        className={`diff-line ${
                          line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx"
                        }`}
                      >
                        {line}
                      </div>
                    ))
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {tab === "terminal" && (
          <div className="pane active">
            <div className="empty">
              <div className="code">{cwd ?? "未选择会话"}</div>
              <div>终端连接后在此显示</div>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
