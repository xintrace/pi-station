import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isNewerVersion } from "./versions.mjs";

const DEFAULT_PORT = 30142;
const PID_FILE_RE = /^(?:piweb|pi-station)-(\d+)\.pid$/;
const PID_FILE_PREFIX = "piweb";
const LEGACY_PID_PREFIX = "pi-station";

/** 解析命令行参数；不修改进程状态，便于单元测试 */
export function parseCli(argv) {
  const out = {
    command: "start",
    port: null,
    host: null,
    sessions: null,
    open: false,
    check: false,
    all: false,
    error: null,
  };
  let commandSet = false;

  const takeValue = (flag, inline, i) => {
    if (inline !== undefined) return { value: inline, next: i };
    const value = argv[i + 1];
    if (value === undefined) return { value: undefined, next: i };
    return { value, next: i + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") break;

    if (arg === "-h" || arg === "--help") {
      out.command = "help";
      return out;
    }
    if (arg === "-v" || arg === "--version") {
      out.command = "version";
      return out;
    }

    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);

    if (flag === "-p" || flag === "--port") {
      const { value, next } = takeValue(flag, inline, i);
      i = next;
      const port = Number(value);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        out.error = `--port requires a port number between 1 and 65535`;
        return out;
      }
      out.port = port;
      continue;
    }
    if (flag === "-H" || flag === "--host") {
      const { value, next } = takeValue(flag, inline, i);
      i = next;
      if (!value) {
        out.error = `--host requires a value`;
        return out;
      }
      out.host = value;
      continue;
    }
    if (flag === "--sessions") {
      const { value, next } = takeValue(flag, inline, i);
      i = next;
      if (!value) {
        out.error = `--sessions requires a directory`;
        return out;
      }
      out.sessions = resolve(value);
      continue;
    }
    if (arg === "--open") {
      out.open = true;
      continue;
    }
    if (arg === "--no-open") {
      out.open = false;
      continue;
    }
    if (arg === "--check") {
      out.check = true;
      continue;
    }
    if (arg === "--all") {
      out.all = true;
      continue;
    }
    if (arg.startsWith("-")) {
      out.error = `unknown option: ${arg}`;
      return out;
    }

    if (!commandSet) {
      const cmd = arg.toLowerCase();
      if (cmd === "start" || cmd === "serve") {
        out.command = "start";
        commandSet = true;
        continue;
      }
      if (cmd === "status" || cmd === "stop" || cmd === "open" || cmd === "update" || cmd === "help" || cmd === "version") {
        out.command = cmd;
        commandSet = true;
        continue;
      }
      out.error = `unknown command: ${arg}`;
      return out;
    }
    out.error = `unexpected argument: ${arg}`;
    return out;
  }

  if (out.check && out.command !== "update") {
    out.error = `--check is only valid with 'update'`;
  }
  if (out.all && out.command !== "stop") {
    out.error = `--all is only valid with 'stop'`;
  }
  return out;
}

export function helpText() {
  return `Usage: piweb [command] [options]
       pis [command] [options]

Local web UI for the pi coding agent.

Commands:
  (default), start, serve   Start the server
  status                    Show running piweb servers
  stop [--port N] [--all]   Stop a running server
  open [--port N]           Open the running server in the browser
  update [--check]          Update the global npm install, or only check
  version, -v, --version    Print the installed version
  help, -h, --help          Show this help

Options:
  -p, --port <port>         Listen port (default: 30142, or PIWEB_PORT)
  -H, --host <host>         Listen host (default: 127.0.0.1, or PIWEB_HOST)
      --sessions <dir>      Sessions root (default: ~/.pi/agent/sessions)
      --open                Open the browser after the server starts
      --no-open             Do not open the browser (default)

Environment:
  PIWEB_PORT, PIWEB_HOST, PIWEB_SESSIONS, PIWEB_PI_BIN,
  PI_CODING_AGENT_DIR
  (legacy PI_STATION_* variables are still accepted as fallbacks)`;
}

export function readPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function resolveAgentDir() {
  return resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
}

function defaultPort() {
  return Number(process.env.PIWEB_PORT ?? process.env.PI_STATION_PORT ?? DEFAULT_PORT);
}

/** 可访问的展示地址：把通配监听地址还原为本机回环地址 */
function displayHost(host) {
  return host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
}

export function writePidRecordSync(agentDir, { port, host, version }) {
  try {
    mkdirSync(agentDir, { recursive: true });
  } catch {
    // 目录创建失败时仍尝试写入；失败就放弃 pid 记录，不影响服务启动
  }
  const file = join(agentDir, `${PID_FILE_PREFIX}-${port}.pid`);
  const data = {
    pid: process.pid,
    port,
    host,
    version: version ?? null,
    startedAt: new Date().toISOString(),
  };
  try {
    writeFileSync(file, `${JSON.stringify(data)}\n`, "utf8");
  } catch {
    // pid 文件只是 status/stop 的辅助信息，写入失败不阻塞启动
  }
  // 旧版本 pi-station 写下的 pid 文件已由新的 piweb-<port>.pid 取代
  try {
    unlinkSync(join(agentDir, `${LEGACY_PID_PREFIX}-${port}.pid`));
  } catch {
    // 不存在
  }
}

export function removePidRecord(agentDir, port) {
  for (const prefix of [PID_FILE_PREFIX, LEGACY_PID_PREFIX]) {
    try {
      unlinkSync(join(agentDir, `${prefix}-${port}.pid`));
    } catch {
      // 已不存在
    }
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

async function probeHealth(host, port) {
  try {
    const res = await fetch(`http://${displayHost(host)}:${port}/api/health`, {
      signal: AbortSignal.timeout(1200),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 读取 pid 文件并过滤掉已退出 / 不是 piweb 的进程（兼容旧版 pi-station-<port>.pid） */
async function listRunning(agentDir) {
  let names = [];
  try {
    names = readdirSync(agentDir);
  } catch {
    return [];
  }
  const running = [];
  const seenPorts = new Set();
  // 同一端口若同时存在新旧 pid 文件，优先采用新的 piweb-<port>.pid
  const pidFiles = names
    .filter((name) => PID_FILE_RE.test(name))
    .sort((a, b) => Number(!a.startsWith(`${PID_FILE_PREFIX}-`)) - Number(!b.startsWith(`${PID_FILE_PREFIX}-`)));
  for (const name of pidFiles) {
    const m = PID_FILE_RE.exec(name);
    if (!m) continue;
    const port = Number(m[1]);
    if (seenPorts.has(port)) continue;
    let rec = null;
    try {
      rec = JSON.parse(readFileSync(join(agentDir, name), "utf8"));
    } catch {
      continue;
    }
    const pid = Number(rec?.pid);
    if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) {
      try {
        unlinkSync(join(agentDir, name));
      } catch {}
      continue;
    }
    const host = typeof rec?.host === "string" && rec.host ? rec.host : "127.0.0.1";
    if (!(await probeHealth(host, port))) continue;
    seenPorts.add(port);
    running.push({
      pid,
      port,
      host: displayHost(host),
      url: `http://${displayHost(host)}:${port}`,
      version: rec?.version ?? null,
    });
  }
  running.sort((a, b) => a.port - b.port);
  return running;
}

export function openBrowser(url) {
  let cmd;
  let args;
  if (process.platform === "darwin") {
    cmd = "open";
    args = [url];
  } else if (process.platform === "win32") {
    cmd = "cmd";
    args = ["/c", "start", "", url];
  } else {
    cmd = "xdg-open";
    args = [url];
  }
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function statusCommand() {
  const running = await listRunning(resolveAgentDir());
  if (!running.length) {
    console.log("piweb is not running.");
    return 0;
  }
  for (const inst of running) {
    const version = inst.version ? `  v${inst.version}` : "";
    console.log(`running  ${inst.url}  pid=${inst.pid}${version}`);
  }
  return 0;
}

async function stopCommand(cli) {
  const agentDir = resolveAgentDir();
  let targets = await listRunning(agentDir);
  if (!cli.all) {
    const port = cli.port ?? defaultPort();
    targets = targets.filter((t) => t.port === port);
  }
  if (!targets.length) {
    console.log("piweb is not running.");
    return 1;
  }
  for (const t of targets) {
    try {
      process.kill(t.pid, "SIGTERM");
    } catch {
      // 进程可能刚好退出
    }
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && targets.some((t) => isAlive(t.pid))) {
    await sleep(100);
  }
  let failed = false;
  for (const t of targets) {
    if (isAlive(t.pid)) {
      console.error(`failed to stop ${t.url} (pid ${t.pid})`);
      failed = true;
    } else {
      removePidRecord(agentDir, t.port);
      console.log(`stopped ${t.url} (pid ${t.pid})`);
    }
  }
  return failed ? 1 : 0;
}

async function openCommand(cli) {
  const running = await listRunning(resolveAgentDir());
  const port = cli.port ?? defaultPort();
  let target = cli.port !== null ? running.find((t) => t.port === port) : running.find((t) => t.port === port) ?? running[0];
  if (!target) {
    console.error(
      cli.port !== null
        ? `piweb is not running on port ${cli.port}. Start it with: piweb --port ${cli.port}`
        : "piweb is not running. Start it with: piweb",
    );
    return 1;
  }
  if (openBrowser(target.url)) console.log(`opening ${target.url}`);
  else console.log(target.url);
  return 0;
}

async function updateCommand(cli, currentVersion) {
  if (cli.check) {
    let latest;
    try {
      const res = await fetch("https://registry.npmjs.org/@xintrace%2Fpiweb/latest", {
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`npm registry returned ${res.status}`);
      latest = (await res.json())?.version;
    } catch (e) {
      console.error(`failed to check for updates: ${e?.message ?? e}`);
      return 1;
    }
    if (latest && isNewerVersion(latest, currentVersion)) {
      console.log(`${currentVersion} -> ${latest} available. Run: piweb update`);
    } else {
      console.log(`piweb ${currentVersion} is up to date.`);
    }
    return 0;
  }
  console.log(`Updating piweb from ${currentVersion}...`);
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  return new Promise((resolvePromise) => {
    const child = spawn(npm, ["install", "-g", "@xintrace/piweb@latest"], { stdio: "inherit" });
    child.on("error", (e) => {
      console.error(`failed to run npm: ${e?.message ?? e}`);
      resolvePromise(1);
    });
    child.on("exit", (code) => resolvePromise(typeof code === "number" ? code : 1));
  });
}

/**
 * 处理不启动服务的子命令（help / version / status / stop / open / update）。
 * 返回退出码；返回 null 表示应继续启动服务器。
 */
export async function runCliCommand(cli, { version }) {
  switch (cli.command) {
    case "help":
      console.log(helpText());
      return 0;
    case "version":
      console.log(version);
      return 0;
    case "status":
      return statusCommand(cli);
    case "stop":
      return stopCommand(cli);
    case "open":
      return openCommand(cli);
    case "update":
      return updateCommand(cli, version);
    default:
      return null;
  }
}
