import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PORT = 39155;
const BASE = `http://127.0.0.1:${PORT}`;

async function waitHealthy(timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return true;
    } catch {
      // 等待服务启动
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

test("server: 安全校验、ETag 与崩溃兜底", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-station-test-"));
  const sessionsRoot = join(temp, "sessions");
  const agentDir = join(temp, "agent");
  const projectDir = join(sessionsRoot, "--tmp-project--");
  await mkdir(projectDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const sessionFile = join(projectDir, "2026-12-24T00-00-00-000Z_test1.jsonl");
  const lines = [
    { type: "session", id: "test-session-1", timestamp: "2026-12-24T00:00:00.000Z", cwd: "/tmp" },
    { type: "message", id: "e1", parentId: null, message: { role: "user", content: [{ type: "text", text: "hello" }, { type: "image", data: PNG_BASE64, mimeType: "image/png" }], timestamp: 1798000000000 } },
    {
      type: "message",
      id: "e2",
      parentId: "e1",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "hi there" }],
        timestamp: 1798000001000,
        durationMs: 1200,
        usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.001 } },
      },
    },
  ];
  await writeFile(sessionFile, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  // 假的 pi RPC 进程：逐行读命令并回显成功响应，用于测试大请求体（图片）转发
  const mockPi = join(temp, "mock-pi.mjs");
  await writeFile(
    mockPi,
    `#!/usr/bin/env node\nimport { createInterface } from "node:readline";\nconst rl = createInterface({ input: process.stdin });\nrl.on("line", (line) => {\n  if (!line.trim()) return;\n  const cmd = JSON.parse(line);\n  process.stdout.write(JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: true }) + "\\n");\n});\n`,
    { mode: 0o755 },
  );

  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PI_STATION_PORT: String(PORT),
      PI_STATION_SESSIONS: sessionsRoot,
      PI_CODING_AGENT_DIR: agentDir,
      PI_STATION_PI_BIN: mockPi,
    },
    stdio: "ignore",
  });
  t.after(async () => {
    child.kill();
    await rm(temp, { recursive: true, force: true });
  });

  assert.ok(await waitHealthy(), "服务应在 5 秒内启动");

  await t.test("非法 URL 编码返回 400 且进程不崩溃", async () => {
    const res = await fetch(`${BASE}/%E0%A4%A`);
    assert.equal(res.status, 400);
    const health = await fetch(`${BASE}/api/health`);
    assert.equal(health.status, 200);
  });

  await t.test("跨站 Origin 被拒绝", async () => {
    const res = await fetch(`${BASE}/api/sessions/archive`, {
      method: "POST",
      headers: { "content-type": "application/json", Origin: "http://evil.example" },
      body: JSON.stringify({ id: "test-session-1", archived: true }),
    });
    assert.equal(res.status, 403);
  });

  await t.test("Sec-Fetch-Site: cross-site 被拒绝", async () => {
    const res = await fetch(`${BASE}/api/sessions/archive`, {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
      body: JSON.stringify({ id: "test-session-1", archived: true }),
    });
    assert.equal(res.status, 403);
  });

  await t.test("text/plain 请求体被拒绝", async () => {
    const res = await fetch(`${BASE}/api/sessions/archive`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ id: "test-session-1", archived: true }),
    });
    assert.notEqual(res.status, 200);
  });

  await t.test("同源 JSON 请求成功", async () => {
    const res = await fetch(`${BASE}/api/sessions/archive`, {
      method: "POST",
      headers: { "content-type": "application/json", Origin: BASE },
      body: JSON.stringify({ id: "test-session-1", archived: true }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.archived, true);
  });

  await t.test("会话详情支持 ETag 与 304", async () => {
    const res = await fetch(`${BASE}/api/sessions/test-session-1`);
    assert.equal(res.status, 200);
    const etag = res.headers.get("etag");
    assert.ok(etag, "应返回 ETag");
    const detail = await res.json();
    assert.equal(detail.entries.length, 2);
    assert.equal(detail.entries[1].message.durationMs, 1200, "会话详情应透传模型请求耗时 durationMs");
    assert.equal(detail.usageTotals.input, 10, "会话详情应聚合当前分支 token 输入");
    assert.equal(detail.usageTotals.output, 5, "会话详情应聚合当前分支 token 输出");
    assert.equal(detail.usageTotals.totalTokens, 15, "会话详情应聚合当前分支总 token");
    assert.equal(detail.usageTotals.cost, 0.001, "会话详情应聚合当前分支费用");
    const cached = await fetch(`${BASE}/api/sessions/test-session-1`, { headers: { "if-none-match": etag } });
    assert.equal(cached.status, 304);
  });

  await t.test("会话图片可按条目读取并支持 304", async () => {
    const detail = await fetch(`${BASE}/api/sessions/test-session-1`).then((r) => r.json());
    const imageBlock = detail.entries[0].message.content.find((b) => b.type === "image");
    assert.ok(imageBlock?.src, "会话详情应提供图片读取地址");
    const res = await fetch(`${BASE}${imageBlock.src}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    const buf = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(buf, Buffer.from(PNG_BASE64, "base64"));
    const etag = res.headers.get("etag");
    assert.ok(etag, "图片响应应带 ETag");
    const cached = await fetch(`${BASE}${imageBlock.src}`, { headers: { "if-none-match": etag } });
    assert.equal(cached.status, 304);
  });

  await t.test("静态资源支持 gzip 压缩且不返回 404", async () => {
    const html = await fetch(`${BASE}/`).then((r) => r.text());
    const asset = html.match(/\/assets\/[^"']+\.js/)?.[0];
    assert.ok(asset, "dist/index.html 应引用打包后的 JS");
    const plain = await fetch(`${BASE}${asset}`);
    assert.equal(plain.status, 200);
    const zipped = await fetch(`${BASE}${asset}`, { headers: { "accept-encoding": "gzip" } });
    assert.equal(zipped.status, 200);
    assert.equal(zipped.headers.get("content-encoding"), "gzip");
  });

  await t.test("上传文件保存到 uploads 目录并清洗文件名", async () => {
    const res = await fetch(`${BASE}/api/upload?name=${encodeURIComponent("../../notes/hello.txt")}`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello upload",
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.name, "hello.txt");
    assert.equal(body.size, 12);
    assert.equal(body.binary, false);
    assert.equal(body.text, "hello upload");
    assert.ok(body.path.startsWith(join(agentDir, "pi-station-uploads")), "文件应保存到 agent 的 uploads 目录");
    assert.equal(await (await import("node:fs/promises")).readFile(body.path, "utf8"), "hello upload");
  });

  await t.test("RPC 命令可携带超过 512KB 的图片数据", async () => {
    const bigImage = "A".repeat(1024 * 1024);
    const res = await fetch(`${BASE}/api/rpc/command`, {
      method: "POST",
      headers: { "content-type": "application/json", Origin: BASE },
      body: JSON.stringify({
        cwd: projectDir,
        command: {
          id: "prompt-1",
          type: "prompt",
          message: "看看这张图",
          images: [{ type: "image", data: bigImage, mimeType: "image/png" }],
        },
      }),
    });
    assert.equal(res.status, 200, "1MB 图片请求体不应被 512KB 上限拒绝");
    const body = await res.json();
    assert.equal(body.success, true);
  });

  await t.test("请求体超限时返回错误响应而不是断开连接", async () => {
    const res = await fetch(`${BASE}/api/sessions/archive`, {
      method: "POST",
      headers: { "content-type": "application/json", Origin: BASE },
      body: JSON.stringify({ id: "x", pad: "A".repeat(700 * 1024) }),
    });
    const body = await res.json();
    assert.notEqual(res.status, 200);
    assert.match(String(body.error), /body too large/);
  });

  await t.test("路径穿越不会读取 dist 之外的文件", async () => {
    const res = await fetch(`${BASE}/%2e%2e%2f%2e%2e%2fetc%2fhosts`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes("<!doctype html>") || text.includes("<!DOCTYPE html>"));
  });

  await t.test("新建会话返回 pi 默认模型与思考强度，且已信任项目级配置可覆盖", async () => {
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "kimi", defaultModel: "kimi-k2", defaultThinkingLevel: "low" }) + "\n",
    );
    const create = () =>
      fetch(`${BASE}/api/sessions/new`, {
        method: "POST",
        headers: { "content-type": "application/json", Origin: BASE },
        body: JSON.stringify({ cwd: projectDir }),
      });
    const res = await create();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.model, "kimi/kimi-k2");
    assert.equal(body.thinkingLevel, "low");
    assert.ok(body.key, "应返回新会话 host key");

    await writeFile(join(agentDir, "trust.json"), JSON.stringify({ [await realpath(projectDir)]: true }) + "\n");
    await mkdir(join(projectDir, ".pi"), { recursive: true });
    await writeFile(
      join(projectDir, ".pi", "settings.json"),
      JSON.stringify({
        defaultProvider: "openai",
        defaultModel: "gpt-5",
        modelThinkingLevels: { "openai/gpt-5": "high" },
      }) + "\n",
    );
    const res2 = await create();
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.model, "openai/gpt-5");
    assert.equal(body2.thinkingLevel, "high");

    // 未配置 defaultThinkingLevel 时回退 pi 默认档位 medium，避免新会话等待加载
    await rm(join(projectDir, ".pi", "settings.json"), { force: true });
    await rm(join(agentDir, "trust.json"), { force: true });
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "kimi", defaultModel: "kimi-k2" }) + "\n");
    const res3 = await create();
    assert.equal(res3.status, 200);
    const body3 = await res3.json();
    assert.equal(body3.model, "kimi/kimi-k2");
    assert.equal(body3.thinkingLevel, "medium");
  });
});

test("server: settings 扩展字段校验与项目信任接口", async (t) => {
  const port = 39156;
  const base = `http://127.0.0.1:${port}`;
  const temp = await mkdtemp(join(tmpdir(), "pi-station-cfg-test-"));
  const agentDir = join(temp, "agent");
  const projectDir = join(temp, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PI_STATION_PORT: String(port),
      PI_STATION_SESSIONS: join(temp, "sessions"),
      PI_CODING_AGENT_DIR: agentDir,
    },
    stdio: "ignore",
  });
  t.after(async () => {
    child.kill();
    await rm(temp, { recursive: true, force: true });
  });

  const start = Date.now();
  let healthy = false;
  while (Date.now() - start < 5000) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) { healthy = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(healthy, "服务应在 5 秒内启动");

  const putSettings = (scope, settings) => fetch(`${base}/api/config/settings`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scope, cwd: projectDir, settings }),
  });

  await t.test("transport / httpIdleTimeoutMs 校验与项目级 httpProxy 限制", async () => {
    assert.equal((await putSettings("user", { transport: "sse", httpIdleTimeoutMs: "disabled" })).status, 200);
    assert.equal((await putSettings("user", { transport: "carrier-pigeon" })).status, 400);
    assert.equal((await putSettings("user", { httpIdleTimeoutMs: -100 })).status, 400);
    assert.equal((await putSettings("user", { httpIdleTimeoutMs: "sometimes" })).status, 400);
    assert.equal((await putSettings("project", { httpProxy: "http://127.0.0.1:7890" })).status, 400);
    assert.equal((await putSettings("user", { httpProxy: "http://127.0.0.1:7890" })).status, 200);
  });

  await t.test("信任项目后写入 trust.json 并在配置接口反映", async () => {
    await writeFile(join(agentDir, "trust.json"), JSON.stringify({ "/other/path": false }) + "\n");
    const before = await fetch(`${base}/api/config/settings?cwd=${encodeURIComponent(projectDir)}`).then((r) => r.json());
    assert.equal(before.trust, null);

    const res = await fetch(`${base}/api/config/trust`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: projectDir }),
    });
    assert.equal(res.status, 200);

    const after = await fetch(`${base}/api/config/settings?cwd=${encodeURIComponent(projectDir)}`).then((r) => r.json());
    assert.equal(after.trust, true);
    const trustData = JSON.parse(await (await import("node:fs/promises")).readFile(join(agentDir, "trust.json"), "utf8"));
    assert.equal(Object.values(trustData).filter((v) => v === false).length, 1, "原有其它目录的信任记录应保留");
  });
});
