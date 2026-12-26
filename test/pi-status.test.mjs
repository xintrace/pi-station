import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

async function waitHealthy(base, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return true;
    } catch {
      // 等待服务启动
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function startServer({ port, temp, piBin }) {
  const sessionsRoot = join(temp, "sessions");
  const agentDir = join(temp, "agent");
  const work = join(temp, "work");
  await mkdir(sessionsRoot, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await mkdir(work, { recursive: true });
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PIWEB_PORT: String(port),
      PIWEB_SESSIONS: sessionsRoot,
      PI_CODING_AGENT_DIR: agentDir,
      PIWEB_PI_BIN: piBin,
    },
    stdio: "ignore",
  });
  const base = `http://127.0.0.1:${port}`;
  const healthy = await waitHealthy(base);
  return { child, base, healthy, work, agentDir };
}

/** 从 SSE 响应中读取全部数据，直到匹配 predicate 或超时 */
async function readSseUntil(res, predicate, timeoutMs = 3000) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const result = await Promise.race([
        reader.read(),
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), Math.max(1, deadline - Date.now()))),
      ]);
      if (result.timeout || result.done) break;
      buffer += decoder.decode(result.value, { stream: true });
      if (predicate(buffer)) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return buffer;
}

test("未安装 pi：状态检测与新建会话/发送消息快速失败", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "piweb-no-pi-"));
  const missingPi = join(temp, "missing-pi");
  const server = await startServer({ port: 39170, temp, piBin: missingPi });
  t.after(async () => {
    server.child.kill();
    await rm(temp, { recursive: true, force: true });
  });
  assert.ok(server.healthy, "未安装 pi 时服务也应正常启动");
  const { base, work } = server;

  await t.test("GET /api/pi-status 返回不可用状态与中文提示", async () => {
    const res = await fetch(`${base}/api/pi-status`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.available, false);
    assert.equal(body.bin, missingPi);
    assert.match(body.error, /未找到 pi 可执行文件/);
    assert.match(body.error, /PIWEB_PI_BIN/);
  });

  await t.test("POST /api/sessions/new 立即返回 503 而不是一直等待", async () => {
    const started = Date.now();
    const res = await fetch(`${base}/api/sessions/new`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: work }),
    });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, "PI_UNAVAILABLE");
    assert.match(body.error, /未找到 pi 可执行文件/);
    assert.ok(elapsed < 2000, `应快速失败，实际耗时 ${elapsed}ms`);
  });

  await t.test("POST /api/rpc/command 立即失败而不是 30 秒超时", async () => {
    const started = Date.now();
    const res = await fetch(`${base}/api/rpc/command`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        cwd: work,
        sessionFile: `new:${work}:1`,
        command: { type: "prompt", message: "hello" },
      }),
    });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, "PI_UNAVAILABLE");
    assert.ok(elapsed < 2000, `应快速失败，实际耗时 ${elapsed}ms`);
  });

  await t.test("SSE host_error 带 PI_UNAVAILABLE 与中文提示", async () => {
    const ac = new AbortController();
    const events = await fetch(`${base}/api/rpc/events`, { signal: ac.signal });
    assert.equal(events.status, 200);
    const pending = fetch(`${base}/api/rpc/command`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        cwd: work,
        sessionFile: `new:${work}:sse`,
        command: { type: "get_state" },
      }),
    });
    const text = await readSseUntil(
      events,
      (buf) => buf.includes("host_error") && buf.includes("PI_UNAVAILABLE"),
    );
    await pending;
    ac.abort();
    assert.match(text, /host_error/);
    assert.match(text, /PI_UNAVAILABLE/);
    assert.match(text, /未找到 pi 可执行文件/);
  });

  await t.test("管理接口安装插件也返回 503 与可读错误", async () => {
    const res = await fetch(`${base}/api/manage/package/install`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "npm:pi-test" }),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, "PI_UNAVAILABLE");
    assert.match(body.error, /未找到 pi 可执行文件/);
  });
});

test("pi 安装后：状态接口与新建会话恢复可用", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "piweb-pi-ready-"));
  const piBin = join(temp, "late-pi");
  const server = await startServer({ port: 39171, temp, piBin });
  t.after(async () => {
    server.child.kill();
    await rm(temp, { recursive: true, force: true });
  });
  assert.ok(server.healthy);
  const { base, work } = server;

  const before = await fetch(`${base}/api/pi-status`).then((r) => r.json());
  assert.equal(before.available, false);

  // 运行期间「安装」pi（写入一个只响应 --version 的桩脚本），无需重启 piweb
  await writeFile(
    piBin,
    [
      "#!/usr/bin/env node",
      'if (process.argv.includes("--version")) {',
      '  process.stdout.write("9.9.9\\n");',
      "  process.exit(0);",
      "}",
      "process.stdin.resume();",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  await chmod(piBin, 0o755);

  const after = await fetch(`${base}/api/pi-status?force=1`).then((r) => r.json());
  assert.equal(after.available, true);
  assert.equal(after.version, "9.9.9");
  assert.equal(after.error, null);

  const created = await fetch(`${base}/api/sessions/new`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd: work }),
  });
  assert.equal(created.status, 200);
  const body = await created.json();
  assert.match(body.key, /^new:/);
});
