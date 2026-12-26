import { lazy, Suspense, useEffect, useRef, useState, type ComponentType, type CSSProperties } from "react";
import { fsList, gitDiff, gitStatus, type FsEntry, type GitStatus } from "../api";

const FileViewer = lazy(() => import("./FileViewer").then((m) => ({ default: m.FileViewer })));
const TerminalPane = lazy(() => import("./TerminalPane").then((m) => ({ default: m.TerminalPane })));
import {
  ArrowUpIcon,
  ChevronRightIcon,
  DiffIcon,
  FolderIcon,
  PanelRightIcon,
  TerminalIcon,
  type IconProps,
} from "./Icons";
import { useT } from "../i18n";
import { STATION_KEYS } from "../stationPrefs";
import { FileTypeIcon } from "./FileTypeIcon";

type TabId = "files" | "diff" | "terminal";

const TABS: { id: TabId; label: string; icon: ComponentType<IconProps> }[] = [
  { id: "files", label: "文件", icon: FolderIcon },
  { id: "diff", label: "Diff", icon: DiffIcon },
  { id: "terminal", label: "终端", icon: TerminalIcon },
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
      type="button"
      className={`file-row ${active ? "active" : ""}`}
      onClick={() => onOpen(path)}
    >
      <span className="file-icon">
        {dir ? <FolderIcon size={14} /> : <FileTypeIcon path={name} size={14} />}
      </span>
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
  /** 外部请求在右侧面板打开指定文件（如消息流末尾点击编辑过的文件、会话里的 file:// 链接） */
  openRequest?: { path: string; cwd: string; line?: number; endLine?: number; tick: number } | null;
  /** 收起右侧面板（保留主区左上角开关的同时，在面板内也提供收起入口） */
  onClose?: () => void;
}

const PANEL_WIDTH_KEY = STATION_KEYS.panelWidth;
const PANEL_MIN_WIDTH = 220;
const PANEL_MAX_WIDTH = 720;
const PANEL_DEFAULT_WIDTH = 300;

function clampPanelWidth(width: number) {
  const max = Math.max(
    PANEL_MIN_WIDTH,
    Math.min(PANEL_MAX_WIDTH, window.innerWidth - 320),
  );
  return Math.min(max, Math.max(PANEL_MIN_WIDTH, Math.round(width)));
}

function diffLineClass(line: string): string {
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}

function readPanelWidth() {
  try {
    const n = Number(localStorage.getItem(PANEL_WIDTH_KEY));
    if (Number.isFinite(n) && n >= PANEL_MIN_WIDTH && n <= PANEL_MAX_WIDTH) {
      return clampPanelWidth(n);
    }
  } catch {
    /* 本地存储不可用时忽略 */
  }
  return PANEL_DEFAULT_WIDTH;
}

export function ContextPanel({ open, cwd, openRequest = null, onClose }: ContextPanelProps) {
  const tr = useT();
  const [width, setWidth] = useState<number>(readPanelWidth);
  const [tab, setTab] = useState<TabId>("files");
  // 首次切到终端页签才加载 xterm 模块，之后保持挂载以保留终端会话
  const [terminalSeen, setTerminalSeen] = useState(false);
  useEffect(() => {
    if (tab === "terminal") setTerminalSeen(true);
  }, [tab]);
  // 窗口变窄时同步收缩，避免挤压主区
  useEffect(() => {
    const onResize = () => setWidth((w) => clampPanelWidth(w));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const [dir, setDir] = useState("");
  const [entries, setEntries] = useState<FsEntry[] | null>(null);
  const [fsError, setFsError] = useState<string | null>(null);
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [diff, setDiff] = useState<string | null>(null);
  const [diffPath, setDiffPath] = useState<string | null>(null);
  /** FileViewer 的读取基准目录；null 表示跟随当前会话 cwd（打开 cwd 外的绝对路径文件时为 "/"） */
  const [viewerCwd, setViewerCwd] = useState<string | null>(null);
  /** 需要滚动并高亮的行号范围（来自 file:// 链接的 #Lx-Ly 锚点） */
  const [locate, setLocate] = useState<{ line: number; endLine?: number; tick: number } | null>(null);
  const viewerRef = useRef<HTMLDivElement>(null);

  // 切换会话/项目时重置文件面板状态，避免用新 cwd 读取上一个项目的文件
  useEffect(() => {
    setViewerCwd(null);
    setDir("");
    setDiffPath(null);
    setDiff(null);
    setLocate(null);
  }, [cwd]);

  // 外部请求：切到文件页签并打开指定文件
  useEffect(() => {
    if (!openRequest) return;
    setTab("files");
    setDiffPath(openRequest.path);
    setViewerCwd(openRequest.cwd);
    setLocate(
      openRequest.line
        ? { line: openRequest.line, endLine: openRequest.endLine, tick: openRequest.tick }
        : null,
    );
  }, [openRequest?.tick]);

  // 打开文件后把查看器滚动到可见位置
  useEffect(() => {
    if (!openRequest) return;
    const raf = requestAnimationFrame(() => {
      viewerRef.current?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(raf);
  }, [openRequest?.tick, diffPath]);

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

  function startResize(e: React.PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    let lastW = startW;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    const onMove = (ev: PointerEvent) => {
      // 面板贴在右侧，向左拖动时宽度增加
      lastW = clampPanelWidth(startW + (startX - ev.clientX));
      setWidth(lastW);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      try {
        localStorage.setItem(PANEL_WIDTH_KEY, String(lastW));
      } catch {
        /* 本地存储不可用时忽略 */
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  function resetWidth() {
    setWidth(PANEL_DEFAULT_WIDTH);
    try {
      localStorage.setItem(PANEL_WIDTH_KEY, String(PANEL_DEFAULT_WIDTH));
    } catch {
      /* 本地存储不可用时忽略 */
    }
  }

  function openRow(path: string, isDir: boolean) {
    if (isDir) {
      setDir(path);
      return;
    }
    setDiffPath(path);
    setViewerCwd(null);
    setLocate(null);
    if (tab === "diff") setDiff(null);
  }

  // 绝对路径不在当前 cwd 内时（如另一个项目的文件），用根目录作为读取基准
  const cwdPrefix = cwd ? (cwd.endsWith("/") ? cwd : `${cwd}/`) : "";
  const viewerBase = viewerCwd ?? (cwd && diffPath?.startsWith("/") && !diffPath.startsWith(cwdPrefix) ? "/" : cwd);

  const parentDir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
  const changedFiles = status ? Object.entries(status.files) : [];
  const currentDiffFile = diffPath ?? (changedFiles[0]?.[0] ?? null);

  return (
    <aside
      className={`panel ${open ? "open" : ""}`}
      style={{ "--panel-w": `${width}px` } as CSSProperties}
      aria-label={tr("上下文面板")}
      aria-hidden={!open}
      inert={!open}
    >
      <hr
        className="panel-resizer"
        aria-orientation="vertical"
        aria-label={tr("调整右侧边栏宽度")}
        onPointerDown={startResize}
        onDoubleClick={resetWidth}
        title={tr("拖拽调整宽度，双击复位")}
      />
      <div className="panel-head">
        <div className="tabs">
          {TABS.map((t) => {
            const TabIcon = t.icon;
            return (
              <button
                type="button"
                key={t.id}
                className={`tab ${tab === t.id ? "active" : ""}`}
                onClick={() => setTab(t.id)}
              >
                <TabIcon size={14} />
                {tr(t.label)}
                {t.id === "diff" && changedFiles.length > 0 && (
                  <span className="tab-count">{changedFiles.length}</span>
                )}
              </button>
            );
          })}
        </div>
        {onClose && (
          <button
            type="button"
            className="icon-btn sm panel-close"
            aria-label={tr("收起文件面板")}
            title={tr("收起文件面板")}
            onClick={onClose}
          >
            <PanelRightIcon size={14} />
          </button>
        )}
      </div>
      <div className="panel-body">
        {tab === "files" && diffPath && cwd && (
          <div className="pane active pane-viewer">
            <div className="viewer-nav">
              <button
                type="button"
                className="viewer-back"
                onClick={() => {
                  setDiffPath(null);
                  setDiff(null);
                  setLocate(null);
                }}
                title={tr("返回文件列表")}
              >
                <ChevronRightIcon size={12} />
                {tr("文件列表")}
              </button>
              <span className="viewer-nav-dir" title={dir || "/"}>{dir || "/"}</span>
            </div>
            <div ref={viewerRef} className="viewer-host">
              <Suspense fallback={<div className="empty">{tr("加载中…")}</div>}>
                <FileViewer cwd={viewerBase ?? cwd} path={diffPath} locate={locate} />
              </Suspense>
            </div>
          </div>
        )}

        {tab === "files" && !diffPath && (
          <div className="pane active">
            {!cwd && <div className="empty">{tr("未选择会话")}</div>}
            {cwd && (
              <>
                <div className="path-bar">
                  {dir ? (
                    <button type="button" className="path-up" onClick={() => setDir(parentDir)} aria-label={tr("上一级")}>
                      <ArrowUpIcon size={12} />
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
                {entries && entries.length === 0 && <div className="empty">{tr("空目录")}</div>}
              </>
            )}
          </div>
        )}

        {tab === "diff" && (
          <div className="pane active">
            {!cwd && <div className="empty">{tr("未选择会话")}</div>}
            {cwd && changedFiles.length === 0 && (
              <div className="empty">{tr("工作区干净{branch}", { branch: status?.branch ? tr("（{branch}）", { branch: status.branch }) : "" })}</div>
            )}
            {cwd && changedFiles.length > 0 && (
              <>
                <div className="change-list">
                  {changedFiles.map(([p, code]) => (
                    <button
                      type="button"
                      key={p}
                      className={`change-row ${diffPath === p ? "active" : ""}`}
                      onClick={() => {
                        setDiffPath(p);
                        setDiff(null);
                        setLocate(null);
                      }}
                    >
                      <span className="change-code">{code}</span>
                      <span className="file-icon"><FileTypeIcon path={p} size={14} /></span>
                      <span className="change-path">{p}</span>
                    </button>
                  ))}
                </div>
                <div className="diff-head">
                  <span>{currentDiffFile}</span>
                </div>
                <div className="diff-view">
                  {diff === null && <div className="empty">{tr("加载中…")}</div>}
                  {diff !== null && diff.trim() === "" && <div className="empty">{tr("无差异")}</div>}
                  {diff !== null &&
                    diff.trim() !== "" &&
                    diff.split("\n").map((line, i) => (
                      <div key={i} className={`diff-line ${diffLineClass(line)}`}>
                        {line}
                      </div>
                    ))}
                </div>
              </>
            )}
          </div>
        )}

        {terminalSeen && (
          <Suspense fallback={<div className="empty">{tr("加载中…")}</div>}>
            <TerminalPane cwd={cwd} active={tab === "terminal"} />
          </Suspense>
        )}

      </div>
    </aside>
  );
}
