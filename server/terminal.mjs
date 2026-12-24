import { chmodSync, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as pty from "node-pty";
import { WebSocket, WebSocketServer } from "ws";
import { requestOriginAllowed } from "./http.mjs";
import { normalizeCwd } from "./paths.mjs";

// 右侧面板终端（PTY over WebSocket）

const defaultShell = process.platform === "win32"
  ? "powershell.exe"
  : existsSync("/bin/zsh")
    ? "/bin/zsh"
    : "/bin/bash";
const SHELL_BIN = process.env.SHELL || defaultShell;
const SHELL_ARGS = process.platform === "win32" ? [] : ["-l"];
const TERMINAL_BUFFER_LIMIT = 200_000;
const terminals = new Map();
let terminalSeq = 0;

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

function broadcastTerminal(rec, payload) {
  const text = JSON.stringify(payload);
  for (const ws of rec.clients) {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(text);
      } catch {}
    }
  }
}

function disposeTerminal(rec) {
  if (rec.disposed) return;
  rec.disposed = true;
  terminals.delete(rec.id);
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

function spawnTerminalPty(rec, cols, rows) {
  const proc = pty.spawn(SHELL_BIN, SHELL_ARGS, {
    name: "xterm-256color",
    cols,
    rows,
    cwd: rec.cwd,
    env: {
      ...process.env,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      PI_STATION_TERMINAL: "1",
    },
  });
  rec.pty = proc;
  rec.exited = false;
  proc.onData((data) => {
    if (rec.disposed || rec.pty !== proc) return;
    rec.buffer += data;
    if (rec.buffer.length > TERMINAL_BUFFER_LIMIT) {
      rec.buffer = rec.buffer.slice(rec.buffer.length - TERMINAL_BUFFER_LIMIT);
    }
    broadcastTerminal(rec, { type: "data", data });
  });
  proc.onExit(({ exitCode, signal }) => {
    if (rec.disposed || rec.pty !== proc) return;
    rec.pty = null;
    rec.exited = true;
    broadcastTerminal(rec, { type: "exit", exitCode, signal });
  });
}

function createTerminal(cwd, cols, rows) {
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
    disposed: false,
  };
  terminals.set(id, rec);
  spawnTerminalPty(rec, cols, rows);
  return rec;
}

async function handleTerminalSocket(ws, params) {
  let cwd;
  try {
    cwd = await normalizeCwd(params.get("cwd") || homedir());
    const st = await stat(cwd);
    if (!st.isDirectory()) throw new Error("not a directory");
  } catch {
    sendTerminal(ws, { type: "error", message: "工作目录不存在" });
    try {
      ws.close(1008, "invalid cwd");
    } catch {}
    return;
  }
  if (ws.readyState !== WebSocket.OPEN) return;

  const cols = clampTermDim(params.get("cols"), 80, 20, 500);
  const rows = clampTermDim(params.get("rows"), 24, 5, 200);

  let rec = null;
  const wantId = params.get("id");
  if (wantId) {
    const existing = terminals.get(wantId);
    if (existing && !existing.exited && !existing.disposed) rec = existing;
  }
  if (!rec) {
    try {
      rec = createTerminal(cwd, cols, rows);
    } catch (e) {
      sendTerminal(ws, { type: "error", message: `终端启动失败：${e?.message ?? e}` });
      try {
        ws.close(1011, "spawn failed");
      } catch {}
      return;
    }
  }
  rec.clients.add(ws);
  sendTerminal(ws, {
    type: "ready",
    id: rec.id,
    cwd: rec.cwd,
    shell: SHELL_BIN,
    cols: rec.cols,
    rows: rec.rows,
  });
  if (rec.buffer) sendTerminal(ws, { type: "data", data: rec.buffer });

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
      if (rec.pty) {
        try {
          rec.pty.write(String(msg.data ?? ""));
        } catch {}
      }
      return;
    }
    if (msg.type === "resize") {
      const nextCols = clampTermDim(msg.cols, rec.cols, 20, 500);
      const nextRows = clampTermDim(msg.rows, rec.rows, 5, 200);
      rec.cols = nextCols;
      rec.rows = nextRows;
      if (rec.pty) {
        try {
          rec.pty.resize(nextCols, nextRows);
        } catch {}
      }
      return;
    }
    if (msg.type === "restart") {
      const old = rec.pty;
      rec.pty = null;
      if (old) {
        try {
          old.kill();
        } catch {}
      }
      rec.buffer = "";
      rec.exited = false;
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
        shell: SHELL_BIN,
        cols: rec.cols,
        rows: rec.rows,
      });
      return;
    }
    if (msg.type === "kill") {
      disposeTerminal(rec);
    }
  });

  const detach = () => {
    rec.clients.delete(ws);
    if (rec.clients.size === 0) disposeTerminal(rec);
  };
  ws.on("close", detach);
  ws.on("error", detach);
}


const terminalWss = new WebSocketServer({ noServer: true });
export function attachTerminal(server, allowedHost) {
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
  if (!requestOriginAllowed(req, allowedHost)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    socket.destroy();
    return;
  }
  terminalWss.handleUpgrade(req, socket, head, (ws) => {
    void handleTerminalSocket(ws, url.searchParams);
  });
});
}
