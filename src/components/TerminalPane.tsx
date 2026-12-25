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
  | { type: "ready"; id: string; cwd: string; shell: string; cols: number; rows: number }
  | { type: "data"; data: string }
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
  brightRed: "#a40e26",
  brightGreen: "#1a7f37",
  brightYellow: "#633c01",
  brightBlue: "#218bff",
  brightMagenta: "#a475f9",
  brightCyan: "#3192aa",
  brightWhite: "#8c959f",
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
  brightMagenta: "#e2c6ff",
  brightCyan: "#7ee8f0",
  brightWhite: "#f0f6fc",
};

function currentTermTheme() {
  return document.documentElement.dataset.theme === "dark" ? TERM_THEME_DARK : TERM_THEME_LIGHT;
}

export function TerminalPane({ cwd, active }: TerminalPaneProps) {
  const tr = useT();
  const trRef = useRef(tr);
  trRef.current = tr;

  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const startedRef = useRef(false);

  const [status, setStatus] = useState<ConnStatus>("idle");
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [connectSeq, setConnectSeq] = useState(0);

  function dispose() {
    cleanupRef.current?.();
    cleanupRef.current = null;
    startedRef.current = false;
  }

  function start(targetCwd: string) {
    const host = hostRef.current;
    if (!host) {
      startedRef.current = false;
      return;
    }
    host.innerHTML = "";

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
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
    } catch {
      // 面板不可见时忽略
    }

    setStatus("connecting");
    setExitCode(null);
    setErrorMsg(null);

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const params = new URLSearchParams({
      cwd: targetCwd,
      cols: String(term.cols),
      rows: String(term.rows),
    });
    const ws = new WebSocket(`${proto}//${window.location.host}/api/terminal?${params.toString()}`);
    let closedByUs = false;

    const send = (payload: unknown) => {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify(payload));
        } catch {
          // 忽略发送失败
        }
      }
    };

    const inputDisposable = term.onData((data) => send({ type: "input", data }));
    const resizeDisposable = term.onResize(({ cols, rows }) => send({ type: "resize", cols, rows }));

    ws.onmessage = (ev: MessageEvent) => {
      if (closedByUs || typeof ev.data !== "string") return;
      let msg: ServerMsg;
      try {
        msg = JSON.parse(ev.data) as ServerMsg;
      } catch {
        return;
      }
      if (msg.type === "ready") {
        setStatus("connected");
        if (
          Number.isFinite(msg.cols) &&
          Number.isFinite(msg.rows) &&
          (term.cols !== msg.cols || term.rows !== msg.rows)
        ) {
          try {
            term.resize(msg.cols, msg.rows);
          } catch {
            // 忽略
          }
        }
        term.focus();
      } else if (msg.type === "data") {
        term.write(msg.data);
      } else if (msg.type === "reset") {
        term.reset();
        setStatus("connecting");
        setExitCode(null);
        setErrorMsg(null);
      } else if (msg.type === "exit") {
        setStatus("exited");
        setExitCode(typeof msg.exitCode === "number" ? msg.exitCode : null);
        const code = typeof msg.exitCode === "number" ? ` (${msg.exitCode})` : "";
        term.write(`\r\n\x1b[90m[${trRef.current("进程已退出")}${code}]\x1b[0m\r\n`);
      } else if (msg.type === "error") {
        setStatus("error");
        setErrorMsg(msg.message);
      }
    };
    ws.onerror = () => {
      if (closedByUs) return;
      setStatus((prev) => (prev === "exited" ? prev : "error"));
      setErrorMsg((prev) => prev ?? trRef.current("终端连接失败"));
    };
    ws.onclose = () => {
      if (closedByUs) return;
      setStatus((prev) => {
        if (prev === "exited" || prev === "error") return prev;
        setErrorMsg(trRef.current("连接已断开"));
        return "error";
      });
    };

    cleanupRef.current = () => {
      closedByUs = true;
      send({ type: "kill" });
      try {
        ws.close();
      } catch {
        // 忽略
      }
      try {
        inputDisposable.dispose();
      } catch {
        // 忽略
      }
      try {
        resizeDisposable.dispose();
      } catch {
        // 忽略
      }
      try {
        term.dispose();
      } catch {
        // 忽略
      }
      host.innerHTML = "";
      if (termRef.current === term) termRef.current = null;
      if (fitRef.current === fit) fitRef.current = null;
    };
  }

  // 切换会话目录时销毁旧终端；切到其它页签时保持连接
  useEffect(() => {
    return () => {
      dispose();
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

  // 首次切到终端页签时再创建 PTY，避免为每个会话启动 shell
  useEffect(() => {
    if (!active || !cwd) return;
    if (!startedRef.current) {
      startedRef.current = true;
      start(cwd);
      return;
    }
    const raf = requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
      } catch {
        // 忽略
      }
      termRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [active, cwd, connectSeq]);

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
        } catch {
          // 忽略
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
    dispose();
    setConnectSeq((n) => n + 1);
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
        ? tr("正在连接…")
        : status === "exited"
          ? tr("进程已退出")
          : status === "error"
            ? tr("连接异常")
            : "";

  const stateText =
    status === "error"
      ? (errorMsg ?? statusLabel)
      : status === "exited"
        ? tr("已退出 {code}", { code: exitCode ?? "" })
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
          <div className="empty term-empty">
            <div>{tr("未选择会话")}</div>
          </div>
        )}
      </div>
    </div>
  );
}
