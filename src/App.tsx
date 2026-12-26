import { lazy, Suspense, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import {
  expandFileRefs,
  expandSessionReferences,
  generateSessionTitle,
  gitCheckout,
  deleteSessions,
  setSessionArchived,
  rpcAbort,
  rpcClearQueue,
  rpcClose,
  rpcCommand,
  rpcExportHtml,
  rpcLive,
  rpcNewSession,
  rpcPrompt,
  rpcQueueMessage,
  rpcRename,
  rpcSetModel,
  rpcSetThinking,
  rpcState,
  rpcUiResponse,
  fetchOnboarding,
  fetchPiStatus,
  isPiUnavailableError,
  branchSessionAt,
  uploadFile,
  useRpcEvents,
  useSessionDetail,
  useSessions,
  type PiStatus,
  type RpcRecord,
  type UploadedFile,
} from "./api";

import { ChatThread, type BranchView, type RunStatusKind } from "./components/ChatThread";
import { Composer, formatFileSize, type AttachedFile, type AttachedImage, type AttachedQuote, type QueueItem } from "./components/Composer";
import { ContextMeter } from "./components/ContextMeter";
import { ExtStatusBar } from "./components/ExtStatusBar";
import { AlertIcon, BulbIcon, CloseIcon, GitBranchIcon, InfoIcon, ModelIcon, PanelLeftIcon, PanelRightIcon, RefreshIcon, WandSparklesIcon } from "./components/Icons";
import { ContextPanel } from "./components/ContextPanel";
import { ModelMenu } from "./components/ModelMenu";
import { VersionStatus } from "./components/VersionStatus";
import { PiMissingBanner } from "./components/PiMissingBanner";
import { EmptySessions } from "./components/EmptySessions";
import { BranchPicker, DirPicker } from "./components/DirBranchPicker";
import { CommandPalette, type PaletteAction } from "./components/CommandPalette";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ConfirmHost } from "./components/ConfirmHost";
import { Sidebar } from "./components/Sidebar";
import { SideLoading } from "./components/SideLoading";
import { SessionBranchMenu } from "./components/SessionBranchMenu";
import { SideTabSessions, type SideTabItem } from "./components/SideTabSessions";
import { ThinkingMenu } from "./components/ThinkingMenu";
import { entriesToMessages, summarizeArgs, toolDetails } from "./messages";
import { downloadBlob, downloadTextFile, safeExportName, sessionJson, sessionMarkdown } from "./export";
import { useT } from "./i18n";
import {
  DRAFT_PREFIX,
  cleanStatusText,
  desktopNotify,
  emptyStateText,
  ensureNotificationPermission,
  isDraftId,
  migrateAttachmentMap,
  moveQueueEntry,
  partialResultText,
  queuedOutgoingIds,
  reconcileQueue,
  splitLeadingQuotes,
} from "./appHelpers";
import { replaceSessionRefsWithTokens } from "./sessionRefs";
import { streamTurnStore } from "./streamStore";
import { hasDocumentSelection, isInterruptKey, setInterruptKeys } from "./interruptKey";
import { useStationPrefs } from "./hooks/useStationPrefs";
import { SB_DEFAULT_WIDTH, loadInputDrafts, loadNewSessionDefaults, loadQueueMode, readParkedDraft, saveInputDrafts, saveNewSessionDefaults, saveQueueMode, writeParkedDraft, type QueueMode } from "./stationPrefs";
import type { Message, RawBlock, SessionDetail, SessionSummary, ToolPart } from "./types";
import type { SettingsTab } from "./components/SettingsDialog";

// 设置弹窗（含 ManagePanels）按需加载，避免进入首屏主包
const SettingsDialog = lazy(() => import("./components/SettingsDialog").then((m) => ({ default: m.SettingsDialog })));
const Onboarding = lazy(() => import("./components/Onboarding").then((m) => ({ default: m.Onboarding })));

interface Toast {
  id: number;
  message: string;
  type: "info" | "warning" | "error";
  /** 可选的撤销/操作按钮文案与回调 */
  actionLabel?: string;
  onAction?: () => void;
}

/** 本地乐观用户消息：发送瞬间即显示，待持久化快照包含它后由真实条目接管 */
interface OutgoingMessage {
  id: string;
  sessionId: string;
  /** 展示文本（含 [图片×n] 标记），与 messages.ts 的持久化格式保持一致 */
  text: string;
  /** 发送时持久化快照中与该文本相同的用户消息数量，用于去重 */
  base: number;
  /** 发送时仍未被持久化接管的同文本待发消息数量 */
  ord: number;
  status: "sending" | "sent";
  createdAt: number;
}

/** 正在编辑重发的用户消息：点击编辑时只回填输入框，发送时才在原会话树内切到该消息之前 */
interface PendingEdit {
  sessionId: string;
  entryId: string;
}

const MOBILE_QUERY = "(max-width: 900px)";

/** 判断当前视口是否处于手机/窄屏布局（与 styles.css 的 900px 断点保持一致） */
function isMobileViewport(): boolean {
  return window.matchMedia(MOBILE_QUERY).matches;
}

const SETTINGS_TABS: readonly SettingsTab[] = ["general", "models", "agents", "mcp", "skills", "plugins", "remote"];

/** 解析 `/settings[/tab]` 独立页面 URL；不是设置路径时返回 null */
function parseSettingsPath(pathname: string): SettingsTab | null {
  const match = pathname.match(/^\/settings(?:\/([a-z]+))?\/?$/);
  if (!match) return null;
  const tab = match[1];
  return tab && (SETTINGS_TABS as readonly string[]).includes(tab) ? (tab as SettingsTab) : "general";
}

/** 设置页签对应的独立页面路径 */
function settingsPathFor(tab: SettingsTab): string {
  return tab === "general" ? "/settings" : `/settings/${tab}`;
}

export function App() {
  const tr = useT();
  const { sessions, error, loaded: sessionsLoaded } = useSessions();
  const {
    sbWidth,
    setSbWidth,
    sbOpen,
    setSbOpen,
    codeWrap,
    setCodeWrap,
    autoCollapse,
    savedDirs,
    setSavedDirs,
    defaultCwd,
    theme,
    fontSize,
    chatWidth,
    applyStationPrefs,
  } = useStationPrefs();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(isMobileViewport);

  useEffect(() => {
    const mq = window.matchMedia(MOBILE_QUERY);
    const onChange = () => {
      const mobile = mq.matches;
      setIsMobile(mobile);
      // 从桌面宽度缩到手机宽度时，收掉可能导致遮挡的侧栏与右侧面板
      if (mobile) {
        setSbOpen(false);
        setPanelOpen(false);
      }
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [setSbOpen]);

  // 手机端抽屉打开时，按 Esc 收起
  useEffect(() => {
    if (!isMobile || !sbOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSbOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isMobile, sbOpen, setSbOpen]);
  const initialSettingsTab = parseSettingsPath(window.location.pathname);
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsTab !== null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(initialSettingsTab);

  // 手机端设置直接打开独立页面（/settings[/tab]），桌面端仍用弹窗
  function openSettings(tab: SettingsTab = "general") {
    setSettingsTab(tab);
    setSettingsOpen(true);
    if (isMobileViewport()) {
      const path = settingsPathFor(tab);
      if (window.location.pathname !== path) {
        window.history.pushState({ piwebSettings: true }, "", path);
      }
    }
  }

  function closeSettings() {
    setSettingsOpen(false);
    setSettingsTab(null);
    if (parseSettingsPath(window.location.pathname) !== null) {
      if (window.history.state?.piwebSettings) window.history.back();
      else window.history.replaceState(null, "", "/");
    }
  }

  function handleSettingsTabChange(tab: SettingsTab) {
    setSettingsTab(tab);
    if (parseSettingsPath(window.location.pathname) !== null) {
      const path = settingsPathFor(tab);
      if (window.location.pathname !== path) {
        const state = window.history.state?.piwebSettings ? { piwebSettings: true } : null;
        window.history.replaceState(state, "", path);
      }
    }
  }

  // 浏览器返回/前进：同步设置页开关与页签
  useEffect(() => {
    const onPopState = () => {
      const tab = parseSettingsPath(window.location.pathname);
      setSettingsOpen(tab !== null);
      setSettingsTab(tab);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [fileOpenRequest, setFileOpenRequest] = useState<{
    path: string;
    cwd: string;
    line?: number;
    endLine?: number;
    tick: number;
  } | null>(null);
  // 主会话窗口里的临时对话标签（原右侧边栏侧边聊天）：与主会话共用聊天区域
  const [sideTabs, setSideTabs] = useState<SideTabItem[]>([]);
  const sideTabsRef = useRef<SideTabItem[]>(sideTabs);
  sideTabsRef.current = sideTabs;
  const [activeSideTabId, setActiveSideTabId] = useState<string | null>(null);
  const activeSideTabIdRef = useRef<string | null>(activeSideTabId);
  activeSideTabIdRef.current = activeSideTabId;
  const sideTabSeqRef = useRef(0);
  // 每个标签的聚焦信号：切到该标签时递增，让输入框重新获得焦点
  const sideTabFocusRef = useRef<Record<string, number>>({});
  const sideTabFocus = activeSideTabId ? (sideTabFocusRef.current[activeSideTabId] ?? 0) : 0;
  const [archivedOverrides, setArchivedOverrides] = useState<Record<string, boolean>>({});
  // 已发起删除的会话 id：服务端 SSE 刷新前先在界面上隐藏
  const [deletedIds, setDeletedIds] = useState<Set<string>>(() => new Set());

  /** 实时工具卡（tool_execution_start → update → end），用于展示运行中工具的输出/diff */

  /** 查看历史分支：保存选中的分支 leafId；null 表示跟随当前分支 */
  const [viewBranchLeaf, setViewBranchLeaf] = useState<string | null>(null);
  /** 全文搜索命中后的跳转目标：打开会话后滚动到对应条目 */
  const [jumpTarget, setJumpTarget] = useState<{
    file: string;
    entryId: string | null;
    tick: number;
  } | null>(null);
  /** 后台会话完成后标记（侧栏绿点），选中会话时清除 */
  const [doneFiles, setDoneFiles] = useState<Set<string>>(() => new Set());
  /** 浏览器 tab 标题的基础文案（扩展 setTitle 可修改） */
  const [baseTitle, setBaseTitle] = useState("Pi Web");
  /** 用户不在页面时任务完成，在 tab 标题上显示「✓」提示；切回页面后清除 */
  const [tabDone, setTabDone] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [pendingSend, setPendingSend] = useState(false);
  const [outgoing, setOutgoing] = useState<OutgoingMessage[]>([]);
  const outgoingRef = useRef<OutgoingMessage[]>([]);
  outgoingRef.current = outgoing;
  const [pinSignal, setPinSignal] = useState(0);
  const reloadTimerRef = useRef<number | null>(null);
  // 待发送的图片/文件附件同样按会话 id 隔离，切换会话时各自保留
  const [imagesBySession, setImagesBySession] = useState<Record<string, AttachedImage[]>>({});
  const [filesBySession, setFilesBySession] = useState<Record<string, AttachedFile[]>>({});
  const activeKey = activeId ?? "";
  const images = imagesBySession[activeKey] ?? [];
  const imagesRef = useRef<AttachedImage[]>(images);
  imagesRef.current = images;
  const files = filesBySession[activeKey] ?? [];
  const filesRef = useRef<AttachedFile[]>(files);
  filesRef.current = files;
  // 待发送的引用片段同样按会话 id 隔离
  const [quotesBySession, setQuotesBySession] = useState<Record<string, AttachedQuote[]>>({});
  const quotes = quotesBySession[activeKey] ?? [];
  const quotesRef = useRef<AttachedQuote[]>(quotes);
  quotesRef.current = quotes;
  const setImagesFor = (key: string, value: AttachedImage[] | ((prev: AttachedImage[]) => AttachedImage[])) => {
    setImagesBySession((prev) => {
      const cur = prev[key] ?? [];
      const next = typeof value === "function" ? value(cur) : value;
      if (next === cur) return prev;
      if (next.length === 0) {
        if (!(key in prev)) return prev;
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: next };
    });
  };
  const setFilesFor = (key: string, value: AttachedFile[] | ((prev: AttachedFile[]) => AttachedFile[])) => {
    setFilesBySession((prev) => {
      const cur = prev[key] ?? [];
      const next = typeof value === "function" ? value(cur) : value;
      if (next === cur) return prev;
      if (next.length === 0) {
        if (!(key in prev)) return prev;
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: next };
    });
  };
  const setQuotesFor = (key: string, value: AttachedQuote[] | ((prev: AttachedQuote[]) => AttachedQuote[])) => {
    setQuotesBySession((prev) => {
      const cur = prev[key] ?? [];
      const next = typeof value === "function" ? value(cur) : value;
      if (next === cur) return prev;
      if (next.length === 0) {
        if (!(key in prev)) return prev;
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: next };
    });
  };
  const migrateAttachments = (pairs: Iterable<[string, string]>) => {
    const list = [...pairs];
    setImagesBySession((prev) => migrateAttachmentMap(prev, list));
    setFilesBySession((prev) => migrateAttachmentMap(prev, list));
    setQuotesBySession((prev) => migrateAttachmentMap(prev, list));
  };
  const [bashRun, setBashRun] = useState<{
    id: string;
    command: string;
    output: string;
  } | null>(null);
  // 草稿会话的 bash 记录：pi 在首条 prompt 前不会把 JSONL 落盘，本地先展示，切到真实会话后由文件接管
  const [draftBash, setDraftBash] = useState<Record<string, { id: string; command: string; output: string; exitCode: number }[]>>({});
  const bashRunRef = useRef<{
    id: string;
    command: string;
    output: string;
  } | null>(null);
  bashRunRef.current = bashRun;
  const [compacting, setCompacting] = useState(false);
  const [focusTick, setFocusTick] = useState(0);
  const [rpcError, setRpcError] = useState<string | null>(null);
  // pi CLI 可用性：未安装时在聊天区顶部展示安装引导
  const [piStatus, setPiStatus] = useState<PiStatus | null>(null);
  // 服务端目录信息：空态展示会话保存路径，并在未配置默认目录时提供新建会话的兜底 cwd
  const [serverInfo, setServerInfo] = useState<{ sessionsRoot: string | null; homeDir: string | null; defaultCwd: string | null }>({
    sessionsRoot: null,
    homeDir: null,
    defaultCwd: null,
  });
  const [piChecking, setPiChecking] = useState(false);
  const piCheckingRef = useRef(false);
  const [reloadTick, setReloadTick] = useState(0);
  /** 尚未回答的扩展对话框请求，按会话（sessionFile / host key）存储，避免多会话互相覆盖 */
  const [uiRequests, setUiRequests] = useState<Record<string, RpcRecord>>({});
  const [uiInput, setUiInput] = useState("");
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const queueRef = useRef<QueueItem[]>(queue);
  queueRef.current = queue;
  // 队列改写（清空后按新顺序重排）期间抑制旧的 queue_update / settled 事件覆盖本地状态
  const queueBusyRef = useRef(false);
  const queueMuteUntilRef = useRef(0);
  // 运行代次：send-now 中止旧 run 再发起新 run 时，避免旧 agent_settled 的延时清理误伤新 run
  const runEpochRef = useRef(0);
  const applyQueue = (next: QueueItem[]) => {
    queueRef.current = next;
    setQueue(next);
  };
  // 输入框草稿按会话 id 隔离存储，切换会话时各自保留未发送内容
  const [inputBySession, setInputBySession] = useState<Record<string, string>>(() => loadInputDrafts());
  const activeIdRef = useRef<string | null>(activeId);
  activeIdRef.current = activeId;
  const input = inputBySession[activeId ?? ""] ?? "";
  const setInput = (value: string | ((prev: string) => string), sessionId?: string | null) => {
    const key = (sessionId === undefined ? activeIdRef.current : sessionId) ?? "";
    setInputBySession((prev) => {
      const prevVal = prev[key] ?? "";
      const nextVal = typeof value === "function" ? value(prevVal) : value;
      if (nextVal === prevVal) return prev;
      const next = { ...prev };
      if (nextVal) next[key] = nextVal;
      else delete next[key];
      return next;
    });
  };
  // 草稿会话落盘后 id 变为真实会话 id，同步迁移未发送的输入草稿
  const migrateInputDrafts = (pairs: Iterable<[string, string]>) => {
    setInputBySession((prev) => {
      let next: Record<string, string> | null = null;
      for (const [fromId, toId] of pairs) {
        if (fromId === toId || !(fromId in prev)) continue;
        next ??= { ...prev };
        const val = next[fromId]!;
        delete next[fromId];
        if (val && !next[toId]) next[toId] = val;
      }
      return next ?? prev;
    });
  };
  const [stateModel, setStateModel] = useState<string>("");
  const [thinkingLevel, setThinkingLevel] = useState<string>("");
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  /** 正在重新生成标题的会话 id（用于标题旁按钮的旋转状态） */
  const [titleRegeneratingId, setTitleRegeneratingId] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  /** 扩展状态按会话分组缓存，key 为会话文件（草稿为 host 占位 key），切换会话不丢失 */
  const [extStatusMap, setExtStatusMap] = useState<Record<string, Record<string, string>>>({});
  const [extWidgets, setExtWidgets] = useState<Record<string, { lines: string[]; placement: string }>>({});
  const [retryInfo, setRetryInfo] = useState<{
    attempt?: number;
    maxAttempts?: number;
    errorMessage?: string;
  } | null>(null);
  const [queueMode, setQueueMode] = useState<QueueMode>(loadQueueMode);
  const [drafts, setDrafts] = useState<SessionSummary[]>([]);
  // 输入草稿写穿 localStorage（300ms 防抖 + pagehide 立即落盘），刷新/重开浏览器后恢复
  const inputBySessionRef = useRef(inputBySession);
  inputBySessionRef.current = inputBySession;
  useEffect(() => {
    const timer = setTimeout(() => saveInputDrafts(inputBySession), 300);
    return () => clearTimeout(timer);
  }, [inputBySession]);
  useEffect(() => {
    const flush = () => saveInputDrafts(inputBySessionRef.current);
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, []);
  // 新建会话草稿按 cwd「停放」：输入内容持续写入 cwd 对应的停放草稿，清空时同步删除
  useEffect(() => {
    if (!activeId || !isDraftId(activeId)) return;
    const targetDraft = drafts.find((d) => d.id === activeId);
    if (targetDraft?.cwd) writeParkedDraft(targetDraft.cwd, input);
  }, [input, activeId, drafts]);
  // 草稿落盘瞬间真实会话已知道但 SSE 会话列表还没更新，先拿它做过渡避免界面闪空
  const [optimisticSessions, setOptimisticSessions] = useState<SessionSummary[]>([]);
  // 草稿 id -> 落盘后的真实会话 id：供侧栏继承原位置，避免首次对话后跳到列表最前
  const [sessionIdAliases, setSessionIdAliases] = useState<ReadonlyMap<string, string>>(() => new Map());
  // 每次对话发送时递增序号并记录会话 id，通知侧栏把该会话移到最前
  const [chatBump, setChatBump] = useState<{ id: string; seq: number } | null>(null);
  const bumpCurrentSession = (id: string) => setChatBump((b) => ({ id, seq: (b?.seq ?? 0) + 1 }));
  const recordSessionAliases = (entries: Iterable<[string, string]>) => {
    const valid = [...entries].filter(([from, to]) => from && to && from !== to);
    if (valid.length === 0) return;
    setSessionIdAliases((prev) => {
      const next = new Map(prev);
      for (const [from, to] of valid) next.set(from, to);
      return next;
    });
  };
  const pickedOnce = useRef(false);
  const activeRef = useRef<SessionSummary | null>(null);
  /** 正在重新生成标题的会话 id，防止重复点击重复请求 */
  const titleGeneratingRef = useRef<Set<string>>(new Set());
  const sessionsRef = useRef<SessionSummary[]>([]);
  sessionsRef.current = sessions;
  const draftsRef = useRef<SessionSummary[]>([]);
  const finalizingRef = useRef<Set<string>>(new Set());
  // 当前有 RPC host 在跑的草稿（收到过 agent_start 且未 settled）
  const runningFilesRef = useRef<Set<string>>(new Set());
  // 本地草稿 id → 后台真实 host key（new:<cwd>:<ts>）与建会话 Promise
  const hostKeyByDraftIdRef = useRef<Map<string, string>>(new Map());
  const draftHostPromisesRef = useRef<Map<string, Promise<string>>>(new Map());
  // 已经发送过消息的草稿（不再被当作可丢弃的空草稿清理）
  const promptedDraftIdsRef = useRef<Set<string>>(new Set());
  // 待发送的编辑重发状态：点击编辑只回填输入框，等消息真正发出时才在原会话树内分叉
  const [pendingEdit, setPendingEdit] = useState<PendingEdit | null>(null);
  const pendingEditRef = useRef<PendingEdit | null>(null);
  pendingEditRef.current = pendingEdit;
  const editForkingRef = useRef(false);
  // 编辑重发乐观截断：发送后先在本地隐藏被编辑消息及其旧回复，新分支落盘后自动失效
  const [editCut, setEditCut] = useState<{ sessionId: string; entryId: string } | null>(null);
  // 已确认注入了 piweb:branch 扩展的 host（按 sessionFile 缓存）
  const branchCapableRef = useRef<Set<string>>(new Set());

  draftsRef.current = drafts;
  const activeDraft = isDraftId(activeId) ? (drafts.find((d) => d.id === activeId) ?? null) : null;
  const current = activeDraft ?? sessions.find((s) => s.id === activeId) ?? optimisticSessions.find((s) => s.id === activeId) ?? null;
  activeRef.current = current;
  const { detail, loading: detailLoading } = useSessionDetail(activeDraft ? null : (current?.id ?? null), reloadTick);

  // 首次打开服务：仅在未完成/未跳过引导且尚未配置任何供应商时展示向导；
  // 同时等待引导模块加载完成，避免弹窗在用户操作中途突然出现遮挡页面
  useEffect(() => {
    let alive = true;
    Promise.all([
      fetchOnboarding().catch(() => null),
      import("./components/Onboarding").catch(() => null),
    ]).then(([state]) => {
      if (!alive) return;
      const needsOnboarding = Boolean(
        state &&
          !state.completed &&
          !state.skipped &&
          state.configuredProviders === 0 &&
          state.credentialProviders === 0,
      );
      setOnboardingOpen(needsOnboarding);
    });
    return () => {
      alive = false;
    };
  }, []);

  // 读取服务端会话目录与默认工作目录信息（用于空会话引导）
  useEffect(() => {
    let alive = true;
    fetch("/api/health", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!alive || !data) return;
        setServerInfo({
          sessionsRoot: typeof data.sessionsRoot === "string" ? data.sessionsRoot : null,
          homeDir: typeof data.homeDir === "string" ? data.homeDir : null,
          defaultCwd: typeof data.defaultCwd === "string" ? data.defaultCwd : null,
        });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // 启动后探测 pi CLI；未安装时展示顶部引导
  useEffect(() => {
    let alive = true;
    fetchPiStatus()
      .then((st) => {
        if (alive) setPiStatus(st);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // pi 不可用时每 5 秒自动重新检测（页面可见时），装好 pi 后无需刷新页面
  useEffect(() => {
    if (!piStatus || piStatus.available) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      fetchPiStatus(true)
        .then((st) => {
          if (st.available) handlePiAvailable(st);
        })
        .catch(() => {});
    }, 5000);
    return () => window.clearInterval(timer);
  }, [piStatus?.available]);

  async function recheckPi() {
    if (piCheckingRef.current) return;
    piCheckingRef.current = true;
    setPiChecking(true);
    try {
      const st = await fetchPiStatus(true);
      if (st.available) handlePiAvailable(st);
      else setPiStatus(st);
    } catch (e) {
      notify(tr("检测 pi 失败：{error}", { error: e instanceof Error ? e.message : String(e) }), "error");
    } finally {
      piCheckingRef.current = false;
      setPiChecking(false);
    }
  }

  /** pi 恢复可用：收起引导并重连此前因缺少 pi 而未拿到 host 的草稿 */
  function handlePiAvailable(st: PiStatus) {
    setPiStatus(st);
    setRpcError(null);
    for (const d of draftsRef.current) {
      if (!d.file.startsWith("local-draft:") || !d.cwd) continue;
      if (hostKeyByDraftIdRef.current.has(d.id)) continue;
      startDraftHost(d.id, d.cwd);
    }
  }

  /** pi 缺失类错误统一交给顶部引导展示，避免在消息区重复报错 */
  function reportPiMissing(message: string) {
    setRpcError(message);
    void fetchPiStatus(true)
      .then((st) => {
        setPiStatus(st);
        if (!st.available) setRpcError(null);
      })
      .catch(() => {});
  }

  function reportErr(e: unknown) {
    if (isPiUnavailableError(e)) {
      reportPiMissing(e.message);
      return;
    }
    setRpcError(e instanceof Error ? e.message : String(e));
  }

  // 首次拿到会话列表后默认选中最近的一条，避免进来是空屏
  useEffect(() => {
    if (pickedOnce.current || activeId || sessions.length === 0) return;
    pickedOnce.current = true;
    setActiveId(sessions[0]!.id);
    restoreLive(sessions[0]!);
  }, [sessions, activeId]);

  // 尚无新会话默认值缓存时（首次打开或清过本地存储），先用当前会话已知的模型/思考强度占位，
  // 新会话真正的默认值会在后台 rpcState 校准后覆盖缓存
  useEffect(() => {
    const cwd = current?.cwd ?? "";
    const model = stateModel || current?.model || "";
    if (!cwd || !model) return;
    const nextThinking = thinkingLevel || current?.thinkingLevel || "";
    const existing = loadNewSessionDefaults(cwd);
    if (existing) {
      if (existing.model === model && !existing.thinkingLevel && nextThinking) {
        saveNewSessionDefaults({ cwd, model, thinkingLevel: nextThinking });
      }
      return;
    }
    saveNewSessionDefaults({ cwd, model, thinkingLevel: nextThinking });
  }, [current?.cwd, current?.model, current?.thinkingLevel, stateModel, thinkingLevel]);

  // 真实会话进入 SSE 列表后就不再需要乐观过渡条目
  useEffect(() => {
    if (optimisticSessions.length === 0) return;
    const ids = new Set(sessions.map((s) => s.id));
    if (!optimisticSessions.some((s) => ids.has(s.id))) return;
    setOptimisticSessions((prev) => prev.filter((s) => !ids.has(s.id)));
  }, [sessions, optimisticSessions]);

  // 分叉出的会话文件已落盘并被服务端列表收录时，用真实会话取代草稿条目，避免侧栏出现重复会话
  useEffect(() => {
    if (drafts.length === 0) return;
    const byFile = new Map(sessions.map((s) => [s.file, s]));
    const replaced = drafts.filter((d) => d.file.endsWith(".jsonl") && byFile.has(d.file));
    if (replaced.length === 0) return;
    const replacedIds = new Set(replaced.map((d) => d.id));
    const idMap = new Map(replaced.map((d) => [d.id, byFile.get(d.file)!.id]));
    recordSessionAliases(idMap);
    setDrafts((prev) => prev.filter((d) => !replacedIds.has(d.id)));
    setActiveId((prev) => {
      if (!prev || !replacedIds.has(prev)) return prev;
      return idMap.get(prev) ?? prev;
    });
    migrateInputDrafts(idMap);
    migrateAttachments(idMap);
    // 乐观消息从草稿 id 迁到真实会话 id，避免加载详情时消息短暂消失
    setOutgoing((prev) => {
      if (!prev.some((o) => idMap.has(o.sessionId))) return prev;
      const ords = new Map<string, number>();
      return prev.map((o) => {
        const realId = idMap.get(o.sessionId);
        if (!realId) return o;
        const ord = ords.get(o.text) ?? 0;
        ords.set(o.text, ord + 1);
        return { ...o, sessionId: realId, base: 0, ord };
      });
    });
    for (const d of replaced) {
      hostKeyByDraftIdRef.current.delete(d.id);
      draftHostPromisesRef.current.delete(d.id);
    }
    setReloadTick((v) => v + 1);
  }, [sessions, drafts]);

  // 删除成功后服务端 SSE 刷新列表，从本地待删集合里移除已消失的 id
  useEffect(() => {
    if (deletedIds.size === 0) return;
    const present = new Set(sessions.map((s) => s.id));
    const gone = [...deletedIds].filter((id) => !present.has(id));
    if (gone.length === 0) return;
    setDeletedIds((prev) => {
      const next = new Set(prev);
      for (const id of gone) next.delete(id);
      return next;
    });
  }, [sessions, deletedIds]);

  const persisted = useMemo(() => {
    if (!detail) return [];
    const branches = detail.branches ?? [];
    const viewed = viewBranchLeaf ? branches.find((b) => b.leafId === viewBranchLeaf) : null;
    const list = entriesToMessages(viewed ? viewed.entries : detail.entries);
    // 编辑重发：只在本地截掉旧分支尾部，保留前面的历史条目与 React key，不整屏卸载重挂；
    // 一旦快照切到新分支（不再含旧 entryId），切片条件不再命中，直接展示新分支全量内容。
    if (editCut && editCut.sessionId === detail.id) {
      const cutIdx = list.findIndex((m) => (m.kind === "user" || m.kind === "assistant") && m.entryId === editCut.entryId);
      if (cutIdx >= 0) return list.slice(0, cutIdx);
    }
    return list;
  }, [detail, viewBranchLeaf, editCut]);

  // 新分支的用户消息落盘后清理乐观截断标记
  useEffect(() => {
    if (!editCut || !detail || detail.id !== editCut.sessionId) return;
    if (!detail.entries.some((e) => e.id === editCut.entryId)) setEditCut(null);
  }, [detail, editCut]);
  const detailBranches: BranchView[] = useMemo(
    () =>
      (detail?.branches ?? []).map((b) => ({
        leafId: b.leafId,
        name: b.name,
        active: b.active,
      })),
    [detail]
  );
  const viewedBranch = viewBranchLeaf ? ((detail?.branches ?? []).find((b) => b.leafId === viewBranchLeaf) ?? null) : null;
  const viewingHistory = Boolean(viewedBranch && !viewedBranch.active);
  const curHostKeyForUi = current ? (hostKeyByDraftIdRef.current.get(current.id) ?? null) : null;
  const activeUiRequest: RpcRecord | null = current ? (uiRequests[current.file] ?? (curHostKeyForUi ? uiRequests[curHostKeyForUi] : undefined) ?? null) : null;

  // 全文搜索跳转：若目标条目不在当前分支，自动切到包含它的分支（历史分支以只读方式展示）
  useEffect(() => {
    if (!jumpTarget?.entryId || !detail || !current || current.file !== jumpTarget.file) return;
    if ((detail.entries ?? []).some((e) => e.id === jumpTarget.entryId)) return;
    if (viewBranchLeaf) {
      const cur = (detail.branches ?? []).find((b) => b.leafId === viewBranchLeaf);
      if (cur?.entries.some((e) => e.id === jumpTarget.entryId)) return;
    }
    const br = (detail.branches ?? []).find((b) => b.entries.some((e) => e.id === jumpTarget.entryId));
    if (br) setViewBranchLeaf(br.active ? null : br.leafId);
  }, [jumpTarget, detail, current, viewBranchLeaf]);

  // 持久化快照里的用户消息文本计数，用于判断哪些乐观消息已经被真实条目接管
  const persistedUserTexts = useMemo(() => {
    const texts: string[] = [];
    for (const m of persisted) if (m.kind === "user") texts.push(m.text);
    return texts;
  }, [persisted]);
  const persistedUserTextsRef = useRef<string[]>([]);
  persistedUserTextsRef.current = persistedUserTexts;

  const resolvedOutgoingIds = useMemo(() => {
    const resolved = new Set<string>();
    // 草稿会话尚无持久化快照：全部保留，等落盘切换到真实会话后再匹配
    if (!detail) return resolved;
    const counts = new Map<string, number>();
    for (const t of persistedUserTexts) counts.set(t, (counts.get(t) ?? 0) + 1);
    for (const o of outgoing) {
      if ((counts.get(o.text) ?? 0) > o.base + o.ord) resolved.add(o.id);
    }
    return resolved;
  }, [detail, persistedUserTexts, outgoing]);

  useEffect(() => {
    if (resolvedOutgoingIds.size === 0) return;
    setOutgoing((prev) => prev.filter((o) => !resolvedOutgoingIds.has(o.id)));
  }, [resolvedOutgoingIds]);

  // 把新落盘的条目及时反映到界面：节流刷新会话详情，保留旧数据不闪空
  function scheduleReload(delay = 60) {
    if (reloadTimerRef.current !== null) window.clearTimeout(reloadTimerRef.current);
    reloadTimerRef.current = window.setTimeout(() => {
      reloadTimerRef.current = null;
      setReloadTick((v) => v + 1);
    }, delay);
  }

  // 实时事件：累积当前会话的助手文本
  useRpcEvents((rec, event) => {
    // host 退出/异常：丢弃该 host 的扩展状态缓存
    if (event === "rpc" && (rec.type === "host_exit" || rec.type === "host_error")) {
      const keys = [rec._sessionFile, rec._key].filter((k): k is string => typeof k === "string" && k.length > 0);
      if (keys.length > 0) {
        setExtStatusMap((prev) => {
          if (!keys.some((k) => k in prev)) return prev;
          const next = { ...prev };
          for (const k of keys) delete next[k];
          return next;
        });
        setUiRequests((prev) => {
          if (!keys.some((k) => k in prev)) return prev;
          const next = { ...prev };
          for (const k of keys) delete next[k];
          return next;
        });
      }
    }
    if (event === "ui_event") {
      const method = String(rec.method ?? "");
      // setStatus 不按当前激活会话过滤：按会话缓存，避免早期/后台事件被丢弃
      if (method === "setStatus") {
        const key = String(rec.statusKey ?? "ext");
        const raw = typeof rec.statusText === "string" ? rec.statusText : "";
        const text = cleanStatusText(raw);
        const bucket = String(rec._sessionFile ?? rec._key ?? "default");
        setExtStatusMap((prev) => {
          const bucketMap = prev[bucket] ?? {};
          const nextBucket = { ...bucketMap };
          // 保留原始 SGR 序列，供扩展状态浮层渲染 ANSI 颜色；无可见文字则删除
          if (text) nextBucket[key] = raw;
          else delete nextBucket[key];
          if (Object.keys(nextBucket).length === 0) {
            if (!(bucket in prev)) return prev;
            const next = { ...prev };
            delete next[bucket];
            return next;
          }
          return { ...prev, [bucket]: nextBucket };
        });
        return;
      }
      const cur = activeRef.current;
      if (!cur) return;
      const curHostKey = hostKeyByDraftIdRef.current.get(cur.id);
      if (rec._key && rec._key !== cur.file && rec._sessionFile !== cur.file && (!curHostKey || rec._key !== curHostKey)) return;
      if (method === "notify") {
        const nt = String(rec.notifyType ?? "info");
        let type: Toast["type"] = "info";
        if (nt === "error") type = "error";
        else if (nt === "warning") type = "warning";
        notify(String(rec.message ?? ""), type);
      } else if (method === "setWidget") {
        const key = String(rec.widgetKey ?? "ext");
        const lines = Array.isArray(rec.widgetLines) ? rec.widgetLines.map(String) : [];
        setExtWidgets((prev) => {
          const next = { ...prev };
          if (lines.length > 0)
            next[key] = {
              lines,
              placement: String(rec.widgetPlacement ?? "aboveEditor"),
            };
          else delete next[key];
          return next;
        });
      } else if (method === "setTitle") {
        setBaseTitle(typeof rec.title === "string" && rec.title ? rec.title : "Pi Web");
      } else if (method === "set_editor_text") {
        if (typeof rec.text === "string") {
          // 扩展把文本推回编辑器时，开头的 ">" 引用块还原成输入框上方的引用卡片
          const targetKey = activeIdRef.current ?? "";
          const { quotes: editorQuotes, rest: editorRest } = splitLeadingQuotes(rec.text);
          setInput(editorRest, targetKey);
          if (editorQuotes.length > 0) {
            setQuotesFor(targetKey, editorQuotes.map((text, i) => ({ id: `q-editor-${Date.now()}-${i}`, text })));
          }
          setFocusTick((v) => v + 1);
        }
      }
      return;
    }
    if (event === "ui_request") {
      const key = String(rec._sessionFile ?? rec._key ?? "default");
      setUiRequests((prev) => {
        const next = { ...prev, [key]: rec };
        if (typeof rec._key === "string" && rec._key !== key) next[rec._key] = rec;
        return next;
      });
      const curNow = activeRef.current;
      const curHostKey = curNow ? hostKeyByDraftIdRef.current.get(curNow.id) : undefined;
      const isActive = Boolean(curNow && (rec._sessionFile === curNow.file || rec._key === curNow.file || (curHostKey && rec._key === curHostKey)));
      setUiInput("");
      if (!isActive || document.visibilityState === "hidden") {
        const method = String(rec.method ?? "");
        let kind = tr("需要你的输入");
        if (method === "confirm") kind = tr("需要你的确认");
        else if (method === "select") kind = tr("需要你选择");
        const sf = typeof rec._sessionFile === "string" ? rec._sessionFile : "";
        const name = (curNow && isActive ? curNow.name : sessionsRef.current.find((s) => s.file === sf)?.name) ?? tr("后台会话");
        const title = String(rec.title ?? "");
        notify(tr("「{name}」{kind}", { name, kind }), "warning");
        const hostKey = typeof rec._key === "string" ? rec._key : undefined;
        desktopNotify(
          tr("piweb · {kind}", { kind }),
          `${name}${title ? ` — ${title}` : ""}`,
          `ui-${String(rec.id ?? key)}`,
          () => jumpToNotifiedSession(sf, hostKey),
        );
      }
      return;
    }
    // 任意会话运行结束：后台会话标记完成并通知；当前会话在页面隐藏时通知
    if (event === "rpc" && rec.type === "agent_settled") {
      const curNow = activeRef.current;
      const curHostKey = curNow ? hostKeyByDraftIdRef.current.get(curNow.id) : undefined;
      const sf = typeof rec._sessionFile === "string" ? rec._sessionFile : "";
      const isActive = Boolean(curNow && (sf === curNow.file || rec._key === curNow.file || (curHostKey && rec._key === curHostKey)));
      // 用户切到别的标签页或窗口失焦时，在浏览器 tab 标题上留完成提示
      if (document.visibilityState === "hidden" || !document.hasFocus()) setTabDone(true);
      if (sf && !isActive) {
        setDoneFiles((prev) => (prev.has(sf) ? prev : new Set([...prev, sf])));
        const name = sessionsRef.current.find((s) => s.file === sf)?.name ?? tr("后台会话");
        notify(tr("「{name}」已完成", { name }));
        desktopNotify(tr("会话完成"), name, `done-${sf}`, () => jumpToNotifiedSession(sf, rec._key ? String(rec._key) : undefined));
      } else if (isActive && document.visibilityState === "hidden") {
        desktopNotify(tr("会话完成"), curNow?.name ?? "", `done-${sf}`, () => jumpToNotifiedSession(sf, rec._key ? String(rec._key) : undefined));
      }
    }
    const cur = activeRef.current;
    const matchedDraft = draftsRef.current.find((d) => rec._key === d.file || (hostKeyByDraftIdRef.current.get(d.id) && rec._key === hostKeyByDraftIdRef.current.get(d.id)) || rec._sessionFile === d.file);
    // 草稿会话无论是否激活，落盘后都要切换成真实会话
    if (matchedDraft) {
      const hostKey = hostKeyByDraftIdRef.current.get(matchedDraft.id) ?? matchedDraft.file;
      if (rec.type === "agent_start") runningFilesRef.current.add(hostKey);
      if (rec.type === "message_end" || rec.type === "agent_settled") {
        if (rec.type === "agent_settled") runningFilesRef.current.delete(hostKey);
        const draftCwd = matchedDraft.cwd ?? "";
        // 首条消息一落盘就尽量切到真实会话，运行中即可看到实时工具卡与持久化消息（settled 兜底）
        const delay = rec.type === "message_end" ? 120 : 600;
        setTimeout(() => void finalizeDraft(hostKey, draftCwd), delay);
      }
    }
    if (!cur) return;
    // 事件可能来自真实 sessionFile，也可能来自新建会话的 host key
    const curHostKey = hostKeyByDraftIdRef.current.get(cur.id);
    if (rec._key && rec._key !== cur.file && rec._sessionFile !== cur.file && (!curHostKey || rec._key !== curHostKey)) return;
    if (rec.type === "sse_reconnect") {
      // SSE 断线重连：用服务端 liveTurns 快照校准断连期间漏掉的 delta，并刷新持久化快照
      restoreLive(cur);
      scheduleReload(0);
      return;
    }
    if (rec.type === "host_exit" && String(rec.reason ?? "") === "restart") {
      // 用户主动重启 host（配置更新）：不是错误，按当前状态收束即可
      setStreaming(false);
      setPendingSend(false);
      applyQueue([]);
      streamTurnStore.reset(cur.file);
      return;
    }
    if (rec.type === "host_exit" || rec.type === "host_error") {
      const message = String(rec.message ?? tr("退出 {code}", { code: String(rec.code ?? "") }));
      if (rec.type === "host_error" && rec.code === "PI_UNAVAILABLE") reportPiMissing(message);
      else setRpcError(message);
      setStreaming(false);
      streamTurnStore.clearTools(cur.file);
      return;
    }
    if (rec.type === "session" || rec.type === "agent_start") {
      if (rec.type === "agent_start") {
        runEpochRef.current += 1;
        setStreaming(true);
        streamTurnStore.clearTools(cur.file);
        scheduleReload();
      }
      return;
    }
    if (rec.type === "turn_start") {
      scheduleReload(40);
      return;
    }
    if (rec.type === "tool_execution_start") {
      const toolName = String(rec.toolName ?? "tool");
      const args = (rec.args && typeof rec.args === "object" ? rec.args : {}) as Record<string, unknown>;
      const block: RawBlock = {
        type: "toolCall",
        name: toolName,
        arguments: args,
      };
      const id = String(rec.toolCallId ?? `live-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
      const part: ToolPart = {
        kind: "tool",
        id,
        name: toolName,
        arg: summarizeArgs(block),
        status: "run",
        statusText: "运行中",
        open: toolName === "bash" || toolName === "powershell",
        body: "",
        ...toolDetails(block),
      };
      streamTurnStore.upsertTool(cur.file, part);
      if (streamTurnStore.getDraft(cur.file).thinkingActive) {
        streamTurnStore.patch(cur.file, { thinkingActive: false });
      }
      return;
    }
    if (rec.type === "tool_execution_update") {
      const id = String(rec.toolCallId ?? "");
      const text = partialResultText(rec.partialResult).slice(-200_000);
      if (id) {
        streamTurnStore.updateToolBody(cur.file, id, text);
      }
      return;
    }
    if (rec.type === "tool_execution_end") {
      const id = String(rec.toolCallId ?? "");
      if (id) streamTurnStore.removeTools(cur.file, (t) => t.id !== id);
      scheduleReload(40);
      return;
    }
    if (rec.type === "message_start") {
      const msg = rec.message as { role?: string; content?: unknown } | undefined;
      if (msg?.role === "assistant") {
        // 新的一段助手消息开始：重置流式文本，避免多轮输出叠在一起
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        const initialText = blocks
          .filter((b): b is { type?: string; text?: string } => Boolean(b) && typeof b === "object" && (b as { type?: string }).type === "text")
          .map((b) => b.text ?? "")
          .join("");
        streamTurnStore.patchImmediate(cur.file, {
          text: initialText,
          thinking: "",
          thinkingActive: false,
          running: true,
          startedAt: Date.now(),
        });
      }
      return;
    }
    if (rec.type === "message_end") {
      // 消息落盘后及时刷新持久化快照：用户消息接管乐观条目，助手/工具结果实时更新
      const msg = rec.message as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
      if (msg?.role === "assistant" && msg.stopReason === "error") {
        notify(tr("模型调用出错：{error}", { error: String(msg.errorMessage ?? tr("未知错误")) }), "error");
      }
      if (streamTurnStore.getDraft(cur.file).thinkingActive) {
        streamTurnStore.patch(cur.file, { thinkingActive: false });
      }
      scheduleReload(msg?.role === "user" ? 0 : 40);
      return;
    }
    if (rec.type === "queue_update") {
      if (queueBusyRef.current || Date.now() < queueMuteUntilRef.current) return;
      const steering = Array.isArray(rec.steering) ? (rec.steering as string[]) : [];
      const followUp = Array.isArray(rec.followUp) ? (rec.followUp as string[]) : [];
      const next = reconcileQueue(queueRef.current, steering, followUp);
      if (next !== queueRef.current) applyQueue(next);
      // 远端队列开始管理这条消息后，消息流不再保留它的乐观副本，避免「已发送」与排队卡片同时出现
      if (next.length > 0) {
        const curNow = activeRef.current;
        if (curNow) {
          const queuedIds = queuedOutgoingIds(
            outgoingRef.current.filter((o) => o.sessionId === curNow.id),
            next,
          );
          if (queuedIds.size > 0) setOutgoing((prev) => prev.filter((o) => !queuedIds.has(o.id)));
        }
      }
      return;
    }
    if (rec.type === "bash_execution_update") {
      const delta = typeof rec.delta === "string" ? rec.delta : "";
      setBashRun((prev) => (prev && prev.id === rec.id ? { ...prev, output: prev.output + delta } : prev));
      return;
    }
    if (rec.type === "auto_retry_start") {
      setRetryInfo({
        attempt: typeof rec.attempt === "number" ? rec.attempt : undefined,
        maxAttempts: typeof rec.maxAttempts === "number" ? rec.maxAttempts : undefined,
        errorMessage: typeof rec.errorMessage === "string" ? rec.errorMessage : undefined,
      });
      return;
    }
    if (rec.type === "auto_retry_end") {
      setRetryInfo(null);
      if (rec.success === false && typeof rec.finalError === "string") {
        notify(tr("重试失败：{error}", { error: rec.finalError }), "error");
      }
      return;
    }
    if (rec.type === "summarization_retry_scheduled") {
      const a = typeof rec.attempt === "number" ? rec.attempt : "?";
      const m = typeof rec.maxAttempts === "number" ? rec.maxAttempts : "?";
      notify(
        tr("摘要生成重试（{a}/{m}）：{msg}", {
          a,
          m,
          msg: String(rec.errorMessage ?? ""),
        }),
        "warning"
      );
      return;
    }
    if (rec.type === "compaction_start") {
      setCompacting(true);
      return;
    }
    if (rec.type === "compaction_end") {
      setCompacting(false);
      setTimeout(() => setReloadTick((v) => v + 1), 400);
      const result = rec.result as { tokensBefore?: number; estimatedTokensAfter?: number } | undefined;
      if (result && !rec.aborted && (rec.errorMessage === undefined || rec.errorMessage === null)) {
        if (result.tokensBefore && result.estimatedTokensAfter) {
          notify(
            tr("已压缩上下文：{before}k → {after}k tokens", {
              before: Math.round(result.tokensBefore / 1000),
              after: Math.round(result.estimatedTokensAfter / 1000),
            })
          );
        } else {
          notify(tr("上下文压缩已完成"));
        }
      } else if (typeof rec.errorMessage === "string" && rec.errorMessage) {
        setRpcError(String(rec.errorMessage));
      }
      return;
    }
    if (rec.type === "thinking_level_changed" && typeof rec.level === "string") {
      setThinkingLevel(rec.level);
      return;
    }
    if (rec.type === "message_update") {
      const ev = rec.assistantMessageEvent as { type?: string; delta?: string } | undefined;
      if (ev?.type === "text_delta" && ev.delta) {
        const s = streamTurnStore.getDraft(cur.file);
        streamTurnStore.patch(cur.file, {
          text: s.text + ev.delta,
          thinkingActive: false,
          running: true,
          startedAt: s.startedAt || Date.now(),
        });
      } else if (ev?.type === "thinking_delta" && ev.delta) {
        const s = streamTurnStore.getDraft(cur.file);
        streamTurnStore.patch(cur.file, {
          thinking: s.thinking + ev.delta,
          thinkingActive: true,
          running: true,
          startedAt: s.startedAt || Date.now(),
        });
      } else if ((ev?.type === "thinking_end" || ev?.type === "text_start" || ev?.type === "toolcall_start") && streamTurnStore.getDraft(cur.file).thinkingActive) {
        streamTurnStore.patch(cur.file, { thinkingActive: false });
      }
      return;
    }
    if (rec.type === "agent_settled") {
      setStreaming(false);
      if (!queueBusyRef.current && Date.now() >= queueMuteUntilRef.current) applyQueue([]);
      streamTurnStore.clearTools(cur.file);
      const epoch = runEpochRef.current;
      setTimeout(() => {
        if (runEpochRef.current === epoch) streamTurnStore.reset(cur.file);
        scheduleReload(0);
      }, 200);
    }
  });

  // 草稿会话第一条消息落盘后，把草稿换成真实会话
  async function finalizeDraft(key: string, cwd: string) {
    const targetDraft = draftsRef.current.find((d) => d.file === key || hostKeyByDraftIdRef.current.get(d.id) === key);
    if (!cwd || !targetDraft || finalizingRef.current.has(key)) return;
    const draftId = targetDraft.id;
    finalizingRef.current.add(key);
    try {
      for (let i = 0; i < 12; i += 1) {
        if (!draftsRef.current.some((d) => d.id === draftId)) return;
        const st = await rpcState(cwd, key).catch(() => null);
        if (st?.sessionFile) {
          const list = (await fetch("/api/sessions", { cache: "no-store" })
            .then((r) => r.json())
            .catch(() => [])) as SessionSummary[];
          const real = list.find((s) => s.file === st.sessionFile || (st.sessionId && s.id === st.sessionId));
          if (real) {
            setOptimisticSessions((prev) => (prev.some((s) => s.id === real.id) ? prev : [real, ...prev]));
            setDrafts((prev) => prev.filter((d) => d.id !== draftId));
            const wasActive = activeRef.current?.id === draftId;
            setActiveId((prev) => (prev === draftId ? real.id : prev));
            recordSessionAliases([[draftId, real.id]]);
            migrateInputDrafts([[draftId, real.id]]);
            migrateAttachments([[draftId, real.id]]);
            if (wasActive) {
              if (st.model?.id) {
                setStateModel(st.model.provider ? `${st.model.provider}/${st.model.id}` : st.model.id);
              }
              if (st.thinkingLevel) setThinkingLevel(String(st.thinkingLevel));
            }
            hostKeyByDraftIdRef.current.delete(draftId);
            draftHostPromisesRef.current.delete(draftId);
            // 草稿上的乐观消息迁移到真实会话；持久化快照加载后由真实条目接管
            setOutgoing((prev) => {
              if (!prev.some((o) => o.sessionId === draftId)) return prev;
              const ords = new Map<string, number>();
              return prev.map((o) => {
                if (o.sessionId !== draftId) return o;
                const ord = ords.get(o.text) ?? 0;
                ords.set(o.text, ord + 1);
                return { ...o, sessionId: real.id, base: 0, ord };
              });
            });
            setReloadTick((v) => v + 1);
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 350));
      }
    } finally {
      finalizingRef.current.delete(key);
    }
  }

  // 切换/离开会话时清掉上一个会话的运行态
  function resetLiveState() {
    if (activeRef.current?.file) streamTurnStore.reset(activeRef.current.file);
    setStreaming(false);
    setPendingSend(false);
    setOutgoing([]);
    outgoingRef.current = [];
    setBashRun(null);
    setCompacting(false);
    applyQueue([]);
    setUiInput("");
    setViewBranchLeaf(null);
    setEditCut(null);
    setRpcError(null);
    setToasts([]);
    setExtWidgets({});
    setRetryInfo(null);
    setBaseTitle("Pi Web");
    setTabDone(false);
    setRenaming(false);
    setStateModel("");
    setThinkingLevel("");
  }

  // 切回一个正在运行的会话时恢复运行态（显示中断按钮与运行提示）
  function restoreLive(s: SessionSummary) {
    if (!s.cwd || !s.file) return;
    void rpcLive(s.file)
      .then((lv) => {
        if (activeRef.current?.file !== s.file) return;
        if (lv.running) setStreaming(true);
        if (lv.model) setStateModel(lv.model);
        if (lv.thinkingLevel) setThinkingLevel(lv.thinkingLevel);
        // 恢复其它窗口/切回会话时正在进行的流式文本（来自服务端 liveTurns 快照）
        if (lv.live && (lv.live.text || lv.live.thinking)) {
          streamTurnStore.reset(s.file, {
            text: lv.live.text ?? "",
            thinking: lv.live.thinking ?? "",
            thinkingActive: Boolean(lv.live.thinkingActive),
            running: Boolean(lv.running || lv.live.running),
            startedAt: lv.live.startedAt || Date.now(),
          });
        } else {
          streamTurnStore.reset(s.file, { running: Boolean(lv.running) });
        }
      })
      .catch(() => {});
  }

  // 有未回答的扩展请求时在标题前加「●」提醒；页面外任务完成时加「✓」提示（切回页面后清除）
  const pendingUiCount = Object.keys(uiRequests).length;
  useEffect(() => {
    let prefix = "";
    if (pendingUiCount > 0) prefix += `● ${pendingUiCount > 1 ? `(${pendingUiCount}) ` : ""}`;
    if (tabDone) prefix += `✓ ${tr("已完成")} · `;
    document.title = `${prefix}${baseTitle}`;
  }, [pendingUiCount, tabDone, baseTitle, tr]);

  // 切回当前标签页或窗口重新聚焦后，清除 tab 完成提示
  useEffect(() => {
    const clearOnReturn = () => setTabDone(false);
    const onVisibility = () => {
      if (document.visibilityState === "visible") setTabDone(false);
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", clearOnReturn);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", clearOnReturn);
    };
  }, []);

  // 中断键跟随 pi 的 keybindings.json（app.interrupt），读不到时默认 Esc
  useEffect(() => {
    fetch("/api/keybindings")
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { interrupt?: string[] } | null) => {
        if (data && Array.isArray(data.interrupt)) setInterruptKeys(data.interrupt);
      })
      .catch(() => {});
  }, []);

  const runningForKeyRef = useRef(false);
  runningForKeyRef.current = streaming || pendingSend || Boolean(bashRun);
  const abortForKeyRef = useRef<() => Promise<void>>(() => Promise.resolve());

  // ⌘B 收起/展开左侧栏；⌘, 打开设置；⌘K 打开命令面板；Esc（或 app.interrupt 绑定键）在分层让位后中断运行
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSbOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key === ",") {
        e.preventDefault();
        openSettings();
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      const plainEsc = e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey;
      if (e.defaultPrevented || !(plainEsc || isInterruptKey(e, hasDocumentSelection()))) return;
      if (!runningForKeyRef.current) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName ?? "";
      const inEditable = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(target?.isContentEditable);
      // 输入框里只接管纯 Esc（输入框菜单已 preventDefault 时不走到这里），不抢 Ctrl 组合键的编辑
      if (inEditable && !plainEsc) return;
      // 延迟到本轮同步 keydown 监听器全部跑完后再判定：弹窗、菜单、引用浮层若已 preventDefault 则让位
      setTimeout(() => {
        if (e.defaultPrevented || !runningForKeyRef.current) return;
        if (document.querySelector('[role="dialog"], [role="alertdialog"], .confirm-backdrop, .set-backdrop, .palette-backdrop')) return;
        void abortForKeyRef.current();
      }, 0);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  function startSidebarResize(e: React.PointerEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sbWidth;
    let lastW = startW;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    const onMove = (ev: PointerEvent) => {
      lastW = startW + ev.clientX - startX;
      setSbWidth(lastW, { persist: false });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      setSbWidth(lastW);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  function renameSessionItem(s: SessionSummary) {
    if (!s.cwd || isDraftId(s.id)) return;
    if (activeRef.current?.id !== s.id) {
      selectSession(s);
    }
    setRenameValue(s.name ?? "");
    setRenaming(true);
  }

  async function regenerateSessionTitle(s: SessionSummary) {
    if (!s.cwd || isDraftId(s.id) || !s.file.endsWith(".jsonl")) return;
    if (titleGeneratingRef.current.has(s.id)) return;
    titleGeneratingRef.current.add(s.id);
    setTitleRegeneratingId(s.id);
    notify(tr("正在重新生成标题…"));
    try {
      const { name } = await generateSessionTitle(s.file);
      notify(tr("已重新生成标题：{name}", { name }));
      setReloadTick((v) => v + 1);
    } catch (e) {
      notify(tr("生成标题失败：{error}", { error: e instanceof Error ? e.message : String(e) }), "error");
    } finally {
      titleGeneratingRef.current.delete(s.id);
      setTitleRegeneratingId((cur) => (cur === s.id ? null : cur));
    }
  }

  async function exportSessionItem(s: SessionSummary) {
    if (!s.cwd || isDraftId(s.id)) return;
    setRpcError(null);
    try {
      if (activeRef.current?.id !== s.id) {
        await ensureHostOnFile(s.cwd, s.file, s.file);
      }
      const blob = await rpcExportHtml(s.cwd, s.file, s.name || s.id);
      const filename = `${safeExportName(s.name || s.id)}.html`;
      downloadBlob(filename, blob);
      notify(tr("已下载：{name}", { name: filename }));
    } catch (e) {
      setRpcError(String(e));
    }
  }

  async function fetchSessionForExport(s: SessionSummary): Promise<SessionDetail> {
    const res = await fetch(`/api/sessions/${encodeURIComponent(s.id)}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return (await res.json()) as SessionDetail;
  }

  async function exportMarkdownSession(s: SessionSummary) {
    if (!s.cwd || isDraftId(s.id)) return;
    setRpcError(null);
    try {
      const detail = await fetchSessionForExport(s);
      const name = `${safeExportName(detail.name || detail.id)}.md`;
      downloadTextFile(name, sessionMarkdown(detail), "text/markdown");
      notify(tr("已下载：{name}", { name }));
    } catch (e) {
      setRpcError(String(e));
    }
  }

  async function exportJsonSession(s: SessionSummary) {
    if (!s.cwd || isDraftId(s.id)) return;
    setRpcError(null);
    try {
      const detail = await fetchSessionForExport(s);
      const name = `${safeExportName(detail.name || detail.id)}.json`;
      downloadTextFile(name, sessionJson(detail), "application/json");
      notify(tr("已下载：{name}", { name }));
    } catch (e) {
      setRpcError(String(e));
    }
  }

  function setArchivedLocal(ids: string[], archived: boolean) {
    setArchivedOverrides((prev) => {
      const next = { ...prev };
      for (const id of ids) next[id] = archived;
      return next;
    });
  }

  function unarchiveSessions(ids: string[]) {
    if (ids.length === 0) return;
    setArchivedLocal(ids, false);
    void Promise.all(ids.map((id) => setSessionArchived(id, false))).catch(() => {
      notify(tr("撤销失败，请重试"), "error");
    });
  }

  function archiveSessions(items: SessionSummary[]) {
    const targets = items.filter((s) => !(archivedOverrides[s.id] ?? s.archived));
    if (targets.length === 0) return;
    const ids = targets.map((s) => s.id);
    const idSet = new Set(ids);
    setArchivedLocal(ids, true);
    void Promise.all(ids.map((id) => setSessionArchived(id, true))).catch(() => {
      setArchivedLocal(ids, false);
      notify(tr("归档失败，请重试"), "error");
    });
    if (activeRef.current && idSet.has(activeRef.current.id)) {
      // 归档当前打开的会话时，自动切到下一个未归档会话
      const rest = sessions.filter((x) => !idSet.has(x.id) && !(archivedOverrides[x.id] ?? x.archived));
      const next = rest[0];
      if (next) selectSession(next);
      else {
        setActiveId(null);
        resetLiveState();
      }
    }
    const message =
      targets.length === 1
        ? tr("已归档「{name}」", { name: targets[0].name })
        : tr("已归档 {n} 个会话", { n: targets.length });
    notify(message, "info", { label: tr("撤销"), onClick: () => unarchiveSessions(ids) });
  }

  function toggleArchiveSession(s: SessionSummary) {
    if (archivedOverrides[s.id] ?? s.archived) {
      unarchiveSessions([s.id]);
      notify(tr("已取消归档「{name}」", { name: s.name }));
      return;
    }
    archiveSessions([s]);
  }

  async function deleteSessionItems(items: SessionSummary[]) {
    const ids = items.map((s) => s.id).filter((id) => !isDraftId(id));
    if (ids.length === 0) return;
    const wasActive = Boolean(activeRef.current && ids.includes(activeRef.current.id));
    setDeletedIds((prev) => new Set([...prev, ...ids]));
    setArchivedOverrides((prev) => {
      const next = { ...prev };
      for (const id of ids) delete next[id];
      return next;
    });
    if (wasActive) {
      // 删除当前打开的会话时，优先切到未归档会话，否则任意剩余会话
      const rest = sessions.filter((x) => !ids.includes(x.id));
      const next = rest.find((x) => !(archivedOverrides[x.id] ?? x.archived)) ?? rest[0];
      if (next) selectSession(next);
      else {
        setActiveId(null);
        resetLiveState();
      }
    }
    try {
      const res = await deleteSessions(ids);
      if (res.deleted.length > 0) {
        notify(tr("已删除 {n} 个会话", { n: res.deleted.length }));
      }
      if (res.failed.length > 0) {
        setDeletedIds((prev) => {
          const next = new Set(prev);
          for (const id of res.failed) next.delete(id);
          return next;
        });
        notify(tr("有 {n} 个会话删除失败", { n: res.failed.length }), "error");
      }
    } catch (e) {
      setDeletedIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next;
      });
      notify(tr("删除失败：{error}", { error: String(e) }), "error");
    }
  }

  function openEditedFile(s: SessionSummary, path: string, line?: number, endLine?: number) {
    if (!s.cwd) return;
    // 会话 cwd 之外的绝对路径（如全局配置）用根目录作为读取基准，绕过 fs 接口的 cwd 限制
    const root = s.cwd.endsWith("/") ? s.cwd : `${s.cwd}/`;
    const cwd = path.startsWith("/") && !path.startsWith(root) ? "/" : s.cwd;
    setPanelOpen(true);
    setFileOpenRequest({ path, cwd, line, endLine, tick: Date.now() });
  }

  // 点击浏览器桌面通知后跳回对应对话（正式会话或草稿会话均可）
  function jumpToNotifiedSession(sessionFile?: string, hostKey?: string) {
    const target =
      sessionsRef.current.find((s) => (sessionFile && s.file === sessionFile) || (hostKey && s.file === hostKey)) ??
      draftsRef.current.find(
        (d) =>
          (sessionFile && d.file === sessionFile) ||
          (hostKey && (d.file === hostKey || hostKeyByDraftIdRef.current.get(d.id) === hostKey)),
      );
    if (!target) {
      notify(tr("未找到该会话，可能已被删除"), "warning");
      return;
    }
    if (activeRef.current?.id !== target.id) {
      selectSession(target);
    }
    setFocusTick((v) => v + 1);
  }

  function selectSession(s: SessionSummary) {
    pickedOnce.current = true;
    setActiveId(s.id);
    if (sideTabsRef.current.length > 0 || activeSideTabIdRef.current) clearSideTabs();
    setDoneFiles((prev) => {
      if (!prev.has(s.file)) return prev;
      const next = new Set(prev);
      next.delete(s.file);
      return next;
    });
    resetLiveState();
    restoreLive(s);
  }

  /** 从当前主会话新建一个临时对话标签并切过去（基于当前会话 fork 的只读临时分支） */
  function openSideTab() {
    sideTabSeqRef.current += 1;
    const id = `side-tab-${Date.now()}-${sideTabSeqRef.current}`;
    const item: SideTabItem = { id, title: tr("临时对话 {n}", { n: sideTabSeqRef.current }), running: false };
    sideTabFocusRef.current[id] = (sideTabFocusRef.current[id] ?? 0) + 1;
    setSideTabs((list) => [...list, item]);
    setActiveSideTabId(id);
  }

  function activateSideTab(id: string) {
    sideTabFocusRef.current[id] = (sideTabFocusRef.current[id] ?? 0) + 1;
    setActiveSideTabId(id);
  }

  function closeSideTab(id: string) {
    const rest = sideTabsRef.current.filter((t) => t.id !== id);
    setSideTabs(rest);
    delete sideTabFocusRef.current[id];
    if (activeSideTabIdRef.current === id) {
      const fallback = rest[rest.length - 1];
      setActiveSideTabId(fallback ? fallback.id : null);
    }
  }

  /** 清空全部临时对话标签（切换主会话时调用，旧 SideChat 卸载时关闭各自临时分支 host） */
  function clearSideTabs() {
    sideTabSeqRef.current = 0;
    sideTabFocusRef.current = {};
    setSideTabs([]);
    setActiveSideTabId(null);
  }

  function setSideTabTitle(id: string, title: string) {
    setSideTabs((list) => (list.some((t) => t.id === id && t.title !== title) ? list.map((t) => (t.id === id ? { ...t, title } : t)) : list));
  }

  function setSideTabBusy(id: string, busy: boolean) {
    setSideTabs((list) => {
      const hit = list.find((t) => t.id === id);
      if (!hit || hit.running === busy) return list;
      return list.map((t) => (t.id === id ? { ...t, running: busy } : t));
    });
  }

  /** 空会话引导里的「新建会话」：本地无可用目录时回退到服务端进程工作目录 */
  async function handleEmptyNewSession() {
    const localCwd = defaultCwd || current?.cwd || null;
    if (localCwd) {
      newSession(localCwd);
      if (isMobile) setSbOpen(false);
      return;
    }
    let fallback = serverInfo.defaultCwd;
    if (!fallback) {
      try {
        const res = await fetch("/api/health", { cache: "no-store" });
        const data = res.ok ? await res.json() : null;
        if (typeof data?.defaultCwd === "string") fallback = data.defaultCwd;
      } catch {
        // ignore
      }
    }
    if (fallback) {
      newSession(fallback);
      if (isMobile) setSbOpen(false);
    }
  }

  function newSession(cwd?: string | null) {
    const target = cwd || current?.cwd || defaultCwd || sessions[0]?.cwd || null;
    if (!target) return;
    // 先清理从未发送过消息的旧草稿，避免空 host 堆积
    const stale = draftsRef.current.filter((d) => !promptedDraftIdsRef.current.has(d.id) && !runningFilesRef.current.has(d.file));
    for (const d of stale) {
      const hk = hostKeyByDraftIdRef.current.get(d.id);
      if (hk && !hk.endsWith(".jsonl")) void rpcClose(hk).catch(() => {});
      hostKeyByDraftIdRef.current.delete(d.id);
      draftHostPromisesRef.current.delete(d.id);
    }
    if (stale.length > 0) {
      const staleIds = new Set(stale.map((d) => d.id));
      setDrafts((prev) => prev.filter((d) => !staleIds.has(d.id)));
    }

    // 立即在前端切出新会话界面，不等后台进程；后台进程起来后回填 host key 与默认模型。
    // 新会话使用 pi 的默认模型，不继承当前会话的模型/思考强度，避免先显示旧值再切换
    const localId = `${DRAFT_PREFIX}local:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    const placeholderFile = `local-draft:${localId}`;
    const summary: SessionSummary = {
      id: localId,
      file: placeholderFile,
      cwd: target,
      name: "新会话",
      title: "新会话",
      model: null,
      thinkingLevel: "",
      messageCount: 0,
      mtime: Date.now(),
    };
    pickedOnce.current = true;
    setDrafts((prev) => [summary, ...prev]);
    setActiveId(localId);
    if (sideTabsRef.current.length > 0 || activeSideTabIdRef.current) clearSideTabs();
    resetLiveState();
    // 先用上次校准的新会话默认值即时显示模型/思考强度，不等新 pi host 启动
    const cachedDefaults = loadNewSessionDefaults(target);
    if (cachedDefaults) {
      if (cachedDefaults.model) setStateModel(cachedDefaults.model);
      if (cachedDefaults.thinkingLevel) setThinkingLevel(cachedDefaults.thinkingLevel);
    }
    // 恢复同目录上次未发送的新会话草稿
    const parkedDraft = readParkedDraft(target);
    if (parkedDraft) setInput(parkedDraft, localId);

    startDraftHost(localId, target);
  }

  /** 为草稿启动后台 pi RPC host；失败时返回空串，并在缺少 pi 时刷新顶部引导 */
  function startDraftHost(draftId: string, target: string): Promise<string> {
    const p = rpcNewSession(target)
      .then((res) => {
        if (res.cancelled) return "";
        hostKeyByDraftIdRef.current.set(draftId, res.key);
        setDrafts((prev) => prev.map((d) => (d.id === draftId ? { ...d, file: res.key } : d)));
        // 接口立即返回：先用同目录上次校准的默认值即时显示，再后台对齐 pi 的真实状态
        const cachedDefaults = loadNewSessionDefaults(res.cwd);
        if (activeRef.current?.id === draftId && cachedDefaults) {
          if (cachedDefaults.model) setStateModel(cachedDefaults.model);
          if (cachedDefaults.thinkingLevel) setThinkingLevel(cachedDefaults.thinkingLevel);
        }
        void rpcState(res.cwd, res.key)
          .then((st) => {
            const calibratedModel = st.model?.id
              ? (st.model.provider ? `${st.model.provider}/${st.model.id}` : st.model.id)
              : "";
            if (calibratedModel) {
              saveNewSessionDefaults({
                cwd: res.cwd,
                model: calibratedModel,
                thinkingLevel: st.thinkingLevel ? String(st.thinkingLevel) : "",
              });
            }
            if (activeRef.current?.id !== draftId) return;
            if (calibratedModel) setStateModel(calibratedModel);
            if (st.thinkingLevel) setThinkingLevel(String(st.thinkingLevel));
          })
          .catch(() => {});
        if (activeRef.current?.id === draftId) setRpcError(null);
        return res.key;
      })
      .catch((e: unknown) => {
        if (isPiUnavailableError(e)) {
          if (activeRef.current?.id === draftId) reportPiMissing(e.message);
          else {
            void fetchPiStatus(true)
              .then((st) => {
                if (!st.available) setPiStatus(st);
              })
              .catch(() => {});
          }
        } else if (activeRef.current?.id === draftId) {
          setRpcError(e instanceof Error ? e.message : String(e));
        }
        return "";
      });
    draftHostPromisesRef.current.set(draftId, p);
    return p;
  }

  function saveDir(dir: string) {
    setSavedDirs((prev) => (prev.includes(dir) ? prev : [dir, ...prev]));
  }

  function removeSavedDir(dir: string) {
    setSavedDirs((prev) => prev.filter((d) => d !== dir));
  }

  function changeDraftCwd(nextCwd: string) {
    const cur = activeRef.current;
    if (!cur || !isDraftId(cur.id) || !nextCwd || cur.cwd === nextCwd) return;
    const draftId = cur.id;
    const oldHostKey = hostKeyByDraftIdRef.current.get(draftId);

    setDrafts((prev) => prev.map((d) => (d.id === draftId ? { ...d, cwd: nextCwd, branch: "" } : d)));
    setStateModel("");
    setThinkingLevel("");
    const cachedNext = loadNewSessionDefaults(nextCwd);
    if (cachedNext) {
      if (cachedNext.model) setStateModel(cachedNext.model);
      if (cachedNext.thinkingLevel) setThinkingLevel(cachedNext.thinkingLevel);
    }

    // 立即替换后台建 host 的 Promise：用户若马上发送，send 会 await 这个新 Promise
    const p = rpcNewSession(nextCwd)
      .then((res) => {
        const stillThere = draftsRef.current.find((d) => d.id === draftId);
        if (res.cancelled || !stillThere || stillThere.cwd !== nextCwd) {
          // 目录又被改了或草稿已不存在：关掉这次多起的 host
          rpcClose(res.key).catch(() => {});
          return "";
        }
        hostKeyByDraftIdRef.current.set(draftId, res.key);
        setDrafts((prev) =>
          prev.map((d) => (d.id === draftId ? { ...d, file: res.key, cwd: res.cwd } : d)),
        );
        // 关掉旧目录的草稿 host（仅限非落盘的新 host）
        if (oldHostKey && !oldHostKey.endsWith(".jsonl") && oldHostKey !== res.key) {
          void rpcClose(oldHostKey).catch(() => {});
        }
        const cachedAfterCwd = loadNewSessionDefaults(res.cwd);
        if (activeRef.current?.id === draftId && cachedAfterCwd) {
          if (cachedAfterCwd.model) setStateModel(cachedAfterCwd.model);
          if (cachedAfterCwd.thinkingLevel) setThinkingLevel(cachedAfterCwd.thinkingLevel);
        }
        void rpcState(res.cwd, res.key)
          .then((st) => {
            const calibratedModel = st.model?.id
              ? (st.model.provider ? `${st.model.provider}/${st.model.id}` : st.model.id)
              : "";
            if (calibratedModel) {
              saveNewSessionDefaults({
                cwd: res.cwd,
                model: calibratedModel,
                thinkingLevel: st.thinkingLevel ? String(st.thinkingLevel) : "",
              });
            }
            if (activeRef.current?.id !== draftId) return;
            if (calibratedModel) setStateModel(calibratedModel);
            if (st.thinkingLevel) setThinkingLevel(String(st.thinkingLevel));
          })
          .catch(() => {});
        return res.key;
      })
      .catch((e: unknown) => {
        if (isPiUnavailableError(e)) {
          if (activeRef.current?.id === draftId) reportPiMissing(e.message);
          else {
            void fetchPiStatus(true)
              .then((st) => {
                if (!st.available) setPiStatus(st);
              })
              .catch(() => {});
          }
        } else if (activeRef.current?.id === draftId) {
          setRpcError(e instanceof Error ? e.message : String(e));
        }
        return "";
      });
    draftHostPromisesRef.current.set(draftId, p);
  }

  async function answerUi(answer: Record<string, unknown>) {
    const req = activeUiRequest;
    if (!req) return;
    const key = String(req._key ?? current?.file ?? "");
    await rpcUiResponse(key, { id: req.id, ...answer });
    const dropKeys = [req._sessionFile, req._key].filter((k): k is string => typeof k === "string" && k.length > 0);
    setUiRequests((prev) => {
      if (!dropKeys.some((k) => k in prev)) return prev;
      const next = { ...prev };
      for (const k of dropKeys) delete next[k];
      return next;
    });
    setUiInput("");
  }

  function renderUiRequest() {
    const req = activeUiRequest;
    if (!req) return null;
    const method = String(req.method ?? "");
    const title = String(req.title ?? "");
    const message = String(req.message ?? "");
    if (method === "confirm") {
      return (
        <div className="ui-request">
          <span className="ui-request-text">
            {title || tr("是否允许？")} {message}
          </span>
          <button type="button" className="btn" onClick={() => void answerUi({ cancelled: true })}>
            {tr("拒绝")}
          </button>
          <button type="button" className="btn primary" onClick={() => void answerUi({ confirmed: true })}>
            {tr("允许")}
          </button>
        </div>
      );
    }
    if (method === "select") {
      const options = Array.isArray(req.options) ? (req.options as string[]) : [];
      return (
        <div className="ui-request">
          <span className="ui-request-text">{title}</span>
          {options.map((opt) => (
            <button type="button" key={opt} className="btn" onClick={() => void answerUi({ value: opt })}>
              {opt}
            </button>
          ))}
        </div>
      );
    }
    if (method === "input" || method === "editor") {
      return (
        <div className="ui-request">
          <span className="ui-request-text">{title}</span>
          <input value={uiInput} onChange={(e) => setUiInput(e.target.value)} placeholder={String(req.placeholder ?? "")} />
          <button type="button" className="btn" onClick={() => void answerUi({ cancelled: true })}>
            {tr("取消")}
          </button>
          <button type="button" className="btn primary" onClick={() => void answerUi({ value: uiInput })}>
            {tr("确定")}
          </button>
        </div>
      );
    }
    return null;
  }

  // 确保拿到当前会话可用于 RPC 的真实 key（草稿 host 未就绪时先等 Promise）
  async function ensureTargetFile(cur: SessionSummary): Promise<string> {
    if (!cur.file.startsWith("local-draft:")) return cur.file;
    const pendingKey = draftHostPromisesRef.current.get(cur.id);
    const resolved = pendingKey ? await pendingKey : "";
    return resolved || "";
  }

  // 保证 RPC host 当前加载的是 targetSessionFile（fork/clone 后 host 会漂移到新文件）
  async function ensureHostOnFile(cwd: string, hostKey: string, targetSessionFile: string) {
    if (!targetSessionFile.endsWith(".jsonl")) return;
    const st = await rpcState(cwd, hostKey);
    if (st.sessionFile && st.sessionFile !== targetSessionFile) {
      await rpcCommand(cwd, hostKey, {
        id: `sw-${Date.now()}`,
        type: "switch_session",
        sessionPath: targetSessionFile,
      });
    }
  }

  function dismissToast(id: number) {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }

  function notify(text: string, type: Toast["type"] = "info", action?: { label: string; onClick: () => void }) {
    const id = Date.now() + Math.random();
    setToasts((prev) => [
      ...prev.slice(-3),
      { id, message: text, type, actionLabel: action?.label, onAction: action?.onClick },
    ]);
    // 带撤销按钮的提示多停留一会，便于用户反悔
    setTimeout(() => dismissToast(id), action ? 9000 : 5000);
  }

  // 引用不再写进输入框文本，而是作为卡片停在输入框上方，发送时再拼成 ">" 引用块
  function quoteToInput(text: string) {
    const clipped = (text.length > 1200 ? `${text.slice(0, 1200)}…` : text).trim();
    if (!clipped) return;
    const key = activeIdRef.current ?? "";
    setQuotesFor(key, (prev) => [
      ...prev,
      { id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, text: clipped },
    ]);
    setFocusTick((v) => v + 1);
  }

  function addImageFiles(files: File[]) {
    const targetKey = activeIdRef.current ?? "";
    const imgs = files.filter((f) => f.type.startsWith("image/")).slice(0, 5);
    for (const file of imgs) {
      if (file.size > 15 * 1024 * 1024) {
        setRpcError(tr("图片 {name} 超过 15MB，已跳过", { name: file.name || tr("截图") }));
        continue;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result ?? "");
        const base64 = dataUrl.includes(",") ? (dataUrl.split(",")[1] ?? "") : dataUrl;
        setImagesFor(targetKey, (prev) => {
          if (prev.length >= 5) return prev;
          return [
            ...prev,
            {
              id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              name: file.name || tr("截图"),
              dataUrl,
              base64,
              mimeType: file.type || "image/png",
            },
          ];
        });
      };
      reader.readAsDataURL(file);
    }
  }

  const MAX_ATTACHED_FILES = 10;
  const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

  function addFiles(raw: File[]) {
    const targetKey = activeIdRef.current ?? "";
    const next: AttachedFile[] = [];
    let room = MAX_ATTACHED_FILES - filesRef.current.length;
    if (room <= 0) {
      setRpcError(tr("最多添加 {n} 个文件", { n: MAX_ATTACHED_FILES }));
      return;
    }
    for (const file of raw) {
      if (room <= 0) {
        setRpcError(tr("最多添加 {n} 个文件", { n: MAX_ATTACHED_FILES }));
        break;
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        setRpcError(
          tr("文件 {name} 超过 50MB，已跳过", {
            name: file.name || tr("未命名文件"),
          })
        );
        continue;
      }
      next.push({
        id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: file.name || tr("未命名文件"),
        size: file.size,
        file,
      });
      room -= 1;
    }
    if (next.length > 0) {
      setFilesFor(targetKey, (prev) => [...prev, ...next].slice(0, MAX_ATTACHED_FILES));
    }
  }

  async function runBash(commandText: string) {
    const cur = activeRef.current;
    if (!cur?.cwd || !commandText) return;
    setRpcError(null);
    setInput("", cur.id);
    const bashId = `bash-${Date.now()}`;
    const runningBash = { id: bashId, command: commandText, output: "" };
    bashRunRef.current = runningBash;
    setBashRun(runningBash);
    try {
      const targetFile = await ensureTargetFile(cur);
      if (!targetFile) throw new Error(tr("会话 host 未就绪"));
      promptedDraftIdsRef.current.add(cur.id);
      const rec = await rpcCommand(cur.cwd, targetFile, {
        id: bashId,
        type: "bash",
        command: commandText,
      });
      const data = (rec.data ?? {}) as { output?: string; exitCode?: number };
      if (rec.success === false) setRpcError(String(rec.error ?? tr("bash 执行失败")));
      bashRunRef.current = null;
      setBashRun(null);
      if (isDraftId(cur.id)) {
        // 草稿尚未建文件：本地保留结果卡；若恰好已落盘则切到真实会话
        const exitCode = typeof data.exitCode === "number" ? data.exitCode : 0;
        const item = {
          id: bashId,
          command: commandText,
          output: data.output ?? "",
          exitCode,
        };
        setDraftBash((prev) => ({
          ...prev,
          [cur.id]: [...(prev[cur.id] ?? []), item],
        }));
        setDrafts((prev) => prev.map((d) => (d.id === cur.id && d.name === "新会话" ? { ...d, name: `$ ${commandText.slice(0, 30)}` } : d)));
        const stAfter = await rpcState(cur.cwd, targetFile).catch(() => null);
        if (stAfter?.sessionFile && draftsRef.current.some((d) => d.id === cur.id)) {
          const real = await findRealSession(stAfter.sessionFile);
          if (real && draftsRef.current.some((d) => d.id === cur.id)) {
            setDrafts((prev) => prev.filter((d) => d.id !== cur.id));
            setActiveId((prev) => (prev === cur.id ? real.id : prev));
            recordSessionAliases([[cur.id, real.id]]);
            migrateInputDrafts([[cur.id, real.id]]);
            migrateAttachments([[cur.id, real.id]]);
            setDraftBash((prev) => {
              const next = { ...prev };
              delete next[cur.id];
              return next;
            });
            setReloadTick((v) => v + 1);
          }
        }
      } else {
        setReloadTick((v) => v + 1);
      }
    } catch (e) {
      bashRunRef.current = null;
      setBashRun(null);
      setRpcError(String(e));
    }
  }

  async function compactSession(customInstructions?: string) {
    const cur = activeRef.current;
    if (!cur?.cwd || isDraftId(cur.id)) return;
    setCompacting(true);
    setRpcError(null);
    try {
      await ensureHostOnFile(cur.cwd, cur.file, cur.file);
      const rec = await rpcCommand(cur.cwd, cur.file, {
        id: `compact-${Date.now()}`,
        type: "compact",
        ...(customInstructions ? { customInstructions } : {}),
      });
      if (rec.success === false) throw new Error(String(rec.error ?? tr("压缩失败")));
      const d = (rec.data ?? {}) as {
        tokensBefore?: number;
        estimatedTokensAfter?: number;
      };
      setCompacting(false);
      setReloadTick((v) => v + 1);
      if (d.tokensBefore && d.estimatedTokensAfter) {
        notify(
          tr("已压缩上下文：{before}k → {after}k tokens", {
            before: Math.round(d.tokensBefore / 1000),
            after: Math.round(d.estimatedTokensAfter / 1000),
          })
        );
      }
    } catch (e) {
      setCompacting(false);
      setRpcError(String(e));
    }
  }

  async function findRealSession(targetFile: string, targetId?: string): Promise<SessionSummary | null> {
    for (let i = 0; i < 15; i += 1) {
      const list = (await fetch("/api/sessions", { cache: "no-store" })
        .then((r) => r.json())
        .catch(() => [])) as SessionSummary[];
      const hit = list.find((s) => s.file === targetFile || (targetId && s.id === targetId));
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 250));
    }
    return null;
  }

  // 点击「编辑重发」：只把原文回填到当前会话的输入框，不立即分叉/切换会话，
  // 等用户修改后真正发送时才在原会话树内从该条消息之前另起分支，发送前消息流保持原样
  function startEditResend(entryId: string) {
    const cur = activeRef.current;
    if (!cur?.cwd || isDraftId(cur.id)) return;
    const branchEntries = viewedBranch ? viewedBranch.entries : (detail?.entries ?? []);
    const entry = branchEntries.find((e) => e.id === entryId);
    const msg = entry?.type === "message" ? entry.message : undefined;
    const srcText =
      msg?.role === "user"
        ? typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content
                .filter((b) => b.type === "text" && typeof b.text === "string")
                .map((b) => b.text as string)
                .join("\n")
            : ""
        : "";
    const edit: PendingEdit = { sessionId: cur.id, entryId };
    pendingEditRef.current = edit;
    setPendingEdit(edit);
    // 查看历史分支时输入框为只读，点「编辑重发」需先退出只读视图才能修改/发送
    if (viewingHistory) setViewBranchLeaf(null);
    // 原文开头可能是引用块：还原成输入框上方的引用卡片，而不是留在正文里
    const { quotes: editQuotes, rest: editRest } = splitLeadingQuotes(replaceSessionRefsWithTokens(srcText));
    setInput(editRest, cur.id);
    setQuotesFor(cur.id, editQuotes.map((text, i) => ({ id: `q-edit-${Date.now()}-${i}`, text })));
    setFocusTick((v) => v + 1);
  }

  function dismissPendingEdit(sessionId: string) {
    if (pendingEditRef.current?.sessionId !== sessionId) return;
    pendingEditRef.current = null;
    setPendingEdit(null);
  }

  function cancelEditResend() {
    const pe = pendingEditRef.current;
    if (!pe) return;
    pendingEditRef.current = null;
    setPendingEdit(null);
    setInput("", pe.sessionId);
    setQuotesFor(pe.sessionId, []);
  }

  // 分叉/克隆出的新会话文件只复制到分叉点的历史，用户在分叉点之后切换的模型与思考强度不会随之带入；
  // 这里把界面当前选择的模型与思考强度重新应用到新会话 host，避免发送时退回旧模型
  async function applyCurrentModelToSession(cwd: string, sessionFile: string, providerHint = "") {
    const model = stateModel;
    if (model) {
      const slash = model.indexOf("/");
      const provider = slash > 0 ? model.slice(0, slash) : providerHint;
      const modelId = slash > 0 ? model.slice(slash + 1) : model;
      if (provider && modelId) {
        try {
          await rpcSetModel(cwd, sessionFile, provider, modelId);
        } catch (e) {
          setRpcError(String(e));
        }
      }
    }
    if (thinkingLevel) {
      try {
        await rpcSetThinking(cwd, sessionFile, thinkingLevel);
      } catch {
        // 思考强度同步失败不影响后续发送
      }
    }
  }

  // 对话进行中执行「编辑重发」：pi 的 navigateTree 在流式输出或压缩上下文时会直接拒绝，
  // 先中止当前轮并等待 idle；被清空的排队消息暂存，发送/失败后放回输入框，避免丢消息。
  async function interruptActiveTurnForEdit(cur: SessionSummary & { cwd: string }): Promise<string[]> {
    let busy = streaming || Boolean(bashRunRef.current) || compacting;
    if (!busy) {
      const st = await rpcState(cur.cwd, cur.file).catch(() => null);
      busy = Boolean(st?.isStreaming || st?.isCompacting);
    }
    if (!busy) return [];
    let queuedTexts: string[] = [];
    try {
      const data = await rpcClearQueue(cur.cwd, cur.file);
      queuedTexts = [...data.steering, ...data.followUp];
      applyQueue([]);
      if (queuedTexts.length > 0) dropOutgoingForTexts(cur.id, queuedTexts);
    } catch {
      // 清空队列失败不阻断中断
    }
    try {
      if (bashRunRef.current) {
        await rpcCommand(cur.cwd, cur.file, { id: `abash-${Date.now()}`, type: "abort_bash" });
      }
      await rpcAbort(cur.cwd, cur.file);
    } catch {
      // 中断失败交由后续 navigateTree 的校验兜底
    }
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const now = await rpcState(cur.cwd, cur.file).catch(() => null);
      if (!now || (!now.isStreaming && !now.isCompacting)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (activeRef.current?.id === cur.id) setStreaming(false);
    return queuedTexts;
  }

  function appendQueuedToInput(sessionId: string, texts: string[]) {
    if (texts.length === 0) return;
    const joined = texts.join("\n");
    setInput((prev) => (prev.trim() ? `${prev}\n${joined}` : joined), sessionId);
  }

  // 编辑重发真正发送时：在原会话文件内把树 leaf 移到被编辑用户消息之前（parentId），不新建会话文件、
  // 不切换会话 id、不重建 host runtime。返回截断点之前的用户消息文本用于乐观消息去重。
  async function branchInPlaceForEdit(
    cur: SessionSummary & { cwd: string },
    edit: PendingEdit,
  ): Promise<{ ok: true; cutUserTexts: string[] } | { ok: false }> {
    const cwd = cur.cwd;
    // 被编辑的消息可能位于正在查看的历史分支，按 entryId 在所有分支中定位它所属的条目链
    const activeEntries = detail?.entries ?? [];
    const branchEntries = activeEntries.some((e) => e.id === edit.entryId)
      ? activeEntries
      : (detail?.branches ?? []).find((b) => b.entries.some((e) => e.id === edit.entryId))?.entries ??
        (viewedBranch ? viewedBranch.entries : activeEntries);
    const forkIdx = branchEntries.findIndex((e) => e.id === edit.entryId);
    if (forkIdx < 0) {
      setRpcError(tr("未找到要编辑的消息"));
      return { ok: false };
    }
    const expectedLeafId = branchEntries[forkIdx]!.parentId ?? null;
    try {
      await ensureHostOnFile(cwd, cur.file, cur.file);

      // 确认当前 host 已注入树内分支扩展，避免未注册时斜杠命令被当成普通文本发给模型
      if (!branchCapableRef.current.has(cur.file)) {
        const cmds = await rpcCommand(cwd, cur.file, { id: `cmds-${Date.now()}`, type: "get_commands" });
        const list = (cmds.data as { commands?: { name?: string }[] } | undefined)?.commands ?? [];
        if (!list.some((c) => c.name === "piweb:branch")) {
          throw new Error(tr("当前会话进程未加载分支组件，请重启 piweb 后重试"));
        }
        branchCapableRef.current.add(cur.file);
      }

      const rec = await rpcCommand(cwd, cur.file, {
        id: `branch-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        type: "prompt",
        message: `/piweb:branch ${edit.entryId}`,
      });
      if (rec.success === false) throw new Error(String(rec.error ?? tr("分叉失败")));

      // 扩展命令内部抛错时 pi 也会返回 handled，必须核对 leafId 确实落在被编辑消息之前，防止误发到原分支末尾
      const entriesRes = await rpcCommand(cwd, cur.file, {
        id: `leaf-${Date.now()}`,
        type: "get_entries",
        since: edit.entryId,
      });
      const leafId = (entriesRes.data as { leafId?: string | null } | undefined)?.leafId ?? null;
      if (entriesRes.success === false || leafId !== expectedLeafId) {
        throw new Error(tr("分支切换未完成，已取消本次发送"));
      }

      const cutUserTexts: string[] = [];
      for (const m of entriesToMessages(branchEntries.slice(0, forkIdx))) {
        if (m.kind === "user") cutUserTexts.push(m.text);
      }
      return { ok: true, cutUserTexts };
    } catch (e) {
      setRpcError(String(e instanceof Error ? e.message : e));
      return { ok: false };
    }
  }

  // 在某轮对话之后分叉出新会话：后端直接按 entry 链生成新 session 文件（原会话与当前 host 均不受影响）
  const branchingRef = useRef(false);
  async function branchAtEntry(entryId: string) {
    const cur = activeRef.current;
    if (!cur?.cwd || isDraftId(cur.id) || !cur.file.endsWith(".jsonl") || branchingRef.current) return;
    branchingRef.current = true;
    try {
      const { file: newFile, id: newSessionId } = await branchSessionAt(cur.file, entryId);
      let real = await findRealSession(newFile, newSessionId);
      if (!real) {
        // 极端兜底：服务端列表尚未收录时先用乐观条目切换，SSE 收录后自动接管
        real = {
          id: newSessionId ?? newFile,
          file: newFile,
          cwd: cur.cwd,
          name: "分叉分支",
          title: "分叉分支",
          model: stateModel || cur.model,
          thinkingLevel: thinkingLevel || cur.thinkingLevel || null,
          messageCount: 0,
          mtime: Date.now(),
        };
        setOptimisticSessions((prev) => [real!, ...prev.filter((s) => s.file !== newFile)]);
      }
      // 分支文件只复制到分叉点的历史，重新应用当前模型与思考强度，避免分支退回旧模型
      if (real.cwd) await applyCurrentModelToSession(real.cwd, real.file, "");
      pickedOnce.current = true;
      selectSession(real);
      setReloadTick((v) => v + 1);
      notify(tr("已在此轮后创建分支会话，原会话保持不变"));
    } catch (e) {
      notify(`${tr("分支失败")}：${String(e instanceof Error ? e.message : e)}`, "error");
    } finally {
      branchingRef.current = false;
    }
  }

  async function cloneCurrentSession(target?: SessionSummary) {
    const cur = target ?? activeRef.current;
    if (!cur?.cwd || isDraftId(cur.id)) return;
    setRpcError(null);
    try {
      await ensureHostOnFile(cur.cwd, cur.file, cur.file);
      const rec = await rpcCommand(cur.cwd, cur.file, {
        id: `clone-${Date.now()}`,
        type: "clone",
      });
      if (rec.success === false) throw new Error(String(rec.error ?? tr("clone 失败")));
      if ((rec.data as { cancelled?: boolean } | undefined)?.cancelled) {
        notify(tr("克隆已取消"));
        return;
      }
      const st = await rpcState(cur.cwd, cur.file);
      if (st.sessionFile) {
        // 克隆文件同样只复制旧历史，重新应用当前模型与思考强度
        await applyCurrentModelToSession(cur.cwd, st.sessionFile, st.model?.provider ?? "");
        const real = await findRealSession(st.sessionFile);
        if (real) {
          selectSession(real);
          notify(tr("已克隆为新会话"));
        }
      }
    } catch (e) {
      setRpcError(String(e));
    }
  }

  function markOutgoing(id: string, status: OutgoingMessage["status"]) {
    setOutgoing((prev) => prev.map((o) => (o.id === id ? { ...o, status } : o)));
  }

  function removeOutgoing(id: string) {
    setOutgoing((prev) => {
      const target = prev.find((o) => o.id === id);
      if (!target) return prev;
      const rest = prev.filter((o) => o.id !== id);
      // 失败回滚后递减同文本后续消息的序号，避免去重基准偏大
      return rest.map((o) => (o.sessionId === target.sessionId && o.text === target.text && o.ord > target.ord ? { ...o, ord: o.ord - 1 } : o));
    });
  }

  // 用户清空/删除排队消息时，把对应的乐观消息一并撒回，避免消息流里留下永远不会落盘的幽灵消息
  function dropOutgoingForTexts(sessionId: string, texts: string[]) {
    if (texts.length === 0) return;
    const matches = (shown: string, raw: string) => shown === raw || shown.startsWith(`${raw}\n`);
    setOutgoing((prev) => {
      const remaining = new Map<string, number>();
      for (const t of texts) remaining.set(t, (remaining.get(t) ?? 0) + 1);
      const dropped = new Map<string, number>();
      const rest: OutgoingMessage[] = [];
      for (const o of prev) {
        let shouldDrop = false;
        if (o.sessionId === sessionId) {
          for (const [raw, count] of remaining) {
            if (count > 0 && matches(o.text, raw)) {
              remaining.set(raw, count - 1);
              shouldDrop = true;
              break;
            }
          }
        }
        if (shouldDrop) {
          dropped.set(o.text, (dropped.get(o.text) ?? 0) + 1);
          continue;
        }
        const before = dropped.get(o.text) ?? 0;
        rest.push(before > 0 ? { ...o, ord: Math.max(0, o.ord - before) } : o);
      }
      return rest.length === prev.length ? prev : rest;
    });
  }

  async function send(text: string) {
    const activeCur = activeRef.current;
    if (!activeCur?.cwd) return;
    const cur: SessionSummary & { cwd: string } = activeCur as SessionSummary & { cwd: string };
    const t = text.trim();

    // ! 前缀直接走 pi 的 bash（不进模型）
    if (t.startsWith("!") && t.length > 1) {
      dismissPendingEdit(cur.id);
      bumpCurrentSession(cur.id);
      void runBash(t.slice(1).trim());
      return;
    }

    // 内置斜杠命令：映射到对应 RPC，不走 prompt
    if (t === "/compact" || t.startsWith("/compact ")) {
      dismissPendingEdit(cur.id);
      const instructions = t.slice("/compact".length).trim() || undefined;
      setInput("");
      void compactSession(instructions);
      return;
    }
    if (t === "/export") {
      dismissPendingEdit(cur.id);
      setInput("");
      void exportHtml();
      return;
    }
    if (t === "/new") {
      dismissPendingEdit(cur.id);
      setInput("");
      newSession();
      return;
    }
    if (t === "/clone") {
      dismissPendingEdit(cur.id);
      setInput("");
      void cloneCurrentSession();
      return;
    }

    const curImages = imagesRef.current;
    const curFiles = filesRef.current;
    const curQuotes = quotesRef.current;
    if (!t && curImages.length === 0 && curFiles.length === 0 && curQuotes.length === 0) return;

    // 编辑重发：在原会话树内切换分支并原地截断旧回复，不切换会话、不重建消息流
    const pending = pendingEditRef.current;
    let cutUserTexts: string[] | null = null;
    let editResent = false;
    let editQueuedTexts: string[] = [];
    if (pending && pending.sessionId === cur.id) {
      if (editForkingRef.current) return;
      editForkingRef.current = true;
      setPendingSend(true);
      setViewBranchLeaf(null);
      setEditCut({ sessionId: cur.id, entryId: pending.entryId });
      // 对话进行中也能编辑重发：先中止当前轮并等待空闲，否则 navigateTree 会被 pi 拒绝
      editQueuedTexts = await interruptActiveTurnForEdit(cur);
      const branched = await branchInPlaceForEdit(cur, pending);
      editForkingRef.current = false;
      if (!branched.ok) {
        setPendingSend(false);
        setEditCut(null);
        appendQueuedToInput(cur.id, editQueuedTexts);
        return;
      }
      cutUserTexts = branched.cutUserTexts;
      editResent = true;
      pendingEditRef.current = null;
      setPendingEdit(null);
    }

    bumpCurrentSession(cur.id);
    setRpcError(null);
    ensureNotificationPermission();
    let uploadedFiles: UploadedFile[] = [];
    if (curFiles.length > 0) {
      try {
        uploadedFiles = await Promise.all(curFiles.map((f) => uploadFile(f.file)));
      } catch (e) {
        setRpcError(
          tr("上传文件失败：{error}", {
            error: String(e instanceof Error ? e.message : e),
          })
        );
        return;
      }
    }
    // 上传文件：文本内容内联为 <file> 块；二进制文件给出保存路径供 agent 读取
    const fileBlocks = uploadedFiles
      .map((f) => {
        if (typeof f.text === "string") {
          return `<file name="${f.name}">\n${f.text.replace(/\s+$/, "")}\n</file>`;
        }
        const note = tr("已上传文件：{path}（{size}），可用工具读取", {
          path: f.path,
          size: formatFileSize(f.size),
        });
        return `<file name="${f.name}">\n${note}\n</file>`;
      })
      .join("\n");
    // @path 文件引用：命中时把文件内容附在消息前发给 agent；否则保留原文
    const filePrompt = t ? (await expandFileRefs(cur.cwd, t)).prompt : t;
    const expandedPrompt = await expandSessionReferences(filePrompt);
    // 输入框上方的引用卡片转成 ">" 引用块，放在正文之前
    const quoteBlock = curQuotes
      .map((q) =>
        q.text
          .split("\n")
          .map((l) => `> ${l}`)
          .join("\n"),
      )
      .join("\n\n");
    const promptText = [quoteBlock, expandedPrompt, fileBlocks].filter(Boolean).join("\n\n");
    const restoreAttachments = () => {
      setImagesFor(cur.id, curImages);
      setFilesFor(cur.id, curFiles);
      setQuotesFor(cur.id, curQuotes);
    };
    // 乐观显示：发送瞬间就把它放进消息流，不必等 RPC / 落盘
    const displayText = [promptText, curImages.length > 0 ? `[图片×${curImages.length}]` : ""].filter(Boolean).join("\n");
    const outgoingId = `out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const samePending = outgoingRef.current.filter((o) => o.sessionId === cur.id && o.text === displayText).length;
    // 编辑重发是替换旧消息而非追加，去重基准取截断点之前的同文本数量（而非原分支全量）
    const baseSource = cutUserTexts ?? persistedUserTextsRef.current;
    const base = baseSource.filter((x) => x === displayText).length;
    const optimistic: OutgoingMessage = {
      id: outgoingId,
      sessionId: cur.id,
      text: displayText,
      base,
      ord: samePending,
      status: "sending",
      createdAt: Date.now(),
    };
    const nextOutgoing = [...outgoingRef.current, optimistic];
    outgoingRef.current = nextOutgoing;
    setOutgoing(nextOutgoing);
    // 引导模式 = 立即打断当前轮并发送；pi 原生 steer 只在工具调用之间插入，
    // 模型长时间流式输出时会一直排队，这里改为先中断再把其余排队消息放回队列
    const steerInterrupt = !editResent && streaming && queueMode === "steer";
    let steerInterrupted = false;
    let priorQueue: { text: string; kind: "steer" | "followUp" }[] = [];
    setPinSignal((v) => v + 1);
    setInput("", cur.id);
    setImagesFor(cur.id, []);
    setFilesFor(cur.id, []);
    setQuotesFor(cur.id, []);
    setPendingSend(true);

    try {
      const targetFile = await ensureTargetFile(cur);
      if (!targetFile || activeRef.current?.id !== cur.id) {
        setPendingSend(false);
        removeOutgoing(outgoingId);
        if (!targetFile) {
          const piMissing = Boolean(piStatus && !piStatus.available);
          if (!piMissing) {
            setRpcError(tr("新会话启动失败，请重试"));
            void fetchPiStatus(true)
              .then((st) => {
                setPiStatus(st);
                if (!st.available) setRpcError(null);
              })
              .catch(() => {});
          }
          setInput(text, cur.id);
          restoreAttachments();
        }
        return;
      }
      const freshDraft = draftsRef.current.find((d) => d.id === cur.id);
      const cwdToUse = freshDraft?.cwd ?? cur.cwd;
      const branchToUse = (freshDraft?.branch ?? "").trim();
      if (isDraftId(cur.id) && branchToUse) {
        try {
          await gitCheckout(cwdToUse, branchToUse);
        } catch (e) {
          setRpcError(
            tr("切换分支失败：{error}", {
              error: String(e instanceof Error ? e.message : e),
            })
          );
          setPendingSend(false);
          removeOutgoing(outgoingId);
          setInput((prev) => (prev.trim() ? prev : t), cur.id);
          restoreAttachments();
          return;
        }
      }

      promptedDraftIdsRef.current.add(cur.id);
      streamTurnStore.reset(cur.file, {
        running: true,
        startedAt: Date.now(),
      });
      const st = await rpcState(cwdToUse, targetFile);
      if (st.model?.id) {
        setStateModel(st.model.provider ? `${st.model.provider}/${st.model.id}` : st.model.id);
      }
      if (st.thinkingLevel) setThinkingLevel(String(st.thinkingLevel));
      await ensureHostOnFile(cwdToUse, targetFile, cur.file.endsWith(".jsonl") ? cur.file : targetFile);

      if (steerInterrupt) {
        steerInterrupted = true;
        queueBusyRef.current = true;
        try {
          const data = await rpcClearQueue(cwdToUse, targetFile);
          priorQueue = [
            ...data.steering.map((text) => ({ text, kind: "steer" as const })),
            ...data.followUp.map((text) => ({ text, kind: "followUp" as const })),
          ];
        } catch {
          // 清空旧队列失败不阻断打断
        }
        try {
          if (bashRunRef.current) {
            await rpcCommand(cwdToUse, targetFile, { id: `abash-${Date.now()}`, type: "abort_bash" }).catch(() => null);
          }
          await rpcAbort(cwdToUse, targetFile);
        } catch {
          // 中断失败仍尝试发送，由 pi 的 prompt 校验兜底
        }
        if (activeRef.current?.id === cur.id) applyQueue([]);
      }

      const res = await rpcCommand(cwdToUse, targetFile, {
        id: `prompt-${Date.now()}`,
        type: "prompt",
        message: promptText,
        ...(curImages.length > 0
          ? {
              images: curImages.map((i) => ({
                type: "image",
                data: i.base64,
                mimeType: i.mimeType,
              })),
            }
          : {}),
        ...(streaming && !editResent && !steerInterrupt ? { streamingBehavior: queueMode === "steer" ? "steer" : "followUp" } : {}),
      });
      setPendingSend(false);
      if (res.success === false) {
        removeOutgoing(outgoingId);
        setRpcError(String(res.error ?? tr("提示被拒绝")));
        setEditCut(null);
        setInput((prev) => (prev.trim() ? prev : t), cur.id);
        restoreAttachments();
        if (steerInterrupt) {
          queueBusyRef.current = false;
          queueMuteUntilRef.current = Date.now() + 120;
        }
        if (priorQueue.length > 0) {
          const restoreTexts = priorQueue.map((item) => item.text);
          setInput((prev) => (prev.trim() ? `${prev}\n${restoreTexts.join("\n")}` : restoreTexts.join("\n")), cur.id);
        }
      } else {
        markOutgoing(outgoingId, "sent");
        if (steerInterrupt) {
          // 新消息发出后，再把其余排队消息按原顺序放回 pi 队列
          const requeuedSteering: string[] = [];
          const requeuedFollowUp: string[] = [];
          for (const item of priorQueue) {
            const queued = await rpcQueueMessage(cwdToUse, targetFile, item.text, item.kind).catch(() => null);
            if (!queued || queued.success === false) {
              setInput((prev) => (prev.trim() ? `${prev}\n${item.text}` : item.text), cur.id);
            } else if (item.kind === "steer") {
              requeuedSteering.push(item.text);
            } else {
              requeuedFollowUp.push(item.text);
            }
          }
          // 重新入队的 queue_update 可能在静默窗口内被丢弃，主动同步一次本地队列
          if (activeRef.current?.id === cur.id) {
            applyQueue(reconcileQueue([], requeuedSteering, requeuedFollowUp));
          }
          queueBusyRef.current = false;
          queueMuteUntilRef.current = Date.now() + 120;
        } else if ((res.data as { disposition?: string } | undefined)?.disposition === "queued") {
          // prompt 被 pi 作为 steer/followUp 排队接收时，queue_update 可能先于响应到达；
          // 响应后若本地队列已包含这条消息，立刻撤下乐观副本，只由排队卡片展示
          const queuedIds = queuedOutgoingIds([optimistic], queueRef.current);
          if (queuedIds.size > 0) setOutgoing((prev) => prev.filter((o) => !queuedIds.has(o.id)));
        }
      }
      appendQueuedToInput(cur.id, editQueuedTexts);
    } catch (e) {
      if (steerInterrupted) {
        queueBusyRef.current = false;
        queueMuteUntilRef.current = Date.now() + 120;
      }
      removeOutgoing(outgoingId);
      reportErr(e);
      setEditCut(null);
      streamTurnStore.reset(cur.file);
      setStreaming(false);
      setPendingSend(false);
      setInput((prev) => (prev.trim() ? prev : t), cur.id);
      restoreAttachments();
      appendQueuedToInput(cur.id, editQueuedTexts);
      if (priorQueue.length > 0) {
        const restoreTexts = priorQueue.map((item) => item.text);
        setInput((prev) => (prev.trim() ? `${prev}\n${restoreTexts.join("\n")}` : restoreTexts.join("\n")), cur.id);
      }
    }
  }

  async function runExtensionCommand(command: string) {
    const cur = activeRef.current;
    if (!cur?.cwd || !cur.id) return;
    const targetFile = hostKeyByDraftIdRef.current.get(cur.id) ?? cur.file;
    if (!targetFile || targetFile.startsWith("local-draft:")) {
      // 尚未预热的草稿会话：回填到输入框让用户直接发送执行
      setInput(command, cur.id);
      setFocusTick((v) => v + 1);
      return;
    }
    try {
      const res = await rpcCommand(cur.cwd, targetFile, {
        id: `extcmd-${Date.now()}`,
        type: "prompt",
        message: command,
        streamingBehavior: queueMode,
      });
      if (res.success === false) setRpcError(String(res.error ?? tr("命令执行失败")));
    } catch (e) {
      setRpcError(String(e));
    }
  }

  async function abort() {
    const cur = activeRef.current;
    if (!cur?.cwd) return;
    abortForKeyRef.current = abort;
    try {
      // 先清空远端队列并把文本收回输入框，避免 abort 后残留队列消息被继续投递却无响应
      let queuedTexts: string[] = [];
      try {
        const data = await rpcClearQueue(cur.cwd, cur.file);
        queuedTexts = [...data.steering, ...data.followUp];
      } catch {
        // 清空队列失败不阻断中断
      }
      if (bashRunRef.current) {
        await rpcCommand(cur.cwd, cur.file, {
          id: `abash-${Date.now()}`,
          type: "abort_bash",
        });
      }
      await rpcAbort(cur.cwd, cur.file);
      setStreaming(false);
      setPendingSend(false);
      applyQueue([]);
      if (queuedTexts.length > 0) {
        dropOutgoingForTexts(cur.id, queuedTexts);
        setInput((prev) => (prev.trim() ? `${prev}\n${queuedTexts.join("\n")}` : queuedTexts.join("\n")), cur.id);
        if (activeRef.current?.id === cur.id) {
          setFocusTick((v) => v + 1);
          notify(tr("已把 {n} 条排队消息放回输入框", { n: queuedTexts.length }));
        }
      }
    } catch (e) {
      setRpcError(String(e));
    }
  }

  // 清空排队消息并把文本放回输入框（Esc 的交互语义）
  async function clearQueue() {
    const cur = activeRef.current;
    if (!cur?.cwd) return;
    try {
      const data = await rpcClearQueue(cur.cwd, cur.file);
      const texts = [...data.steering, ...data.followUp];
      applyQueue([]);
      if (texts.length > 0) {
        dropOutgoingForTexts(cur.id, texts);
        setInput((prev) => (prev.trim() ? `${prev}\n${texts.join("\n")}` : texts.join("\n")), cur.id);
      }
    } catch (e) {
      setRpcError(String(e));
    }
  }

  /**
   * 重写远端队列：pi 没有单条删除/重排 API，只能 clear_queue 后按新顺序重新入队。
   * 重新入队失败的条目与 restoreIds 指定的条目会放回输入框。
   */
  async function rewriteRemoteQueue(cur: SessionSummary, next: QueueItem[], restoreIds: string[] = []): Promise<boolean> {
    const old = queueRef.current;
    const isCurrent = () => activeRef.current?.id === cur.id;
    let file = "";
    try {
      file = await ensureTargetFile(cur);
    } catch (e) {
      notify(tr("重新排队失败：{error}", { error: e instanceof Error ? e.message : String(e) }), "error");
      return false;
    }
    if (!file) {
      notify(tr("重新排队失败"), "error");
      return false;
    }
    queueBusyRef.current = true;
    let cleared = false;
    let failure: unknown = null;
    const requeued: QueueItem[] = [];
    try {
      await rpcClearQueue(cur.cwd ?? "", file);
      cleared = true;
      for (const item of next) {
        const rec = await rpcQueueMessage(cur.cwd ?? "", file, item.text, item.kind);
        if (rec.success === false) throw new Error(String(rec.error ?? tr("重新排队失败")));
        requeued.push(item);
      }
    } catch (e) {
      failure = e;
    } finally {
      queueBusyRef.current = false;
      queueMuteUntilRef.current = Date.now() + 120;
    }
    if (!cleared) {
      if (isCurrent()) applyQueue(old);
      notify(tr("重新排队失败：{error}", { error: failure instanceof Error ? failure.message : String(failure) }), "error");
      return false;
    }
    const keptIds = new Set(requeued.map((item) => item.id));
    const lostIds = new Set(next.filter((item) => !keptIds.has(item.id)).map((item) => item.id));
    const droppedItems = old.filter((item) => !keptIds.has(item.id));
    if (isCurrent()) applyQueue(requeued);
    if (droppedItems.length > 0) dropOutgoingForTexts(cur.id, droppedItems.map((item) => item.text));
    const restoreSet = new Set(restoreIds);
    const restoreItems = droppedItems.filter((item) => restoreSet.has(item.id) || lostIds.has(item.id));
    if (restoreItems.length > 0) {
      const restoreTexts = restoreItems.map((item) => item.text);
      setInput((prev) => (prev.trim() ? `${prev}\n${restoreTexts.join("\n")}` : restoreTexts.join("\n")), cur.id);
      if (isCurrent()) {
        setFocusTick((v) => v + 1);
        if (failure) notify(tr("重新排队失败，{n} 条消息已放回输入框", { n: restoreTexts.length }), "error");
      }
    } else if (failure) {
      notify(tr("重新排队失败：{error}", { error: failure instanceof Error ? failure.message : String(failure) }), "error");
    }
    return !failure;
  }

  async function queueRemoveItem(id: string) {
    const cur = activeRef.current;
    if (!cur?.cwd || queueBusyRef.current) return;
    if (!queueRef.current.some((q) => q.id === id)) return;
    await rewriteRemoteQueue(cur, queueRef.current.filter((q) => q.id !== id));
  }

  async function queueEditItem(id: string) {
    const cur = activeRef.current;
    if (!cur?.cwd || queueBusyRef.current) return;
    if (!queueRef.current.some((q) => q.id === id)) return;
    const ok = await rewriteRemoteQueue(
      cur,
      queueRef.current.filter((q) => q.id !== id),
      [id],
    );
    if (ok && activeRef.current?.id === cur.id) notify(tr("已把排队消息放回输入框"));
  }

  async function queueMoveItem(id: string, direction: -1 | 1) {
    const cur = activeRef.current;
    if (!cur?.cwd || queueBusyRef.current) return;
    const next = moveQueueEntry(queueRef.current, id, direction);
    if (next === queueRef.current) return;
    await rewriteRemoteQueue(cur, next);
  }

  async function queueSendNow(id: string) {
    const cur = activeRef.current;
    if (!cur?.cwd || queueBusyRef.current) return;
    const old = queueRef.current;
    const target = old.find((q) => q.id === id);
    if (!target) return;
    const rest = old.filter((q) => q.id !== id);
    const isCurrent = () => activeRef.current?.id === cur.id;
    let file = "";
    try {
      file = await ensureTargetFile(cur);
    } catch (e) {
      notify(tr("发送失败：{error}", { error: e instanceof Error ? e.message : String(e) }), "error");
      return;
    }
    if (!file) {
      notify(tr("发送失败"), "error");
      return;
    }
    queueBusyRef.current = true;
    const requeued: QueueItem[] = [];
    let cleared = false;
    let sent = false;
    let failure: unknown = null;
    try {
      await rpcClearQueue(cur.cwd, file);
      cleared = true;
      if (bashRunRef.current) {
        await rpcCommand(cur.cwd, file, { id: `abash-${Date.now()}`, type: "abort_bash" }).catch(() => null);
      }
      await rpcAbort(cur.cwd, file);
      if (isCurrent()) {
        setStreaming(false);
        setPendingSend(false);
        applyQueue([]);
        streamTurnStore.reset(cur.file, { running: true, startedAt: Date.now() });
      }
      const res = await rpcPrompt(cur.cwd, file, target.text);
      if (res.success === false) throw new Error(String(res.error ?? tr("发送失败")));
      sent = true;
      if (isCurrent()) {
        setStreaming(true);
        // 排队期间这条消息已被 queue_update 接管、从乐观列表移除；
        // 立即发送后补一条乐观副本，让它在落盘前就出现在消息流里，而不是凭空消失
        const sameText = persistedUserTextsRef.current.filter((x) => x === target.text).length;
        const optimisticNow: OutgoingMessage = {
          id: `out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          sessionId: cur.id,
          text: target.text,
          base: sameText,
          ord: 0,
          status: "sent",
          createdAt: Date.now(),
        };
        outgoingRef.current = [...outgoingRef.current, optimisticNow];
        setOutgoing(outgoingRef.current);
        scheduleReload(0);
      }
      for (const item of rest) {
        const rec = await rpcQueueMessage(cur.cwd, file, item.text, item.kind);
        if (rec.success === false) throw new Error(String(rec.error ?? tr("重新排队失败")));
        requeued.push(item);
      }
    } catch (e) {
      failure = e;
      // 中断失败且消息未发出时，撤掉提前置位的运行态，避免界面一直卡在「运行中」
      if (!sent && isCurrent()) streamTurnStore.reset(cur.file);
    } finally {
      queueBusyRef.current = false;
      queueMuteUntilRef.current = Date.now() + 120;
    }
    if (!cleared) {
      if (isCurrent()) applyQueue(old);
      notify(tr("发送失败：{error}", { error: failure instanceof Error ? failure.message : String(failure) }), "error");
      return;
    }
    const keptIds = new Set(requeued.map((item) => item.id));
    const droppedItems = old.filter((item) => !keptIds.has(item.id) && !(sent && item.id === target.id));
    if (isCurrent()) applyQueue(requeued);
    if (droppedItems.length > 0) dropOutgoingForTexts(cur.id, droppedItems.map((item) => item.text));
    if (failure || !sent) {
      const restoreTexts = droppedItems.map((item) => item.text);
      if (restoreTexts.length > 0) {
        setInput((prev) => (prev.trim() ? `${prev}\n${restoreTexts.join("\n")}` : restoreTexts.join("\n")), cur.id);
        if (isCurrent()) {
          setFocusTick((v) => v + 1);
          notify(tr("发送失败，{n} 条消息已放回输入框", { n: restoreTexts.length }), "error");
        }
      } else {
        notify(tr("发送失败：{error}", { error: failure instanceof Error ? failure.message : String(failure) }), "error");
      }
    }
  }

  async function abortRetry() {
    const cur = activeRef.current;
    if (!cur?.cwd) return;
    try {
      await rpcCommand(cur.cwd, cur.file, {
        id: `abortretry-${Date.now()}`,
        type: "abort_retry",
      });
      setRetryInfo(null);
    } catch (e) {
      setRpcError(String(e));
    }
  }

  function startRename() {
    const cur = activeRef.current;
    if (!cur || isDraftId(cur.id)) return;
    setRenameValue(cur.name ?? "");
    setRenaming(true);
  }

  async function confirmRename() {
    const cur = activeRef.current;
    const name = renameValue.trim();
    setRenaming(false);
    if (!cur?.cwd || !name) return;
    try {
      await rpcRename(cur.cwd, cur.file, name);
      setReloadTick((v) => v + 1);
    } catch (e) {
      setRpcError(String(e));
    }
  }

  async function exportHtml() {
    const cur = activeRef.current;
    if (!cur?.cwd || isDraftId(cur.id)) return;
    try {
      const blob = await rpcExportHtml(cur.cwd, cur.file, cur.name || cur.id);
      const filename = `${safeExportName(cur.name || cur.id)}.html`;
      downloadBlob(filename, blob);
      notify(tr("已下载：{name}", { name: filename }));
    } catch (e) {
      setRpcError(String(e));
    }
  }

  const lastPersisted = persisted[persisted.length - 1];

  // 实时工具卡去重：持久化快照里已经出现过的工具卡交给持久化渲染
  const persistedToolIds = useMemo(() => {
    const ids = new Set<string>();
    for (const m of persisted) {
      if (m.kind !== "assistant") continue;
      for (const p of m.parts) if (p.kind === "tool" && p.id) ids.add(p.id);
    }
    return ids;
  }, [persisted]);

  const liveBashMsg: Message | null = useMemo(
    () =>
      !viewingHistory && bashRun
        ? {
            kind: "assistant",
            parts: [
              {
                kind: "tool",
                name: "bash",
                arg: bashRun.command,
                status: "run",
                statusText: tr("运行中"),
                open: true,
                body: bashRun.output || tr("运行中…"),
              },
            ],
          }
        : null,
    [viewingHistory, bashRun, tr],
  );
  const draftBashMsgs: Message[] = useMemo(
    () =>
      (!viewingHistory && current ? (draftBash[current.id] ?? []) : []).map((b) => ({
        kind: "assistant" as const,
        key: `db:${b.id}`,
        parts: [
          {
            kind: "tool" as const,
            name: "bash",
            arg: b.command,
            status: b.exitCode === 0 ? ("ok" as const) : ("err" as const),
            statusText: b.exitCode === 0 ? tr("✓ 完成") : `exit ${b.exitCode}`,
            open: false,
            body: b.output.trim() || tr("(无输出)"),
          },
        ],
      })),
    [viewingHistory, current, draftBash, tr],
  );
  // 乐观用户消息交给 LiveStreamTail 结合流式快照的 startedAt 排布；
  // 已被远端队列接管的条目只在排队卡片里显示，不重复出现在消息流
  const visibleOutgoing = useMemo(() => {
    if (viewingHistory) return [];
    const sessionOutgoing = outgoing.filter((o) => o.sessionId === current?.id && !resolvedOutgoingIds.has(o.id));
    if (sessionOutgoing.length === 0 || queue.length === 0) return sessionOutgoing;
    const queuedIds = queuedOutgoingIds(sessionOutgoing, queue);
    return queuedIds.size > 0 ? sessionOutgoing.filter((o) => !queuedIds.has(o.id)) : sessionOutgoing;
  }, [viewingHistory, outgoing, current?.id, resolvedOutgoingIds, queue]);
  const messages = useMemo(
    () => [...persisted, ...draftBashMsgs, ...(liveBashMsg ? [liveBashMsg] : [])],
    [persisted, draftBashMsgs, liveBashMsg],
  );
  // 仅在目标条目已存在于当前显示的分支时传给 ChatThread，避免分支切换前无效滚动
  const displayedEntries = viewedBranch ? viewedBranch.entries : (detail?.entries ?? []);
  const activeJumpTarget = jumpTarget?.entryId && current && jumpTarget.file === current.file && displayedEntries.some((e) => e.id === jumpTarget.entryId) ? { entryId: jumpTarget.entryId, tick: jumpTarget.tick } : null;
  // 每轮修改的文件在 ChatThread 内按轮次计算，此处不再全局汇总
  const knownCwds = Array.from(new Set(sessions.map((s) => s.cwd).filter((c): c is string => Boolean(c))));
  const sidebarSessions = [...drafts, ...optimisticSessions.filter((s) => !sessions.some((x) => x.id === s.id)), ...sessions]
    .filter((s) => !deletedIds.has(s.id))
    .map((s) => (s.id in archivedOverrides ? { ...s, archived: archivedOverrides[s.id] } : s));
  const onDraft = Boolean(current && isDraftId(current.id));
  const draftPending = Boolean(current && current.file.startsWith("local-draft:"));
  const activeSavedSession = current && current.cwd && current.file.endsWith(".jsonl") && !draftPending ? { cwd: current.cwd, file: current.file, name: current.name } : null;
  // 会话运行状态：统一显示在消息流末尾，不再占用右上角
  let runStatus: RunStatusKind | null = null;
  if (compacting) runStatus = "compacting";
  else if (bashRun) runStatus = "bash";
  else if (streaming || pendingSend) runStatus = "running";

  return (
    <div className="app">
      <div
        className={`sidebar-slot ${sbOpen ? "open" : "closed"}`}
        style={{ "--sb-width": `${sbWidth}px` } as CSSProperties}
        aria-hidden={!sbOpen}
        inert={!sbOpen}
      >
        <div className="sidebar-slot-inner">
          <Sidebar
            sessions={sidebarSessions}
            sessionIdAliases={sessionIdAliases}
            bumpSession={chatBump}
            activeId={current?.id ?? null}
            doneFiles={doneFiles}
            onSelect={(s) => {
              selectSession(s);
              if (isMobile) setSbOpen(false);
            }}
            onNew={() => {
              newSession();
              if (isMobile) setSbOpen(false);
            }}
            onNewIn={(cwd) => {
              newSession(cwd);
              if (isMobile) setSbOpen(false);
            }}
            onToggleArchive={toggleArchiveSession}
            onArchiveSessions={archiveSessions}
            onDeleteSessions={(list) => void deleteSessionItems(list)}
            onRenameSession={renameSessionItem}
            onRegenerateTitle={(s) => void regenerateSessionTitle(s)}
            onExportSession={(s) => void exportSessionItem(s)}
            onExportMarkdown={(s) => void exportMarkdownSession(s)}
            onExportJson={(s) => void exportJsonSession(s)}
            onCloneSession={(s) => void cloneCurrentSession(s)}
            onCollapse={() => setSbOpen(false)}
            sessionsLoading={!sessionsLoaded}
            onOpenSettings={(tab) => {
              openSettings(tab);
              if (isMobile) setSbOpen(false);
            }}
            onJumpToMatch={(file, entryId) => {
              const s = sessionsRef.current.find((x) => x.file === file);
              if (!s) {
                notify(tr("未找到该会话，可能已被删除"), "warning");
                return;
              }
              selectSession(s);
              setJumpTarget(entryId ? { file, entryId, tick: Date.now() } : null);
              if (isMobile) setSbOpen(false);
            }}
          />
          <div
            className="sb-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label={tr("调整侧边栏宽度")}
            onPointerDown={startSidebarResize}
            onDoubleClick={() => setSbWidth(SB_DEFAULT_WIDTH)}
            title={tr("拖拽调整宽度，双击复位")}
          />
        </div>
      </div>

      {isMobile && sbOpen && <div className="sb-backdrop" aria-hidden="true" onClick={() => setSbOpen(false)} />}

      <main className="main">
        <header className={`head ${sbOpen ? "" : "sb-closed"}`}>
          {!sbOpen && (
            <button
              type="button"
              className="icon-btn head-expand-btn"
              onClick={() => {
                if (isMobile) setPanelOpen(false);
                setSbOpen(true);
              }}
              aria-label={tr("展开侧边栏")}
              aria-expanded={false}
              title={tr("展开侧边栏 (⌘B)")}
            >
              <PanelLeftIcon />
            </button>
          )}
          <div className="main-tabs" role="tablist" aria-label={tr("会话标签")}>
            <div className={`main-tab main-tab-main ${activeSideTabId ? "" : "active"} ${viewingHistory ? "branch-history" : ""}`}>
              <button
                type="button"
                role="tab"
                aria-selected={!activeSideTabId}
                className="main-tab-select"
                title={onDraft ? (current?.name ? tr(current.name) : "piweb") : tr("双击重命名")}
                onDoubleClick={onDraft ? undefined : startRename}
                onClick={() => {
                  setActiveSideTabId(null);
                  setFocusTick((v) => v + 1);
                }}
              >
                {(streaming || pendingSend || Boolean(bashRun)) && <SideLoading />}
                {renaming ? (
                  <input
                    className="rename-input"
                    value={renameValue}
                    ref={(el) => el?.focus()}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void confirmRename();
                      else if (e.key === "Escape") setRenaming(false);
                    }}
                    onBlur={() => void confirmRename()}
                  />
                ) : (
                  <span className="main-tab-title">{current?.name ? tr(current.name) : "piweb"}</span>
                )}
              </button>
              {!renaming && detailBranches.length > 1 && (
                <SessionBranchMenu
                  branches={detailBranches}
                  viewedBranch={viewedBranch ?? detailBranches.find((b) => b.active) ?? null}
                  viewingHistory={viewingHistory}
                  sessionKey={current?.id ?? ""}
                  canRename={!onDraft}
                  onSelectBranch={(leafId) => {
                    setViewBranchLeaf(leafId);
                    setActiveSideTabId(null);
                  }}
                  onRename={() => {
                    setActiveSideTabId(null);
                    startRename();
                  }}
                />
              )}
            </div>
            {sideTabs.map((tab) => {
              const selected = activeSideTabId === tab.id;
              return (
                <div key={tab.id} className={`main-tab main-tab-side ${selected ? "active" : ""}`}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className="main-tab-select"
                    title={`${tab.title} · ${tr("基于当前会话的临时分支")}`}
                    onClick={() => activateSideTab(tab.id)}
                  >
                    {tab.running && <SideLoading />}
                    <span className="main-tab-title">{tab.title}</span>
                  </button>
                  <button
                    type="button"
                    className="main-tab-close"
                    aria-label={tr("关闭侧边聊天")}
                    title={tr("关闭侧边聊天")}
                    onClick={() => closeSideTab(tab.id)}
                  >
                    <CloseIcon size={12} />
                  </button>
                </div>
              );
            })}
          </div>
          {!renaming && !onDraft && current?.cwd && current.file.endsWith(".jsonl") && (
            <button
              type="button"
              className={`head-regen-btn ${titleRegeneratingId === current.id ? "busy" : ""}`}
              aria-label={tr("重新生成标题")}
              title={tr("重新生成标题")}
              disabled={titleRegeneratingId === current.id}
              onClick={() => void regenerateSessionTitle(current)}
            >
              <WandSparklesIcon size={14} />
            </button>
          )}
          <button
            type="button"
            className="main-tab-new"
            aria-label={tr("新建侧边聊天")}
            title={`${tr("新建侧边聊天")} · ${tr("基于当前会话的临时分支")}`}
            disabled={!current?.cwd}
            onClick={openSideTab}
          >
            <GitBranchIcon size={14} />
          </button>
        </header>

        <div className="toasts" role="status" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className={`notice ${t.type}`}>
              {t.type === "error" || t.type === "warning" ? <AlertIcon size={14} /> : <InfoIcon size={14} />}
              <span>{t.message}</span>
              {t.actionLabel && (
                <button
                  type="button"
                  className="notice-action"
                  onClick={() => {
                    const fn = t.onAction;
                    dismissToast(t.id);
                    fn?.();
                  }}
                >
                  {t.actionLabel}
                </button>
              )}
            </div>
          ))}
        </div>

        <div className={`main-chat-layer ${activeSideTabId ? "" : "active"}`} aria-hidden={Boolean(activeSideTabId)} inert={Boolean(activeSideTabId)}>
        {piStatus && !piStatus.available && (
          <PiMissingBanner status={piStatus} checking={piChecking} onRecheck={() => void recheckPi()} />
        )}
        {(error || rpcError) && <div className="placeholder">{error ?? tr("RPC 错误：{error}", { error: String(rpcError) })}</div>}
        {!error && !rpcError && !current && sessions.length === 0 && !sessionsLoaded && (
          <div className="placeholder">{tr("加载中…")}</div>
        )}
        {!error && !rpcError && !current && sessions.length === 0 && sessionsLoaded && (
          <EmptySessions
            piStatus={piStatus}
            sessionsRoot={serverInfo.sessionsRoot}
            homeDir={serverInfo.homeDir}
            onNewSession={() => void handleEmptyNewSession()}
          />
        )}
        {!error && !rpcError && !current && sessions.length > 0 && (
          <div className="placeholder">{tr("从左侧选择一个会话")}</div>
        )}
        {current && messages.length === 0 && !streaming && !bashRun && !compacting && (
          <div className={`placeholder ${onDraft ? "placeholder-draft" : ""}`}>
            <span>{emptyStateText(detailLoading, onDraft, current.file.endsWith(".jsonl"), tr)}</span>
            {onDraft && <VersionStatus />}
          </div>
        )}
        {current && (messages.length > 0 || visibleOutgoing.length > 0 || streaming || bashRun || compacting) && (
          <ErrorBoundary compact resetKey={current.id}>
            <ChatThread
            messages={messages}
            liveStreamKey={current.file}
            pendingOutgoing={visibleOutgoing}
            lastPersisted={lastPersisted}
            persistedToolIds={persistedToolIds}
            onFork={!onDraft ? (id) => startEditResend(id) : undefined}
            onBranchAt={!onDraft ? (id) => void branchAtEntry(id) : undefined}
            sessionFile={current?.file ?? null}
            onLabelsChanged={() => setReloadTick((v) => v + 1)}
            pinSignal={pinSignal}
            streaming={streaming}
            runStatus={viewingHistory ? null : runStatus}
            sessionId={current?.id ?? null}
            viewLeaf={viewingHistory ? (viewedBranch?.leafId ?? null) : null}
            viewingHistory={viewingHistory}
            labels={detail?.labels}
            cwd={current?.cwd ?? null}
            onQuote={quoteToInput}
            jumpTarget={activeJumpTarget}
            autoCollapse={autoCollapse}
            onOpenFile={(path, line, endLine) => {
              if (current) openEditedFile(current, path, line, endLine);
            }}
          />
          </ErrorBoundary>
        )}

        {renderUiRequest()}
        {retryInfo && (
          <div className="ui-request retry-bar">
            <span className="ui-request-text">
              <RefreshIcon size={14} />
              {tr("自动重试中")}
              {retryInfo.attempt
                ? tr("（第 {a}/{m} 次）", {
                    a: retryInfo.attempt,
                    m: retryInfo.maxAttempts ?? "?",
                  })
                : ""}
              {retryInfo.errorMessage ? `：${retryInfo.errorMessage}` : ""}
            </span>
            <button type="button" className="btn" onClick={() => void abortRetry()}>
              {tr("停止重试")}
            </button>
          </div>
        )}
        <Composer
          value={input}
          history={messages.flatMap((m) => (m.kind === "user" && m.text.trim() ? [replaceSessionRefsWithTokens(m.text)] : []))}
          sessionCandidates={sessions}
          excludeSessionId={activeId && !isDraftId(activeId) ? activeId : null}
          historyKey={current?.id ?? ""}
          onChange={(v) => {
            // 清空输入不退出编辑重发模式：用户编辑旧消息时常会先全选删除再改写，
            // 若此时退出会退化成普通追加，导致旧消息仍留在当前分支。退出只走「取消编辑」或发送完成。
            setInput(v);
          }}
          onSend={send}
          onAbort={abort}
          onClearQueue={clearQueue}
          onSendQueueNow={queueSendNow}
          onEditQueue={queueEditItem}
          onRemoveQueue={queueRemoveItem}
          onMoveQueue={queueMoveItem}
          disabled={!current || viewingHistory}
          disabledPlaceholder={viewingHistory ? tr("正在查看历史分支（只读），回到当前分支后可继续输入") : undefined}
          running={streaming || pendingSend || Boolean(bashRun)}
          queue={queue}
          queueMode={queueMode}
          onToggleQueueMode={() =>
            setQueueMode((m) => {
              const next: QueueMode = m === "steer" ? "followUp" : "steer";
              saveQueueMode(next);
              return next;
            })
          }
          images={images}
          onAddImageFiles={addImageFiles}
          onRemoveImage={(id) => setImagesFor(activeIdRef.current ?? "", (prev) => prev.filter((i) => i.id !== id))}
          files={files}
          onAddFiles={addFiles}
          onRemoveFile={(id) => setFilesFor(activeIdRef.current ?? "", (prev) => prev.filter((f) => f.id !== id))}
          quotes={quotes}
          onRemoveQuote={(id) => setQuotesFor(activeIdRef.current ?? "", (prev) => prev.filter((q) => q.id !== id))}
          focusSignal={focusTick}
          isNew={messages.length === 0}
          compact={isMobile}
          cwd={current?.cwd ?? null}
          commandsSource={current?.cwd && !draftPending ? { cwd: current.cwd, sessionFile: current.file } : null}
          above={
            <>
              {Object.entries(extWidgets).map(([key, w]) => (
                <div key={key} className="ext-widget" role="status">
                  {w.lines.map((line, i) => (
                    <div key={i}>{line}</div>
                  ))}
                </div>
              ))}
              {current && pendingEdit?.sessionId === current.id && (
                <div className="edit-resend-bar" role="status">
                  <span>{tr("编辑重发：发送后将从这条消息分叉并在新分支继续")}</span>
                  <button type="button" className="btn" onClick={cancelEditResend}>
                    {tr("取消编辑")}
                  </button>
                </div>
              )}
              {current && onDraft && current.cwd ? (
                <div className="draft-picker-bar">
                  {!current.file.endsWith(".jsonl") && <DirPicker cwd={current.cwd} options={knownCwds} savedDirs={savedDirs} onSelect={changeDraftCwd} onSaveDir={saveDir} onRemoveSavedDir={removeSavedDir} />}
                  <BranchPicker
                    cwd={current.cwd}
                    branch={current.branch ?? ""}
                    onSelect={(b) => {
                      if (!current) return;
                      const id = current.id;
                      setDrafts((prev) => prev.map((d) => (d.id === id ? { ...d, branch: b } : d)));
                    }}
                  />
                </div>
              ) : null}
            </>
          }
          status={
            current ? (
              <ExtStatusBar
                scopeKey={current.id}
                items={(() => {
                  const activeHostKey = hostKeyByDraftIdRef.current.get(current.id) ?? current.file;
                  // 先取翻盘会话文件，再用 draft host key 覆盖（同一 host 的最新状态优先）
                  const buckets = activeHostKey === current.file ? [current.file] : [current.file, activeHostKey];
                  const merged: Record<string, string> = {};
                  for (const b of buckets) Object.assign(merged, extStatusMap[b] ?? {});
                  return Object.entries(merged);
                })()}
                onRunCommand={(cmd) => void runExtensionCommand(cmd)}
              />
            ) : null
          }
          meta={
            current?.cwd && !draftPending ? (
              <ContextMeter
                key={current.file}
                cwd={current.cwd}
                sessionFile={current.file}
                modelLabel={stateModel || current.model || ""}
                initialTokens={current.contextTokens ?? null}
                initialWindow={current.contextWindow ?? null}
                initialUsage={current.usageTotals ?? null}
                refreshKey={reloadTick}
                running={streaming}
                compacting={compacting}
                onCompact={(instructions) => compactSession(instructions)}
              />
            ) : null
          }
          controls={
            current?.cwd && !draftPending ? (
              <>
                <ModelMenu
                  key={current.file}
                  cwd={current.cwd}
                  sessionFile={current.file}
                  label={stateModel || current.model || ""}
                  onPicked={(m, provider) => {
                    if (!current?.cwd) return;
                    const sessionId = current.id;
                    const cwd = current.cwd;
                    const file = current.file;
                    setStateModel(provider ? `${provider}/${m}` : m);
                    // 切模型后 pi 可能把思考强度 clamp 到新模型支持的档位（并发 thinking_level_changed），
                    // 这里再主动取一次状态作为兜底，确保「思考 XX」立刻跟随变化
                    void rpcState(cwd, file)
                      .then((st) => {
                        if (activeRef.current?.id !== sessionId) return;
                        if (st.thinkingLevel) setThinkingLevel(String(st.thinkingLevel));
                      })
                      .catch(() => {});
                  }}
                />
                <ThinkingMenu key={`think-${current.file}`} cwd={current.cwd} sessionFile={current.file} level={thinkingLevel || current.thinkingLevel || ""} onPicked={(lv) => setThinkingLevel(lv)} />
              </>
            ) : current?.cwd && draftPending ? (
              <>
                <button type="button" className="hint-btn with-icon" disabled>
                  <ModelIcon />
                  <span className="hint-btn-text">{tr("模型")}</span>
                </button>
                <button type="button" className="hint-btn with-icon" disabled>
                  <BulbIcon />
                  <span className="hint-btn-label">{tr("思考")}</span>
                  <span className="hint-btn-value">—</span>
                </button>
              </>
            ) : null
          }
        />

        </div>

        <SideTabSessions
          cwd={current?.cwd ?? null}
          sessionFile={current && !isDraftId(current.id) && current.file.endsWith(".jsonl") ? current.file : null}
          tabs={sideTabs}
          activeId={activeSideTabId}
          focusSignal={sideTabFocus}
          onTitle={setSideTabTitle}
          onBusy={setSideTabBusy}
        />

        {/* 右上角：文件面板开关（归属主内容区，随右侧面板开合保持与导航线同列） */}
        <div className="window-actions">
          <button
            type="button"
            className={`icon-btn ${panelOpen ? "on" : ""}`}
            aria-label={tr("文件面板")}
            title={panelOpen ? tr("关闭文件面板") : tr("打开文件面板")}
            aria-expanded={panelOpen}
            onClick={() =>
              setPanelOpen((v) => {
                const next = !v;
                if (next && isMobile) setSbOpen(false);
                return next;
              })
            }
          >
            <PanelRightIcon />
          </button>
        </div>
      </main>

      <ContextPanel
        open={panelOpen}
        cwd={current?.cwd ?? null}
        openRequest={fileOpenRequest}
        onClose={() => setPanelOpen(false)}
      />

      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsDialog
            cwd={current?.cwd ?? null}
            activeSession={activeSavedSession}
            knownCwds={knownCwds}
            defaultCwd={defaultCwd}
            sessionRunning={streaming || pendingSend || Boolean(bashRun)}
            sidebarOffset={isMobile ? 0 : sbOpen ? sbWidth : 0}
            codeWrap={codeWrap}
            autoCollapse={autoCollapse}
            theme={theme}
            fontSize={fontSize}
            chatWidth={chatWidth}
            initialTab={settingsTab ?? undefined}
            page={isMobile}
            onTabChange={handleSettingsTabChange}
            onApplyStation={applyStationPrefs}
            onClose={closeSettings}
          />
        </Suspense>
      )}

      {onboardingOpen && !settingsOpen && (
        <Suspense fallback={null}>
          <Onboarding
            onFinish={(shouldOpenSettings) => {
              setOnboardingOpen(false);
              if (shouldOpenSettings) openSettings("models");
            }}
          />
        </Suspense>
      )}

      <ConfirmHost />

      <CommandPalette
        open={paletteOpen}
        actions={[
          { id: "new-session", label: tr("新建会话"), hint: tr("在默认目录创建新会话"), run: () => newSession() },
          { id: "new-side-tab", label: tr("新建侧边聊天"), hint: tr("基于当前会话的临时分支"), run: openSideTab },
          { id: "settings", label: tr("打开设置"), hint: "⌘,", run: () => openSettings() },
          {
            id: "toggle-sidebar",
            label: sbOpen ? tr("收起侧边栏") : tr("展开侧边栏"),
            hint: "⌘B",
            run: () => setSbOpen((v) => !v),
          },
          {
            id: "toggle-panel",
            label: panelOpen ? tr("关闭文件面板") : tr("打开文件面板"),
            run: () => setPanelOpen((v) => !v),
          },
          {
            id: "toggle-code-wrap",
            label: codeWrap ? tr("关闭代码块自动换行") : tr("开启代码块自动换行"),
            run: () => setCodeWrap((v) => !v),
          },
        ] satisfies PaletteAction[]}
        sessions={sidebarSessions}
        activeId={activeId}
        onSelectSession={(s) => {
          selectSession(s);
          if (isMobile) setSbOpen(false);
        }}
        onClose={() => setPaletteOpen(false)}
      />
    </div>
  );
}
