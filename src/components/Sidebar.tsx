/* biome-ignore-all lint/a11y/useSemanticElements: 会话行与分组沿用 div 布局及既有样式（同下方 eslint-disable 约定） */
/* biome-ignore-all lint/a11y/noStaticElementInteractions: 会话行右键/拖放沿用 div 布局（同下方 eslint-disable 约定） */
/* eslint-disable jsx-a11y/prefer-tag-over-role, jsx-a11y/no-static-element-interactions -- 会话行/分组保留 div 以沿用既有布局样式 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionSummary } from "../types";
import { searchSessions, type SessionSearchResult } from "../api";
import {
  ArchiveIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  FolderIcon,
  FolderOpenIcon,
  ListIcon,
  MoreIcon,
  NewChatIcon,
  PanelLeftIcon,
  PencilIcon,
  PlusIcon,
  RestoreIcon,
  SearchIcon,
  TrashIcon,
  WandSparklesIcon,
} from "./Icons";
import { useT } from "../i18n";
import { SideLoading } from "./SideLoading";
import { AccountFooter } from "./AccountFooter";

interface SidebarProps {
  sessions: SessionSummary[];
  /** 草稿落盘后旧草稿 id -> 真实会话 id，用于让真实会话继承草稿原位置 */
  sessionIdAliases?: ReadonlyMap<string, string>;
  /** 每次对话发送时更新（seq 递增），触发当前会话移到未归档列表最前 */
  bumpSession?: { id: string; seq: number } | null;
  activeId: string | null;
  onSelect: (session: SessionSummary) => void;
  onNew: () => void;
  onNewIn: (cwd: string) => void;
  onToggleArchive: (session: SessionSummary) => void;
  /** 批量归档多个会话（归档后可撤销） */
  onArchiveSessions: (sessions: SessionSummary[]) => void;
  onDeleteSessions: (sessions: SessionSummary[]) => void;
  onRenameSession: (session: SessionSummary) => void;
  onRegenerateTitle: (session: SessionSummary) => void;
  onExportSession: (session: SessionSummary) => void;
  onExportMarkdown: (session: SessionSummary) => void;
  onExportJson: (session: SessionSummary) => void;
  onCloneSession: (session: SessionSummary) => void;
  onCollapse?: () => void;
  onOpenSettings?: (tab?: "general" | "remote") => void;
  /** 首次会话快照尚未返回时为 true，避免初次加载闪「暂无会话」 */
  sessionsLoading?: boolean;
  /** 后台运行完成、尚未打开的会话文件（侧栏绿点提示） */
  doneFiles?: Set<string>;
  /** 点击全文搜索结果：打开会话并跳到对应条目 */
  onJumpToMatch?: (file: string, entryId: string | null) => void;
}

function HighlightText({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const lower = text.toLowerCase();
  const parts: React.ReactNode[] = [];
  let pos = 0;
  let idx = lower.indexOf(query, pos);
  let n = 0;
  while (idx !== -1) {
    if (idx > pos) parts.push(text.slice(pos, idx));
    parts.push(<mark key={n++}>{text.slice(idx, idx + query.length)}</mark>);
    pos = idx + query.length;
    idx = lower.indexOf(query, pos);
  }
  if (pos < text.length) parts.push(text.slice(pos));
  return <>{parts}</>;
}

function roleLabel(role: string, tr: (zh: string) => string): string {
  switch (role) {
    case "user":
      return tr("你");
    case "assistant":
      return tr("助手");
    case "toolResult":
      return tr("工具");
    case "bashExecution":
      return "bash";
    case "compaction":
    case "branch_summary":
      return tr("摘要");
    case "custom_message":
      return tr("扩展");
    default:
      return role;
  }
}

import { STATION_KEYS } from "../stationPrefs";

const COLLAPSE_KEY = STATION_KEYS.collapsedProjects;
const ORDER_KEY = STATION_KEYS.projectOrder;
const SESSION_PAGE_SIZE = 10;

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

function fmtTokenShort(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function Sidebar({
  sessions,
  sessionIdAliases,
  bumpSession,
  activeId,
  onSelect,
  onNew,
  onNewIn,
  onToggleArchive,
  onArchiveSessions,
  onDeleteSessions,
  onRenameSession,
  onRegenerateTitle,
  onExportSession,
  onExportMarkdown,
  onExportJson,
  onCloneSession,
  onCollapse,
  onOpenSettings,
  sessionsLoading = false,
  doneFiles,
  onJumpToMatch,
}: SidebarProps) {
  const tr = useT();
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(loadCollapsed);
  const [sessionLimits, setSessionLimits] = useState<Record<string, number>>({});
  const [showArchived, setShowArchived] = useState(false);
  /** 归档区按项目筛选（点击项目菜单「查看已归档」时设置） */
  const [archivedProjectFilter, setArchivedProjectFilter] = useState<string | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  /** 处于批量管理状态的项目（cwd 或 file），与归档区批量管理互斥 */
  const [bulkProject, setBulkProject] = useState<string | null>(null);
  const [bulkSelectedIds, setBulkSelectedIds] = useState<Set<string>>(() => new Set());
  const [pendingDelete, setPendingDelete] = useState<SessionSummary[] | null>(null);
  const [projectOrder, setProjectOrder] = useState<string[]>(loadProjectOrder);
  const [dragCwd, setDragCwd] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ s: SessionSummary; x: number; y: number } | null>(null);
  const [projectMenu, setProjectMenu] = useState<{ cwd: string; x: number; y: number } | null>(null);
  const dragCwdRef = useRef<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [dropTarget, setDropTarget] = useState<{ cwd: string; pos: "before" | "after" } | null>(null);

  useEffect(() => {
    try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(collapsed)); } catch { /* 本地存储不可用时忽略 */ }
  }, [collapsed]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        // 文件查看器内查找等已接管的 ⌘F 不再打开会话搜索
        if (e.defaultPrevented) return;
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    if (archivedSessionsEmpty() && !query.trim()) setShowArchived(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, query]);

  // 归档列表变化时退出空批量模式，并清理已不存在的选中项
  useEffect(() => {
    const archived = sessions.filter((s) => s.archived);
    if (archived.length === 0) {
      setSelectMode(false);
      setSelectedIds(new Set());
      return;
    }
    const ids = new Set(archived.map((s) => s.id));
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set([...prev].filter((id) => ids.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [sessions]);

  // 当前筛选项目的已归档会话已不存在（被恢复/删除）时，退出项目筛选
  useEffect(() => {
    if (!archivedProjectFilter) return;
    const has = sessions.some((s) => s.archived && (s.cwd ?? s.file) === archivedProjectFilter);
    if (!has) setArchivedProjectFilter(null);
  }, [sessions, archivedProjectFilter]);

  // 切换归档筛选时退出归档批量管理，避免跨项目误选
  useEffect(() => {
    setSelectMode(false);
    setSelectedIds(new Set());
  }, [archivedProjectFilter]);

  // 项目会话变化时清理选中项；该项目已无未归档会话则退出批量模式
  useEffect(() => {
    if (!bulkProject) return;
    const ids = new Set(
      sessions
        .filter((s) => !s.archived && (s.cwd ?? s.file) === bulkProject)
        .map((s) => s.id),
    );
    if (ids.size === 0) {
      setBulkProject(null);
      setBulkSelectedIds(new Set());
      return;
    }
    setBulkSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set([...prev].filter((id) => ids.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [sessions, bulkProject]);

  const kw = query.trim().toLowerCase();
  // 平时保持未归档会话的相对顺序稳定，避免后台 mtime 刷新或文件写入抖动导致列表上下跳动。
  // 每次用户对话发送（bumpSession.seq 变化）时把当前会话移到最前；草稿落盘换成真实 id 时继承原位置。
  const sessionOrderRef = useRef<string[]>([]);
  const lastBumpSeqRef = useRef<number>(0);
  const activeSessions = useMemo(() => {
    const actives = sessions.filter((s) => !s.archived);
    const prev = sessionOrderRef.current;
    const prevSet = new Set(prev);
    const byId = new Map(actives.map((s) => [s.id, s]));
    const successorOf = new Map<string, string>();
    if (sessionIdAliases) {
      for (const [oldId, newId] of sessionIdAliases) {
        if (prevSet.has(oldId) && byId.has(newId)) successorOf.set(oldId, newId);
      }
    }
    const usedIds = new Set<string>();
    const kept: SessionSummary[] = [];
    for (const id of prev) {
      const direct = byId.get(id);
      if (direct) {
        if (!usedIds.has(direct.id)) {
          kept.push(direct);
          usedIds.add(direct.id);
        }
        continue;
      }
      const successorId = successorOf.get(id);
      if (successorId && !usedIds.has(successorId)) {
        const successor = byId.get(successorId)!;
        kept.push(successor);
        usedIds.add(successor.id);
      }
    }
    const fresh = actives.filter((s) => !usedIds.has(s.id) && !prevSet.has(s.id));
    const next = [...fresh, ...kept];
    if (bumpSession && bumpSession.seq !== lastBumpSeqRef.current) {
      lastBumpSeqRef.current = bumpSession.seq;
      // 草稿 bump 后可能已落盘换 id，沿别名链解析到当前列表中存在的 id
      let targetId: string | undefined = bumpSession.id;
      const seenAliases = new Set<string>();
      while (targetId && !byId.has(targetId) && !seenAliases.has(targetId)) {
        seenAliases.add(targetId);
        targetId = sessionIdAliases?.get(targetId);
      }
      if (targetId && byId.has(targetId)) {
        const idx = next.findIndex((s) => s.id === targetId);
        if (idx > 0) next.unshift(...next.splice(idx, 1));
      }
    }
    sessionOrderRef.current = next.map((s) => s.id);
    return next;
  }, [sessions, sessionIdAliases, bumpSession]);
  const archivedSessions = sessions.filter((s) => s.archived);
  const shownArchived = archivedProjectFilter
    ? archivedSessions.filter((s) => (s.cwd ?? s.file) === archivedProjectFilter)
    : archivedSessions;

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
    try { localStorage.setItem(ORDER_KEY, JSON.stringify(allKeys)); } catch { /* 本地存储不可用时忽略 */ }
  }

  const [searchResults, setSearchResults] = useState<SessionSearchResult[]>([]);
  const [searching, setSearching] = useState(false);

  // 消息内容全文搜索（防抖），与标题筛选并行展示
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setSearchResults([]);
      setSearching(false);
      return;
    }
    let alive = true;
    setSearching(true);
    const timer = window.setTimeout(() => {
      searchSessions(q)
        .then((list) => {
          if (alive) setSearchResults(list);
        })
        .catch(() => {
          if (alive) setSearchResults([]);
        })
        .finally(() => {
          if (alive) setSearching(false);
        });
    }, 300);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [query]);

  const filteredArchived = shownArchived.filter(matches);
  const visibleArchivedIds = filteredArchived.map((s) => s.id);
  const allVisibleSelected =
    visibleArchivedIds.length > 0 && visibleArchivedIds.every((id) => selectedIds.has(id));
  const selectedArchived = shownArchived.filter((s) => selectedIds.has(s.id));

  const bulkProjectSessions = bulkProject
    ? activeSessions.filter((s) => (s.cwd ?? s.file) === bulkProject && matches(s))
    : [];
  const bulkSelected = bulkProjectSessions.filter((s) => bulkSelectedIds.has(s.id));
  const allBulkSelected =
    bulkProjectSessions.length > 0 && bulkProjectSessions.every((s) => bulkSelectedIds.has(s.id));

  function enterBulkProject(cwd: string) {
    exitSelectMode();
    setBulkProject(cwd);
    setBulkSelectedIds(new Set());
    // 进入批量模式时展开项目，避免会话被折叠看不到
    setCollapsed((prev) => (prev[cwd] ? { ...prev, [cwd]: false } : prev));
  }

  function exitBulkProject() {
    setBulkProject(null);
    setBulkSelectedIds(new Set());
  }

  function toggleBulkProject(cwd: string) {
    if (bulkProject === cwd) exitBulkProject();
    else enterBulkProject(cwd);
  }

  function toggleBulkSelect(id: string) {
    setBulkSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleBulkSelectAll() {
    setBulkSelectedIds((prev) => {
      const next = new Set(prev);
      if (allBulkSelected) {
        for (const s of bulkProjectSessions) next.delete(s.id);
      } else {
        for (const s of bulkProjectSessions) next.add(s.id);
      }
      return next;
    });
  }

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectAllVisible() {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const id of visibleArchivedIds) next.delete(id);
      } else {
        for (const id of visibleArchivedIds) next.add(id);
      }
      return next;
    });
  }

  function exitSelectMode() {
    setSelectMode(false);
    setSelectedIds(new Set());
  }

  function toggleProject(key: string) {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function openMenu(s: SessionSummary, x: number, y: number) {
    setProjectMenu(null);
    setMenu({ s, x, y });
  }

  // 关闭菜单；若焦点还停在会话行快捷按钮上，及时 blur，避免按钮保持显示
  function closeMenu() {
    const el = document.activeElement;
    if (el instanceof HTMLElement && el.closest(".session-actions")) el.blur();
    setMenu(null);
  }

  function closeProjectMenu() {
    setProjectMenu(null);
  }

  // 菜单打开时：Esc 或窗口失焦关闭（会话菜单与项目菜单共用）
  useEffect(() => {
    if (!menu && !projectMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMenu();
        setProjectMenu(null);
      }
    };
    const onBlur = () => {
      closeMenu();
      setProjectMenu(null);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
    };
  }, [menu, projectMenu]);

  // 删除确认弹窗：Esc 关闭；项目批量模式 Esc 退出
  useEffect(() => {
    if (!pendingDelete && !bulkProject) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (pendingDelete) {
        e.preventDefault();
        setPendingDelete(null);
      } else if (bulkProject && !menu) {
        e.preventDefault();
        setBulkProject(null);
        setBulkSelectedIds(new Set());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pendingDelete, bulkProject, menu]);

  function renderSessionRow(s: SessionSummary, inArchived: boolean) {
    const isActive = s.id === activeId;
    const inBulkProject = !inArchived && bulkProject === (s.cwd ?? s.file);
    if ((inArchived && selectMode) || inBulkProject) {
      const checked = inArchived ? selectedIds.has(s.id) : bulkSelectedIds.has(s.id);
      return (
        <div
          key={s.id}
          className={`session-row selectable${checked ? " selected" : ""}`}
          role="group"
        >
          <button
            type="button"
            className="session session-check"
            role="checkbox"
            aria-checked={checked}
            title={s.cwd ?? ""}
            onClick={() => (inArchived ? toggleSelect(s.id) : toggleBulkSelect(s.id))}
          >
            <span className={`checkbox${checked ? " checked" : ""}`}>
              {checked && <CheckIcon size={12} />}
            </span>
            <span className="session-name">{tr(s.name)}</span>
          </button>
        </div>
      );
    }
    let state = "idle";
    let stateTitle = s.cwd ?? "";
    if (!inArchived) {
      if (s.needsInput) {
        state = "waiting";
        stateTitle = tr("等待确认/输入");
      } else if (s.running) {
        state = "running";
        stateTitle = tr("运行中");
      } else if (doneFiles?.has(s.file)) {
        state = "done";
        stateTitle = tr("已完成");
      }
    }
    // 会话行仅对免费模型显示累计 tokens，不显示费用
    const usageTotals = s.usageTotals;
    const usageText = usageTotals && usageTotals.cost === 0 && usageTotals.totalTokens > 0
      ? `${fmtTokenShort(usageTotals.totalTokens)} tok`
      : "";
    const usageTitle = usageText && usageTotals
      ? tr("累计 {tokens} tokens", { tokens: usageTotals.totalTokens })
      : "";
    return (
      <div
        key={s.id}
        className={`session-row${inArchived ? " archived-row" : ""}`}
        role="group"
        onContextMenu={(e) => {
          e.preventDefault();
          openMenu(s, e.clientX, e.clientY);
        }}
      >
        <button
          type="button"
          className={`session ${state} ${isActive ? "active" : ""}`}
          onClick={() => onSelect(s)}
          title={stateTitle}
        >
          <span className="session-name">{tr(s.name)}</span>
          {usageText && (
            <span className="session-cost" title={usageTitle}>
              {usageText}
            </span>
          )}
          {state === "running" && <SideLoading />}
          <span className="mark" />
        </button>
        <div className="session-actions">
          <button
            type="button"
            className={`session-archive ${inArchived ? "unarchive" : ""}`}
            title={inArchived ? tr("取消归档（恢复到我项目列表）") : tr("归档会话（移入下方「已归档」，不删除会话文件）")}
            aria-label={inArchived ? tr("恢复 {name}", { name: s.name }) : tr("归档 {name}", { name: s.name })}
            onClick={(e) => {
              e.stopPropagation();
              onToggleArchive(s);
            }}
          >
            {inArchived ? <RestoreIcon /> : <ArchiveIcon />}
          </button>
          {inArchived && (
            <button
              type="button"
              className="session-delete"
              title={tr("删除会话（永久删除会话文件）")}
              aria-label={tr("删除 {name}", { name: s.name })}
              onClick={(e) => {
                e.stopPropagation();
                setPendingDelete([s]);
              }}
            >
              <TrashIcon />
            </button>
          )}
          <button
            type="button"
            className="session-more"
            title={tr("会话菜单（也可右键）")}
            aria-label={tr("会话菜单 {name}", { name: s.name })}
            onClick={(e) => {
              e.stopPropagation();
              if (menu?.s.id === s.id) {
                closeMenu();
                return;
              }
              const r = e.currentTarget.getBoundingClientRect();
              openMenu(s, r.right, r.bottom + 2);
            }}
          >
            <MoreIcon />
          </button>
        </div>
      </div>
    );
  }

  return (
    <aside className="sidebar" aria-label={tr("会话列表")}>
      <div className="sb-top-row">
        <button type="button" className="new-btn" onClick={onNew}>
          <span className="plus"><NewChatIcon /></span>
          {tr("新会话")}
        </button>
        {!searchOpen && !query && (
          <button
            type="button"
            className="icon-btn search-toggle"
            aria-label={tr("筛选会话")}
            title={tr("筛选会话 (⌘F)")}
            onClick={() => setSearchOpen(true)}
          >
            <SearchIcon />
          </button>
        )}
        {onCollapse && (
          <button
            type="button"
            className="icon-btn sb-collapse-btn"
            aria-label={tr("收起侧边栏")}
            title={tr("收起侧边栏 (⌘B)")}
            onClick={onCollapse}
          >
            <PanelLeftIcon />
          </button>
        )}
      </div>
      {(searchOpen || query) && (
        <div className="sb-search">
          <input
            ref={searchRef}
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
            placeholder={tr("筛选会话…")}
            aria-label={tr("筛选会话")}
          />
          {query && (
            <button
              type="button"
              className="sb-search-clear"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setQuery("");
                setSearchOpen(false);
              }}
              aria-label={tr("清空筛选")}
            >
              <CloseIcon size={12} />
            </button>
          )}
        </div>
      )}

      <div className="list">
        {orderedEntries.map(([cwd, list]) => {
          const project = projectOf(list[0]?.cwd ?? null);
          const isCollapsed = !kw && Boolean(collapsed[cwd]);
          const bulkMode = bulkProject === cwd;
            let dropClass = "";
            if (dropTarget?.cwd === cwd) {
              dropClass = dropTarget.pos === "before" ? " drop-before" : " drop-after";
            }
          return (
            <div
              key={cwd}
              className={`project-group${dropClass}`}
              role="group"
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
                role="group"
                draggable
                title={`${cwd}${isCollapsed ? tr("（已收起，点击展开）") : tr("（点击收起，按住可拖动排序）")}`}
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
                <button
                  type="button"
                  className="repo-main"
                  onClick={() => toggleProject(cwd)}
                >
                  <span className="repo-caret">
                    {isCollapsed ? <ChevronRightIcon size={14} /> : <ChevronDownIcon size={14} />}
                  </span>
                  <span className={`repo-folder ${isCollapsed ? "collapsed" : ""}`}>
                    {isCollapsed ? <FolderIcon size={14} /> : <FolderOpenIcon size={14} />}
                  </span>
                  <span className="repo-name">{tr(project)}</span>
                </button>
                <button
                  type="button"
                  className="repo-add"
                  title={tr("在 {project} 新建会话", { project })}
                  aria-label={tr("在 {project} 新建会话", { project })}
                  onClick={(e) => {
                    e.stopPropagation();
                    onNewIn(cwd);
                  }}
                >
                  <NewChatIcon />
                </button>
                <button
                  type="button"
                  className={`repo-more${bulkMode ? " active" : ""}`}
                  title={tr("项目菜单")}
                  aria-label={tr("项目菜单")}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (projectMenu?.cwd === cwd) {
                      closeProjectMenu();
                      return;
                    }
                    const r = e.currentTarget.getBoundingClientRect();
                    closeMenu();
                    setProjectMenu({ cwd, x: r.right, y: r.bottom + 2 });
                  }}
                >
                  <MoreIcon size={13} />
                </button>
                {list.some((s) => s.running) && <SideLoading />}
              </div>
              {bulkMode && (
                <div className="sb-bulk-bar">
                  <button type="button" className="sb-bulk-all" onClick={toggleBulkSelectAll}>
                    {allBulkSelected ? tr("取消全选") : tr("全选")}
                  </button>
                  <span className="sb-bulk-count">
                    {tr("已选 {n} 项", { n: bulkSelected.length })}
                  </span>
                  <button
                    type="button"
                    className="sb-bulk-archive"
                    disabled={bulkSelected.length === 0}
                    onClick={() => {
                      const list = bulkSelected;
                      if (list.length === 0) return;
                      exitBulkProject();
                      onArchiveSessions(list);
                    }}
                  >
                    <ArchiveIcon size={12} />
                    {tr("归档")}
                  </button>
                  <button
                    type="button"
                    className="sb-bulk-delete"
                    disabled={bulkSelected.length === 0}
                    onClick={() => setPendingDelete(bulkSelected)}
                  >
                    <TrashIcon size={12} />
                    {tr("删除")}
                  </button>
                  <button type="button" className="sb-bulk-done" onClick={exitBulkProject}>
                    {tr("完成")}
                  </button>
                </div>
              )}
                  {!isCollapsed && (() => {
                const limit = kw || bulkMode ? list.length : (sessionLimits[cwd] ?? SESSION_PAGE_SIZE);
                const visible = list.slice(0, limit);
                return (
                  <>
                    {visible.map((s) => renderSessionRow(s, false))}
                    {!kw && !bulkMode && list.length > SESSION_PAGE_SIZE && (
                      <div className="session-pager">
                        {list.length > limit && (
                          <button
                            type="button"
                            className="session-pager-btn"
                            onClick={() => setSessionLimits((prev) => ({ ...prev, [cwd]: limit + SESSION_PAGE_SIZE }))}
                          >
                            {tr("加载更多")}（{list.length - limit}）
                          </button>
                        )}
                        {limit > SESSION_PAGE_SIZE && (
                          <button
                            type="button"
                            className="session-pager-btn"
                            onClick={() => setSessionLimits((prev) => ({ ...prev, [cwd]: SESSION_PAGE_SIZE }))}
                          >
                            {tr("收起")}
                          </button>
                        )}
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          );
        })}
        {activeSessions.length === 0 && !kw && !sessionsLoading && <div className="repo">{tr("暂无会话")}</div>}
        {activeSessions.length === 0 && !kw && sessionsLoading && <div className="repo">{tr("加载中…")}</div>}
        {kw && groups.size === 0 && filteredArchived.length === 0 && (
          <div className="repo">{tr("没有匹配的会话")}</div>
        )}
      </div>

      {kw && (searching || searchResults.length > 0) && (
        <div className="sb-search-results" role="region" aria-label={tr("消息内容匹配")}>
          <div className="sb-sr-head">
            <SearchIcon size={12} />
            <span>{tr("消息内容匹配")}</span>
            {searching && <span className="spinner" />}
          </div>
          <div className="sb-sr-list">
            {searchResults.map((r) => (
              <div key={r.file} className="sb-sr-group">
                <div className="sb-sr-session" title={r.cwd ?? ""}>
                  <span className="sb-sr-name">{tr(r.name)}</span>
                  {r.archived && <span className="sb-sr-tag">{tr("已归档")}</span>}
                </div>
                {r.matches.map((m, i) => (
                  <button
                    key={i}
                    type="button"
                    className="sb-sr-match"
                    title={m.snippet}
                    onClick={() => onJumpToMatch?.(r.file, m.entryId)}
                  >
                    <span className="sb-sr-role">{roleLabel(m.role, tr)}</span>
                    <span className="sb-sr-snippet">
                      <HighlightText text={m.snippet} query={kw} />
                    </span>
                  </button>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}

      {(archivedSessions.length > 0 || showArchived) && (
        <div className="sb-archived">
          <div className="sb-archived-top">
            <button type="button" className="sb-archived-head" onClick={() => setShowArchived((v) => !v)} aria-expanded={showArchived}>
              <span className="repo-caret">
                {showArchived ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
              </span>
              <ArchiveIcon size={14} />
              <span>{tr("已归档")}</span>
              {archivedProjectFilter && (
                <span className="sb-archived-scope" title={archivedProjectFilter}>
                  {projectOf(archivedProjectFilter)}
                </span>
              )}
              <span className="sb-archived-count">{shownArchived.length}</span>
            </button>
            {archivedProjectFilter && (
              <button
                type="button"
                className="sb-archived-clear"
                title={tr("查看全部归档")}
                aria-label={tr("查看全部归档")}
                onClick={() => setArchivedProjectFilter(null)}
              >
                <CloseIcon size={12} />
              </button>
            )}
            {archivedSessions.length > 0 && (
              <button
                type="button"
                className="sb-archived-manage"
                title={selectMode ? tr("退出批量管理") : tr("批量管理归档会话")}
                onClick={() => {
                  if (selectMode) exitSelectMode();
                  else {
                    exitBulkProject();
                    setShowArchived(true);
                    setSelectMode(true);
                  }
                }}
              >
                {selectMode ? tr("完成") : tr("管理")}
              </button>
            )}
          </div>
          {showArchived && selectMode && (
            <div className="sb-bulk-bar">
              <button type="button" className="sb-bulk-all" onClick={toggleSelectAllVisible}>
                {allVisibleSelected ? tr("取消全选") : tr("全选")}
              </button>
              <span className="sb-bulk-count">{tr("已选 {n} 项", { n: selectedArchived.length })}</span>
              <button
                type="button"
                className="sb-bulk-delete"
                disabled={selectedArchived.length === 0}
                onClick={() => setPendingDelete(selectedArchived)}
              >
                <TrashIcon size={12} />
                {tr("删除")}
              </button>
            </div>
          )}
          {showArchived && (
            <div className="sb-archived-list">
              {filteredArchived.map((s) => renderSessionRow(s, true))}
              {filteredArchived.length === 0 && <div className="sb-archived-empty">{tr("无匹配归档")}</div>}
            </div>
          )}
        </div>
      )}

      {projectMenu && (() => {
        const cwd = projectMenu.cwd;
        const projectSessions = activeSessions.filter((s) => (s.cwd ?? s.file) === cwd);
        const projectArchivedCount = archivedSessions.filter((s) => (s.cwd ?? s.file) === cwd).length;
        return (
        <div className="menu-backdrop">
          <button
            type="button"
            className="menu-backdrop-hit"
            aria-label={tr("关闭菜单")}
            onMouseDown={() => closeProjectMenu()}
            onContextMenu={(e) => {
              e.preventDefault();
              closeProjectMenu();
            }}
          />
          <div
            className="ctx-menu"
            role="menu"
            style={{
              left: Math.max(8, Math.min(projectMenu.x - 160, window.innerWidth - 168)),
              top: Math.max(8, Math.min(projectMenu.y, window.innerHeight - 430)),
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="ctx-menu-item"
              role="menuitem"
              onClick={() => {
                closeProjectMenu();
                onNewIn(cwd);
              }}
            >
              <PlusIcon size={14} />
              {tr("新建会话")}
            </button>
            <button
              type="button"
              className="ctx-menu-item"
              role="menuitem"
              onClick={() => {
                closeProjectMenu();
                toggleBulkProject(cwd);
              }}
            >
              {bulkProject === cwd ? <CheckIcon size={14} /> : <ListIcon size={14} />}
              {bulkProject === cwd ? tr("退出批量管理") : tr("批量管理会话")}
            </button>
            <div className="ctx-menu-sep" />
            <button
              type="button"
              className="ctx-menu-item"
              role="menuitem"
              disabled={projectSessions.length === 0}
              onClick={() => {
                closeProjectMenu();
                onArchiveSessions(projectSessions);
              }}
            >
              <ArchiveIcon size={14} />
              {tr("归档全部会话")}
              <span className="ctx-menu-count">{projectSessions.length}</span>
            </button>
            {projectArchivedCount > 0 && (
              <button
                type="button"
                className="ctx-menu-item"
                role="menuitem"
                onClick={() => {
                  closeProjectMenu();
                  exitSelectMode();
                  setArchivedProjectFilter(cwd);
                  setShowArchived(true);
                }}
              >
                <RestoreIcon size={14} />
                {tr("查看已归档")}
                <span className="ctx-menu-count">{projectArchivedCount}</span>
              </button>
            )}
            <div className="ctx-menu-sep" />
            <button
              type="button"
              className="ctx-menu-item danger"
              role="menuitem"
              disabled={projectSessions.length === 0}
              onClick={() => {
                closeProjectMenu();
                setPendingDelete(projectSessions);
              }}
            >
              <TrashIcon size={14} />
              {tr("删除全部会话…")}
              <span className="ctx-menu-count">{projectSessions.length}</span>
            </button>
          </div>
        </div>
        );
      })()}

      {menu && (
        <div className="menu-backdrop">
          <button
            type="button"
            className="menu-backdrop-hit"
            aria-label={tr("关闭菜单")}
            onMouseDown={() => closeMenu()}
            onContextMenu={(e) => {
              e.preventDefault();
              closeMenu();
            }}
          />
          <div
            className="ctx-menu"
            role="menu"
            style={{
              left: Math.max(8, Math.min(menu.x, window.innerWidth - 176)),
              top: Math.max(8, Math.min(menu.y, window.innerHeight - 300)),
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="ctx-menu-item"
              role="menuitem"
              onClick={() => {
                const s = menu.s;
                closeMenu();
                onRenameSession(s);
              }}
            >
              <PencilIcon size={14} />
              {tr("重命名")}
            </button>
            <button
              type="button"
              className="ctx-menu-item"
              role="menuitem"
              onClick={() => {
                const s = menu.s;
                closeMenu();
                onRegenerateTitle(s);
              }}
            >
              <WandSparklesIcon size={14} />
              {tr("重新生成标题")}
            </button>
            <button
              type="button"
              className="ctx-menu-item"
              role="menuitem"
              onClick={() => {
                const s = menu.s;
                closeMenu();
                onExportSession(s);
              }}
            >
              <DownloadIcon size={14} />
              {tr("导出 HTML")}
            </button>
            <button
              type="button"
              className="ctx-menu-item"
              role="menuitem"
              onClick={() => {
                const s = menu.s;
                closeMenu();
                onExportMarkdown(s);
              }}
            >
              <DownloadIcon size={14} />
              {tr("导出 Markdown")}
            </button>
            <button
              type="button"
              className="ctx-menu-item"
              role="menuitem"
              onClick={() => {
                const s = menu.s;
                closeMenu();
                onExportJson(s);
              }}
            >
              <DownloadIcon size={14} />
              {tr("导出 JSON")}
            </button>
            <button
              type="button"
              className="ctx-menu-item"
              role="menuitem"
              onClick={() => {
                const s = menu.s;
                closeMenu();
                onCloneSession(s);
              }}
            >
              <CopyIcon size={14} />
              {tr("克隆为新会话")}
            </button>
            <div className="ctx-menu-sep" />
            <button
              type="button"
              className="ctx-menu-item"
              role="menuitem"
              onClick={() => {
                const s = menu.s;
                closeMenu();
                onToggleArchive(s);
              }}
            >
              {menu.s.archived ? <RestoreIcon size={14} /> : <ArchiveIcon size={14} />}
              {menu.s.archived ? tr("取消归档") : tr("归档会话")}
            </button>
            {menu.s.archived && (
              <>
                <div className="ctx-menu-sep" />
                <button
                  type="button"
                  className="ctx-menu-item danger"
                  role="menuitem"
                  onClick={() => {
                    const s = menu.s;
                    closeMenu();
                    setPendingDelete([s]);
                  }}
                >
                  <TrashIcon size={14} />
                  {tr("删除会话")}
                </button>
              </>
            )}
          </div>
        </div>
      )}
      {pendingDelete && (() => {
        const allArchived = pendingDelete.every((s) => s.archived);
        return (
        <div
          className="confirm-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setPendingDelete(null);
          }}
        >
          <div className="confirm-box" role="alertdialog" aria-modal="true" aria-label={tr("删除会话")}>
            <div className="confirm-title">
              {pendingDelete.length > 1
                ? allArchived
                  ? tr("删除 {n} 个归档会话？", { n: pendingDelete.length })
                  : tr("删除 {n} 个会话？", { n: pendingDelete.length })
                : allArchived
                  ? tr("删除这个归档会话？")
                  : tr("删除这个会话？")}
            </div>
            <div className="confirm-desc">
              {pendingDelete.length === 1
                ? tr("「{name}」的会话文件将被永久删除，无法恢复。", { name: pendingDelete[0].name })
                : tr("{n} 个会话文件将被永久删除，无法恢复。", { n: pendingDelete.length })}
            </div>
            <div className="confirm-actions">
              <button type="button" className="confirm-btn" onClick={() => setPendingDelete(null)}>
                {tr("取消")}
              </button>
              <button
                type="button"
                className="confirm-btn danger"
                onClick={() => {
                  const list = pendingDelete;
                  setPendingDelete(null);
                  exitBulkProject();
                  onDeleteSessions(list);
                }}
              >
                {tr("删除")}
              </button>
            </div>
          </div>
        </div>
        );
      })()}
      {onOpenSettings && <AccountFooter onOpenSettings={onOpenSettings} />}
    </aside>
  );
}
