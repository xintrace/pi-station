import { chmodSync, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as pty from "node-pty";
import { WebSocket, WebSocketServer } from "ws";
import { requestOriginAllowed } from "./http.mjs";
import { normalizeCwd } from "./paths.mjs";

// 右侧面板终端（PTY over WebSocket），支持断线保活与按 id 重连回放。

const defaultShell = process.platform === "win32"
  ? "powershell.exe"
  : existsSync("/bin/zsh")
    ? "/bin/zsh"
    : "/bin/bash";
const SHELL_BIN = process.env.SHELL || defaultShell;
const SHELL_ARGS = process.platform === "win32" ? [] : ["-l"];
const TERMINAL_BUFFER_LIMIT = 200_000;
const DEFAULT_IDLE_TTL_MS = Number(process.env.PIWEB_TERMINAL_IDLE_MS) || 30 * 60 * 1000;
const EXITED_KEEP_MS = 10 * 60 * 1000;
const MAX_IDLE_TERMINALS = 32;
const MAX_TOTAL_TERMINALS = 64;

// node-pty 的 npm 包在部分环境会丢失 spawn-helper 的可执行位，启动时兜底修复
if (process.platform !== "win32") {
  try {
    const require = createRequire(import.meta.url);
    const nodePtyDir = dirname(require.resolve("node-pty/package.json"));
    const helper = join(
      nodePtyDir,
      "prebuilds",
      `${process.platform}-${process.arch}`,
      "spawn-helper",
    );
    chmodSync(helper, 0o755);
  } catch {}
}

function clampTermDim(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function sendTerminal(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {}
  }
}

/** 截断后的 buffer 开头可能是半条 ANSI 转义序列，找到下一个完整 ESC 起点并复位属性，避免污染首行。 */
export function cleanSnapshotPrefix(text) {
  if (!text) return text;
  const escIdx = text.indexOf("\x1b");
  if (escIdx > 0 && escIdx < 64) return `\x1b[0m${text.slice(escIdx)}`;
  return `\x1b[0m${text}`;
}

/**
 * 可独立实例化的终端管理器（便于测试注入假 PTY / 自定义 TTL，也便于多实例隔离）。
 */
export function createTerminalHub(opts = {}) {
  const idleTtlMs = Math.max(10, Number(opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS));
  const exitedKeepMs = Math.max(10, Number(opts.exitedKeepMs ?? EXITED_KEEP_MS));
  const maxIdle = Math.max(1, Number(opts.maxIdle ?? MAX_IDLE_TERMINALS));
  const maxTerminals = Math.max(maxIdle, Number(opts.maxTerminals ?? MAX_TOTAL_TERMINALS));
  const setTimer = opts.setTimer ?? setTimeout;
  const clearTimer = opts.clearTimer ?? clearTimeout;
  const shellBin = opts.shellBin ?? SHELL_BIN;
  const shellArgs = opts.shellArgs ?? SHELL_ARGS;
  const terminals = new Map();
  let terminalSeq = 0;

  function defaultSpawn(cwd, cols, rows, onData, onExit) {
    const proc = pty.spawn(shellBin, shellArgs, {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env: {
        ...process.env,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        PIWEB_TERMINAL: "1",
      },
    });
    proc.onData(onData);
    proc.onExit(onExit);
    return proc;
  }
  const spawnFn = opts.spawnFn ?? defaultSpawn;

  function broadcastTerminal(rec, payload, exceptWs = null) {
    const text = JSON.stringify(payload);
    for (const ws of rec.clients) {
      if (ws === exceptWs) continue;
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(text);
        } catch {}
      }
    }
  }

  function clearRecTimers(rec) {
    if (rec.idleTimer) clearTimer(rec.idleTimer);
    if (rec.exitTimer) clearTimer(rec.exitTimer);
    rec.idleTimer = null;
    rec.exitTimer = null;
  }

  function disposeTerminal(rec) {
    if (rec.disposed) return;
    rec.disposed = true;
    clearRecTimers(rec);
    if (terminals.get(rec.id) === rec) terminals.delete(rec.id);
    const proc = rec.pty;
    rec.pty = null;
    if (proc) {
      try {
        proc.kill();
      } catch {}
    }
    for (const ws of rec.clients) {
      try {
        ws.close(1000, "terminal closed");
      } catch {}
    }
    rec.clients.clear();
  }

  function evictOldestDetached() {
    const detached = [...terminals.values()]
      .filter((r) => !r.disposed && r.clients.size === 0)
      .sort((a, b) => (a.detachedAt ?? 0) - (b.detachedAt ?? 0));
    if (detached.length > 0) disposeTerminal(detached[0]);
  }

  function enforceIdleLimit() {
    const idles = [...terminals.values()]
      .filter((r) => !r.disposed && r.clients.size === 0)
      .sort((a, b) => (a.detachedAt ?? 0) - (b.detachedAt ?? 0));
    while (idles.length > maxIdle) {
      disposeTerminal(idles.shift());
    }
  }

  function scheduleExitCleanup(rec) {
    if (rec.exitTimer) clearTimer(rec.exitTimer);
    rec.exitTimer = setTimer(() => {
      rec.exitTimer = null;
      if (rec.disposed) return;
      if (rec.clients.size === 0) disposeTerminal(rec);
    }, exitedKeepMs);
    rec.exitTimer.unref?.();
  }

  // 无客户端断连时进入保活期，到期才真正销毁 PTY；超额空闲终端按最久未连接优先驱逐
  function scheduleIdleCleanup(rec) {
    if (rec.disposed) return;
    if (rec.idleTimer) clearTimer(rec.idleTimer);
    rec.detachedAt = Date.now();
    if (rec.exited) {
      scheduleExitCleanup(rec);
      return;
    }
    rec.idleTimer = setTimer(() => {
      rec.idleTimer = null;
      if (rec.disposed || rec.clients.size > 0) return;
      disposeTerminal(rec);
    }, idleTtlMs);
    rec.idleTimer.unref?.();
    enforceIdleLimit();
  }

  function spawnTerminalPty(rec, cols, rows) {
    const proc = spawnFn(
      rec.cwd,
      cols,
      rows,
      (data) => {
        if (rec.disposed || rec.pty !== proc) return;
        rec.buffer = (rec.buffer + data).slice(-TERMINAL_BUFFER_LIMIT);
        broadcastTerminal(rec, { type: "data", data });
      },
      ({ exitCode, signal } = {}) => {
        if (rec.disposed || rec.pty !== proc) return;
        rec.pty = null;
        rec.exited = true;
        rec.exitCode = exitCode ?? null;
        rec.exitSignal = signal ?? null;
        broadcastTerminal(rec, { type: "exit", exitCode, signal });
        if (rec.clients.size === 0) scheduleExitCleanup(rec);
      },
    );
    rec.pty = proc;
    rec.exited = false;
    rec.exitCode = null;
    rec.exitSignal = null;
  }

  function createTerminal(cwd, cols, rows) {
    if (terminals.size >= maxTerminals) {
      evictOldestDetached();
      if (terminals.size >= maxTerminals) throw new Error("同时运行的终端数量已达上限");
    }
    const id = `t${++terminalSeq}-${Date.now().toString(36)}`;
    const rec = {
      id,
      cwd,
      cols,
      rows,
      pty: null,
      buffer: "",
      clients: new Set(),
      exited: false,
      exitCode: null,
      exitSignal: null,
      disposed: false,
      startedAt: Date.now(),
      detachedAt: null,
      idleTimer: null,
      exitTimer: null,
    };
    terminals.set(id, rec);
    try {
      spawnTerminalPty(rec, cols, rows);
    } catch (err) {
      terminals.delete(id);
      throw err;
    }
    return rec;
  }

  async function handleTerminalSocket(ws, params) {
    const wantId = params.get("id");
    let rec = wantId ? terminals.get(wantId) : null;
    if (rec?.disposed) rec = null;
    const reconnected = Boolean(rec);

    if (!rec) {
      if (params.get("strict") === "1" && wantId) {
        sendTerminal(ws, { type: "missing", id: wantId, message: "原终端已结束或被回收" });
        try { ws.close(1000, "terminal missing"); } catch {}
        return;
      }
      let cwd;
      try {
        cwd = await normalizeCwd(params.get("cwd") || homedir());
        const st = await stat(cwd);
        if (!st.isDirectory()) throw new Error("not a directory");
      } catch {
        sendTerminal(ws, { type: "error", message: "工作目录不存在" });
        try { ws.close(1008, "invalid cwd"); } catch {}
        return;
      }
      if (ws.readyState !== WebSocket.OPEN) return;
      const cols = clampTermDim(params.get("cols"), 80, 20, 500);
      const rows = clampTermDim(params.get("rows"), 24, 5, 200);
      try {
        rec = createTerminal(cwd, cols, rows);
      } catch (e) {
        sendTerminal(ws, { type: "error", message: `终端启动失败：${e?.message ?? e}` });
        try { ws.close(1011, "spawn failed"); } catch {}
        return;
      }
    } else {
      // 接入已存在的终端：取消空闲回收定时器，复用原 PTY
      clearRecTimers(rec);
      rec.detachedAt = null;
      if (!rec.exited && rec.pty) {
        const nextCols = clampTermDim(params.get("cols"), rec.cols, 20, 500);
        const nextRows = clampTermDim(params.get("rows"), rec.rows, 5, 200);
        if (nextCols !== rec.cols || nextRows !== rec.rows) {
          rec.cols = nextCols;
          rec.rows = nextRows;
          try { rec.pty.resize(nextCols, nextRows); } catch {}
        }
      }
    }

    if (ws.readyState !== WebSocket.OPEN) return;
    rec.clients.add(ws);
    rec.lastAttachedAt = Date.now();
    sendTerminal(ws, {
      type: "ready",
      id: rec.id,
      cwd: rec.cwd,
      shell: shellBin,
      cols: rec.cols,
      rows: rec.rows,
      reconnected,
      exited: rec.exited,
      exitCode: rec.exitCode,
    });
    if (rec.buffer) {
      sendTerminal(ws, {
        type: "snapshot",
        data: cleanSnapshotPrefix(rec.buffer),
        cols: rec.cols,
        rows: rec.rows,
      });
    }
    if (reconnected) {
      broadcastTerminal(rec, { type: "resize", cols: rec.cols, rows: rec.rows }, ws);
    }

    ws.on("message", (raw) => {
      if (rec.disposed) return;
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "input") {
        if (rec.pty && !rec.exited) {
          try {
            rec.pty.write(String(msg.data ?? ""));
          } catch {}
        }
        return;
      }
      if (msg.type === "resize") {
        const nextCols = clampTermDim(msg.cols, rec.cols, 20, 500);
        const nextRows = clampTermDim(msg.rows, rec.rows, 5, 200);
        if (nextCols === rec.cols && nextRows === rec.rows) return;
        rec.cols = nextCols;
        rec.rows = nextRows;
        if (rec.pty && !rec.exited) {
          try {
            rec.pty.resize(nextCols, nextRows);
          } catch {}
        }
        // 同步给其他挂接在同一终端上的客户端（不同步回发送者自己，避免回声）
        broadcastTerminal(rec, { type: "resize", cols: nextCols, rows: nextRows }, ws);
        return;
      }
      if (msg.type === "restart") {
        const old = rec.pty;
        rec.pty = null;
        clearRecTimers(rec);
        if (old) {
          try {
            old.kill();
          } catch {}
        }
        rec.buffer = "";
        rec.exited = false;
        rec.exitCode = null;
        rec.detachedAt = null;
        rec.cols = clampTermDim(msg.cols, rec.cols, 20, 500);
        rec.rows = clampTermDim(msg.rows, rec.rows, 5, 200);
        broadcastTerminal(rec, { type: "reset" });
        try {
          spawnTerminalPty(rec, rec.cols, rec.rows);
        } catch (e) {
          broadcastTerminal(rec, { type: "error", message: `终端启动失败：${e?.message ?? e}` });
          return;
        }
        broadcastTerminal(rec, {
          type: "ready",
          id: rec.id,
          cwd: rec.cwd,
          shell: shellBin,
          cols: rec.cols,
          rows: rec.rows,
          reconnected: false,
          exited: false,
          exitCode: null,
        });
        return;
      }
      if (msg.type === "kill") {
        // 显式关闭：立即销毁 PTY（区别于网络断开/锁屏的临时断线）
        disposeTerminal(rec);
      }
    });

    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      rec.clients.delete(ws);
      if (!rec.disposed && rec.clients.size === 0) scheduleIdleCleanup(rec);
    };
    ws.on("close", detach);
    ws.on("error", detach);
  }

  const terminalWss = new WebSocketServer({ noServer: true });

  function attach(server, allowedHost, attachOpts = {}) {
    server.on("upgrade", (req, socket, head) => {
      let url;
      try {
        url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      } catch {
        socket.destroy();
        return;
      }
      if (url.pathname !== "/api/terminal") {
        socket.destroy();
        return;
      }
      if (!requestOriginAllowed(req, allowedHost) || attachOpts.isForbidden?.(req)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        socket.destroy();
        return;
      }
      terminalWss.handleUpgrade(req, socket, head, (ws) => {
        void handleTerminalSocket(ws, url.searchParams);
      });
    });
  }

  function list(cwdFilter) {
    return [...terminals.values()]
      .filter((r) => !r.disposed && (!cwdFilter || r.cwd === cwdFilter))
      .sort((a, b) => (b.lastAttachedAt ?? b.startedAt) - (a.lastAttachedAt ?? a.startedAt))
      .map((r) => ({
        id: r.id,
        cwd: r.cwd,
        cols: r.cols,
        rows: r.rows,
        exited: r.exited,
        clientsCount: r.clients.size,
        detachedAt: r.detachedAt,
        startedAt: r.startedAt,
      }));
  }

  function closeAll() {
    for (const rec of [...terminals.values()]) disposeTerminal(rec);
    terminalWss.close();
  }

  return { attach, list, closeAll, handleSocket: handleTerminalSocket, _terminals: terminals };
}

// 默认单例：保持原有 attachTerminal(server, allowedHost) 调用兼容
const defaultHub = createTerminalHub();

export function attachTerminal(server, allowedHost, opts) {
  defaultHub.attach(server, allowedHost, opts);
}

export function listTerminals(cwd) {
  return defaultHub.list(cwd);
}
