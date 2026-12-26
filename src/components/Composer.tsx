import { useEffect, useMemo, useRef, useState } from "react";
import { fsProjectFiles, rpcCommands, type CommandInfo } from "../api";
import {
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  ChatIcon,
  CloseIcon,
  PaperclipIcon,
  PencilIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
} from "./Icons";
import { FileTypeIcon } from "./FileTypeIcon";
import { useT } from "../i18n";
import type { QueueEntry } from "../appHelpers";
import { sessionRefToken } from "../sessionRefs";

export interface AttachedImage {
  id: string;
  name: string;
  dataUrl: string;
  base64: string;
  mimeType: string;
}

export interface AttachedFile {
  id: string;
  name: string;
  size: number;
  file: File;
}

/** 待发送的引用片段：以卡片停在输入框上方，发送时转成 ">" 引用块带给模型 */
export interface AttachedQuote {
  id: string;
  text: string;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface SuggestionItem {
  name: string;
  description?: string;
  builtin?: boolean;
}

// pi 的 get_commands 只返回扩展/模板/技能命令，内置 TUI 命令在这里映射到对应 RPC
const BUILTIN_COMMANDS: SuggestionItem[] = [
  { name: "compact", description: "压缩当前上下文，释放 token 窗口", builtin: true },
  { name: "clone", description: "克隆当前分支为新会话", builtin: true },
  { name: "export", description: "导出会话为 HTML", builtin: true },
  { name: "new", description: "新建会话", builtin: true },
];

export type QueueItem = QueueEntry;

export type QueueMode = "steer" | "followUp";

interface Mention {
  start: number;
  end: number;
  query: string;
}

/** 从光标位置向前扫描当前 token；只有当 token 以 @ 开头且不含其它 @ 时视为文件引用输入 */
function findAtMention(text: string, caret: number): Mention | null {
  let start = caret;
  while (start > 0 && !/\s/.test(text[start - 1]!)) start -= 1;
  const head = text.slice(start, caret);
  if (!head.startsWith("@") || head.indexOf("@", 1) >= 0) return null;
  let end = caret;
  while (end < text.length && !/\s/.test(text[end]!)) end += 1;
  if (text.slice(caret, end).includes("@")) return null;
  return { start, end, query: head.slice(1) };
}

/** 与 findAtMention 类似，识别 `#query`（排除 Markdown `##` 标题） */
function findHashMention(text: string, caret: number): Mention | null {
  let start = caret;
  while (start > 0 && !/\s/.test(text[start - 1]!)) start -= 1;
  const head = text.slice(start, caret);
  if (!head.startsWith("#") || head.startsWith("##") || head.indexOf("#", 1) >= 0) return null;
  let end = caret;
  while (end < text.length && !/\s/.test(text[end]!)) end += 1;
  if (text.slice(caret, end).includes("#")) return null;
  return { start, end, query: head.slice(1) };
}

export interface SessionRefCandidate {
  id: string;
  title?: string;
  name?: string;
  mtime?: number;
}

interface ComposerProps {
  /** 受控输入（App 需要把排队文本回填到输入框） */
  value: string;
  onChange: (value: string) => void;
  onSend: (text: string) => void | Promise<void>;
  onAbort?: () => void | Promise<void>;
  onClearQueue?: () => void | Promise<void>;
  onSendQueueNow?: (id: string) => void | Promise<void>;
  onEditQueue?: (id: string) => void | Promise<void>;
  onRemoveQueue?: (id: string) => void | Promise<void>;
  onMoveQueue?: (id: string, direction: -1 | 1) => void | Promise<void>;
  disabled?: boolean;
  running?: boolean;
  /** 输入框下方的控件：模型选择 + 思考强度（由 App 传入，避免耦合 RPC） */
  controls?: React.ReactNode;
  /** 提示文字右侧的补充控件（如上下文用量） */
  meta?: React.ReactNode;
  queue?: QueueItem[];
  /** 运行中发送消息的排队方式：steer=下一轮前插入；followUp=等本轮结束后执行 */
  queueMode?: QueueMode;
  onToggleQueueMode?: () => void;
  /** 加载斜杠命令补全（提供 cwd/sessionFile 时启用） */
  commandsSource?: { cwd: string; sessionFile: string } | null;
  /** 紧贴输入框上方的插槽（如新会话的目录/分支按钮） */
  above?: React.ReactNode;
  /** 状态指示器等放入底部 hint 行的小控件 */
  status?: React.ReactNode;
  images?: AttachedImage[];
  onAddImageFiles?: (files: File[]) => void;
  onRemoveImage?: (id: string) => void;
  files?: AttachedFile[];
  onAddFiles?: (files: File[]) => void;
  onRemoveFile?: (id: string) => void;
  /** 待发送的引用片段：显示在输入框上方的引用卡片 */
  quotes?: AttachedQuote[];
  onRemoveQuote?: (id: string) => void;
  focusSignal?: number;
  /** 是否新会话（尚无消息）：用于区分 placeholder 文案 */
  isNew?: boolean;
  /** 手机等窄屏模式：精简 placeholder 与底部提示，避免拥挤 */
  compact?: boolean;
  /** disabled 时输入框的提示文案（如历史分支只读提示） */
  disabledPlaceholder?: string;
  /** 项目目录：提供时启用输入框 @ 引用项目文件补全 */
  cwd?: string | null;
  /** 可引用的历史会话列表：提供时输入 # 弹出会话引用补全 */
  sessionCandidates?: SessionRefCandidate[];
  /** 当前会话 id（不作为可引用候选，避免自引用） */
  excludeSessionId?: string | null;
  /** 输入历史（按时间正序），按上下方向键类似终端翻阅 */
  history?: string[];
  /** 历史所属会话标识：变化时重置翻阅状态 */
  historyKey?: string;
}

export function Composer({
  value,
  onChange,
  onSend,
  onAbort,
  onClearQueue,
  onSendQueueNow,
  onEditQueue,
  onRemoveQueue,
  onMoveQueue,
  disabled = false,
  running = false,
  controls = null,
  meta = null,
  queue = [],
  queueMode = "steer",
  onToggleQueueMode,
  commandsSource = null,
  above = null,
  status = null,
  images = [],
  onAddImageFiles,
  onRemoveImage,
  files = [],
  onAddFiles,
  onRemoveFile,
  quotes = [],
  onRemoveQuote,
  focusSignal = 0,
  isNew = false,
  compact = false,
  disabledPlaceholder,
  cwd = null,
  sessionCandidates,
  excludeSessionId = null,
  history = [],
  historyKey = "",
}: ComposerProps) {
  const tr = useT();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const historyRef = useRef(history);
  historyRef.current = history;
  const [histIndex, setHistIndex] = useState<number | null>(null);
  const historyDraftRef = useRef("");
  const historyNavValueRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [commands, setCommands] = useState<CommandInfo[] | null>(null);
  const [cmdIndex, setCmdIndex] = useState(0);
  const [cmdDismissed, setCmdDismissed] = useState(false);
  const [mention, setMention] = useState<Mention | null>(null);
  const [fileSugs, setFileSugs] = useState<string[]>([]);
  const [fileIndex, setFileIndex] = useState(0);
  const [fileDismissed, setFileDismissed] = useState(false);
  const [hashMention, setHashMention] = useState<Mention | null>(null);
  const [hashIndex, setHashIndex] = useState(0);
  const [hashDismissed, setHashDismissed] = useState(false);
  const pendingCaretRef = useRef<number | null>(null);
  const sourceKey = commandsSource ? `${commandsSource.cwd}\n${commandsSource.sessionFile}` : "";

  useEffect(() => {
    if (focusSignal > 0) inputRef.current?.focus();
  }, [focusSignal]);

  // 切换会话时重置历史翻阅状态
  useEffect(() => {
    setHistIndex(null);
    historyDraftRef.current = "";
    historyNavValueRef.current = null;
  }, [historyKey]);

  // 外部改写输入（发送清空、回填编辑等）时退出历史翻阅
  useEffect(() => {
    if (histIndex !== null && historyNavValueRef.current !== null && value !== historyNavValueRef.current) {
      setHistIndex(null);
      historyNavValueRef.current = null;
    }
  }, [value, histIndex]);

  useEffect(() => {
    setCommands(null);
    setCmdDismissed(false);
    if (!commandsSource?.cwd || !commandsSource.sessionFile) return;
    let alive = true;
    const timer = setTimeout(() => {
      rpcCommands(commandsSource.cwd, commandsSource.sessionFile)
        .then((list) => {
          if (alive) setCommands(list);
        })
        .catch(() => {
          if (alive) setCommands([]);
        });
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // 只在切会话时重新拉命令
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey]);

  const slashMatch = /^\/([^\s]*)$/.exec(value);
  const slashQuery = slashMatch ? slashMatch[1]!.toLowerCase() : null;
  const isBash = value.startsWith("!");
  const mentionQuery = mention?.query ?? null;
  const hasMention = mention !== null;
  const fileMenuOpen =
    Boolean(cwd) && hasMention && !fileDismissed && fileSugs.length > 0 && slashQuery === null && !isBash;

  // 项目文件补全：光标停在 @query 时防抖拉取当前 cwd 的匹配文件
  useEffect(() => {
    if (!cwd || !hasMention || fileDismissed || isBash || slashQuery !== null) {
      setFileSugs([]);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      fsProjectFiles(cwd, mentionQuery ?? "")
        .then((list) => {
          if (!alive) return;
          setFileSugs(list);
          setFileIndex((i) => (i < list.length ? i : 0));
        })
        .catch(() => {
          if (alive) setFileSugs([]);
        });
    }, 120);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [cwd, hasMention, mentionQuery, fileDismissed, isBash, slashQuery]);

  useEffect(() => {
    setFileIndex(0);
  }, [mentionQuery]);

  // 选中 @ 文件后把光标恢复到插入位置末尾
  useEffect(() => {
    if (pendingCaretRef.current === null) return;
    const pos = pendingCaretRef.current;
    pendingCaretRef.current = null;
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    try {
      el.setSelectionRange(pos, pos);
    } catch {
      // 忽略不支持 setSelectionRange 的环境
    }
  }, [value]);
  const suggestions: SuggestionItem[] = useMemo(() => {
    if (slashQuery === null) return [];
    const builtins = BUILTIN_COMMANDS.filter((c) => c.name.includes(slashQuery));
    const ext = (commands ?? [])
      .filter((c) => c.name.toLowerCase().includes(slashQuery))
      .map((c) => ({ name: c.name, ...(c.description ? { description: c.description } : {}) }));
    return [...builtins, ...ext].slice(0, 10);
  }, [slashQuery, commands]);
  const menuOpen = suggestions.length > 0 && !cmdDismissed;
  const hashQuery = hashMention?.query ?? null;
  const hashSugs = useMemo(() => {
    if (hashQuery === null || !sessionCandidates) return [];
    const q = hashQuery.toLowerCase();
    return sessionCandidates
      .filter((s) => s.id && !s.id.startsWith("draft:") && s.id !== excludeSessionId)
      .map((s) => ({ ...s, label: (s.title || s.name || s.id).replace(/\s+/g, " ").trim() || s.id }))
      .filter((s) => !q || s.label.toLowerCase().includes(q))
      .sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0))
      .slice(0, 15);
  }, [hashQuery, sessionCandidates, excludeSessionId]);
  const hashMenuOpen =
    Boolean(sessionCandidates?.length) &&
    hashMention !== null &&
    !hashDismissed &&
    hashSugs.length > 0 &&
    slashQuery === null &&
    !isBash;

  useEffect(() => {
    setHashIndex(0);
  }, [hashQuery]);

  useEffect(() => {
    setCmdIndex(0);
  }, [slashQuery]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [value]);

  function applySuggestion(name: string) {
    onChange(`/${name} `);
    setCmdDismissed(false);
    inputRef.current?.focus();
  }

  function applyHistoryValue(nextValue: string, nextIndex: number | null, el: HTMLTextAreaElement) {
    historyNavValueRef.current = nextIndex === null ? null : nextValue;
    setHistIndex(nextIndex);
    // 翻阅历史时关闭补全弹层，避免上/下键被菜单拦截
    setCmdDismissed(true);
    setFileDismissed(true);
    setHashDismissed(true);
    setMention(null);
    setHashMention(null);
    onChange(nextValue);
    const len = nextValue.length;
    requestAnimationFrame(() => {
      try {
        el.setSelectionRange(len, len);
      } catch {
        // 忽略不支持 setSelectionRange 的环境
      }
    });
  }

  function updateMention(nextValue: string, caret: number) {
    if (nextValue.startsWith("!") || /^\/[^\s]*$/.test(nextValue)) {
      setMention(null);
      setHashMention(null);
      return;
    }
    setMention(cwd ? findAtMention(nextValue, caret) : null);
    setHashMention(findHashMention(nextValue, caret));
  }

  function applyHashSuggestion(s: SessionRefCandidate) {
    if (!hashMention) return;
    const before = value.slice(0, hashMention.start);
    const after = value.slice(hashMention.end);
    const insert = `${sessionRefToken(s.title || s.name || "会话", s.id)} `;
    pendingCaretRef.current = before.length + insert.length;
    onChange(before + insert + after);
    setHashMention(null);
    setHashIndex(0);
    setHashDismissed(false);
  }

  function applyFileSuggestion(path: string) {
    if (!mention) return;
    const before = value.slice(0, mention.start);
    const after = value.slice(mention.end);
    const insert = `@${path} `;
    pendingCaretRef.current = before.length + insert.length;
    onChange(before + insert + after);
    setMention(null);
    setFileSugs([]);
    setFileDismissed(false);
    setFileIndex(0);
  }

  function addPickedFiles(list: File[] | FileList | null) {
    if (!list || disabled) return;
    const all = Array.from(list);
    if (all.length === 0) return;
    const imgs = all.filter((f) => f.type.startsWith("image/"));
    const others = all.filter((f) => !f.type.startsWith("image/"));
    if (imgs.length > 0) onAddImageFiles?.(imgs);
    if (others.length > 0) onAddFiles?.(others);
  }

  async function submit() {
    if (disabled) return;
    const text = value.trim();
    if (!text && images.length === 0 && files.length === 0 && quotes.length === 0) return;
    // 点击发送按钮后保持输入框焦点，方便连续输入下一条
    inputRef.current?.focus();
    await onSend(text);
  }

  let placeholder: string;
  if (disabled && disabledPlaceholder) placeholder = disabledPlaceholder;
  else if (running)
    placeholder =
      queueMode === "steer"
        ? tr(compact ? "正在运行，发送将打断并引导…" : "正在运行，Enter 打断并引导…")
        : tr(compact ? "正在运行，发送将排队…" : "正在运行，Enter 排队发送…");
  else if (value.startsWith("!")) placeholder = tr(compact ? "输入要执行的 shell 命令…" : "输入要执行的 shell 命令（Enter 执行，Shift+Enter 换行，结果写入会话）");
  else if (isNew) placeholder = tr(compact ? "输入消息或任务…" : "输入消息或任务；可粘贴图片、上传文件、@ 引用文件、# 引用会话、/ 命令、! 执行 shell");
  else placeholder = tr(compact ? "继续追问…" : "继续追问；可粘贴图片、上传文件、@ 引用文件、# 引用会话、/ 命令、! 执行 shell");

  return (
    <div className="composer-wrap">
      {above}
      {queue.length > 0 && (
        <div className="queue" role="group" aria-label={tr("排队的消息")}>
          <div className="queue-head">
            <span>{tr("排队 {n} 条", { n: queue.length })}</span>
            {onClearQueue && (
              <button type="button" className="queue-clear" onClick={() => void onClearQueue()}>
                <TrashIcon size={12} />
                {tr("清空")}
              </button>
            )}
          </div>
          {queue.map((q, i) => (
            <div key={q.id} className="queue-item">
              <span className="queue-kind">{q.kind === "steer" ? tr("引导") : tr("后续")}</span>
              <span className="queue-text" title={q.text}>
                {q.text}
              </span>
              {(onMoveQueue || onSendQueueNow || onEditQueue || onRemoveQueue) && (
                <span className="queue-actions">
                  {onMoveQueue && (
                    <>
                      <button
                        type="button"
                        className="queue-act"
                        title={tr("上移")}
                        aria-label={tr("上移")}
                        disabled={i === 0}
                        onClick={() => void onMoveQueue(q.id, -1)}
                      >
                        <ArrowUpIcon size={12} />
                      </button>
                      <button
                        type="button"
                        className="queue-act"
                        title={tr("下移")}
                        aria-label={tr("下移")}
                        disabled={i === queue.length - 1}
                        onClick={() => void onMoveQueue(q.id, 1)}
                      >
                        <ArrowDownIcon size={12} />
                      </button>
                    </>
                  )}
                  {onSendQueueNow && (
                    <button
                      type="button"
                      className="queue-act queue-send"
                      title={tr("立即发送")}
                      aria-label={tr("立即发送")}
                      onClick={() => void onSendQueueNow(q.id)}
                    >
                      <ArrowRightIcon size={12} />
                    </button>
                  )}
                  {onEditQueue && (
                    <button
                      type="button"
                      className="queue-act"
                      title={tr("编辑排队消息")}
                      aria-label={tr("编辑排队消息")}
                      onClick={() => void onEditQueue(q.id)}
                    >
                      <PencilIcon size={12} />
                    </button>
                  )}
                  {onRemoveQueue && (
                    <button
                      type="button"
                      className="queue-act"
                      title={tr("删除排队消息")}
                      aria-label={tr("删除排队消息")}
                      onClick={() => void onRemoveQueue(q.id)}
                    >
                      <TrashIcon size={12} />
                    </button>
                  )}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="file-input"
        onChange={(e) => {
          addPickedFiles(e.target.files);
          e.target.value = "";
        }}
      />
      <div
        className={`composer ${dragOver ? "drag-over" : ""}`}
        role="group"
        aria-label={tr("消息输入区")}
        onDragOver={(e) => {
          if (disabled) return;
          if (e.dataTransfer.types.includes("Files")) {
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            setDragOver(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
        }}
        onDrop={(e) => {
          setDragOver(false);
          const dropped = Array.from(e.dataTransfer.files);
          if (dropped.length > 0) {
            e.preventDefault();
            addPickedFiles(dropped);
          }
        }}
      >
        {menuOpen && (
          <div className="slash-pop" role="listbox" aria-label={tr("命令补全")}>
            {suggestions.map((c, i) => (
              <button
                type="button"
                key={c.name}
                className={`slash-item ${i === cmdIndex ? "on" : ""}`}
                role="option"
                aria-selected={i === cmdIndex}
                onMouseEnter={() => setCmdIndex(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applySuggestion(c.name)}
              >
                <span className="slash-name">/{c.name}</span>
                {c.description && <span className="slash-desc">{tr(c.description)}</span>}
              </button>
            ))}
          </div>
        )}
        {fileMenuOpen && (
          <div className="slash-pop file-pop" role="listbox" aria-label={tr("文件补全")}>
            {fileSugs.map((p, i) => {
              const slash = p.lastIndexOf("/");
              const base = slash >= 0 ? p.slice(slash + 1) : p;
              const dir = slash >= 0 ? p.slice(0, slash + 1) : "";
              return (
                <button
                  type="button"
                  key={p}
                  className={`slash-item ${i === fileIndex ? "on" : ""}`}
                  role="option"
                  aria-selected={i === fileIndex}
                  onMouseEnter={() => setFileIndex(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => applyFileSuggestion(p)}
                >
                  <span className="slash-name"><FileTypeIcon path={p} size={14} />{base}</span>
                  {dir && <span className="slash-desc">{dir}</span>}
                </button>
              );
            })}
          </div>
        )}
        {hashMenuOpen && (
          <div className="slash-pop file-pop" role="listbox" aria-label={tr("会话引用补全")}>
            {hashSugs.map((s, i) => (
              <button
                type="button"
                key={s.id}
                className={`slash-item ${i === hashIndex ? "on" : ""}`}
                role="option"
                aria-selected={i === hashIndex}
                onMouseEnter={() => setHashIndex(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyHashSuggestion(s)}
              >
                <span className="slash-name"><ChatIcon size={12} />{s.label}</span>
                <span className="slash-desc">#{s.id.slice(0, 8)}</span>
              </button>
            ))}
          </div>
        )}
        <div className="composer-input-col">
          {quotes.length > 0 && (
            <div className="quote-strip" aria-label={tr("待发送引用")}>
              {quotes.map((q) => (
                <div key={q.id} className="quote-chip">
                  <ChatIcon size={12} className="quote-chip-icon" />
                  <span className="quote-chip-text">{q.text}</span>
                  <button
                    type="button"
                    className="quote-chip-remove"
                    aria-label={tr("移除引用")}
                    title={tr("移除")}
                    onClick={() => onRemoveQuote?.(q.id)}
                  >
                    <CloseIcon size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {images.length > 0 && (
            <div className="image-strip">
              {images.map((img) => (
                <div key={img.id} className="thumb-item">
                  <img src={img.dataUrl} alt={img.name || tr("截图")} />
                  <button
                    type="button"
                    className="thumb-remove"
                    aria-label={tr("移除图片")}
                    title={tr("移除")}
                    onClick={() => onRemoveImage?.(img.id)}
                  >
                    <CloseIcon size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {files.length > 0 && (
            <div className="file-strip" aria-label={tr("待上传文件")}>
              {files.map((f) => (
                <div key={f.id} className="file-chip" title={f.name}>
                  <FileTypeIcon path={f.name} size={14} className="file-chip-icon" />
                  <span className="file-chip-name">{f.name}</span>
                  <span className="file-chip-size">{formatFileSize(f.size)}</span>
                  <button
                    type="button"
                    className="file-chip-remove"
                    aria-label={tr("移除文件")}
                    title={tr("移除")}
                    onClick={() => onRemoveFile?.(f.id)}
                  >
                    <CloseIcon size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <textarea
            ref={inputRef}
            rows={1}
            value={value}
            readOnly={disabled}
            placeholder={placeholder}
            onPaste={(e) => {
              const items = Array.from(e.clipboardData?.items ?? []);
              const pasted = items
                .filter((it) => it.kind === "file")
                .map((it) => it.getAsFile())
                .filter((f): f is File => Boolean(f));
              if (pasted.length > 0) {
                e.preventDefault();
                addPickedFiles(pasted);
              }
            }}
            onChange={(e) => {
              const next = e.target.value;
              if (histIndex !== null) {
                setHistIndex(null);
                historyNavValueRef.current = null;
              }
              onChange(next);
              if (cmdDismissed) setCmdDismissed(false);
              if (fileDismissed) setFileDismissed(false);
              if (hashDismissed) setHashDismissed(false);
              updateMention(next, e.target.selectionStart ?? next.length);
            }}
            onSelect={(e) => {
              if (pendingCaretRef.current !== null) return;
              updateMention(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
            }}
            onClick={(e) => {
              updateMention(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
            }}
            onKeyDown={(e) => {
              if (menuOpen) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setCmdIndex((i) => (i + 1) % suggestions.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setCmdIndex((i) => (i - 1 + suggestions.length) % suggestions.length);
                  return;
                }
                if (e.key === "Tab" || (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.shiftKey)) {
                  e.preventDefault();
                  const pick = suggestions[cmdIndex] ?? suggestions[0];
                  if (pick) applySuggestion(pick.name);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setCmdDismissed(true);
                  return;
                }
              }
              if (fileMenuOpen) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setFileIndex((i) => (i + 1) % fileSugs.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setFileIndex((i) => (i - 1 + fileSugs.length) % fileSugs.length);
                  return;
                }
                if (e.key === "Tab" || (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.shiftKey)) {
                  e.preventDefault();
                  const pick = fileSugs[fileIndex] ?? fileSugs[0];
                  if (pick) applyFileSuggestion(pick);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setFileDismissed(true);
                  setMention(null);
                  return;
                }
              }
              if (hashMenuOpen) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setHashIndex((i) => (i + 1) % hashSugs.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setHashIndex((i) => (i - 1 + hashSugs.length) % hashSugs.length);
                  return;
                }
                if (e.key === "Tab" || (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.shiftKey)) {
                  e.preventDefault();
                  const pick = hashSugs[hashIndex] ?? hashSugs[0];
                  if (pick) applyHashSuggestion(pick);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setHashDismissed(true);
                  setHashMention(null);
                  return;
                }
              }
              // 终端式输入历史：上键向上翻阅，下键向前翻阅并恢复草稿
              const el = e.currentTarget;
              if (
                !disabled &&
                !e.shiftKey &&
                !e.altKey &&
                !e.ctrlKey &&
                !e.metaKey &&
                el.selectionStart === el.selectionEnd
              ) {
                if (e.key === "ArrowUp" && !value.slice(0, el.selectionStart).includes("\n")) {
                  const list = historyRef.current;
                  if (list.length > 0) {
                    let nextIndex: number;
                    if (histIndex === null) {
                      historyDraftRef.current = value;
                      nextIndex = list.length - 1;
                    } else if (histIndex > 0) {
                      nextIndex = histIndex - 1;
                    } else {
                      // 已到最旧一条，保持不动
                      e.preventDefault();
                      return;
                    }
                    const nextValue = list[nextIndex] ?? "";
                    e.preventDefault();
                    applyHistoryValue(nextValue, nextIndex, el);
                    return;
                  }
                }
                if (
                  e.key === "ArrowDown" &&
                  histIndex !== null &&
                  !value.slice(el.selectionEnd).includes("\n")
                ) {
                  const list = historyRef.current;
                  e.preventDefault();
                  if (histIndex < list.length - 1) {
                    const nextIndex = histIndex + 1;
                    applyHistoryValue(list[nextIndex] ?? "", nextIndex, el);
                  } else {
                    applyHistoryValue(historyDraftRef.current, null, el);
                  }
                  return;
                }
              }
              if (e.key === "Escape" && !menuOpen && running && onAbort) {
                e.preventDefault();
                void onAbort();
                return;
              }
              // Enter 发送，Shift+Enter 换行（输入法合成中的 Enter 不拦截）
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !disabled) {
                const canSend =
                  value.trim().length > 0 || images.length > 0 || files.length > 0 || quotes.length > 0;
                if (canSend) {
                  e.preventDefault();
                  void submit();
                }
              }
            }}
          />
        </div>
        <button
          type="button"
          className="attach-btn"
          aria-label={tr("上传文件")}
          title={tr("上传文件")}
          disabled={disabled}
          onClick={() => fileInputRef.current?.click()}
        >
          <PaperclipIcon size={16} />
        </button>
        {running && onAbort ? (
          <button type="button" className="send-btn abort" aria-label={tr("中断")} title={tr("中断 (Esc)")} onClick={() => void onAbort()}>
            <StopIcon size={14} />
          </button>
        ) : (
          <button
            type="button"
            className="send-btn"
            aria-label={tr("发送")}
            disabled={disabled || (!value.trim() && images.length === 0 && files.length === 0 && quotes.length === 0)}
            onClick={() => void submit()}
          >
            <ArrowUpIcon size={16} />
          </button>
        )}
      </div>
      <div className="hint">
        <div className="hint-controls">
          {running && onToggleQueueMode && (
            <button
              type="button"
              className="hint-btn with-icon"
              onClick={onToggleQueueMode}
              title={tr("运行中发送消息的处理方式：引导 = 立即打断当前轮并发送；后续 = 等本轮完全结束后执行")}
            >
              {queueMode === "steer" ? <ArrowUpIcon size={12} /> : <ArrowDownIcon size={12} />}
              <span className="hint-btn-value">{queueMode === "steer" ? tr("引导") : tr("follow-up 后续")}</span>
            </button>
          )}
          {controls}
        </div>
        <span className="grow" />
        <div className="hint-info">
          {meta}
          {status}
          {running && <span className="hint-keys">{tr("Esc 中断")}</span>}
          {!running && value.startsWith("!") && (
            <span className="hint-shell hint-keys">
              <TerminalIcon size={12} />
              {tr("shell · Enter 执行")}
            </span>
          )}
        </div>
        {!running && !value.startsWith("!") && (
          <span className="hint-keys">{tr("Enter 发送 · Shift+Enter 换行")}</span>
        )}
      </div>
    </div>
  );
}
