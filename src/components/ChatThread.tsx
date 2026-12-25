import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Message, ToolPart } from "../types";
import { useStreamTurn } from "../streamStore";
import { copyToClipboard } from "../clipboard";
import { Markdown } from "../markdown";
import { setSessionLabel } from "../api";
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
  DiffIcon,
  FileIcon,
  FolderIcon,
  GitBranchIcon,
  LockIcon,
  LockOpenIcon,
  PencilIcon,
  SearchIcon,
  TerminalIcon,
  WrenchIcon,
} from "./Icons";
import { FileTypeIcon } from "./FileTypeIcon";
import { useLang, useT } from "../i18n";
import { buildOutline, formatOutlineTime } from "../outline";
import { loadRailLocked, saveRailLocked } from "../stationPrefs";
import { replaceSessionRefsWithTokens, splitSessionRefs } from "../sessionRefs";

const FILE_REF_RE = /<file name="([^"]*)">\n?([\s\S]*?)\n?<\/file>\s*/g;
const INITIAL_WINDOW = 80;
const WINDOW_CHUNK = 80;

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

/** 用户消息分段：连续以 ">" 开头的行作为引用块，其余保持纯文本 */
type UserSegment = { quote: string } | { text: string };

function splitQuoteSegments(text: string): UserSegment[] {
  const segments: UserSegment[] = [];
  let buffer: string[] = [];
  let quoting = false;
  const flush = () => {
    if (buffer.length === 0) return;
    const joined = buffer.join("\n");
    if (quoting) {
      const quote = joined.replace(/^>\s?/gm, "").trim();
      if (quote) segments.push({ quote });
    } else {
      const plain = joined.trim();
      if (plain) segments.push({ text: plain });
    }
    buffer = [];
  };
  for (const line of text.split("\n")) {
    const isQuote = line.startsWith(">");
    if (buffer.length > 0 && isQuote !== quoting) flush();
    quoting = isQuote;
    buffer.push(line);
  }
  flush();
  return segments;
}

const UserMessage = memo(function UserMessage({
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
  const { refs: sessionRefs, rest: afterSessionRefs } = useMemo(() => splitSessionRefs(text), [text]);
  const { refs, rest } = useMemo(() => splitFileRefs(afterSessionRefs), [afterSessionRefs]);
  // 图片已渲染为缩略图，气泡里不再显示 [图片×n] 标记
  const restDisplay = rest.replace(/\[图片×\d+\]/g, "").trim();
  // 引用到输入框时写入的 ">" 前缀在气泡里渲染为引用块，而不是原样显示符号
  const segments = useMemo(() => splitQuoteSegments(restDisplay), [restDisplay]);
  return (
    <div className={`user-row ${pending === "sending" ? "sending" : ""}`}>
      <div className="user-msg">
        {sessionRefs.length > 0 && (
          <div className="file-refs">
            {sessionRefs.map((r, i) => (
              <details key={`${r.id}-${i}`} className="file-ref session-ref">
                <summary title={tr("点击展开/收起引用的会话历史")}>
                  <span className="file-ref-caret"><ChevronRightIcon size={12} /></span>
                  <ChatIcon size={12} className="file-ref-icon" />
                  <span className="file-ref-name">#{r.title}</span>
                  <span className="file-ref-meta">
                    {tr("{n} 条消息", { n: r.count })}
                    {r.omitted > 0 ? ` · ${tr("已省略 {n} 条", { n: r.omitted })}` : ""}
                  </span>
                </summary>
                <pre>{r.body}</pre>
              </details>
            ))}
          </div>
        )}
        {refs.length > 0 && (
          <div className="file-refs">
            {refs.map((r, i) => (
              <details key={`${r.name}-${i}`} className="file-ref">
                <summary title={tr("点击展开/收起引用的文件内容")}>
                  <span className="file-ref-caret"><ChevronRightIcon size={12} /></span>
                  <FileTypeIcon path={r.name} size={14} className="file-ref-icon" />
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
        {segments.map((seg, i) =>
          "quote" in seg ? (
            <blockquote key={i} className="user-quote">
              {seg.quote}
            </blockquote>
          ) : (
            <div key={i} className="user-text">
              {seg.text}
            </div>
          ),
        )}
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
});

function toolBodyText(tool: ToolPart, tr: (s: string) => string): string {
  if (tool.body) return tr(tool.body);
  if (tool.status === "run") return tr("运行中…");
  return "";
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

const ToolRow = memo(function ToolRow({ tool }: { tool: ToolPart }) {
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
          return <ToolIcon size={14} className="tool-icon" />;
        })()}
        <span className="name">{tool.name}</span>
        <span className="arg">{tool.arg}</span>
        {summary && <span className="tool-summary">{summary}</span>}
        <span className={`st ${tool.status}`}>
          {tool.status === "run" && <span className="spinner" />}
          {tool.status === "ok" && <CheckIcon size={12} />}
          {tool.status === "err" && <AlertIcon size={12} />}
          <span className="st-text">{tr(tool.statusText).replace(/^[✓✕]\s*/, "")}</span>
        </span>
      </button>
      {open && (hasBody || tool.status === "run") && (
        <div className="tool-body" ref={bodyRef}>
          {tool.edit && <EditDiff edit={tool.edit} />}
          {!tool.edit && tool.write && <WritePreview write={tool.write} />}
          {!tool.edit && !tool.write && (
            <>
              {toolBodyText(tool, tr)}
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
});

/** pi 的 assistant thinking 块：思考流式输出中默认展开，思考结束后自动收起，也允许手动切换 */
const ThinkingBlock = memo(function ThinkingBlock({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const tr = useT();
  const [open, setOpen] = useState(streaming);
  useEffect(() => {
    setOpen(streaming);
  }, [streaming]);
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
});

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

type RoundFileOp = { kind: "edit"; oldText: string; newText: string } | { kind: "write"; content: string };

interface RoundFileChange {
  path: string;
  added: number;
  removed: number;
  ops: RoundFileOp[];
}

interface RoundStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  /** 本轮墙钟耗时（从用户消息到轮末，含工具执行） */
  durationSec: number | null;
  /** 本轮模型生成耗时（各次请求解码耗时之和，不含工具执行与等待；缺失时回退为 durationSec） */
  genSec: number | null;
  model: string | null;
  toolCalls: number;
  toolErrors: number;
  stopReason: string | null;
  errorMessage: string | null;
  hasUsage: boolean;
}

interface RoundMeta {
  branchEntryId?: string;
  labelEntryId?: string;
  suggestedLabel?: string;
  files: RoundFileChange[];
  stats: RoundStats;
}

function normalizeRoundPath(raw: string, cwd: string | null): string {
  let p = raw.trim();
  let root = "";
  if (cwd) root = cwd.endsWith("/") ? cwd : `${cwd}/`;
  if (root && p.startsWith(root)) p = p.slice(root.length);
  else if (p.startsWith("./")) p = p.slice(2);
  return p;
}

function countLineDiff(oldText: string, newText: string): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const r of diffRows(oldText, newText)) {
    if (r.t === "add") add += 1;
    else if (r.t === "del") del += 1;
  }
  return { add, del };
}

/** 汇总一轮对话中成功 edit/write 的文件、增删行数与具体操作序列（供轮末 diff 展开预览） */
function collectRoundFileChanges(round: Message[], cwd: string | null): RoundFileChange[] {
  const byPath = new Map<string, RoundFileChange>();
  const ensure = (raw: string): RoundFileChange | null => {
    const p = normalizeRoundPath(raw, cwd);
    if (!p) return null;
    let item = byPath.get(p);
    if (!item) {
      item = { path: p, added: 0, removed: 0, ops: [] };
      byPath.set(p, item);
    }
    return item;
  };
  for (const m of round) {
    if (m.kind !== "assistant") continue;
    for (const part of m.parts) {
      if (part.kind !== "tool" || part.status === "err") continue;
      if (part.edit?.path) {
        const item = ensure(part.edit.path);
        if (!item) continue;
        for (const e of part.edit.edits) {
          const { add, del } = countLineDiff(e.oldText, e.newText);
          item.added += add;
          item.removed += del;
          item.ops.push({ kind: "edit", oldText: e.oldText, newText: e.newText });
        }
      }
      if (part.write?.path) {
        const item = ensure(part.write.path);
        if (!item) continue;
        item.added += part.write.content.split("\n").length;
        item.ops.push({ kind: "write", content: part.write.content });
      }
    }
  }
  return [...byPath.values()];
}

function collectRoundStats(round: Message[]): RoundStats {
  const s: RoundStats = {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0,
    durationSec: null, genSec: null, model: null, toolCalls: 0, toolErrors: 0, stopReason: null, errorMessage: null, hasUsage: false,
  };
  let startTs: number | null = null;
  let endTs: number | null = null;
  let genMs = 0;
  let genComplete = true;
  let hasTimedOutput = false;
  for (const m of round) {
    if (m.kind === "user" || m.kind === "assistant") {
      const ts = m.timestamp ? Date.parse(m.timestamp) : NaN;
      if (Number.isFinite(ts)) {
        if (startTs === null) startTs = ts;
        endTs = ts;
      }
    }
    if (m.kind !== "assistant") continue;
    if (m.usage) {
      s.hasUsage = true;
      s.input += m.usage.input ?? 0;
      s.output += m.usage.output ?? 0;
      s.cacheRead += m.usage.cacheRead ?? 0;
      s.cacheWrite += m.usage.cacheWrite ?? 0;
      s.cost += m.usage.cost?.total ?? 0;
      const out = m.usage.output ?? 0;
      if (out > 0) {
        const gen = typeof m.decodeMs === "number" && m.decodeMs > 0
          ? m.decodeMs
          : typeof m.durationMs === "number" && m.durationMs > 0 ? m.durationMs : null;
        if (gen === null) genComplete = false;
        else {
          genMs += gen;
          hasTimedOutput = true;
        }
      }
    }
    if (m.model) s.model = m.model.split("/").pop() ?? m.model;
    if (m.stopReason) s.stopReason = m.stopReason;
    if (m.errorMessage) s.errorMessage = m.errorMessage;
    for (const part of m.parts) {
      if (part.kind !== "tool") continue;
      s.toolCalls += 1;
      if (part.status === "err") s.toolErrors += 1;
    }
  }
  // 手动终止（aborted）不算模型出错：已显示「已中止」徽标，不再提示错误信息
  if (s.stopReason === "aborted") s.errorMessage = null;
  if (startTs !== null && endTs !== null && endTs >= startTs) {
    s.durationSec = Math.round((endTs - startTs) / 100) / 10;
  }
  s.genSec = genComplete && hasTimedOutput && genMs > 0 ? Math.round(genMs) / 1000 : s.durationSec;
  return s;
}

function buildRoundMeta(messages: Message[], cwd: string | null): Map<number, RoundMeta> {
  const map = new Map<number, RoundMeta>();
  let start = 0;
  for (let i = 0; i <= messages.length; i += 1) {
    if (i !== messages.length && messages[i]?.kind !== "user") continue;
    if (i > start) {
      const round = messages.slice(start, i);
      const meta: RoundMeta = { files: collectRoundFileChanges(round, cwd), stats: collectRoundStats(round) };
      for (let k = round.length - 1; k >= 0; k -= 1) {
        const m = round[k];
        if (!m || !m.entryId || meta.branchEntryId) continue;
        meta.branchEntryId = m.entryId;
      }
      for (let k = round.length - 1; k >= 0; k -= 1) {
        const m = round[k];
        if (m && (m.kind === "user" || m.kind === "assistant") && m.entryId) {
          meta.labelEntryId = m.entryId;
          break;
        }
      }
      // 自动标签名：优先取该轮用户提问首行前 12 字，为空则取助手回复首行
      const firstUser = round.find((m) => m.kind === "user") as Extract<Message, { kind: "user" }> | undefined;
      let text = (firstUser?.text ?? "")
        .replace(/<file name="[^"]*">\n?[\s\S]*?\n?<\/file>\s*/g, "")
        .replace(/\[图片×\d+\]/g, "")
        .trim();
      if (!text) {
        for (let k = round.length - 1; k >= 0 && !text; k -= 1) {
          const m = round[k];
          if (m?.kind === "assistant") {
            for (const p of m.parts) {
              if (p.kind === "text" && p.text.trim()) { text = p.text.trim(); break; }
            }
          }
        }
      }
      const firstLine = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "标记";
      meta.suggestedLabel = firstLine.slice(0, 12);
      map.set(i - 1, meta);
    }
    start = i;
  }
  return map;
}

function fmtDuration(sec: number): string {
  if (sec < 60) return `${Number(sec.toFixed(1))}s`;
  const m = Math.floor(sec / 60);
  return `${m}m${Math.round(sec % 60)}s`;
}

/** 拆分目录与文件名：目录部分用于左侧省略，文件名始终完整显示 */
function splitEditedFilePath(path: string): { dir: string; name: string } {
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (idx < 0) return { dir: "", name: path };
  return { dir: path.slice(0, idx + 1), name: path.slice(idx + 1) };
}

/** 本轮修改文件卡片：文件级 +N −M 汇总，支持单文件或整轮展开本轮 diff */
function EditedFilesSection({ files, onOpenFile }: { files: RoundFileChange[]; onOpenFile?: (path: string) => void }) {
  const tr = useT();
  const [openMap, setOpenMap] = useState<Record<string, boolean>>({});
  const totalAdd = files.reduce((acc, f) => acc + f.added, 0);
  const totalDel = files.reduce((acc, f) => acc + f.removed, 0);
  const allOpen = files.length > 0 && files.every((f) => openMap[f.path]);
  return (
    <section className="edited-files" aria-label={tr("编辑的文件")}>
      <div className="edited-files-head">
        <PencilIcon size={12} />
        <span>{tr("本轮编辑的文件")}</span>
        <span className="edited-files-count">{files.length}</span>
        <span className="edited-files-sum"><span className="add">+{totalAdd}</span> <span className="del">−{totalDel}</span></span>
        <button
          type="button"
          className="round-diff-toggle"
          onClick={() => {
            const next: Record<string, boolean> = {};
            for (const f of files) next[f.path] = !allOpen;
            setOpenMap(next);
          }}
        >
          <DiffIcon size={12} />
          <span>{allOpen ? tr("收起 diff") : tr("查看本轮 diff")}</span>
        </button>
      </div>
      <div className="edited-files-list">
        {files.map((f) => {
          const isOpen = Boolean(openMap[f.path]);
          const { dir, name } = splitEditedFilePath(f.path);
          return (
            <div key={f.path} className="edited-file-row">
              <div className="edited-file-item">
                <button
                  type="button"
                  className="edited-file-expand"
                  title={isOpen ? tr("收起本轮 diff") : tr("展开本轮 diff")}
                  aria-expanded={isOpen}
                  onClick={() => setOpenMap((prev) => ({ ...prev, [f.path]: !prev[f.path] }))}
                >
                  {isOpen ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                </button>
                <button
                  type="button"
                  className="edited-file"
                  title={tr("点击查看 {path}（完整文件）", { path: f.path })}
                  onClick={() => onOpenFile?.(f.path)}
                >
                  <FileTypeIcon path={f.path} />
                  <span className="edited-file-path">
                    {dir && (
                      <>
                        <span className="edited-file-dir">{dir.slice(0, -1)}</span>
                        <span className="edited-file-sep">{dir.slice(-1)}</span>
                      </>
                    )}
                    <span className="edited-file-name">{name}</span>
                  </span>
                  <span className="edited-file-diff"><span className="add">+{f.added}</span> <span className="del">−{f.removed}</span></span>
                </button>
              </div>
              {isOpen && (
                <div className="round-file-diff">
                  {f.ops.map((op, i) =>
                    op.kind === "edit"
                      ? <EditDiff key={i} edit={{ path: f.path, edits: [{ oldText: op.oldText, newText: op.newText }] }} />
                      : <WritePreview key={i} write={{ path: f.path, content: op.content }} />
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** 模型错误原文可能是一大段 JSON（如 429 配额提示），提取其中的 message 字段便于阅读 */
function formatModelError(raw: string): string {
  const idx = raw.indexOf("{");
  const prefix = idx > 0 ? raw.slice(0, idx).trim() : "";
  if (idx >= 0) {
    try {
      const obj = JSON.parse(raw.slice(idx)) as { message?: unknown };
      if (typeof obj.message === "string" && obj.message.trim()) {
        return prefix ? `${prefix} ${obj.message.trim()}` : obj.message.trim();
      }
    } catch {
      // 非 JSON，原样展示
    }
  }
  return raw;
}

/** 轮末摘要与操作栏：分支（自动序号命名）、一键自动标签、token/费用/耗时/工具统计 */
function RoundFooter({
  meta,
  sessionFile,
  labels,
  onBranchAt,
  onLabelsChanged,
}: {
  meta: RoundMeta;
  sessionFile: string | null;
  labels?: Record<string, string>;
  onBranchAt?: (entryId: string) => void;
  onLabelsChanged?: () => void;
}) {
  const tr = useT();
  const [savingLabel, setSavingLabel] = useState(false);
  const [labelErr, setLabelErr] = useState<string | null>(null);

  const s = meta.stats;
  // 生成速度：本轮累计输出 tokens ÷ 模型生成耗时（不含工具执行与等待）
  const tps = s.hasUsage && s.output > 0 && s.genSec !== null && s.genSec > 0 ? s.output / s.genSec : null;
  const fmtTps = (n: number) => (n >= 100 ? n.toFixed(0) : n.toFixed(1));
  const labelTargetId = meta.labelEntryId;
  const currentPiLabel = (labelTargetId && labels?.[labelTargetId]) || "";

  const statTitle = [
    tps === null ? "" : `${tr("生成速度")} ${fmtTps(tps)} tokens/s`,
    `${tr("输入")} ${s.input} · ${tr("输出")} ${s.output}`,
    `${tr("缓存读取")} ${s.cacheRead} · ${tr("缓存写入")} ${s.cacheWrite}`,
    `${tr("费用")} $${s.cost.toFixed(6)}`,
    s.genSec === null ? "" : `${tr("生成耗时")} ${s.genSec}s`,
    s.durationSec === null ? "" : `${tr("耗时")} ${s.durationSec}s`,
    s.model ? `${tr("模型")} ${s.model}` : "",
  ].filter(Boolean).join("\n");

  // 一键切换标签：未打标签时自动按本轮内容生成名称写入，已打标签时直接移除（无输入框）
  async function toggleLabel() {
    if (!sessionFile || !labelTargetId || savingLabel) return;
    setSavingLabel(true);
    setLabelErr(null);
    try {
      let nextValue = "";
      if (!currentPiLabel) {
        const base = (meta.suggestedLabel || tr("标记")).trim();
        const used = new Set(Object.values(labels ?? {}));
        nextValue = base;
        for (let seq = 2; used.has(nextValue); seq += 1) nextValue = `${base} ${seq}`;
      }
      await setSessionLabel(sessionFile, labelTargetId, nextValue);
      onLabelsChanged?.();
    } catch (e) {
      setLabelErr(String(e instanceof Error ? e.message : e));
    } finally {
      setSavingLabel(false);
    }
  }

  return (
    <div className="round-footer-block">
      <div className="round-end-bar">
        {meta.branchEntryId && onBranchAt && (
          <button
            type="button"
            className="round-branch-btn"
            title={tr("从这一轮之后分叉为新会话，原会话保持不变")}
            onClick={() => onBranchAt(meta.branchEntryId!)}
          >
            <GitBranchIcon size={12} />
            <span>{tr("分支")}</span>
          </button>
        )}
        {labelTargetId && sessionFile && onBranchAt && (
          <button
            type="button"
            className={`round-label-btn ${currentPiLabel ? "on" : ""}`}
            title={currentPiLabel ? tr("当前标签：{name}（点击移除）", { name: currentPiLabel }) : tr("打标签（自动以本轮内容命名，写入会话标签并同步到顶部书签栏，再点一次移除）")}
            disabled={savingLabel}
            onClick={() => void toggleLabel()}
          >
            <BookmarkIcon size={12} filled={Boolean(currentPiLabel)} />
            <span>{currentPiLabel || tr("标签")}</span>
          </button>
        )}
        <div className="round-stats" title={statTitle}>
          {tps !== null && (
            <span className="round-stat tps">{fmtTps(tps)} tokens/s</span>
          )}
          {s.cost > 0 && (
            <span className="round-stat">${s.cost < 0.01 ? s.cost.toFixed(4) : s.cost.toFixed(3)}</span>
          )}
          {s.durationSec !== null && s.durationSec > 0 && (
            <span className="round-stat">{fmtDuration(s.durationSec)}</span>
          )}
          {s.toolCalls > 0 && (
            <span className={`round-stat ${s.toolErrors > 0 ? "has-err" : ""}`}>
              {s.toolErrors > 0 ? tr("{n} 次工具 · {e} 失败", { n: s.toolCalls, e: s.toolErrors }) : tr("{n} 次工具", { n: s.toolCalls })}
            </span>
          )}
          {s.model && <span className="round-stat model">{s.model}</span>}
          {s.stopReason === "length" && <span className="round-flag warn">{tr("已截断")}</span>}
          {s.stopReason === "aborted" && <span className="round-flag warn">{tr("已中止")}</span>}
          {s.stopReason === "error" && <span className="round-flag err">{tr("出错")}</span>}
        </div>
      </div>
      {s.errorMessage && (
        <div className="round-error" role="alert">
          <span className="round-error-label">{tr("模型调用出错")}</span>
          <span className="round-error-text">{formatModelError(s.errorMessage)}</span>
        </div>
      )}
      {labelErr && <div className="round-form-err">{labelErr}</div>}
    </div>
  );
}

interface PendingUserItem {
  id: string;
  text: string;
  status: "sending" | "sent";
  createdAt: number;
}

interface MessageRowProps {
  m: Message;
  meta?: RoundMeta;
  sessionRunning: boolean;
  sessionFile: string | null;
  labels?: Record<string, string>;
  bookmarked: boolean;
  onFork?: (entryId: string) => void;
  onBranchAt?: (entryId: string) => void;
  onLabelsChanged?: () => void;
  onOpenFile?: (path: string) => void;
  onQuote?: (text: string) => void;
  onToggleBookmark: (entryId: string, name: string) => void;
}

const MessageRow = memo(function MessageRow({
  m,
  meta,
  sessionRunning,
  sessionFile,
  labels,
  bookmarked,
  onFork,
  onBranchAt,
  onLabelsChanged,
  onOpenFile,
  onQuote,
  onToggleBookmark,
  msgIndex,
}: MessageRowProps & { msgIndex?: number }) {
  const tr = useT();
  const [copied, setCopied] = useState(false);
  const entryId = m.entryId;
  const actionable = m.kind === "user" || m.kind === "assistant";
  const copyText = actionable ? messageCopyText(m) : "";
  let body: React.ReactNode;
  if (m.kind === "user") {
    body = <UserMessage text={m.text} images={m.images} entryId={m.entryId} pending={m.pending} onFork={onFork} />;
  } else if (m.kind === "divider") {
    body = <EntryDivider label={m.label} detail={m.detail} tone={m.tone} />;
  } else {
    body = (
      <div className="assistant">
        {m.parts.map((part, partIndex) => {
          if (part.kind === "text") return <Markdown key={partIndex} text={part.text} />;
          if (part.kind === "thinking") return <ThinkingBlock key={partIndex} text={part.text} streaming={part.streaming} />;
          return <ToolRow key={part.id ?? partIndex} tool={part} />;
        })}
      </div>
    );
  }
  const isEmptyAssistant = m.kind === "assistant" && m.parts.length === 0;
  return (
    <>
      {!isEmptyAssistant && (
        <div className="msg-wrap" data-entry-id={entryId} data-msg-idx={msgIndex}>
          {body}
          {actionable && (entryId || copyText) && (
            <div className="msg-actions">
              {copyText && (
                <button
                  type="button"
                  className={`msg-action ${copied ? "copied" : ""}`}
                  title={tr("复制消息")}
                  aria-label={tr("复制消息")}
                  onClick={() => {
                    void copyToClipboard(copyText).then((ok) => {
                      if (!ok) return;
                      setCopied(true);
                      window.setTimeout(() => setCopied(false), 1500);
                    });
                  }}
                >
                  {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                </button>
              )}
              {copyText && onQuote && (
                <button type="button" className="msg-action" title={tr("引用到输入框")} aria-label={tr("引用到输入框")} onClick={() => onQuote(copyText)}>
                  <ChatIcon size={12} />
                </button>
              )}
              {entryId && (
                <button
                  type="button"
                  className={`msg-action msg-bookmark ${bookmarked ? "on" : ""}`}
                  title={bookmarked ? tr("移除书签") : tr("添加书签")}
                  aria-label={bookmarked ? tr("移除书签") : tr("添加书签")}
                  aria-pressed={bookmarked}
                  onClick={() => onToggleBookmark(entryId, messagePreview(m))}
                >
                  <BookmarkIcon size={12} filled={bookmarked} />
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {meta && meta.files.length > 0 && !sessionRunning && <EditedFilesSection files={meta.files} onOpenFile={onOpenFile} />}
      {meta && (meta.files.length > 0 || meta.branchEntryId || meta.stats.hasUsage || meta.stats.toolCalls > 0 || meta.stats.errorMessage) && (
        <RoundFooter meta={meta} sessionFile={sessionFile && !sessionFile.startsWith("local-draft:") ? sessionFile : null} labels={labels} onBranchAt={onBranchAt} onLabelsChanged={onLabelsChanged} />
      )}
    </>
  );
});

interface LiveStreamTailProps {
  streamKey: string | null;
  pendingOutgoing: PendingUserItem[];
  lastPersisted?: Message;
  viewingHistory: boolean;
  persistedToolIds: Set<string>;
  sessionRunning: boolean;
  sessionFile: string | null;
  labels?: Record<string, string>;
  onFork?: (entryId: string) => void;
  onBranchAt?: (entryId: string) => void;
  onLabelsChanged?: () => void;
  onOpenFile?: (path: string) => void;
  onQuote?: (text: string) => void;
  onToggleBookmark: (entryId: string, name: string) => void;
  onContentGrow: () => void;
}

/** 唯一订阅流式 store 的组件：token 与工具输出到达时只重渲染消息流末尾，不触碰 App 与历史消息 */
const LiveStreamTail = memo(function LiveStreamTail({
  streamKey,
  pendingOutgoing,
  lastPersisted,
  viewingHistory,
  persistedToolIds,
  sessionRunning,
  sessionFile,
  labels,
  onFork,
  onBranchAt,
  onLabelsChanged,
  onOpenFile,
  onQuote,
  onToggleBookmark,
  onContentGrow,
}: LiveStreamTailProps) {
  const live = useStreamTurn(viewingHistory ? null : streamKey);

  useEffect(() => {
    onContentGrow();
  }, [live.text, live.thinking, live.tools, onContentGrow]);

  const lastPersistedText = lastPersisted?.kind === "assistant" ? lastPersisted.parts.map((p) => (p.kind === "text" ? p.text : "")).join("") : "";
  const lastPersistedThinking = lastPersisted?.kind === "assistant" ? lastPersisted.parts.map((p) => (p.kind === "thinking" ? p.text : "")).join("") : "";
  const liveDuplicate = Boolean(live.text || live.thinking) && lastPersisted?.kind === "assistant" && lastPersistedText.trim() === live.text.trim() && lastPersistedThinking.trim() === live.thinking.trim();
  const liveParts: Extract<Message, { kind: "assistant" }>["parts"] = [];
  if (live.thinking) liveParts.push({ kind: "thinking", text: live.thinking, streaming: live.thinkingActive });
  if (live.text) liveParts.push({ kind: "text", text: live.text });
  const liveMessage: Message | null = !viewingHistory && liveParts.length > 0 && !liveDuplicate ? { kind: "assistant", key: "live-assistant", parts: liveParts } : null;

  const visibleLiveTools = viewingHistory ? [] : live.tools.filter((t) => !t.id || !persistedToolIds.has(t.id));
  const liveToolsMessage: Message | null = visibleLiveTools.length > 0 ? { kind: "assistant", key: "live-tools", parts: visibleLiveTools } : null;
  const before = liveMessage ? pendingOutgoing.filter((o) => o.createdAt <= live.startedAt) : pendingOutgoing;
  const after = liveMessage ? pendingOutgoing.filter((o) => o.createdAt > live.startedAt) : [];

  const renderUser = (o: PendingUserItem) => (
    <MessageRow
      key={`out:${o.id}`}
      m={{ kind: "user", key: `out:${o.id}`, text: o.text, pending: o.status }}
      sessionRunning={sessionRunning}
      sessionFile={sessionFile}
      labels={labels}
      bookmarked={false}
      onFork={onFork}
      onBranchAt={onBranchAt}
      onLabelsChanged={onLabelsChanged}
      onOpenFile={onOpenFile}
      onQuote={onQuote}
      onToggleBookmark={onToggleBookmark}
    />
  );

  const sharedRowProps = {
    sessionRunning,
    sessionFile,
    labels,
    bookmarked: false,
    onFork,
    onBranchAt,
    onLabelsChanged,
    onOpenFile,
    onQuote,
    onToggleBookmark,
  };

  return (
    <>
      {before.map(renderUser)}
      {liveMessage && <MessageRow key="live-assistant" m={liveMessage} {...sharedRowProps} />}
      {liveToolsMessage && <MessageRow key="live-tools" m={liveToolsMessage} {...sharedRowProps} />}
      {after.map(renderUser)}
    </>
  );
});

interface ChatThreadProps {
  messages: Message[];
  liveStreamKey?: string | null;
  pendingOutgoing?: PendingUserItem[];
  lastPersisted?: Message;
  persistedToolIds?: Set<string>;
  onFork?: (entryId: string) => void;
  /** 在某轮对话末尾点击「分支」：从该 entry 之后创建新分支会话 */
  onBranchAt?: (entryId: string) => void;
  /** 当前会话的 sessionFile（.jsonl），用于写入 Pi 原生标签 */
  sessionFile?: string | null;
  /** Pi 标签写入成功后刷新会话详情 */
  onLabelsChanged?: () => void;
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
    const rest = replaceSessionRefsWithTokens(m.text)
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
    const rest = replaceSessionRefsWithTokens(m.text)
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

const EMPTY_ID_SET = new Set<string>();
const EMPTY_OUTGOING: PendingUserItem[] = [];

export function ChatThread({
  messages,
  liveStreamKey = null,
  pendingOutgoing = EMPTY_OUTGOING,
  lastPersisted,
  persistedToolIds = EMPTY_ID_SET,
  onFork,
  onBranchAt,
  sessionFile = null,
  onLabelsChanged,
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
  const lang = useLang();
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [localBookmarks, setLocalBookmarks] = useState<Record<string, string>>(() => loadBookmarks(sessionId));
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const branchPickerRef = useRef<HTMLDivElement>(null);
  const [scrollTarget, setScrollTarget] = useState<string | null>(null);
  /** 划选引用浮层：选中文本与其在 chat-wrap 内的定位 */
  const [selectionPopup, setSelectionPopup] = useState<{ text: string; top: number; left: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [activeOutlineId, setActiveOutlineId] = useState<string | null>(null);
  const [railTops, setRailTops] = useState<Record<string, number>>({});
  const [hoverRailKey, setHoverRailKey] = useState<string | null>(null);
  const [railHover, setRailHover] = useState(false);
  const [railFocus, setRailFocus] = useState(false);
  const [railLocked, setRailLocked] = useState<boolean>(loadRailLocked);
  const railListRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const railCloseTimer = useRef<number | null>(null);
  const [railHeight, setRailHeight] = useState(0);
  const outline = useMemo(() => buildOutline(messages), [messages]);
  const railItems = useMemo(
    () => outline.filter((item) => item.entryId && railTops[item.entryId] !== undefined),
    [outline, railTops],
  );
  const hasRail = railItems.length > 0;
  // 跟踪导航线容器高度，用于按像素距离合并过密的节点
  useEffect(() => {
    if (!hasRail) {
      setRailHeight(0);
      return;
    }
    const el = railRef.current;
    if (!el) return;
    const update = () => setRailHeight(el.clientHeight);
    update();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasRail]);
  // 把屏幕上距离过近的节点合并成一个簇：长会话（AI 回复很多）时避免导航点糊成一片
  const railClusters = useMemo(() => {
    // 底部为锁定按钮预留空间，避免最后一个节点被按钮遮挡
    const maxPct = railHeight > 0 ? Math.min(98, Math.max(2, 100 - (36 / railHeight) * 100)) : 98;
    const placed = railItems
      .map((item) => ({
        item,
        pct: Math.min(maxPct, Math.max(2, railTops[item.entryId ?? ""] ?? 50)),
      }))
      .sort((a, b) => a.pct - b.pct);
    const minGapPct = railHeight > 0 ? (12 / railHeight) * 100 : 0;
    const clusters: { pct: number; items: typeof railItems }[] = [];
    for (const { item, pct } of placed) {
      const last = clusters[clusters.length - 1];
      if (minGapPct > 0 && last && pct - last.pct < minGapPct) {
        last.items.push(item);
      } else {
        clusters.push({ pct, items: [item] });
      }
    }
    return clusters.map((cluster) => {
      // 合并簇优先以用户消息作为代表（蓝点），否则取簇内第一条
      const users = cluster.items.filter((i) => i.role === "user");
      const item = users.length > 0 ? users[users.length - 1]! : cluster.items[0]!;
      return {
        key: item.key,
        pct: cluster.pct,
        item,
        count: cluster.items.length,
        active: cluster.items.some((i) => i.entryId !== null && i.entryId === activeOutlineId),
      };
    });
  }, [railItems, railTops, railHeight, activeOutlineId]);
  const railExpanded = !railLocked && (railHover || railFocus);
  const toggleRailLock = () => {
    const next = !railLocked;
    setRailLocked(next);
    saveRailLocked(next);
    // 解锁后释放按钮焦点，避免 railFocus 让导航继续保持展开
    if (!next) {
      const active = document.activeElement as HTMLElement | null;
      if (active && active.closest(".msg-rail")) active.blur();
    }
  };
  const cancelRailClose = () => {
    if (railCloseTimer.current !== null) {
      window.clearTimeout(railCloseTimer.current);
      railCloseTimer.current = null;
    }
  };
  const openRailHover = () => {
    cancelRailClose();
    setRailHover(true);
  };
  const closeRailHoverSoon = () => {
    cancelRailClose();
    railCloseTimer.current = window.setTimeout(() => {
      railCloseTimer.current = null;
      setRailHover(false);
      setHoverRailKey(null);
    }, 200);
  };
  useEffect(
    () => () => {
      if (railCloseTimer.current !== null) window.clearTimeout(railCloseTimer.current);
    },
    [],
  );

  // 外部跳转请求（侧栏搜索命中）：复用书签的滚动高亮
  useEffect(() => {
    if (jumpTarget?.entryId) setScrollTarget(jumpTarget.entryId);
  }, [jumpTarget?.tick]);

  // 切换会话时载入该会话的本地书签
  useEffect(() => {
    setLocalBookmarks(loadBookmarks(sessionId));
    setBranchMenuOpen(false);
    cancelRailClose();
    setHoverRailKey(null);
    setRailHover(false);
    setRailFocus(false);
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

  // 树状导航线：滚动时跟踪当前阅读位置，高亮对应节点
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    let raf = 0;
    const compute = () => {
      raf = 0;
      const base = root.getBoundingClientRect().top + 64;
      let current: string | null = null;
      for (const n of root.querySelectorAll<HTMLElement>("[data-entry-id]")) {
        if (n.getBoundingClientRect().top <= base) current = n.getAttribute("data-entry-id");
        else break;
      }
      setActiveOutlineId(current);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(compute);
    };
    compute();
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      root.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [outline.length]);

  // 测量每条消息在滚动内容中的相对位置，映射到右侧导航线上的节点
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const total = root.scrollHeight;
      if (!total) return;
      const rootTop = root.getBoundingClientRect().top - root.scrollTop;
      const next: Record<string, number> = {};
      for (const n of root.querySelectorAll<HTMLElement>("[data-entry-id]")) {
        const id = n.getAttribute("data-entry-id");
        if (!id) continue;
        const top = n.getBoundingClientRect().top - rootTop;
        next[id] = Math.min(100, Math.max(0, (top / total) * 100));
      }
      setRailTops((prev) => {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(next);
        if (prevKeys.length === nextKeys.length && nextKeys.every((k) => prev[k] === next[k])) return prev;
        return next;
      });
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    schedule();
    const stream = root.querySelector(".stream");
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    if (ro) {
      if (stream) ro.observe(stream);
      ro.observe(root);
    }
    const mo = stream ? new MutationObserver(schedule) : null;
    if (mo && stream) mo.observe(stream, { childList: true, subtree: true, characterData: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [sessionId]);

  // 导航线列表展开时按 Esc 收起
  useEffect(() => {
    if (!railExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const active = document.activeElement as HTMLElement | null;
      cancelRailClose();
      setRailHover(false);
      setRailFocus(false);
      setHoverRailKey(null);
      if (active && active.closest(".msg-rail")) active.blur();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [railExpanded]);

  // 列表展开时把当前阅读位置（或悬停节点）对应的条目滚动到可见区域
  useEffect(() => {
    if (!railExpanded) return;
    const list = railListRef.current;
    if (!list) return;
    const targetId = hoverRailKey
      ? railItems.find((i) => i.key === hoverRailKey)?.entryId
      : activeOutlineId;
    if (!targetId) return;
    for (const el of list.querySelectorAll<HTMLElement>("[data-rail-entry]")) {
      if (el.getAttribute("data-rail-entry") !== targetId) continue;
      el.scrollIntoView({ block: "nearest" });
      break;
    }
  }, [railExpanded, hoverRailKey, activeOutlineId, railItems]);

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

  // 长会话窗口化：默认只渲染末尾 INITIAL_WINDOW 条；展开更早消息时按首条可见消息恢复滚动锚点，避免跳动
  const windowKey = `${sessionId ?? ""}:${viewLeaf ?? ""}`;
  const [winState, setWinState] = useState<{ key: string; start: number; auto: boolean }>(() => ({
    key: windowKey,
    start: Math.max(0, messages.length - INITIAL_WINDOW),
    auto: true,
  }));
  const windowStart = Math.min(
    Math.max(0, winState.key === windowKey ? winState.start : Math.max(0, messages.length - INITIAL_WINDOW)),
    messages.length,
  );
  const windowAnchorRef = useRef<{ idx: number; top: number } | null>(null);

  useEffect(() => {
    setWinState((prev) => {
      const desired = Math.max(0, messages.length - INITIAL_WINDOW);
      if (prev.key !== windowKey) return { key: windowKey, start: desired, auto: true };
      // 仍处于贴底自动跟随状态时，窗口始终对齐最新消息尾部（异步加载历史时不闪全量）
      if (prev.auto && pinnedRef.current) {
        return prev.start === desired ? prev : { ...prev, start: desired };
      }
      const clamped = Math.min(prev.start, messages.length);
      return clamped === prev.start ? prev : { ...prev, start: clamped };
    });
  }, [windowKey, messages]);

  useLayoutEffect(() => {
    const anchor = windowAnchorRef.current;
    if (!anchor) return;
    windowAnchorRef.current = null;
    const root = scrollRef.current;
    if (!root) return;
    const node = root.querySelector<HTMLElement>(`[data-msg-idx="${anchor.idx}"]`);
    if (!node) return;
    const delta = node.getBoundingClientRect().top - anchor.top;
    if (delta !== 0) root.scrollTop += delta;
  }, [windowStart]);

  function loadEarlierMessages() {
    const root = scrollRef.current;
    const first = root?.querySelector<HTMLElement>("[data-msg-idx]");
    pinnedRef.current = false;
    setAtBottom(false);
    if (first && Number(first.getAttribute("data-msg-idx")) === windowStart) {
      windowAnchorRef.current = { idx: windowStart, top: first.getBoundingClientRect().top };
    }
    setWinState({
      key: windowKey,
      start: Math.max(0, windowStart - WINDOW_CHUNK),
      auto: false,
    });
  }

  // 书签/搜索跳转：滚动到对应消息并短暂高亮；若目标在折叠窗口之外，先扩窗把它渲染出来
  useEffect(() => {
    if (!scrollTarget) return;
    const root = scrollRef.current;
    if (!root) return;
    let target: Element | null = null;
    for (const n of root.querySelectorAll("[data-entry-id]")) {
      if (n.getAttribute("data-entry-id") === scrollTarget) target = n;
    }
    if (!target) {
      if (messages.length > 0) {
        const idx = messages.findIndex((m) => m.entryId === scrollTarget);
        if (idx >= 0 && idx < windowStart) {
          pinnedRef.current = false;
          setWinState({ key: windowKey, start: Math.max(0, idx - 4), auto: false });
          return;
        }
        setScrollTarget(null);
      }
      return;
    }
    const node = target as HTMLElement;
    pinnedRef.current = false;
    setAtBottom(false);
    node.scrollIntoView({ block: "center", behavior: "smooth" });
    node.classList.add("flash");
    window.setTimeout(() => node.classList.remove("flash"), 1800);
    setScrollTarget(null);
  }, [scrollTarget, messages, windowStart, windowKey]);

  function jumpToBottom() {
    const el = scrollRef.current;
    pinnedRef.current = true;
    setAtBottom(true);
    if (el) el.scrollTop = el.scrollHeight;
  }

  // 划选文本引用：在消息流内选中一段文字后，浮出「引用」按钮把选区送进输入框
  function handleSelectionEnd() {
    if (!onQuote) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelectionPopup(null);
      return;
    }
    const text = sel.toString().trim();
    const stream = scrollRef.current?.querySelector(".stream");
    const wrap = wrapRef.current;
    const range = sel.getRangeAt(0);
    if (!text || !stream || !wrap || !stream.contains(range.commonAncestorContainer)) {
      setSelectionPopup(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    const wrapRect = wrap.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setSelectionPopup(null);
      return;
    }
    // 浮层在选区上方居中，靠近顶部时改放下方，横向留出自身宽度避免贴边
    const half = 60;
    const centerX = Math.min(Math.max(rect.left - wrapRect.left + rect.width / 2, half), Math.max(wrapRect.width - half, half));
    const topInWrap = rect.top - wrapRect.top;
    const top = topInWrap > 42 ? topInWrap - 34 : Math.max(rect.bottom - wrapRect.top + 8, 4);
    setSelectionPopup({ text, top, left: centerX });
  }

  function applySelectionQuote() {
    const popup = selectionPopup;
    setSelectionPopup(null);
    if (!popup) return;
    window.getSelection()?.removeAllRanges();
    onQuote?.(popup.text);
  }

  // 选区被清空（点击别处、Esc）时收起浮层；切会话也收起
  useEffect(() => {
    if (!selectionPopup) return;
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) setSelectionPopup(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setSelectionPopup(null);
        window.getSelection()?.removeAllRanges();
        return;
      }
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName ?? "";
      const editing = tag === "INPUT" || tag === "TEXTAREA" || Boolean(target?.isContentEditable);
      if (!editing && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === "q") {
        e.preventDefault();
        applySelectionQuote();
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [selectionPopup]);

  useEffect(() => {
    setSelectionPopup(null);
  }, [sessionId]);

  // 每轮对话的轮末元数据（修改文件与 diff、token/费用/工具统计、分支/标签锚点 entryId）
  const roundMeta = useMemo(() => buildRoundMeta(messages, cwd), [messages, cwd]);
  // 会话运行中不展示更改的文件，等会话结束（空闲）后再显示
  const sessionRunning = streaming || runStatus !== null;

  const toggleBookmark = useCallback((entryId: string, name: string) => {
    setLocalBookmarks((prev) => {
      const next = { ...prev };
      if (next[entryId]) delete next[entryId];
      else next[entryId] = name;
      return next;
    });
  }, []);

  const handleContentGrow = useCallback(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, []);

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
    <div className="chat-wrap" ref={wrapRef}>
      <div className="chat-body">
        <div className="chat-main">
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
                    <ChevronDownIcon size={12} />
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
          <div className="chat-stage">
          <div
          className="scroll"
          ref={scrollRef}
        onMouseUp={handleSelectionEnd}
        onKeyUp={handleSelectionEnd}
        onScroll={(e) => {
          const el = e.currentTarget;
          const near = isNearBottom(el);
          pinnedRef.current = near;
          setAtBottom(near);
          setSelectionPopup((p) => (p ? null : p));
        }}
      >
        <div className="stream">
          {windowStart > 0 && (
            <div className="load-earlier-wrap">
              <button type="button" className="load-earlier-btn" onClick={loadEarlierMessages}>
                {tr("加载更早的消息（还有 {n} 条）", { n: windowStart })}
              </button>
            </div>
          )}
          {messages.slice(windowStart).map((m, offset) => {
            const index = windowStart + offset;
            return (
            <MessageRow
              key={m.key ?? `${m.kind}-${index}`}
              msgIndex={index}
              m={m}
              meta={roundMeta.get(index)}
              sessionRunning={sessionRunning}
              sessionFile={sessionFile}
              labels={labels}
              bookmarked={(m.kind === "user" || m.kind === "assistant") && m.entryId ? Boolean(localBookmarks[m.entryId]) : false}
              onFork={onFork}
              onBranchAt={onBranchAt}
              onLabelsChanged={onLabelsChanged}
              onOpenFile={onOpenFile}
              onQuote={onQuote}
              onToggleBookmark={toggleBookmark}
            />
            );
          })}
          <LiveStreamTail
            streamKey={liveStreamKey}
            pendingOutgoing={pendingOutgoing}
            lastPersisted={lastPersisted}
            viewingHistory={viewingHistory}
            persistedToolIds={persistedToolIds}
            sessionRunning={sessionRunning}
            sessionFile={sessionFile}
            labels={labels}
            onFork={onFork}
            onBranchAt={onBranchAt}
            onLabelsChanged={onLabelsChanged}
            onOpenFile={onOpenFile}
            onQuote={onQuote}
            onToggleBookmark={toggleBookmark}
            onContentGrow={handleContentGrow}
          />
          {runStatus && <RunStatusLine kind={runStatus} />}
        </div>
      </div>
        {hasRail && (
          <nav
            ref={railRef}
            className={`msg-rail${railExpanded ? " open" : ""}`}
            aria-label={tr("会话时间线")}
            onMouseEnter={openRailHover}
            onMouseLeave={closeRailHoverSoon}
            onFocus={() => {
              cancelRailClose();
              setRailFocus(true);
            }}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setRailFocus(false);
            }}
          >
            <div className="msg-rail-line" aria-hidden="true" />
            {railClusters.map((cluster) => {
              const id = cluster.item.entryId;
              if (!id) return null;
              const roleLabel = cluster.item.role === "user" ? tr("你") : tr("助手");
              const label = `${roleLabel}: ${cluster.item.preview || tr("(无内容)")}${cluster.count > 1 ? ` (+${cluster.count - 1})` : ""}`;
              return (
                <button
                  key={cluster.key}
                  type="button"
                  className={`rail-node ${cluster.item.role}${cluster.active ? " active" : ""}${cluster.count > 1 ? " merged" : ""}`}
                  style={{ top: `${cluster.pct}%` }}
                  aria-label={label}
                  title={label}
                  aria-current={cluster.active ? "true" : undefined}
                  onMouseEnter={() => setHoverRailKey(cluster.key)}
                  onFocus={() => setHoverRailKey(cluster.key)}
                  onClick={() => setScrollTarget(id)}
                />
              );
            })}
            <button
              type="button"
              className={`rail-lock${railLocked ? " on" : ""}`}
              aria-label={railLocked ? tr("解锁会话导航") : tr("锁定会话导航")}
              aria-pressed={railLocked}
              title={railLocked ? tr("解锁会话导航") : tr("锁定会话导航")}
              onClick={toggleRailLock}
            >
              {railLocked ? <LockIcon size={14} /> : <LockOpenIcon size={14} />}
            </button>
            {railExpanded && (
              <div className="rail-menu" role="dialog" aria-label={tr("会话导航")} onMouseEnter={openRailHover}>
                <div className="rail-menu-head">
                  <span className="rail-menu-title">{tr("会话导航")}</span>
                  <span className="rail-menu-count">{railItems.length}</span>
                </div>
                <div className="rail-menu-list" ref={railListRef}>
                  {railItems.map((item) => {
                    const id = item.entryId;
                    const active = id === activeOutlineId;
                    const focused = item.key === hoverRailKey;
                    const time = formatOutlineTime(item.timestamp, lang);
                    return (
                      <button
                        key={item.key}
                        type="button"
                        className={`rail-menu-item ${item.role}${focused || (!hoverRailKey && active) ? " active" : ""}`}
                        data-rail-entry={id ?? undefined}
                        onClick={(e) => {
                          if (id) setScrollTarget(id);
                          if (e.detail > 0) e.currentTarget.blur();
                        }}
                      >
                        <span className="rail-menu-text">{item.preview || tr("(无内容)")}</span>
                        {time && <span className="rail-menu-time">{time}</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </nav>
        )}
      </div>
        </div>
      </div>
      {selectionPopup && onQuote && (
        <button
          type="button"
          className="selection-quote"
          style={{ top: `${selectionPopup.top}px`, left: `${selectionPopup.left}px` }}
          title={tr("引用所选内容到输入框（快捷键 Q）")}
          aria-label={tr("引用所选内容到输入框")}
          aria-keyshortcuts="Q"
          onMouseDown={(e) => e.preventDefault()}
          onClick={applySelectionQuote}
        >
          <ChatIcon size={12} />
          {tr("引用")}
          <kbd className="selection-quote-kbd">Q</kbd>
        </button>
      )}
      {!atBottom && (
        <button type="button" className="scroll-jump" onClick={jumpToBottom} title={tr("回到底部")}>
          <ArrowDownIcon size={14} />
          {streaming ? tr("有输出，回到底部") : tr("回到底部")}
        </button>
      )}
    </div>
  );
}
