import { useEffect, useMemo, useRef, useState } from "react";
import { chooseDirectory, gitBranches, type GitBranches } from "../api";
import { CloseIcon, FolderIcon, GitBranchIcon } from "./Icons";
import { useT } from "../i18n";

function shortDir(cwd: string): string {
  const parts = cwd.split("/").filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

function subPath(cwd: string): string {
  const parts = cwd.split("/").filter(Boolean);
  if (parts.length <= 1) return "/";
  return `/${parts.slice(-3, -1).join("/")}/`;
}

function usePopover(open: boolean, setOpen: (v: boolean) => void, wrapRef: React.RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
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
  }, [open, setOpen, wrapRef]);
}

interface DirPickerProps {
  cwd: string;
  options: string[];
  savedDirs: string[];
  onSelect: (cwd: string) => void;
  onSaveDir: (dir: string) => void;
  onRemoveSavedDir: (dir: string) => void;
}

export function DirPicker({
  cwd,
  options,
  savedDirs,
  onSelect,
  onSaveDir,
  onRemoveSavedDir,
}: DirPickerProps) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [kw, setKw] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newPath, setNewPath] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);
  usePopover(open, setOpen, wrapRef);

  useEffect(() => {
    if (!open) { setAdding(false); setNewPath(""); setError(null); }
  }, [open]);

  const allDirs = useMemo(() => {
    const seen = new Set<string>();
    const out: { dir: string; saved: boolean }[] = [];
    for (const d of savedDirs) {
      if (!seen.has(d)) { seen.add(d); out.push({ dir: d, saved: true }); }
    }
    for (const d of options) {
      if (!seen.has(d)) { seen.add(d); out.push({ dir: d, saved: false }); }
    }
    return out;
  }, [savedDirs, options]);

  const query = kw.trim();
  const filtered = allDirs.filter((item) => !query || item.dir.toLowerCase().includes(query.toLowerCase()));
  const isPathQuery = query.startsWith("/") || query.startsWith("~");

  function choosePath(path: string) {
    const clean = path.trim().replace(/\/+$/, "") || "/";
    onSaveDir(clean);
    onSelect(clean);
    setOpen(false);
    setKw("");
  }

  async function browseNative() {
    setBusy(true);
    setError(null);
    try {
      const res = await chooseDirectory();
      if (!res.cancelled && res.path) choosePath(res.path);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="hint-menu" ref={wrapRef}>
      <button
        className="hint-btn with-icon"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={tr("工作目录：{cwd}（点击更换）", { cwd })}
      >
        <FolderIcon />
        <span>{shortDir(cwd)}</span>
      </button>
      {open && (
        <div className="hint-pop model-pop dir-pop" role="listbox" aria-label={tr("选择工作目录")}>
          <input
            className="model-filter"
            autoFocus
            value={kw}
            onChange={(e) => setKw(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (isPathQuery) choosePath(query);
                else if (filtered[0]) choosePath(filtered[0].dir);
              }
            }}
            placeholder={tr("搜索目录，或输入 / ~/ 路径回车…")}
          />
          <div className="model-list">
            {isPathQuery && (
              <button className="model-item" onClick={() => choosePath(query)}>
                <span className="model-name">{tr("添加并使用「{query}」", { query })}</span>
              </button>
            )}
            {filtered.map(({ dir, saved }) => (
              <div key={dir} className="dir-item-row">
                <button
                  className={`model-item grow ${dir === cwd ? "on" : ""}`}
                  onClick={() => choosePath(dir)}
                  title={dir}
                >
                  <span className="model-name">{shortDir(dir)}</span>
                  <span className="model-id">{subPath(dir)}</span>
                </button>
                {saved && (
                  <button
                    type="button"
                    className="dir-remove"
                    aria-label={tr("移除 {dir}", { dir })}
                    title={tr("从常用目录中移除（不删除磁盘文件）")}
                    onClick={() => onRemoveSavedDir(dir)}
                  >
                    <CloseIcon size={12} />
                  </button>
                )}
              </div>
            ))}
            {filtered.length === 0 && !isPathQuery && (
              <div className="model-empty">{tr("没有匹配目录，可输入完整路径或点下方添加")}</div>
            )}
          </div>
          {adding ? (
            <div className="dir-add-inline">
              <input
                className="dir-add-input"
                autoFocus
                value={newPath}
                spellCheck={false}
                onChange={(e) => setNewPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    const t = newPath.trim();
                    if (t) choosePath(t);
                  } else if (e.key === "Escape") {
                    e.stopPropagation();
                    setAdding(false);
                  }
                }}
                placeholder={tr("输入目录路径，如 ~/code/project")}
              />
              <div className="dir-add-actions">
                <button
                  className="dir-add-mini primary"
                  disabled={!newPath.trim()}
                  onClick={() => {
                    const t = newPath.trim();
                    if (t) choosePath(t);
                  }}
                >
                  {tr("添加")}
                </button>
                <button className="dir-add-mini" disabled={busy} onClick={() => void browseNative()}>
                  {busy ? tr("选择中…") : tr("浏览…")}
                </button>
              </div>
            </div>
          ) : (
            <button className="dir-add" onClick={() => { setAdding(true); setError(null); }}>
              {tr("＋ 添加新目录")}
            </button>
          )}
          {error && <div className="model-empty">{error}</div>}
        </div>
      )}
    </div>
  );
}

interface BranchPickerProps {
  cwd: string;
  branch: string;
  onSelect: (branch: string) => void;
}

export function BranchPicker({ cwd, branch, onSelect }: BranchPickerProps) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [kw, setKw] = useState("");
  const [gitInfo, setGitInfo] = useState<GitBranches | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  usePopover(open, setOpen, wrapRef);

  useEffect(() => {
    let alive = true;
    setGitInfo(null);
    if (!cwd) return;
    gitBranches(cwd)
      .then((info) => { if (alive) setGitInfo(info); })
      .catch(() => { if (alive) setGitInfo({ isRepo: false, current: "", branches: [] }); });
    return () => { alive = false; };
  }, [cwd]);

  if (!gitInfo || !gitInfo.isRepo) return null;

  const current = gitInfo.current;
  const shown = branch.trim() || current || tr("分支");
  const query = kw.trim();
  const branches = gitInfo.branches.filter((b) => !query || b.toLowerCase().includes(query.toLowerCase()));
  const canCreate = Boolean(query && !gitInfo.branches.includes(query) && !query.startsWith("-") && !query.includes(" "));

  function pick(b: string) {
    onSelect(b === current ? "" : b);
    setOpen(false);
    setKw("");
  }

  return (
    <div className="hint-menu" ref={wrapRef}>
      <button
        className="hint-btn with-icon"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={branch.trim() ? tr("将在发送时切到分支：{branch}", { branch: branch.trim() }) : tr("当前分支：{current}（点击切换或新建）", { current })}
      >
        <GitBranchIcon />
        <span>{shown}</span>
      </button>
      {open && (
        <div className="hint-pop branch-pop" role="listbox" aria-label={tr("选择分支")}>
          <input
            className="model-filter"
            autoFocus
            value={kw}
            onChange={(e) => setKw(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (branches.length > 0) pick(branches[0]!);
                else if (canCreate) pick(query);
              }
            }}
            placeholder={tr("筛选或输入新分支名…")}
          />
          <div className="model-list">
            {branches.map((b) => (
              <button key={b} className={`model-item row-item ${b === shown ? "on" : ""}`} onClick={() => pick(b)}>
                <span className="model-name">{b}</span>
                {b === current && <span className="model-id">{tr("当前")}</span>}
              </button>
            ))}
            {canCreate && (
              <button className="model-item" onClick={() => pick(query)}>
                <span className="model-name">{tr("＋ 新建分支「{query}」", { query })}</span>
              </button>
            )}
            {branches.length === 0 && !canCreate && (
              <div className="model-empty">{tr("没有匹配的分支")}</div>
            )}
          </div>
          {branch.trim() && (
            <button className="dir-add" onClick={() => pick(current)}>
              {tr("保持当前分支（{branch}）", { branch: current || "HEAD" })}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
