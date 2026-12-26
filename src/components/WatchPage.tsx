import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchWatchInfo, redeemWatchToken } from "../api";
import { useT } from "../i18n";
import { entriesToMessages } from "../messages";
import { Markdown } from "../markdown";
import type { Message, RawEntry, ToolPart, WatchInfoPayload } from "../types";
import { AlertIcon, CheckIcon, CopyIcon } from "./Icons";

interface LiveState {
  running: boolean;
  live: { running: boolean; text: string; thinking: string; thinkingActive: boolean } | null;
}

function tokenFromPath(): string {
  const m = window.location.pathname.match(/^\/watch\/([A-Za-z0-9_-]+)\/?$/);
  return m ? m[1] : "";
}

function formatRemain(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${sec % 60}s`;
}

function ToolCard({ part, tr }: { part: ToolPart; tr: (s: string) => string }) {
  const badge = part.status === "run" ? tr("执行中") : part.status === "err" ? tr("失败") : tr("完成");
  return (
    <div className="wp-tool">
      <details>
        <summary className="wp-tool-head">
          <span className="wp-tool-name">{part.name}</span>
          <span className="wp-tool-arg">{part.arg}</span>
          <span className={`wp-tool-badge ${part.status}`}>{badge}</span>
        </summary>
        <div className="wp-tool-body">
          {part.edit && part.edit.edits.length > 0 && (
            <pre className="wp-code">
              {part.edit.edits.map((e, i) => (
                <div key={i}>
                  {e.oldText.split("\n").filter(Boolean).map((line, j) => <div key={`o-${j}`} className="diff-del">- {line}</div>)}
                  {e.newText.split("\n").filter(Boolean).map((line, j) => <div key={`n-${j}`} className="diff-add">+ {line}</div>)}
                </div>
              ))}
            </pre>
          )}
          {part.body && <pre className="wp-code">{part.body}</pre>}
          {!part.body && !part.edit && part.write && <pre className="wp-code">{part.write.content}</pre>}
        </div>
      </details>
    </div>
  );
}

type AssistantPart = Extract<Message, { kind: "assistant" }>["parts"][number];

function renderPart(part: AssistantPart, tr: (s: string) => string, idx: number) {
  if (part.kind === "text") {
    return <Markdown key={idx} text={part.text} />;
  }
  if (part.kind === "thinking") {
    return (
      <details key={idx} className="wp-thinking" open={part.streaming}>
        <summary>{tr("思考过程")}</summary>
        <div className="wp-thinking-body">{part.text}</div>
      </details>
    );
  }
  return <ToolCard key={idx} part={part} tr={tr} />;
}

export function WatchPage() {
  const tr = useT();
  const [phase, setPhase] = useState<"loading" | "ready" | "ended">("loading");
  const [info, setInfo] = useState<WatchInfoPayload | null>(null);
  const [liveState, setLiveState] = useState<LiveState | null>(null);
  const [endedReason, setEndedReason] = useState<"expired" | "revoked" | "invalid">("invalid");
  const [ticket, setTicket] = useState<string>("");
  const [copiedIdx, setCopiedIdx] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [stickBottom, setStickBottom] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  stickRef.current = stickBottom;

  // 防止围观链接通过 Referer 泄漏给外部页面
  useEffect(() => {
    const meta = document.createElement("meta");
    meta.name = "referrer";
    meta.content = "no-referrer";
    document.head.appendChild(meta);
    return () => { meta.remove(); };
  }, []);

  const loadOnce = useCallback(async (isInitial: boolean) => {
    const token = tokenFromPath();
    if (!token) {
      setEndedReason("invalid");
      setPhase("ended");
      return false;
    }
    try {
      const { info: fresh, ticket: nextTicket } = await redeemWatchToken(token);
      setInfo(fresh);
      setTicket(nextTicket);
      setLiveState({ running: fresh.running, live: null });
      setPhase("ready");
      return true;
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (isInitial || status === 401 || status === 403 || status === 404) {
        setEndedReason(status === 401 || status === 403 || status === 404 ? "revoked" : "invalid");
        setPhase("ended");
      }
      return false;
    }
  }, []);

  const phaseRef = useRef<"loading" | "ready" | "ended">("loading");
  phaseRef.current = phase;

  // 初始兑换一次；之后每 15s 轻量对账（携带 ticket 头），401 才重新兑换一次
  useEffect(() => {
    void loadOnce(true);
    return () => {};
  }, [loadOnce]);

  useEffect(() => {
    if (phase !== "ready" || !ticket) return;
    const timer = window.setInterval(() => {
      setNowTick(Date.now());
      void fetchWatchInfo(ticket)
        .then((fresh) => { setInfo(fresh); })
        .catch((err) => {
          const status = (err as { status?: number })?.status;
          if (status === 401) void loadOnce(false);
        });
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [phase, ticket, loadOnce]);

  // SSE 实时订阅（带显式 ticket 参数，建立后保持稳定连接，不再循环重兑换）
  useEffect(() => {
    if (phase !== "ready" || !ticket) return;
    let es: EventSource | null = null;
    let stopped = false;
    const open = () => {
      if (stopped) return;
      es?.close();
      es = new EventSource(`/api/watch/events?ticket=${encodeURIComponent(ticket)}`);
      es.addEventListener("watch", (ev) => {
        try {
          const msg = JSON.parse((ev as MessageEvent).data) as
            | { type: "live"; running: boolean; live: LiveState["live"] }
            | { type: "info"; info: WatchInfoPayload }
            | { type: "ended"; reason: "expired" | "revoked" };
          if (msg.type === "live") {
            setLiveState({ running: msg.running, live: msg.live });
          } else if (msg.type === "info") {
            setInfo(msg.info);
            setLiveState((prev) => ({ running: msg.info.running, live: prev?.live ?? null }));
          } else if (msg.type === "ended") {
            setEndedReason(msg.reason);
            setPhase("ended");
            es?.close();
          }
        } catch {
          // 忽略单帧解析异常
        }
      });
      es.onerror = () => {
        // 若服务端重启导致 cookie 会话失效（401），EventSource 会反复重试；通过周期性 loadOnce 重建会话
      };
    };
    open();
    return () => {
      stopped = true;
      es?.close();
    };
  }, [phase, ticket]);

  // 吸底滚动：用户上翻阅读时不强拉，回到底部附近恢复吸底
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [info?.entries.length, liveState?.live?.text, stickBottom, phase]);

  const baseMessages = useMemo(() => entriesToMessages((info?.entries ?? []) as RawEntry[]), [info?.entries]);

  const messages = useMemo(() => {
    const out = [...baseMessages];
    const lv = liveState?.live;
    if (lv && (lv.text || lv.thinking)) {
      const parts: { kind: "text" | "thinking"; text: string; streaming?: boolean }[] = [];
      if (lv.thinking) parts.push({ kind: "thinking", text: lv.thinking, streaming: lv.thinkingActive });
      if (lv.text) parts.push({ kind: "text", text: lv.text });
      out.push({ kind: "assistant", key: "__live__", parts });
    }
    return out;
  }, [baseMessages, liveState]);

  const running = liveState ? liveState.running : Boolean(info?.running);

  if (phase === "loading") {
    return (
      <div className="wp-shell">
        <div className="wp-center-card">{tr("正在连接共享会话…")}</div>
      </div>
    );
  }

  if (phase === "ended") {
    return (
      <div className="wp-shell">
        <div className="wp-center-card">
          <AlertIcon size={28} />
          <h2>
            {endedReason === "expired"
              ? tr("这次分享已过期")
              : endedReason === "revoked"
                ? tr("这次分享已被撤销")
                : tr("链接无效或已失效")}
          </h2>
          <p>{tr("请联系分享人重新生成一个只读围观链接。")}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="wp-shell">
      <header className="wp-topbar">
        <div className="wp-topbar-l">
          <span className="wp-brand">Pi Web</span>
          <span className="wp-title" title={info?.title}>{info?.title || tr("分享的会话")}</span>
          <span className={`wp-live-badge ${running ? "on" : ""}`}>
            <span className="wp-live-dot" />
            {running ? tr("正在生成") : tr("实时同步中")}
          </span>
        </div>
        <div className="wp-topbar-r">
          <span className="wp-readonly-tag">{tr("只读围观")}</span>
          {info?.expiresAt && (
            <span className="wp-expiry" title={tr("分享链接剩余有效时间")}>
              {tr("剩余 {t}", { t: formatRemain(info.expiresAt - nowTick) })}
            </span>
          )}
        </div>
      </header>

      <div
        className="wp-scroll"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          if (nearBottom !== stickBottom) setStickBottom(nearBottom);
        }}
      >
        <div className="wp-stream">
          {info?.missing && (
            <div className="wp-empty-note">{tr("原会话文件已被删除，以下是最后保留的状态。")}</div>
          )}
          {messages.length === 0 && !info?.missing && (
            <div className="wp-empty-note">{tr("会话暂无内容，等待分享者发送第一条消息…")}</div>
          )}
          {messages.map((m, idx) => {
            if (m.kind === "divider") {
              return (
                <div key={m.key || m.entryId || idx} className="wp-divider">
                  <span>{m.label}</span>
                </div>
              );
            }
            if (m.kind === "user") {
              const text = m.text.trim();
              const canCopy = Boolean(text);
              return (
                <div key={m.key || m.entryId || idx} className="wp-msg-user-row">
                  <div className="wp-msg-user">
                    <div className="wp-user-text">{m.text}</div>
                    {canCopy && (
                      <button
                        type="button"
                        className="wp-copy-mini"
                        onClick={() => {
                          void navigator.clipboard?.writeText(text).catch(() => {});
                          setCopiedIdx(m.entryId || String(idx));
                          setTimeout(() => setCopiedIdx((c) => (c === (m.entryId || String(idx)) ? null : c)), 1200);
                        }}
                        title={tr("复制")}
                      >
                        {copiedIdx === (m.entryId || String(idx)) ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                      </button>
                    )}
                  </div>
                </div>
              );
            }
            return (
              <div key={m.key || m.entryId || idx} className="wp-msg-ai">
                {m.parts.map((p, pi) => renderPart(p, tr, pi))}
              </div>
            );
          })}
          {running && (
            <div className="wp-streaming-hint"><span className="wp-pulse-dot" />{tr("对方 agent 正在生成回复…")}</div>
          )}
        </div>
      </div>

      <footer className="wp-foot">
        <span>{tr("只读围观模式 · 仅同步该会话内容，不能发言或操作对方电脑")}</span>
      </footer>
    </div>
  );
}
