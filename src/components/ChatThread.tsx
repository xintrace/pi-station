import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { Message, ToolPart } from "../types";
import { copyToClipboard } from "../clipboard";
import { Markdown } from "../markdown";
import {
  AlertIcon,
  ArrowDownIcon,
  BookmarkIcon,
  BulbIcon,
  ChatIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  FileIcon,
  FolderIcon,
  GitBranchIcon,
  PencilIcon,
  SearchIcon,
  TerminalIcon,
  WrenchIcon,
} from "./Icons";
import { useT } from "../i18n";

const FILE_REF_RE = /<file name="([^"]*)">\n?([\s\S]*?)\n?<\/file>\s*/g;

/** 拆分用户消息中由 @path 引用展开的 <file> 块，用于折叠展示文件内容 */
function splitFileRefs(text: string): { refs: { name: string; content: string }[]; rest: string } {
  const refs: { name: string; content: string }[] = [];
  const rest = text
    .replace(FILE_REF_RE, (_m, name: string, content: string) => {
      refs.push({ name, content });
      return "";
    })
    .trim();
  return { refs, rest };
}

function UserMessage({
  text,
  images,
  entryId,
  pending,
  onFork,
}: {
  text: string;
  images?: string[];
  entryId?: string;
  pending?: "sending" | "sent";
  onFork?: (entryId: string) => void;
}) {
  const tr = useT();
  const { refs, rest } = useMemo(() => splitFileRefs(text), [text]);
  const restDisplay = rest.replace(/\[图片×(\d+)\]/g, (_m, n: string) => tr("[图片×{n}]", { n }));
  return (
    <div className={`user-row ${pending === "sending" ? "sending" : ""}`}>
      <div className="user-msg">
        {refs.length > 0 && (
          <div className="file-refs">
            {refs.map((r, i) => (
              <details key={`${r.name}-${i}`} className="file-ref">
                <summary title={tr("点击展开/收起引用的文件内容")}>
                  <span className="file-ref-caret"><ChevronRightIcon size={11} /></span>
                  <FileIcon size={12} className="file-ref-icon" />
                  <span className="file-ref-name">@{r.name}</span>
                  <span className="file-ref-meta">{tr("{n} 行", { n: r.content.split("\n").length })}</span>
                </summary>
                <pre>{r.content}</pre>
              </details>
            ))}
          </div>
        )}
        {images && images.length > 0 && (
          <div className="user-images">
            {images.map((src, i) => (
              <img key={`${src}-${i}`} src={src} alt={tr("图片 {n}", { n: i + 1 })} loading="lazy" />
            ))}
          </div>
        )}
        {restDisplay}
        {pending === "sending" && (
          <span className="msg-state" role="status" aria-label={tr("发送中")}>
            <span className="spinner" />
          </span>
        )}
      </div>
      {entryId && onFork && !pending && (
        <button
          type="button"
          className="user-fork-btn"
          title={tr("从此消息分叉到新会话，原文放回输入框可修改重发")}
          onClick={() => onFork(entryId)}
        >
          <PencilIcon size={12} />
          {tr("编辑重发")}
        </button>
      )}
    </div>
  );
}

function toolKindIcon(name: string) {
  switch (name) {
    case "read":
      return FileIcon;
    case "bash":
    case "powershell":
      return TerminalIcon;
    case "edit":
    case "write":
      return PencilIcon;
    case "grep":
    case "find":
      return SearchIcon;
    case "ls":
      return FolderIcon;
    default:
      return WrenchIcon;
  }
}

interface DiffRow {
  t: "ctx" | "add" | "del";
  l: string;
}

/** 行级 diff：去掉公共前后缀后，中间整段标为删除/新增，足够清晰地展示 edit 的局部替换 */
function diffRows(oldText: string, newText: string): DiffRow[] {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }
  const rows: DiffRow[] = [];
  for (let i = 0; i < start; i += 1) rows.push({ t: "ctx", l: a[i]! });
  for (let i = start; i <= endA; i += 1) rows.push({ t: "del", l: a[i]! });
  for (let i = start; i <= endB; i += 1) rows.push({ t: "add", l: b[i]! });
  for (let i = endA + 1; i < a.length; i += 1) rows.push({ t: "ctx", l: a[i]! });
  return rows;
}

const DIFF_MAX_ROWS = 400;

function DiffLines({ rows }: { rows: DiffRow[] }) {
  const tr = useT();
  const shown = rows.slice(0, DIFF_MAX_ROWS);
  return (
    <>
      {shown.map((r, i) => {
        let sign = " ";
        if (r.t === "add") sign = "+";
        else if (r.t === "del") sign = "-";
        return (
          <div key={i} className={`diff-line ${r.t}`}>
            <span className="diff-sign">{sign}</span>
            <span className="diff-text">{r.l || " "}</span>
          </div>
        );
      })}
      {rows.length > DIFF_MAX_ROWS && (
        <div className="diff-more">{tr("还有 {n} 行未显示", { n: rows.length - DIFF_MAX_ROWS })}</div>
      )}
    </>
  );
}

function EditDiff({ edit }: { edit: NonNullable<ToolPart["edit"]> }) {
  return (
    <div className="edit-diff">
      {edit.edits.map((e, i) => (
        <div key={i} className="diff-hunk">
          <DiffLines rows={diffRows(e.oldText, e.newText)} />
        </div>
      ))}
    </div>
  );
}

const WRITE_PREVIEW_LINES = 120;

function WritePreview({ write }: { write: NonNullable<ToolPart["write"]> }) {
  const tr = useT();
  const lines = write.content.split("\n");
  const rows: DiffRow[] = lines.slice(0, WRITE_PREVIEW_LINES).map((l) => ({ t: "add", l }));
  return (
    <div className="edit-diff write-preview">
      <DiffLines rows={rows} />
      {lines.length > WRITE_PREVIEW_LINES && (
        <div className="diff-more">{tr("还有 {n} 行未显示", { n: lines.length - WRITE_PREVIEW_LINES })}</div>
      )}
    </div>
  );
}

/** 工具头部的变更摘要（edit：+新增 −删除；write：+N 行） */
function toolSummary(tool: ToolPart): string | null {
  if (tool.edit) {
    let add = 0;
    let del = 0;
    for (const e of tool.edit.edits) {
      for (const r of diffRows(e.oldText, e.newText)) {
        if (r.t === "add") add += 1;
        else if (r.t === "del") del += 1;
      }
    }
    return `+${add} −${del}`;
  }
  if (tool.write) return `+${tool.write.content.split("\n").length}`;
  return null;
}

function ToolRow({ tool }: { tool: ToolPart }) {
  const tr = useT();
  const [open, setOpen] = useState(Boolean(tool.open));
  // 工具身份变了（切会话/重新加载出不同命令）时跟随默认展开状态；同一工具的内容更新保持用户当前的展开状态
  const identity = `${tool.name}\u0000${tool.arg}`;
  useEffect(() => {
    setOpen(Boolean(tool.open));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity]);
  useEffect(() => {
    if (tool.open) setOpen(true);
  }, [tool.open]);

  const summary = toolSummary(tool);
  const hasBody = Boolean(tool.edit || tool.write || tool.body || (tool.images && tool.images.length > 0));
  const bodyRef = useRef<HTMLDivElement>(null);
  // 运行中工具的输出实时增长时自动滚到底部（bash 等长输出）
  useEffect(() => {
    if (!open || tool.status !== "run") return;
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [open, tool.body, tool.status]);
  return (
    <div className={`tool ${open ? "open" : ""}`}>
      <button
        type="button"
        className="tool-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="arrow"><ChevronRightIcon size={12} /></span>
        {(() => {
          const ToolIcon = toolKindIcon(tool.name);
          return <ToolIcon size={13} className="tool-icon" />;
        })()}
        <span className="name">{tool.name}</span>
        <span className="arg">{tool.arg}</span>
        {summary && <span className="tool-summary">{summary}</span>}
        <span className={`st ${tool.status}`}>
          {tool.status === "run" && <span className="spinner" />}
          {tool.status === "ok" && <CheckIcon size={12} />}
          {tool.status === "err" && <AlertIcon size={12} />}
          {tr(tool.statusText).replace(/^[✓✕]\s*/, "")}
        </span>
      </button>
      {open && (hasBody || tool.status === "run") && (
        <div className="tool-body" ref={bodyRef}>
          {tool.edit && <EditDiff edit={tool.edit} />}
          {!tool.edit && tool.write && <WritePreview write={tool.write} />}
          {!tool.edit && !tool.write && (
            <>
              {tool.body ? tr(tool.body) : tool.status === "run" ? tr("运行中…") : ""}
              {tool.images && tool.images.length > 0 && (
                <div className="tool-images">
                  {tool.images.map((src, i) => (
                    <a key={`${src}-${i}`} href={src} target="_blank" rel="noreferrer noopener">
                      <img src={src} alt={tr("工具图片 {n}", { n: i + 1 })} loading="lazy" />
                    </a>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** pi 的 assistant thinking 块：默认折叠，避免长思考撑满消息流 */
function ThinkingBlock({ text }: { text: string }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className={`thinking ${open ? "open" : ""}`}>
      <button
        type="button"
        className="thinking-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="arrow"><ChevronRightIcon size={12} /></span>
        <BulbIcon size={12} />
        <span>{tr("思考过程")}</span>
        <span className="thinking-len">{tr("{n} 字", { n: text.length })}</span>
      </button>
      {open && <div className="thinking-body">{text}</div>}
    </div>
  );
}

/** 压缩点 / 分支摘要等分隔事件 */
function EntryDivider({ label, detail, tone }: { label: string; detail?: string; tone?: "info" | "warn" }) {
  const tr = useT();
  const translateDivider = (text: string) => {
    const m = /^上下文已压缩（(\d+)k tokens）$/.exec(text);
    if (m) return tr("上下文已压缩（{kb}k tokens）", { kb: m[1] });
    return tr(text);
  };
  return (
    <div className={`entry-divider ${tone === "warn" ? "warn" : ""}`}>
      <span className="entry-divider-line" />
      <span className="entry-divider-label">{translateDivider(label)}</span>
      {detail && (
        <details className="entry-divider-detail">
          <summary>{tr("查看摘要")}</summary>
          <Markdown text={detail} />
        </details>
      )}
      <span className="entry-divider-line" />
    </div>
  );
}

export type RunStatusKind = "running" | "bash" | "compacting";

/** 消息流末尾的运行状态行：贴近正在输出的内容，代替原来右上角的悬浮状态 */
function RunStatusLine({ kind }: { kind: RunStatusKind }) {
  const tr = useT();
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    const start = Date.now();
    setElapsed(0);
    const timer = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - start) / 1000));
    }, 500);
    return () => window.clearInterval(timer);
  }, [kind]);

  let label = tr("运行中…");
  if (kind === "bash") label = tr("执行命令中…");
  else if (kind === "compacting") label = tr("正在压缩上下文…");

  return (
    <div className="run-status" role="status" aria-live="polite">
      <span className="spinner" />
      <span>{label}</span>
      {elapsed >= 1 && <span className="run-elapsed">{elapsed}s</span>}
    </div>
  );
}

export interface BranchView {
  leafId: string;
  name: string;
  active: boolean;
}

/** 汇总一轮对话（一条用户消息到下一轮之前）中成功编辑/写入的文件，去重并尽量转为相对 cwd 的路径 */
function collectRoundEditedFiles(round: Message[], cwd: string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const root = cwd ? (cwd.endsWith("/") ? cwd : `${cwd}/`) : "";
  const add = (raw: string) => {
    let p = raw.trim();
    if (!p) return;
    if (root && p.startsWith(root)) p = p.slice(root.length);
    else if (p.startsWith("./")) p = p.slice(2);
    if (!p || seen.has(p)) return;
    seen.add(p);
    out.push(p);
  };
  for (const m of round) {
    if (m.kind !== "assistant") continue;
    for (const part of m.parts) {
      if (part.kind !== "tool" || part.status === "err") continue;
      if (part.edit?.path) add(part.edit.path);
      if (part.write?.path) add(part.write.path);
    }
  }
  return out;
}

interface ChatThreadProps {
  messages: Message[];
  onFork?: (entryId: string) => void;
  /** 递增时表示用户主动发送了消息：强制滚到底部 */
  pinSignal?: number;
  /** 是否正在流式输出（用于“回到底部”提示文案） */
  streaming?: boolean;
  /** 当前运行状态：渲染在消息流末尾；null 表示空闲 */
  runStatus?: RunStatusKind | null;
  /** 当前会话 id：用于本地书签按会话持久化 */
  sessionId?: string | null;
  /** 会话的所有分支（>1 时显示分支切换器） */
  branches?: BranchView[];
  /** 当前查看的分支 leafId；null 表示跟随会话的当前分支 */
  viewLeaf?: string | null;
  onSelectBranch?: (leafId: string | null) => void;
  /** pi 写入的 label（targetId -> 文本） */
  labels?: Record<string, string>;
  /** 当前会话工作目录：用于把每轮修改的文件路径显示为相对路径 */
  cwd?: string | null;
  /** 点击每轮编辑过的文件打开预览 */
  onOpenFile?: (path: string) => void;
  /** 引用消息到输入框 */
  onQuote?: (text: string) => void;
  /** 外部请求滚动到指定消息（如侧栏全文搜索结果） */
  jumpTarget?: { entryId: string; tick: number } | null;
}

function bookmarkStorageKey(sessionId: string) {
  return `pi-station:bookmarks:${sessionId}`;
}

function loadBookmarks(sessionId: string | null | undefined): Record<string, string> {
  if (!sessionId) return {};
  try {
    const raw = JSON.parse(localStorage.getItem(bookmarkStorageKey(sessionId)) ?? "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function messageCopyText(m: Message): string {
  if (m.kind === "user") {
    const rest = m.text
      .replace(/<file name="[^"]*">\n?[\s\S]*?\n?<\/file>\s*/g, "")
      .replace(/\[图片×\d+\]/g, "")
      .trim();
    return rest || m.text.trim();
  }
  if (m.kind === "assistant") {
    return m.parts
      .map((p) => (p.kind === "text" ? p.text : ""))
      .filter(Boolean)
      .join("\n\n")
      .trim();
  }
  return "";
}

function messagePreview(m: Message): string {
  if (m.kind === "user") {
    const rest = m.text
      .replace(/<file name="[^"]*">\n?[\s\S]*?\n?<\/file>\s*/g, "")
      .replace(/\[图片×\d+\]/g, "")
      .trim();
    const line = rest.split("\n").find((l) => l.trim());
    return (line ?? "").trim().slice(0, 24) || "书签";
  }
  if (m.kind === "assistant") {
    for (const p of m.parts) {
      if (p.kind !== "text") continue;
      const line = p.text.split("\n").find((l) => l.trim());
      if (line) return line.trim().slice(0, 24);
    }
  }
  return "书签";
}

export function ChatThread({
  messages,
  onFork,
  pinSignal = 0,
  streaming = false,
  runStatus = null,
  sessionId = null,
  branches = [],
  viewLeaf = null,
  onSelectBranch,
  labels,
  cwd = null,
  onOpenFile,
  onQuote,
  jumpTarget = null,
}: ChatThreadProps) {
  const tr = useT();
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [localBookmarks, setLocalBookmarks] = useState<Record<string, string>>(() => loadBookmarks(sessionId));
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const branchPickerRef = useRef<HTMLDivElement>(null);
  const [scrollTarget, setScrollTarget] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // 外部跳转请求（侧栏搜索命中）：复用书签的滚动高亮
  useEffect(() => {
    if (jumpTarget?.entryId) setScrollTarget(jumpTarget.entryId);
  }, [jumpTarget?.tick]);

  // 切换会话时载入该会话的本地书签
  useEffect(() => {
    setLocalBookmarks(loadBookmarks(sessionId));
    setBranchMenuOpen(false);
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    try {
      const entries = Object.entries(localBookmarks);
      if (entries.length === 0) localStorage.removeItem(bookmarkStorageKey(sessionId));
      else localStorage.setItem(bookmarkStorageKey(sessionId), JSON.stringify(localBookmarks));
    } catch {
      // 本地存储不可用时忽略
    }
  }, [sessionId, localBookmarks]);

  // 分支菜单点击外部 / Esc 关闭
  useEffect(() => {
    if (!branchMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (branchPickerRef.current && !branchPickerRef.current.contains(e.target as Node)) {
        setBranchMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setBranchMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [branchMenuOpen]);

  const isNearBottom = (el: HTMLDivElement) =>
    el.scrollHeight - el.scrollTop - el.clientHeight < 48;

  useEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  useEffect(() => {
    if (pinSignal <= 0) return;
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = true;
    setAtBottom(true);
    // 等新消息渲染进 DOM 后再滚到底
    const raf = requestAnimationFrame(() => {
      const node = scrollRef.current;
      if (node) node.scrollTop = node.scrollHeight;
    });
    return () => cancelAnimationFrame(raf);
  }, [pinSignal]);

  // 书签/搜索跳转：滚动到对应消息并短暂高亮；消息尚未加载时保留目标等下一次渲染再试
  useEffect(() => {
    if (!scrollTarget) return;
    const root = scrollRef.current;
    if (!root) return;
    let target: Element | null = null;
    for (const n of root.querySelectorAll("[data-entry-id]")) {
      if (n.getAttribute("data-entry-id") === scrollTarget) target = n;
    }
    if (!target) {
      if (messages.length > 0) setScrollTarget(null);
      return;
    }
    const node = target as HTMLElement;
    pinnedRef.current = false;
    setAtBottom(false);
    node.scrollIntoView({ block: "center", behavior: "smooth" });
    node.classList.add("flash");
    window.setTimeout(() => node.classList.remove("flash"), 1800);
    setScrollTarget(null);
  }, [scrollTarget, messages]);

  function jumpToBottom() {
    const el = scrollRef.current;
    pinnedRef.current = true;
    setAtBottom(true);
    if (el) el.scrollTop = el.scrollHeight;
  }

  // 每轮对话（以 user 消息为界）结束时对应的修改文件列表，key 为该轮最后一条消息的下标
  const roundEndFiles = new Map<number, string[]>();
  {
    let start = 0;
    for (let i = 0; i <= messages.length; i += 1) {
      const boundary = i === messages.length || messages[i]?.kind === "user";
      if (!boundary) continue;
      if (i > start) {
        const files = collectRoundEditedFiles(messages.slice(start, i), cwd);
        if (files.length > 0) roundEndFiles.set(i - 1, files);
      }
      start = i;
    }
  }

  function toggleBookmark(entryId: string, name: string) {
    setLocalBookmarks((prev) => {
      const next = { ...prev };
      if (next[entryId]) delete next[entryId];
      else next[entryId] = name;
      return next;
    });
  }

  const presentEntryIds = useMemo(() => {
    const ids = new Set<string>();
    for (const m of messages) {
      if ((m.kind === "user" || m.kind === "assistant") && m.entryId) ids.add(m.entryId);
    }
    return ids;
  }, [messages]);

  const bookmarkItems = useMemo(() => {
    const items: { id: string; name: string; pi: boolean }[] = [];
    const seen = new Set<string>();
    for (const [id, name] of Object.entries(labels ?? {})) {
      if (!presentEntryIds.has(id) || !name) continue;
      seen.add(id);
      items.push({ id, name, pi: true });
    }
    for (const [id, name] of Object.entries(localBookmarks)) {
      if (seen.has(id) || !presentEntryIds.has(id)) continue;
      items.push({ id, name, pi: false });
    }
    return items;
  }, [labels, localBookmarks, presentEntryIds]);

  const activeBranch = branches.find((b) => b.active) ?? null;
  const viewedBranch = (viewLeaf ? branches.find((b) => b.leafId === viewLeaf) : null) ?? activeBranch;
  const viewingHistory = Boolean(viewedBranch && !viewedBranch.active);
  const showToolbar = branches.length > 1 || bookmarkItems.length > 0;

  return (
    <div className="chat-wrap">
      {showToolbar && (
        <div className="chat-toolbar">
          {branches.length > 1 && (
            <div className="branch-picker" ref={branchPickerRef}>
              <button
                type="button"
                className={`branch-btn ${viewingHistory ? "history" : ""}`}
                aria-haspopup="menu"
                aria-expanded={branchMenuOpen}
                onClick={() => setBranchMenuOpen((v) => !v)}
                title={tr("切换查看会话分支")}
              >
                <GitBranchIcon size={12} />
                <span className="branch-btn-name">{viewedBranch?.name ?? tr("分支")}</span>
                {viewingHistory && <span className="branch-ro">{tr("历史分支（只读）")}</span>}
                <ChevronDownIcon size={11} />
              </button>
              {branchMenuOpen && (
                <div className="branch-menu" role="menu">
                  {branches.map((b) => (
                    <button
                      key={b.leafId}
                      type="button"
                      role="menuitem"
                      className={`branch-menu-item ${viewedBranch?.leafId === b.leafId ? "on" : ""}`}
                      onClick={() => {
                        setBranchMenuOpen(false);
                        onSelectBranch?.(b.active ? null : b.leafId);
                      }}
                    >
                      <span className="branch-menu-name">{b.name}</span>
                      {b.active && <span className="branch-tag">{tr("当前")}</span>}
                    </button>
                  ))}
                </div>
              )}
              {viewingHistory && (
                <button
                  type="button"
                  className="branch-return"
                  onClick={() => onSelectBranch?.(null)}
                  title={tr("回到当前分支")}
                >
                  {tr("回到当前分支")}
                </button>
              )}
            </div>
          )}
          {bookmarkItems.length > 0 && (
            <fieldset className="bookmark-bar" aria-label={tr("书签")}>
              <BookmarkIcon size={12} className="bookmark-bar-icon" />
              {bookmarkItems.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  className={`bookmark-pill ${b.pi ? "pi" : ""}`}
                  title={b.pi ? tr("pi 标签：{name}", { name: b.name }) : tr("本地书签：{name}", { name: b.name })}
                  onClick={() => setScrollTarget(b.id)}
                >
                  {b.name}
                </button>
              ))}
            </fieldset>
          )}
        </div>
      )}
      <div
        className="scroll"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const near = isNearBottom(el);
          pinnedRef.current = near;
          setAtBottom(near);
        }}
      >
        <div className="stream">
          {messages.map((m, index) => {
            const entryId = m.entryId;
            const actionable = m.kind === "user" || m.kind === "assistant";
            const bookmarked = actionable && entryId ? Boolean(localBookmarks[entryId]) : false;
            const copyText = actionable ? messageCopyText(m) : "";
            const key = m.key ?? `${m.kind}-${index}`;
            let body: React.ReactNode;
            if (m.kind === "user") {
              body = (
                <UserMessage
                  text={m.text}
                  images={m.images}
                  entryId={m.entryId}
                  pending={m.pending}
                  onFork={onFork}
                />
              );
            } else if (m.kind === "divider") {
              body = <EntryDivider label={m.label} detail={m.detail} tone={m.tone} />;
            } else {
              body = (
                <div className="assistant">
                  {m.parts.map((part, partIndex) => {
                    if (part.kind === "text") {
                      return <Markdown key={partIndex} text={part.text} />;
                    }
                    if (part.kind === "thinking") {
                      return <ThinkingBlock key={partIndex} text={part.text} />;
                    }
                    return <ToolRow key={part.id ?? partIndex} tool={part} />;
                  })}
                </div>
              );
            }
            const roundFiles = roundEndFiles.get(index);
            return (
              <Fragment key={key}>
              <div className="msg-wrap" data-entry-id={entryId}>
                {body}
                {actionable && (entryId || copyText) && (
                  <div className="msg-actions">
                    {copyText && (
                      <button
                        type="button"
                        className={`msg-action ${copiedKey === key ? "copied" : ""}`}
                        title={tr("复制消息")}
                        aria-label={tr("复制消息")}
                        onClick={() => {
                          void copyToClipboard(copyText).then((ok) => {
                            if (!ok) return;
                            setCopiedKey(key);
                            window.setTimeout(() => setCopiedKey((v) => (v === key ? null : v)), 1500);
                          });
                        }}
                      >
                        {copiedKey === key ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                      </button>
                    )}
                    {copyText && onQuote && (
                      <button
                        type="button"
                        className="msg-action"
                        title={tr("引用到输入框")}
                        aria-label={tr("引用到输入框")}
                        onClick={() => onQuote(copyText)}
                      >
                        <ChatIcon size={12} />
                      </button>
                    )}
                    {actionable && entryId && (
                      <button
                        type="button"
                        className={`msg-action msg-bookmark ${bookmarked ? "on" : ""}`}
                        title={bookmarked ? tr("移除书签") : tr("添加书签")}
                        aria-label={bookmarked ? tr("移除书签") : tr("添加书签")}
                        aria-pressed={bookmarked}
                        onClick={() => toggleBookmark(entryId, messagePreview(m))}
                      >
                        <BookmarkIcon size={12} filled={bookmarked} />
                      </button>
                    )}
                  </div>
                )}
              </div>
              {index === messages.length - 1 && runStatus && <RunStatusLine kind={runStatus} />}
              {roundFiles && (
                <section className="edited-files" aria-label={tr("编辑的文件")}>
                  <div className="edited-files-head">
                    <PencilIcon size={12} />
                    <span>{tr("本轮编辑的文件")}</span>
                    <span className="edited-files-count">{roundFiles.length}</span>
                  </div>
                  <div className="edited-files-list">
                    {roundFiles.map((f) => (
                      <button
                        key={f}
                        type="button"
                        className="edited-file"
                        title={tr("点击查看 {path}", { path: f })}
                        onClick={() => onOpenFile?.(f)}
                      >
                        <FileIcon size={12} />
                        <span className="edited-file-path">{f}</span>
                      </button>
                    ))}
                  </div>
                </section>
              )}
              </Fragment>
            );
          })}
          {messages.length === 0 && runStatus && <RunStatusLine kind={runStatus} />}
        </div>
      </div>
      {!atBottom && (
        <button type="button" className="scroll-jump" onClick={jumpToBottom} title={tr("回到底部")}>
          <ArrowDownIcon size={13} />
          {streaming ? tr("有输出，回到底部") : tr("回到底部")}
        </button>
      )}
    </div>
  );
}
