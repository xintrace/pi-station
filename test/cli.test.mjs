import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { parseCli } from "../server/cli.mjs";

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PORT = 39156;
const BASE = `http://127.0.0.1:${PORT}`;

async function runCli(args, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ["server.mjs", ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      timeout: 10000,
    });
    return { code: 0, stdout, stderr };
  } catch (e) {
    return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

test("cli: parseCli 解析子命令与选项", () => {
  assert.deepEqual(parseCli([]).command, "start");
  assert.equal(parseCli(["start"]).command, "start");
  assert.equal(parseCli(["serve"]).command, "start");
  assert.equal(parseCli(["status"]).command, "status");
  assert.equal(parseCli(["stop", "--all"]).all, true);
  assert.equal(parseCli(["update", "--check"]).check, true);
  assert.equal(parseCli(["-h"]).command, "help");
  assert.equal(parseCli(["--version"]).command, "version");
  assert.equal(parseCli(["status", "-v"]).command, "version");

  const p1 = parseCli(["--port", "30150"]);
  assert.equal(p1.port, 30150);
  assert.equal(parseCli(["--port=30151"]).port, 30151);
  assert.equal(parseCli(["-p", "30152"]).port, 30152);
  assert.equal(parseCli(["-H", "0.0.0.0"]).host, "0.0.0.0");
  assert.equal(parseCli(["--host=0.0.0.0"]).host, "0.0.0.0");
  assert.equal(parseCli(["--open"]).open, true);
  assert.equal(parseCli(["--open", "--no-open"]).open, false);
  assert.match(parseCli(["--sessions", "./tmp-sessions"]).sessions, /tmp-sessions$/);
});

test("cli: parseCli 拒绝非法输入", () => {
  for (const args of [
    ["--bogus"],
    ["nope"],
    ["--port"],
    ["--port", "abc"],
    ["--port", "0"],
    ["--port", "70000"],
    ["--check"],
    ["status", "--check"],
    ["start", "--all"],
    ["status", "extra"],
  ]) {
    assert.ok(parseCli(args).error, `应报错: ${args.join(" ")}`);
  }
});

test("cli: help 与 version 直接退出", async () => {
  const help = await runCli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: piweb/);
  assert.doesNotMatch(help.stdout, /\bpis\b/);
  assert.match(help.stdout, /status/);

  const version = await runCli(["--version"]);
  assert.equal(version.code, 0);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/);

  const bad = await runCli(["--bogus"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /unknown option/);
});

test("cli: status 与 stop 管理运行中的实例", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-station-cli-test-"));
  const agentDir = join(temp, "agent");
  await mkdir(agentDir, { recursive: true });
  const env = {
    PIWEB_PORT: String(PORT),
    PIWEB_SESSIONS: join(temp, "sessions"),
    PI_CODING_AGENT_DIR: agentDir,
  };

  const child = spawn(process.execPath, ["server.mjs", "--no-open"], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: "ignore",
  });
  t.after(async () => {
    child.kill();
    await rm(temp, { recursive: true, force: true });
  });

  const startDeadline = Date.now() + 5000;
  let healthy = false;
  while (Date.now() < startDeadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) {
        healthy = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(healthy, "服务应在 5 秒内启动");

  // pid 文件已写入
  assert.ok((await readdir(agentDir)).includes(`piweb-${PORT}.pid`));

  // 不指定端口时通过 PIWEB_PORT 找到实例
  const status = await runCli(["status"], env);
  assert.equal(status.code, 0);
  assert.match(status.stdout, new RegExp(`http://127\\.0\\.0\\.1:${PORT}`));
  assert.match(status.stdout, new RegExp(`pid=${child.pid}`));

  // 停止实例并确认进程退出、pid 文件删除
  const stop = await runCli(["stop"], env);
  assert.equal(stop.code, 0);
  assert.match(stop.stdout, /stopped/);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(child.exitCode !== null || child.signalCode !== null, "进程应已退出");
  assert.ok(!(await readdir(agentDir)).includes(`piweb-${PORT}.pid`), "pid 文件应被清理");

  const after = await runCli(["status"], env);
  assert.equal(after.code, 0);
  assert.match(after.stdout, /not running/);

  // 没有实例时 stop 返回非零
  const stopAgain = await runCli(["stop"], env);
  assert.equal(stopAgain.code, 1);
});
