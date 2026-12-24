import { useEffect, useMemo, useRef, useState } from "react";
import {
  gitCheckout,
  setSessionArchived,
  rpcAbort,
  rpcClose,
  rpcCommand,
  rpcExport,
  rpcLive,
  rpcNewSession,
  rpcRename,
  rpcState,
  rpcUiResponse,
  useRpcEvents,
  useSessionDetail,
  useSessions,
  type RpcRecord,
} from "./api";
import { ChatThread } from "./components/ChatThread";
import { Composer, type AttachedImage, type QueueItem } from "./components/Composer";
import { ContextMeter } from "./components/ContextMeter";
import { PanelLeftIcon, PanelRightIcon } from "./components/Icons";
import { ContextPanel } from "./components/ContextPanel";
import { ModelMenu } from "./components/ModelMenu";
import { BranchPicker, DirPicker } from "./components/DirBranchPicker";
import { Sidebar } from "./components/Sidebar";
import { ThinkingMenu } from "./components/ThinkingMenu";
import { entriesToMessages } from "./messages";
import type { Message, SessionSummary } from "./types";

interface LiveTurn {
  sessionFile: string;
  text: string;
  thinking: string;
  running: boolean;
}

const EMPTY_TURN: LiveTurn = { sessionFile: "", text: "", thinking: "", running: false };
const DRAFT_PREFIX = "draft:";

function isDraftId(id: string | null): boolean {
  return Boolean(id && id.startsWith(DRAFT_PREFIX));
}

export function App() {
  const { sessions, error } = useSessions();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [sbOpen, setSbOpen] = useState(true);
  const [archivedOverrides, setArchivedOverrides] = useState<Record<string, boolean>>({});
  const [sbWidth, setSbWidth] = useState<number>(() => {
    try {
      const n = Number(localStorage.getItem("pi-station:sb-width"));
      return n >= 180 && n <= 560 ? n : 224;
    } catch {
      return 224;
    }
  });
  const [live, setLive] = useState<LiveTurn>(EMPTY_TURN);
  const [streaming, setStreaming] = useState(false);
  const [pendingSend, setPendingSend] = useState(false);
  const [images, setImages] = useState<AttachedImage[]>([]);
  const imagesRef = useRef<AttachedImage[]>([]);
  imagesRef.current = images;
  const [bashRun, setBashRun] = useState<{ id: string; command: string; output: string } | null>(null);
  // 草稿会话的 bash 记录：pi 在首条 prompt 前不会把 JSONL 落盘，本地先展示，切到真实会话后由文件接管
  const [draftBash, setDraftBash] = useState<Record<string, { id: string; command: string; output: string; exitCode: number }[]>>({});
  const bashRunRef = useRef<{ id: string; command: string; output: string } | null>(null);
  bashRunRef.current = bashRun;
  const [compacting, setCompacting] = useState(false);
  const [focusTick, setFocusTick] = useState(0);
  const [rpcError, setRpcError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [uiRequest, setUiRequest] = useState<RpcRecord | null>(null);
  const [uiInput, setUiInput] = useState("");
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [input, setInput] = useState("");
  const [stateModel, setStateModel] = useState<string>("");
  const [thinkingLevel, setThinkingLevel] = useState<string>("");
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<SessionSummary[]>([]);
  const [savedDirs, setSavedDirs] = useState<string[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem("pi-station:saved-dirs") ?? "[]");
      return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const pickedOnce = useRef(false);
  const activeRef = useRef<SessionSummary | null>(null);
  const draftsRef = useRef<SessionSummary[]>([]);
  const finalizingRef = useRef<Set<string>>(new Set());
  // 当前有 RPC host 在跑的草稿（收到过 agent_start 且未 settled）
  const runningFilesRef = useRef<Set<string>>(new Set());
  // 本地草稿 id → 后台真实 host key（new:<cwd>:<ts>）与建会话 Promise
  const hostKeyByDraftIdRef = useRef<Map<string, string>>(new Map());
  const draftHostPromisesRef = useRef<Map<string, Promise<string>>>(new Map());
  // 已经发送过消息的草稿（不再被当作可丢弃的空草稿清理）
  const promptedDraftIdsRef = useRef<Set<string>>(new Set());

  draftsRef.current = drafts;
  const activeDraft = isDraftId(activeId)
    ? (drafts.find((d) => d.id === activeId) ?? null)
    : null;
  const current = activeDraft ?? sessions.find((s) => s.id === activeId) ?? null;
  activeRef.current = current;
  const { detail, loading: detailLoading } = useSessionDetail(
    activeDraft ? null : (current?.id ?? null),
    reloadTick,
  );

  // 首次拿到会话列表后默认选中最近的一条，避免进来是空屏
  useEffect(() => {
    if (pickedOnce.current || activeId || sessions.length === 0) return;
    pickedOnce.current = true;
    setActiveId(sessions[0]!.id);
  }, [sessions, activeId]);

  const persisted = useMemo(
    () => (detail ? entriesToMessages(detail.entries) : []),
    [detail],
  );

  // 实时事件：累积当前会话的助手文本
  useRpcEvents((rec, event) => {
    if (event === "ui_request") {
      setUiRequest(rec);
      setUiInput("");
      return;
    }
    const cur = activeRef.current;
    const matchedDraft = draftsRef.current.find(
      (d) =>
        rec._key === d.file ||
        (hostKeyByDraftIdRef.current.get(d.id) && rec._key === hostKeyByDraftIdRef.current.get(d.id)) ||
        rec._sessionFile === d.file,
    );
    // 草稿会话无论是否激活，settled 后都要落盘切换
    if (matchedDraft) {
      const hostKey = hostKeyByDraftIdRef.current.get(matchedDraft.id) ?? matchedDraft.file;
      if (rec.type === "agent_start") runningFilesRef.current.add(hostKey);
      if (rec.type === "agent_settled") {
        runningFilesRef.current.delete(hostKey);
        const draftCwd = matchedDraft.cwd ?? "";
        setTimeout(() => void finalizeDraft(hostKey, draftCwd), 600);
      }
    }
    if (!cur) return;
    // 事件可能来自真实 sessionFile，也可能来自新建会话的 host key
    const curHostKey = hostKeyByDraftIdRef.current.get(cur.id);
    if (
      rec._key &&
      rec._key !== cur.file &&
      rec._sessionFile !== cur.file &&
      (!curHostKey || rec._key !== curHostKey)
    ) return;
    if (rec.type === "host_exit" || rec.type === "host_error") {
      setRpcError(String(rec.message ?? `退出 ${rec.code ?? ""}`));
      setStreaming(false);
      return;
    }
    if (rec.type === "session" || rec.type === "agent_start") {
      if (rec.type === "agent_start") setStreaming(true);
      return;
    }
    if (rec.type === "queue_update") {
      const steering = Array.isArray(rec.steering) ? (rec.steering as string[]) : [];
      const followUp = Array.isArray(rec.followUp) ? (rec.followUp as string[]) : [];
      setQueue([
        ...steering.map((text) => ({ text, kind: "steer" as const })),
        ...followUp.map((text) => ({ text, kind: "followUp" as const })),
      ]);
      return;
    }
    if (rec.type === "bash_execution_update") {
      const delta = typeof rec.delta === "string" ? rec.delta : "";
      setBashRun((prev) => (prev && prev.id === rec.id ? { ...prev, output: prev.output + delta } : prev));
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
          notify(`已压缩上下文：${Math.round(result.tokensBefore / 1000)}k → ${Math.round(result.estimatedTokensAfter / 1000)}k tokens`);
        } else {
          notify("上下文压缩已完成");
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
        setLive((prev) => ({ ...prev, sessionFile: cur.file, text: prev.text + ev.delta, running: true }));
      }
      return;
    }
    if (rec.type === "agent_settled") {
      setStreaming(false);
      setQueue([]);
      setTimeout(() => {
        setLive(EMPTY_TURN);
        setReloadTick((v) => v + 1);
      }, 600);
    }
  });

  // 草稿会话第一条消息落盘后，把草稿换成真实会话
  async function finalizeDraft(key: string, cwd: string) {
    const targetDraft = draftsRef.current.find(
      (d) => d.file === key || hostKeyByDraftIdRef.current.get(d.id) === key,
    );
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
          const real = list.find(
            (s) => s.file === st.sessionFile || (st.sessionId && s.id === st.sessionId),
          );
          if (real) {
            setDrafts((prev) => prev.filter((d) => d.id !== draftId));
            const wasActive = activeRef.current?.id === draftId;
            setActiveId((prev) => (prev === draftId ? real.id : prev));
            if (wasActive) {
              if (st.model?.id) {
                setStateModel(st.model.provider ? `${st.model.provider}/${st.model.id}` : st.model.id);
              }
              if (st.thinkingLevel) setThinkingLevel(String(st.thinkingLevel));
            }
            hostKeyByDraftIdRef.current.delete(draftId);
            draftHostPromisesRef.current.delete(draftId);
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
    setLive(EMPTY_TURN);
    setStreaming(false);
    setPendingSend(false);
    setImages([]);
    imagesRef.current = [];
    setBashRun(null);
    setCompacting(false);
    setQueue([]);
    setUiRequest(null);
    setUiInput("");
    setRpcError(null);
    setNotice(null);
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
      })
      .catch(() => {});
  }

  // ⌘B / Ctrl+B 收起或展开左侧栏
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSbOpen((v) => !v);
      }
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
      lastW = Math.min(560, Math.max(180, Math.round(startW + ev.clientX - startX)));
      setSbWidth(lastW);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      try { localStorage.setItem("pi-station:sb-width", String(lastW)); } catch {}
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

  async function exportSessionItem(s: SessionSummary) {
    if (!s.cwd || isDraftId(s.id)) return;
    setRpcError(null);
    try {
      if (activeRef.current?.id !== s.id) {
        await ensureHostOnFile(s.cwd, s.file, s.file);
      }
      const out = await rpcExport(s.cwd, s.file);
      notify(out ? `已导出：${out}` : "已导出");
    } catch (e) {
      setRpcError(String(e));
    }
  }

  function toggleArchiveSession(s: SessionSummary) {
    const nextArchived = !(archivedOverrides[s.id] ?? s.archived);
    setArchivedOverrides((prev) => ({ ...prev, [s.id]: nextArchived }));
    void setSessionArchived(s.id, nextArchived).catch(() => {});
    if (nextArchived && activeRef.current?.id === s.id) {
      // 归档当前打开的会话时，自动切到下一个未归档会话
      const rest = sessions.filter((x) => x.id !== s.id && !(archivedOverrides[x.id] ?? x.archived));
      const next = rest[0];
      if (next) selectSession(next);
      else { setActiveId(null); resetLiveState(); }
    }
  }

  function selectSession(s: SessionSummary) {
    pickedOnce.current = true;
    setActiveId(s.id);
    resetLiveState();
    restoreLive(s);
  }

  function newSession(cwd?: string | null) {
    const target = cwd || current?.cwd || sessions[0]?.cwd || null;
    if (!target) return;
    // 先清理从未发送过消息的旧草稿，避免空 host 堆积
    const stale = draftsRef.current.filter(
      (d) => !promptedDraftIdsRef.current.has(d.id) && !runningFilesRef.current.has(d.file),
    );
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

    // 立即在前端切出新会话界面，不等后台进程；后台进程起来后回填 host key 与模型
    const localId = `${DRAFT_PREFIX}local:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    const placeholderFile = `local-draft:${localId}`;
    const inheritedModel = stateModel || current?.model || null;
    const inheritedThinking = thinkingLevel || current?.thinkingLevel || "";
    const summary: SessionSummary = {
      id: localId,
      file: placeholderFile,
      cwd: target,
      name: "新会话",
      title: "新会话",
      model: inheritedModel,
      thinkingLevel: inheritedThinking,
      messageCount: 0,
      mtime: Date.now(),
    };
    pickedOnce.current = true;
    setDrafts((prev) => [summary, ...prev]);
    setActiveId(localId);
    resetLiveState();
    if (inheritedModel) setStateModel(inheritedModel);
    if (inheritedThinking) setThinkingLevel(inheritedThinking);

    const p = rpcNewSession(target)
      .then((res) => {
        if (res.cancelled) return "";
        hostKeyByDraftIdRef.current.set(localId, res.key);
        setDrafts((prev) => prev.map((d) => (d.id === localId ? { ...d, file: res.key } : d)));
        // 后台预取一次状态（pi ready 后返回），把准确的默认模型/思考强度填上
        void rpcState(res.cwd, res.key)
          .then((st) => {
            if (activeRef.current?.id !== localId) return;
            if (st.model?.id) {
              setStateModel(st.model.provider ? `${st.model.provider}/${st.model.id}` : st.model.id);
            }
            if (st.thinkingLevel) setThinkingLevel(String(st.thinkingLevel));
          })
          .catch(() => {});
        return res.key;
      })
      .catch((e: unknown) => {
        setRpcError(String(e));
        return "";
      });
    draftHostPromisesRef.current.set(localId, p);
  }

  function saveDir(dir: string) {
    setSavedDirs((prev) => {
      const next = prev.includes(dir) ? prev : [dir, ...prev];
      try { localStorage.setItem("pi-station:saved-dirs", JSON.stringify(next)); } catch {}
      return next;
    });
  }

  function removeSavedDir(dir: string) {
    setSavedDirs((prev) => {
      const next = prev.filter((d) => d !== dir);
      try { localStorage.setItem("pi-station:saved-dirs", JSON.stringify(next)); } catch {}
      return next;
    });
  }

  function changeDraftCwd(nextCwd: string) {
    const cur = activeRef.current;
    if (!cur || !isDraftId(cur.id) || !nextCwd || cur.cwd === nextCwd) return;
    const draftId = cur.id;
    const oldHostKey = hostKeyByDraftIdRef.current.get(draftId);

    setDrafts((prev) => prev.map((d) => (d.id === draftId ? { ...d, cwd: nextCwd, branch: "" } : d)));
    setStateModel("");
    setThinkingLevel("");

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
        setDrafts((prev) => prev.map((d) => (d.id === draftId ? { ...d, file: res.key, cwd: res.cwd } : d)));
        // 关掉旧目录的草稿 host（仅限非落盘的新 host）
        if (oldHostKey && !oldHostKey.endsWith(".jsonl") && oldHostKey !== res.key) {
          void rpcClose(oldHostKey).catch(() => {});
        }
        void rpcState(res.cwd, res.key)
          .then((st) => {
            if (activeRef.current?.id !== draftId) return;
            if (st.model?.id) {
              setStateModel(st.model.provider ? `${st.model.provider}/${st.model.id}` : st.model.id);
            }
            if (st.thinkingLevel) setThinkingLevel(String(st.thinkingLevel));
          })
          .catch(() => {});
        return res.key;
      })
      .catch((e: unknown) => {
        setRpcError(String(e));
        return "";
      });
    draftHostPromisesRef.current.set(draftId, p);
  }

  async function answerUi(answer: Record<string, unknown>) {
    if (!uiRequest) return;
    const key = String(uiRequest._key ?? current?.file ?? "");
    await rpcUiResponse(key, { id: uiRequest.id, ...answer });
    setUiRequest(null);
    setUiInput("");
  }

  function renderUiRequest() {
    if (!uiRequest) return null;
    const method = String(uiRequest.method ?? "");
    const title = String(uiRequest.title ?? "");
    const message = String(uiRequest.message ?? "");
    if (method === "confirm") {
      return (
        <div className="ui-request">
          <span className="ui-request-text">{title || "是否允许？"} {message}</span>
          <button className="btn" onClick={() => void answerUi({ cancelled: true })}>拒绝</button>
          <button className="btn primary" onClick={() => void answerUi({ confirmed: true })}>允许</button>
        </div>
      );
    }
    if (method === "select") {
      const options = Array.isArray(uiRequest.options) ? (uiRequest.options as string[]) : [];
      return (
        <div className="ui-request">
          <span className="ui-request-text">{title}</span>
          {options.map((opt) => (
            <button key={opt} className="btn" onClick={() => void answerUi({ value: opt })}>{opt}</button>
          ))}
        </div>
      );
    }
    if (method === "input" || method === "editor") {
      return (
        <div className="ui-request">
          <span className="ui-request-text">{title}</span>
          <input
            value={uiInput}
            onChange={(e) => setUiInput(e.target.value)}
            placeholder={String(uiRequest.placeholder ?? "")}
          />
          <button className="btn" onClick={() => void answerUi({ cancelled: true })}>取消</button>
          <button className="btn primary" onClick={() => void answerUi({ value: uiInput })}>确定</button>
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
      await rpcCommand(cwd, hostKey, { id: "sw-" + Date.now(), type: "switch_session", sessionPath: targetSessionFile });
    }
  }

  function notify(text: string) {
    setNotice(text);
    setTimeout(() => setNotice(null), 5000);
  }

  function addImageFiles(files: File[]) {
    const imgs = files.filter((f) => f.type.startsWith("image/")).slice(0, 5);
    for (const file of imgs) {
      if (file.size > 15 * 1024 * 1024) {
        setRpcError(`图片 ${file.name || "截图"} 超过 15MB，已跳过`);
        continue;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result ?? "");
        const base64 = dataUrl.includes(",") ? dataUrl.split(",")[1] ?? "" : dataUrl;
        setImages((prev) => {
          if (prev.length >= 5) return prev;
          return [
            ...prev,
            {
              id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              name: file.name || "截图",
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

  async function runBash(commandText: string) {
    const cur = activeRef.current;
    if (!cur?.cwd || !commandText) return;
    setRpcError(null);
    setInput("");
    const bashId = "bash-" + Date.now();
    const runningBash = { id: bashId, command: commandText, output: "" };
    bashRunRef.current = runningBash;
    setBashRun(runningBash);
    try {
      const targetFile = await ensureTargetFile(cur);
      if (!targetFile) throw new Error("会话 host 未就绪");
      promptedDraftIdsRef.current.add(cur.id);
      const rec = await rpcCommand(cur.cwd, targetFile, { id: bashId, type: "bash", command: commandText });
      const data = (rec.data ?? {}) as { output?: string; exitCode?: number };
      if (rec.success === false) setRpcError(String(rec.error ?? "bash 执行失败"));
      bashRunRef.current = null;
      setBashRun(null);
      if (isDraftId(cur.id)) {
        // 草稿尚未建文件：本地保留结果卡；若恰好已落盘则切到真实会话
        const exitCode = typeof data.exitCode === "number" ? data.exitCode : 0;
        const item = { id: bashId, command: commandText, output: data.output ?? "", exitCode };
        setDraftBash((prev) => ({ ...prev, [cur.id]: [...(prev[cur.id] ?? []), item] }));
        setDrafts((prev) => prev.map((d) => (d.id === cur.id && d.name === "新会话" ? { ...d, name: "$ " + commandText.slice(0, 30) } : d)));
        const stAfter = await rpcState(cur.cwd, targetFile).catch(() => null);
        if (stAfter?.sessionFile && draftsRef.current.some((d) => d.id === cur.id)) {
          const real = await findRealSession(stAfter.sessionFile);
          if (real && draftsRef.current.some((d) => d.id === cur.id)) {
            setDrafts((prev) => prev.filter((d) => d.id !== cur.id));
            setActiveId((prev) => (prev === cur.id ? real.id : prev));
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
        id: "compact-" + Date.now(),
        type: "compact",
        ...(customInstructions ? { customInstructions } : {}),
      });
      if (rec.success === false) throw new Error(String(rec.error ?? "压缩失败"));
      const d = (rec.data ?? {}) as { tokensBefore?: number; estimatedTokensAfter?: number };
      setCompacting(false);
      setReloadTick((v) => v + 1);
      if (d.tokensBefore && d.estimatedTokensAfter) {
        notify(`已压缩上下文：${Math.round(d.tokensBefore / 1000)}k → ${Math.round(d.estimatedTokensAfter / 1000)}k tokens`);
      }
    } catch (e) {
      setCompacting(false);
      setRpcError(String(e));
    }
  }

  async function findRealSession(targetFile: string): Promise<SessionSummary | null> {
    for (let i = 0; i < 15; i += 1) {
      const list = (await fetch("/api/sessions", { cache: "no-store" })
        .then((r) => r.json())
        .catch(() => [])) as SessionSummary[];
      const hit = list.find((s) => s.file === targetFile);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 250));
    }
    return null;
  }

  // 从某条用户消息分叉：fork 会切到新的 sessionFile（首条新消息前不落盘），用本地草稿承接并复用当前 host
  async function forkFromEntry(entryId: string) {
    const cur = activeRef.current;
    if (!cur?.cwd || isDraftId(cur.id)) return;
    setRpcError(null);
    try {
      await ensureHostOnFile(cur.cwd, cur.file, cur.file);
      const rec = await rpcCommand(cur.cwd, cur.file, {
        id: "fork-" + Date.now() + "-" + Math.random().toString(36).slice(2, 5),
        type: "fork",
        entryId,
      });
      if (rec.success === false) throw new Error(String(rec.error ?? "fork 失败"));
      const data = (rec.data ?? {}) as { text?: string; cancelled?: boolean };
      if (data.cancelled) { notify("分叉已取消"); return; }
      const st = await rpcState(cur.cwd, cur.file);
      const forkFile = st.sessionFile;
      if (forkFile) {
        const forkDraft: SessionSummary = {
          id: `${DRAFT_PREFIX}fork:${Date.now()}`,
          file: forkFile,
          cwd: cur.cwd,
          name: "分叉分支",
          title: "分叉分支",
          model: stateModel || cur.model,
          thinkingLevel: thinkingLevel || cur.thinkingLevel || null,
          messageCount: 0,
          mtime: Date.now(),
        };
        pickedOnce.current = true;
        setDrafts((prev) => [forkDraft, ...prev]);
        setActiveId(forkDraft.id);
        resetLiveState();
        setInput(data.text ?? "");
        setFocusTick((v) => v + 1);
        notify("已就绪：修改输入框内容后发送即在新分支继续，原会话保持不变");
      }
    } catch (e) {
      setRpcError(String(e));
    }
  }

  async function cloneCurrentSession(target?: SessionSummary) {
    const cur = target ?? activeRef.current;
    if (!cur?.cwd || isDraftId(cur.id)) return;
    setRpcError(null);
    try {
      await ensureHostOnFile(cur.cwd, cur.file, cur.file);
      const rec = await rpcCommand(cur.cwd, cur.file, { id: "clone-" + Date.now(), type: "clone" });
      if (rec.success === false) throw new Error(String(rec.error ?? "clone 失败"));
      if ((rec.data as { cancelled?: boolean } | undefined)?.cancelled) { notify("克隆已取消"); return; }
      const st = await rpcState(cur.cwd, cur.file);
      if (st.sessionFile) {
        const real = await findRealSession(st.sessionFile);
        if (real) {
          selectSession(real);
          notify("已克隆为新会话");
        }
      }
    } catch (e) {
      setRpcError(String(e));
    }
  }

  async function send(text: string) {
    const cur = activeRef.current;
    if (!cur?.cwd) return;
    const t = text.trim();

    // ! 前缀直接走 pi 的 bash（不进模型）
    if (t.startsWith("!") && t.length > 1) {
      void runBash(t.slice(1).trim());
      return;
    }

    // 内置斜杠命令：映射到对应 RPC，不走 prompt
    if (t === "/compact" || t.startsWith("/compact ")) {
      const instructions = t.slice("/compact".length).trim() || undefined;
      setInput("");
      void compactSession(instructions);
      return;
    }
    if (t === "/export") { setInput(""); void exportHtml(); return; }
    if (t === "/new") { setInput(""); newSession(); return; }
    if (t === "/clone") { setInput(""); void cloneCurrentSession(); return; }

    const curImages = imagesRef.current;
    if (!t && curImages.length === 0) return;

    setRpcError(null);
    setInput("");
    setImages([]);
    imagesRef.current = [];
    setPendingSend(true);

    try {
      const targetFile = await ensureTargetFile(cur);
      if (!targetFile || activeRef.current?.id !== cur.id) {
        setPendingSend(false);
        if (!targetFile) {
          setRpcError("新会话启动失败，请重试");
          setInput(text);
          setImages(curImages);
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
          setRpcError(`切换分支失败：${String(e instanceof Error ? e.message : e)}`);
          setPendingSend(false);
          setInput((prev) => (prev.trim() ? prev : t));
          setImages(curImages);
          return;
        }
      }

      promptedDraftIdsRef.current.add(cur.id);
      setLive({ sessionFile: targetFile, text: "", thinking: "", running: true });
      const st = await rpcState(cwdToUse, targetFile);
      if (st.model?.id) {
        setStateModel(st.model.provider ? `${st.model.provider}/${st.model.id}` : st.model.id);
      }
      if (st.thinkingLevel) setThinkingLevel(String(st.thinkingLevel));
      await ensureHostOnFile(cwdToUse, targetFile, cur.file.endsWith(".jsonl") ? cur.file : targetFile);

      const res = await rpcCommand(cwdToUse, targetFile, {
        id: "prompt-" + Date.now(),
        type: "prompt",
        message: t,
        ...(curImages.length > 0
          ? { images: curImages.map((i) => ({ type: "image", data: i.base64, mimeType: i.mimeType })) }
          : {}),
        ...(streaming ? { streamingBehavior: "steer" } : {}),
      });
      setPendingSend(false);
      if (res.success === false) {
        setRpcError(String(res.error ?? "提示被拒绝"));
        setInput((prev) => (prev.trim() ? prev : t));
        setImages(curImages);
      }
    } catch (e) {
      setRpcError(String(e));
      setLive(EMPTY_TURN);
      setStreaming(false);
      setPendingSend(false);
      setInput((prev) => (prev.trim() ? prev : t));
      setImages(curImages);
    }
  }

  async function abort() {
    const cur = activeRef.current;
    if (!cur?.cwd) return;
    try {
      if (bashRunRef.current) {
        await rpcCommand(cur.cwd, cur.file, { id: "abash-" + Date.now(), type: "abort_bash" });
      }
      await rpcAbort(cur.cwd, cur.file);
      setStreaming(false);
      setPendingSend(false);
      setQueue([]);
    } catch (e) {
      setRpcError(String(e));
    }
  }

  // 清空排队消息并把文本放回输入框（Esc 的交互语义）
  async function clearQueue() {
    const cur = activeRef.current;
    if (!cur?.cwd) return;
    try {
      const rec = await rpcCommand(cur.cwd, cur.file, { id: "clear-" + Date.now(), type: "clear_queue" });
      const data = (rec.data ?? {}) as { steering?: string[]; followUp?: string[] };
      const texts = [...(data.steering ?? []), ...(data.followUp ?? [])];
      setQueue([]);
      if (texts.length > 0) {
        setInput((prev) => (prev.trim() ? `${prev}\n${texts.join("\n")}` : texts.join("\n")));
      }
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
    if (!cur?.cwd) return;
    try {
      const out = await rpcExport(cur.cwd, cur.file);
      setNotice(out ? `已导出：${out}` : "已导出");
      setTimeout(() => setNotice(null), 6000);
    } catch (e) {
      setRpcError(String(e));
    }
  }

  const liveMessage: Message | null =
    live.text
      ? { kind: "assistant", parts: [{ kind: "text", text: live.text }] }
      : null;

  const liveBashMsg: Message | null = bashRun
    ? {
        kind: "assistant",
        parts: [
          {
            kind: "tool",
            name: "bash",
            arg: bashRun.command,
            status: "run",
            statusText: "运行中",
            open: true,
            body: bashRun.output || "运行中…",
          },
        ],
      }
    : null;
  const draftBashMsgs: Message[] = (current ? draftBash[current.id] ?? [] : []).map((b) => ({
    kind: "assistant",
    parts: [{
      kind: "tool",
      name: "bash",
      arg: b.command,
      status: b.exitCode === 0 ? "ok" : "err",
      statusText: b.exitCode === 0 ? "✓ 完成" : `exit ${b.exitCode}`,
      open: false,
      body: b.output.trim() || "(无输出)",
    }],
  }));
  const messages = [
    ...persisted,
    ...draftBashMsgs,
    ...(liveMessage ? [liveMessage] : []),
    ...(liveBashMsg ? [liveBashMsg] : []),
  ];
  const knownCwds = Array.from(new Set(sessions.map((s) => s.cwd).filter((c): c is string => Boolean(c))));
  const sidebarSessions = [...drafts, ...sessions].map((s) =>
    s.id in archivedOverrides ? { ...s, archived: archivedOverrides[s.id] } : s,
  );
  const onDraft = Boolean(current && isDraftId(current.id));
  const draftPending = Boolean(current && current.file.startsWith("local-draft:"));

  return (
    <div className="app">
      {sbOpen && (
        <div className="sidebar-slot" style={{ width: sbWidth }}>
          <Sidebar
            sessions={sidebarSessions}
            activeId={current?.id ?? null}
            onSelect={selectSession}
            onNew={() => newSession()}
            onNewIn={(cwd) => newSession(cwd)}
            onToggleArchive={toggleArchiveSession}
            onRenameSession={renameSessionItem}
            onExportSession={(s) => void exportSessionItem(s)}
            onCloneSession={(s) => void cloneCurrentSession(s)}
            onCollapse={() => setSbOpen(false)}
          />
          <div
            className="sb-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整侧边栏宽度"
            onPointerDown={startSidebarResize}
            onDoubleClick={() => {
              setSbWidth(224);
              try { localStorage.setItem("pi-station:sb-width", "224"); } catch {}
            }}
            title="拖拽调整宽度，双击复位"
          />
        </div>
      )}

      <main className="main">
        <header className={`head ${sbOpen ? "" : "sb-closed"}`}>
          {!sbOpen && (
            <button
              className="icon-btn head-expand-btn"
              onClick={() => setSbOpen(true)}
              aria-label="展开侧边栏"
              aria-expanded={false}
              title="展开侧边栏 (⌘B)"
            >
              <PanelLeftIcon />
            </button>
          )}
          <div className="head-inner">
            {renaming ? (
              <input
                className="rename-input"
                value={renameValue}
                autoFocus
                onChange={(e) => setRenameValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void confirmRename();
                  else if (e.key === "Escape") setRenaming(false);
                }}
                onBlur={() => void confirmRename()}
              />
            ) : (
              <span
                className="title"
                onDoubleClick={onDraft ? undefined : startRename}
                title={onDraft ? "新会话" : "双击重命名"}
              >
                {current?.name ?? "Pi Station"}
              </span>
            )}
            <span className="spacer" />
            {compacting ? (
              <span className="branch">正在压缩上下文…</span>
            ) : (streaming || pendingSend || bashRun) ? (
              <span className="branch">{bashRun ? "执行命令中…" : "运行中…"}</span>
            ) : null}

          </div>
        </header>

        {(error || rpcError) && <div className="placeholder">{error ?? `RPC 错误：${rpcError}`}</div>}
        {notice && <div className="notice">{notice}</div>}
        {!error && !rpcError && !current ? (
          <div className="placeholder">
            {sessions.length === 0 ? "没有找到会话，先在终端里运行 pi。" : "从左侧选择一个会话"}
          </div>
        ) : current && messages.length === 0 && !streaming && !bashRun ? (
          <div className="placeholder">
            {detailLoading
              ? "加载中…"
              : onDraft
                ? current.file.endsWith(".jsonl")
                  ? "分叉已就绪，确认或修改输入框中的内容后发送"
                  : "新会话已就绪，选择目录或分支后直接输入消息"
                : "这个会话还没有消息"}
          </div>
        ) : current ? (
          <ChatThread
            messages={messages}
            onFork={!onDraft && !streaming && !bashRun ? (id) => void forkFromEntry(id) : undefined}
          />
        ) : null}

        {renderUiRequest()}
        <Composer
          value={input}
          onChange={setInput}
          onSend={send}
          onAbort={abort}
          onClearQueue={clearQueue}
          disabled={!current}
          running={streaming || pendingSend || Boolean(bashRun)}
          queue={queue}
          images={images}
          onAddImageFiles={addImageFiles}
          onRemoveImage={(id) => setImages((prev) => prev.filter((i) => i.id !== id))}
          focusSignal={focusTick}
          commandsSource={current?.cwd && !draftPending ? { cwd: current.cwd, sessionFile: current.file } : null}
          above={
            current && onDraft && current.cwd ? (
              <div className="draft-picker-bar">
                {!current.file.endsWith(".jsonl") && (
                <DirPicker
                  cwd={current.cwd}
                  options={knownCwds}
                  savedDirs={savedDirs}
                  onSelect={changeDraftCwd}
                  onSaveDir={saveDir}
                  onRemoveSavedDir={removeSavedDir}
                />
                )}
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
                refreshKey={reloadTick}
                running={streaming}
                compacting={compacting}
                onCompact={() => compactSession()}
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
                  onPicked={(m, provider) => setStateModel(provider ? `${provider}/${m}` : m)}
                />
                <ThinkingMenu
                  key={`think-${current.file}`}
                  cwd={current.cwd}
                  sessionFile={current.file}
                  level={thinkingLevel || current.thinkingLevel || ""}
                  onPicked={(lv) => setThinkingLevel(lv)}
                />
              </>
            ) : null
          }
        />
      </main>

      <ContextPanel open={panelOpen} cwd={current?.cwd ?? null} />

      {/* 右上角 3 个功能：固定在窗口最右上角，不受中间内容宽度与右侧面板开关影响 */}
      <div className="window-actions">
        <button
          className={`icon-btn ${panelOpen ? "on" : ""}`}
          aria-label="文件面板"
          title={panelOpen ? "关闭文件面板" : "打开文件面板"}
          aria-expanded={panelOpen}
          onClick={() => setPanelOpen((v) => !v)}
        >
          <PanelRightIcon />
        </button>
      </div>
    </div>
  );
}
