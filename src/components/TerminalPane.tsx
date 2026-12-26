import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { useT } from "../i18n";
import { THEME_CHANGE_EVENT } from "../stationPrefs";

interface TerminalPaneProps {
  cwd: string | null;
  active: boolean;
}

type ConnStatus = "idle" | "connecting" | "connected" | "exited" | "error";

type ServerMsg =
  | { type: "ready"; id: string; cwd: string; shell: string; cols: number; rows: number; reconnected?: boolean; exited?: boolean; exitCode?: number | null }
  | { type: "data"; data: string }
  | { type: "snapshot"; data: string; cols: number; rows: number }
  | { type: "resize"; cols: number; rows: number }
  | { type: "missing"; id?: string; message?: string }
  | { type: "exit"; exitCode?: number; signal?: number }
  | { type: "reset" }
  | { type: "error"; message: string };

const TERM_THEME_LIGHT = {
  background: "#ffffff",
  foreground: "#1f2328",
  cursor: "#1f2328",
  cursorAccent: "#ffffff",
  selectionBackground: "#cfe0ff",
  selectionForeground: "#1f2328",
  black: "#1f2328",
  red: "#cf222e",
  green: "#116329",
  yellow: "#4d2d00",
  blue: "#0969da",
  magenta: "#8250df",
  cyan: "#1b7c83",
  white: "#6e7781",
  brightBlack: "#57606a",
  brightRed: "#fa5252",
  brightGreen: "#37b24d",
  brightYellow: "#f59f00",
  brightBlue: "#1c7ed6",
  brightMagenta: "#ae3ec9",
  brightCyan: "#0ca678",
  brightWhite: "#868e96",
};

const TERM_THEME_DARK = {
  ...TERM_THEME_LIGHT,
  background: "#1e1f24",
  foreground: "#e6e8ec",
  cursor: "#e6e8ec",
  cursorAccent: "#1e1f24",
  selectionBackground: "#3b4c68",
  selectionForeground: "#e6e8ec",
  black: "#1e1f24",
  red: "#ff7b72",
  green: "#4ade80",
  yellow: "#fbbf24",
  blue: "#7cb0ff",
  magenta: "#d2a8ff",
  cyan: "#56d4dd",
  white: "#b1bac4",
  brightBlack: "#8b949e",
  brightRed: "#ffa198",
  brightGreen: "#86efac",
  brightYellow: "#fcd34d",
  brightBlue: "#93c5fd",
  brightMagenta: "#d2a8ff",
  brightCyan: "#7ee8f0",
  brightWhite: "#f0f6fc",
};

function currentTermTheme() {
  return document.documentElement.dataset.theme === "dark" ? TERM_THEME_DARK : TERM_THEME_LIGHT;
}

const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];

export function TerminalPane({ cwd, active }: TerminalPaneProps) {
  const tr = useT();
  const trRef = useRef(tr);
  trRef.current = tr;

  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const termIdRef = useRef<string | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptRef = useRef(0);
  const sessionGenRef = useRef(0);
  const disposedSessionRef = useRef(false);
  const restartOnConnectRef = useRef(false);
  const hasConnectedOnceRef = useRef(false);
  const fatalRef = useRef(false);

  const [status, setStatus] = useState<ConnStatus>("idle");
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  function clearReconnectTimer() {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }

  // 关闭当前 socket（可选关闭整个 xterm 会话），不通知后端杀 PTY（后端有断线保活期）
  function closeSocket() {
    const ws = wsRef.current;
    wsRef.current = null;
    if (!ws) return;
    (ws as WebSocket & { __closedByUs?: boolean }).__closedByUs = true;
    try {
      ws.close();
    } catch (e) {
      void e;
    }
  }

  function teardownSession() {
    sessionGenRef.current += 1;
    disposedSessionRef.current = true;
    clearReconnectTimer();
    closeSocket();
    const term = termRef.current;
    termRef.current = null;
    fitRef.current = null;
    if (term) {
      try {
        term.dispose();
      } catch (e) {
      void e;
    }
    }
    if (hostRef.current) hostRef.current.innerHTML = "";
  }

  function scheduleReconnect(targetCwd: string, gen: number) {
    if (disposedSessionRef.current || sessionGenRef.current !== gen) return;
    clearReconnectTimer();
    const idx = Math.min(reconnectAttemptRef.current, RECONNECT_DELAYS_MS.length - 1);
    const delay = RECONNECT_DELAYS_MS[idx];
    reconnectAttemptRef.current += 1;
    setStatus("connecting");
    setErrorMsg(null);
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      if (disposedSessionRef.current || sessionGenRef.current !== gen) return;
      openSocket(targetCwd, gen);
    }, delay);
  }

  function openSocket(targetCwd: string, gen: number) {
    if (disposedSessionRef.current || sessionGenRef.current !== gen) return;
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) return;

    closeSocket();
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const params = new URLSearchParams({
      cwd: targetCwd,
      cols: String(term.cols),
      rows: String(term.rows),
    });
    const resumeId = termIdRef.current;
    if (resumeId) {
      params.set("id", resumeId);
      params.set("strict", "1");
    }
    const ws = new WebSocket(`${proto}//${window.location.host}/api/terminal?${params.toString()}`);
    wsRef.current = ws;

    const send = (payload: unknown) => {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify(payload));
        } catch (e) {
      void e;
    }
      }
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (sessionGenRef.current !== gen || wsRef.current !== ws || typeof ev.data !== "string") return;
      let msg: ServerMsg;
      try {
        msg = JSON.parse(ev.data) as ServerMsg;
      } catch {
        return;
      }
      if (msg.type === "ready") {
        termIdRef.current = msg.id;
        reconnectAttemptRef.current = 0;
        hasConnectedOnceRef.current = true;
        try {
          sessionStorage.setItem(`piweb.termId.${targetCwd}`, msg.id);
        } catch (e) {
      void e;
    }
        setExitCode(msg.exitCode ?? null);
        setErrorMsg(null);
        setStatus(msg.exited ? "exited" : "connected");
        if (
          Number.isFinite(msg.cols) &&
          Number.isFinite(msg.rows) &&
          (term.cols !== msg.cols || term.rows !== msg.rows)
        ) {
          try {
            term.resize(msg.cols, msg.rows);
          } catch (e) {
      void e;
    }
        }
        if (restartOnConnectRef.current || !msg.reconnected) {
          // 主动重启 或 全新 PTY 时清掉旧画面
          term.reset();
        }
        if (restartOnConnectRef.current) {
          restartOnConnectRef.current = false;
          send({ type: "restart", cols: term.cols, rows: term.rows });
          return;
        }
        term.focus();
      } else if (msg.type === "snapshot") {
        term.reset();
        term.write(msg.data);
      } else if (msg.type === "data") {
        term.write(msg.data);
      } else if (msg.type === "resize") {
        if (term.cols !== msg.cols || term.rows !== msg.rows) {
          try {
            term.resize(msg.cols, msg.rows);
          } catch (e) {
      void e;
    }
        }
      } else if (msg.type === "missing") {
        fatalRef.current = true;
        termIdRef.current = null;
        try {
          sessionStorage.removeItem(`piweb.termId.${targetCwd}`);
        } catch (e) {
      void e;
    }
        clearReconnectTimer();
        setStatus("exited");
        setExitCode(null);
        setErrorMsg(trRef.current("原终端已结束或已被回收，点击「重启」新建终端"));
      } else if (msg.type === "reset") {
        term.reset();
        setStatus("connecting");
        setExitCode(null);
        setErrorMsg(null);
      } else if (msg.type === "exit") {
        clearReconnectTimer();
        setStatus("exited");
        setExitCode(typeof msg.exitCode === "number" ? msg.exitCode : null);
        term.write(`\r\n\x1b[90m[${trRef.current("进程已退出")}${typeof msg.exitCode === "number" ? ` (${msg.exitCode})` : ""}]\x1b[0m\r\n`);
      } else if (msg.type === "error") {
        setStatus("error");
        setErrorMsg(msg.message);
      }
    };
    ws.onerror = () => {
      // 具体错误展示交给随后的 onclose / error 消息处理，避免误标终态
    };
    ws.onclose = () => {
      const closedByUs = Boolean((ws as WebSocket & { __closedByUs?: boolean }).__closedByUs) || wsRef.current !== ws;
      if (closedByUs || sessionGenRef.current !== gen || disposedSessionRef.current) return;
      if (wsRef.current === ws) wsRef.current = null;
      // 非「原终端已回收」终态才自动重连保活中的 PTY
      if (!fatalRef.current) {
        scheduleReconnect(targetCwd, gen);
      }
    };
  }

  function start(targetCwd: string) {
    teardownSession();
    disposedSessionRef.current = false;
    const gen = sessionGenRef.current;
    const host = hostRef.current;
    if (!host) return;
    host.innerHTML = "";
    reconnectAttemptRef.current = 0;
    hasConnectedOnceRef.current = false;
    restartOnConnectRef.current = false;
    fatalRef.current = false;

    // 当前标签页内刷新页面时，尝试找回该目录之前的保活终端
    let savedId: string | null = null;
    try {
      savedId = sessionStorage.getItem(`piweb.termId.${targetCwd}`);
    } catch (e) {
      void e;
    }
    termIdRef.current = savedId;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      lineHeight: 1.35,
      scrollback: 5000,
      theme: currentTermTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    try {
      fit.fit();
    } catch (e) {
      void e;
    }

    term.onData((data) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "input", data }));
        } catch (e) {
      void e;
    }
      }
    });
    term.onResize(({ cols, rows }) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "resize", cols, rows }));
        } catch (e) {
      void e;
    }
      }
    });

    setStatus("connecting");
    setExitCode(null);
    setErrorMsg(null);
    openSocket(targetCwd, gen);
  }

  // 切换会话目录时断开本地连接（后端 PTY 进入保活期保留，不主动杀）；切到其它页签时保持连接
  // biome-ignore lint/correctness/useExhaustiveDependencies: 会话生命周期仅随 cwd 变化重置
  useEffect(() => {
    return () => {
      teardownSession();
      setStatus("idle");
      setExitCode(null);
      setErrorMsg(null);
    };
  }, [cwd]);

  // 应用切换浅/深色主题时同步切换 xterm 配色
  useEffect(() => {
    const sync = () => {
      if (termRef.current) termRef.current.options.theme = currentTermTheme();
    };
    window.addEventListener(THEME_CHANGE_EVENT, sync);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, sync);
  }, []);

  // 首次切到终端页签时才创建 PTY，避免为每个会话启动 shell
  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅在激活状态或 cwd 变化时启动/聚焦
  useEffect(() => {
    if (!active || !cwd) return;
    if (!termRef.current) {
      start(cwd);
      return;
    }
    const raf = requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
      } catch (e) {
      void e;
    }
      termRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [active, cwd]);

  // 面板宽度或窗口变化时重新适配终端尺寸
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (!termRef.current) return;
        if (host.clientWidth < 20 || host.clientHeight < 20) return;
        try {
          fitRef.current?.fit();
        } catch (e) {
      void e;
    }
      });
    });
    ro.observe(host);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, []);

  function restart() {
    if (!cwd) return;
    fatalRef.current = false;
    setErrorMsg(null);
    if (termRef.current && wsRef.current?.readyState === WebSocket.OPEN) {
      clearReconnectTimer();
      wsRef.current.send(JSON.stringify({ type: "restart", cols: termRef.current.cols, rows: termRef.current.rows }));
      return;
    }
    restartOnConnectRef.current = true;
    clearReconnectTimer();
    setStatus("connecting");
    setErrorMsg(null);
    setExitCode(null);
    if (!termRef.current) {
      start(cwd);
      return;
    }
    openSocket(cwd, sessionGenRef.current);
  }

  function clearScreen() {
    const term = termRef.current;
    if (!term) return;
    term.write("\x1b[2J\x1b[3J\x1b[H");
    term.focus();
  }

  const statusLabel =
    status === "connected"
      ? tr("已连接")
      : status === "connecting"
        ? (hasConnectedOnceRef.current && !errorMsg ? tr("连接断开，正在重连…") : tr("正在连接…"))
        : status === "exited"
          ? tr("进程已退出")
          : status === "error"
            ? tr("连接异常")
            : "";

  const stateText =
    status === "error"
      ? (errorMsg ?? statusLabel)
      : status === "exited"
        ? (errorMsg ?? tr("已退出 {code}", { code: exitCode ?? "" }))
        : statusLabel;

  return (
    <div className={`pane terminal-pane ${active ? "active" : ""}`}>
      <div className="term-toolbar">
        <span className={`term-dot ${status}`} title={statusLabel} />
        <span className="term-cwd" title={cwd ?? ""}>
          {cwd ?? tr("未选择会话")}
        </span>
        {stateText && (
          <span className="term-state" title={errorMsg ?? stateText}>
            {stateText}
          </span>
        )}
        <button
          type="button"
          className="term-btn"
          onClick={restart}
          disabled={!cwd}
          title={tr("重启终端")}
        >
          {tr("重启")}
        </button>
        <button
          type="button"
          className="term-btn"
          onClick={clearScreen}
          disabled={!cwd || status === "idle"}
          title={tr("清屏")}
        >
          {tr("清屏")}
        </button>
      </div>
      <div className="term-body">
        <div ref={hostRef} className="term-host" />
        {!cwd && (
          <div className="empty">{tr("选择一个会话后可在此打开终端")}</div>
        )}
      </div>
    </div>
  );
}
