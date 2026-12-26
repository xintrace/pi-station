import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseGitHubSource } from "../server/skills-install.mjs";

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
  // 假的 pi RPC 进程：逐行读命令；维护模型/思考状态以模拟 enabledModels 首项抢占初始模型
  const mockPi = join(temp, "mock-pi.mjs");
  await writeFile(
    mockPi,
    [
      '#!/usr/bin/env node',
      'import { createInterface } from "node:readline";',
      'let curModel = { provider: "openai", id: "scoped-first" };',
      'let curThinking = "high";',
      'const rl = createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const cmd = JSON.parse(line);',
      '  let out = { type: "response", id: cmd.id, command: cmd.type, success: true };',
      '  if (cmd.type === "get_state") {',
      '    out.data = { model: curModel, thinkingLevel: curThinking };',
      '    // 模拟 pi 初始化耗时：新会话接口不应等待 get_state 响应',
      '    setTimeout(() => process.stdout.write(JSON.stringify(out) + "\\n"), 400);',
      '    return;',
      '  } else if (cmd.type === "set_model") {',
      '    if (cmd.modelId === "missing-model") out = { type: "response", id: cmd.id, command: cmd.type, success: false, error: "Model not found" };',
      '    else { curModel = { provider: cmd.provider, id: cmd.modelId }; out.data = curModel; }',
      '  } else if (cmd.type === "set_thinking_level") {',
      '    curThinking = cmd.level;',
      '  }',
      '  process.stdout.write(JSON.stringify(out) + "\\n");',
      '});',
      '',
    ].join("\n"),
    { mode: 0o755 },
  );

  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PIWEB_PORT: String(PORT),
      PIWEB_SESSIONS: sessionsRoot,
      PI_CODING_AGENT_DIR: agentDir,
      PIWEB_PI_BIN: mockPi,
    },
    stdio: "ignore",
  });
  t.after(async () => {
    child.kill();
    await rm(temp, { recursive: true, force: true });
  });

  assert.ok(await waitHealthy(), "服务应在 5 秒内启动");

  await t.test("/api/health 返回会话目录、主目录与默认 cwd", async () => {
    const res = await fetch(`${BASE}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.sessionsRoot, sessionsRoot);
    assert.equal(typeof body.homeDir, "string");
    assert.ok(body.homeDir.length > 0);
    assert.equal(typeof body.defaultCwd, "string");
    assert.ok(body.defaultCwd.length > 0);
  });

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

  await t.test("删除会话支持未归档会话（项目批量删除）", async () => {
    const file2 = join(projectDir, "2026-12-24T00-00-01-000Z_test2.jsonl");
    await writeFile(file2, `${JSON.stringify({ type: "session", id: "test-session-2", cwd: "/tmp" })}\n`);
    const res = await fetch(`${BASE}/api/sessions/delete`, {
      method: "POST",
      headers: { "content-type": "application/json", Origin: BASE },
      body: JSON.stringify({ ids: ["test-session-2"] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.deleted, ["test-session-2"]);
    assert.deepEqual(body.failed, []);
    const list = await fetch(`${BASE}/api/sessions`).then((r) => r.json());
    assert.ok(!list.some((s) => s.id === "test-session-2"));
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

  await t.test("会话详情支持按文件路径读取，未知或越界路径返回 404", async () => {
    const byFile = await fetch(`${BASE}/api/sessions/${encodeURIComponent(sessionFile)}`);
    assert.equal(byFile.status, 200);
    const detail = await byFile.json();
    assert.equal(detail.id, "test-session-1");

    const missing = await fetch(`${BASE}/api/sessions/not-a-session`);
    assert.equal(missing.status, 404);

    const outsideFile = join(temp, "outside.jsonl");
    await writeFile(outsideFile, `${JSON.stringify({ type: "session", id: "outside", cwd: "/tmp" })}\n`);
    const outside = await fetch(`${BASE}/api/sessions/${encodeURIComponent(outsideFile)}`);
    assert.equal(outside.status, 404);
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

  await t.test("新建会话立即返回 key，不等待 pi 初始化和模型选择", async () => {
    // settings.json 里即使配置了 kimi/k2 + low，pi 进程实际选择了什么（mock 为 openai/scoped-first + high）
    // 由 pi 自己决定；新会话接口不等待 get_state（mock 延迟 400ms 响应），立即返回 key，
    // 前端拿到 key 后异步 rpcState 回填真实状态。
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "kimi", defaultModel: "kimi-k2", defaultThinkingLevel: "low" }) + "\n",
    );
    const started = Date.now();
    const res = await fetch(`${BASE}/api/sessions/new`, {
      method: "POST",
      headers: { "content-type": "application/json", Origin: BASE },
      body: JSON.stringify({ cwd: projectDir }),
    });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.key, "应返回新会话 host key");
    assert.equal(body.model, undefined, "新会话接口不应等待 get_state 返回模型");
    assert.ok(elapsed < 300, `应立即返回（实际 ${elapsed}ms）`);

    // pi 自身选定的模型与思考强度仍可通过 RPC 读取（piweb 不做二次 set_model 干预）
    const state = await fetch(`${BASE}/api/rpc/command`, {
      method: "POST",
      headers: { "content-type": "application/json", Origin: BASE },
      body: JSON.stringify({
        cwd: projectDir,
        sessionFile: body.key,
        command: { id: "new-session-state", type: "get_state" },
      }),
    }).then((r) => r.json());
    assert.equal(state.data?.model?.provider, "openai");
    assert.equal(state.data?.model?.id, "scoped-first");
    assert.equal(state.data?.thinkingLevel, "high");
  });
});

test("server: settings 扩展字段校验与项目信任接口", async (t) => {
  const port = 39169;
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
      PIWEB_PORT: String(port),
      PIWEB_SESSIONS: join(temp, "sessions"),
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

test("skills-install: GitHub 地址解析", () => {
  const repo = parseGitHubSource("https://github.com/anthropics/skills");
  assert.equal(repo.cloneUrl, "https://github.com/anthropics/skills.git");
  assert.equal(repo.branch, null);
  assert.equal(repo.subpath, "");

  const tree = parseGitHubSource("https://github.com/anthropics/skills/tree/main/skills/pdf");
  assert.equal(tree.branch, "main");
  assert.equal(tree.subpath, "skills/pdf");

  const blob = parseGitHubSource("https://github.com/anthropics/skills/blob/main/skills/pdf/SKILL.md");
  assert.equal(blob.subpath, "skills/pdf");

  const short = parseGitHubSource("anthropics/skills");
  assert.equal(short.cloneUrl, "https://github.com/anthropics/skills.git");

  assert.throws(() => parseGitHubSource("https://gitlab.com/foo/bar"), /github\.com/);
  assert.throws(() => parseGitHubSource("https://github.com/foo/bar/issues/1"), /不支持的 GitHub 链接格式/);
  assert.throws(() => parseGitHubSource("file:///tmp/skill"), /仅支持 GitHub/);
});

test("server: 技能扫描与本地安装接口", async (t) => {
  const port = 39157;
  const base = `http://127.0.0.1:${port}`;
  const temp = await mkdtemp(join(tmpdir(), "pi-station-skill-test-"));
  const agentDir = join(temp, "agent");
  const projectDir = join(temp, "project");
  const localSource = join(temp, "local-skills");
  await mkdir(agentDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(join(localSource, "alpha", "scripts"), { recursive: true });
  await mkdir(join(localSource, "nested", "gamma"), { recursive: true });
  await mkdir(join(localSource, "bad"), { recursive: true });
  const alphaSkill = "---\nname: alpha\ndescription: Alpha skill for testing\n---\n\n# Alpha\n";
  await writeFile(join(localSource, "alpha", "SKILL.md"), alphaSkill);
  await writeFile(join(localSource, "alpha", "scripts", "run.sh"), "#!/bin/sh\necho alpha\n");
  await writeFile(join(localSource, "nested", "gamma", "SKILL.md"), "---\nname: gamma\ndescription: Gamma nested skill\n---\n");
  await writeFile(join(localSource, "bad", "SKILL.md"), "---\nname: bad\n---\n");

  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PIWEB_PORT: String(port),
      PIWEB_SESSIONS: join(temp, "sessions"),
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

  const post = (path, body) => fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  await t.test("扫描本地目录返回有效与无效技能", async () => {
    const res = await post("/api/manage/skill/scan", { source: "local", target: localSource, cwd: projectDir });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.source, "local");
    assert.equal(body.token, null);
    assert.equal(body.skills.length, 3);
    const alpha = body.skills.find((s) => s.relative === "alpha");
    assert.equal(alpha.valid, true);
    assert.equal(alpha.name, "alpha");
    assert.equal(alpha.description, "Alpha skill for testing");
    const gamma = body.skills.find((s) => s.relative === "nested/gamma");
    assert.equal(gamma.valid, true);
    const bad = body.skills.find((s) => s.relative === "bad");
    assert.equal(bad.valid, false);
    assert.match(bad.error, /description/);
  });

  await t.test("扫描单个 SKILL.md 文件", async () => {
    const res = await post("/api/manage/skill/scan", {
      source: "local",
      target: join(localSource, "alpha", "SKILL.md"),
      cwd: projectDir,
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.skills.length, 1);
    assert.equal(body.skills[0].relative, ".");
    assert.equal(body.skills[0].name, "alpha");
  });

  await t.test("本地安装到用户级并复制附带文件", async () => {
    const res = await post("/api/manage/skill/install", {
      source: "local",
      target: localSource,
      scope: "user",
      cwd: projectDir,
      select: ["alpha"],
      overwrite: false,
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.installed.map((i) => i.name), ["alpha"]);
    const installedDir = join(agentDir, "skills", "alpha");
    assert.equal(await readFile(join(installedDir, "SKILL.md"), "utf8"), alphaSkill);
    assert.equal(await readFile(join(installedDir, "scripts", "run.sh"), "utf8"), "#!/bin/sh\necho alpha\n");
    assert.deepEqual(await readdir(join(agentDir, "skills")), ["alpha"]);

    const overview = await fetch(`${base}/api/manage/overview?cwd=${encodeURIComponent(projectDir)}`).then((r) => r.json());
    assert.ok(overview.skills.some((s) => s.source === "user" && s.name === "alpha"), "总览应包含新安装的用户级技能");
  });

  await t.test("同名技能默认冲突，勾选覆盖后替换", async () => {
    const conflict = await post("/api/manage/skill/install", {
      source: "local",
      target: localSource,
      scope: "user",
      cwd: projectDir,
      select: ["alpha"],
      overwrite: false,
    });
    assert.equal(conflict.status, 409);
    const conflictBody = await conflict.json();
    assert.deepEqual(conflictBody.conflicts, ["alpha"]);
    assert.match(conflictBody.error, /已存在/);

    const updated = "---\nname: alpha\ndescription: Updated alpha skill\n---\n\n# Alpha v2\n";
    await writeFile(join(localSource, "alpha", "SKILL.md"), updated);
    const res = await post("/api/manage/skill/install", {
      source: "local",
      target: localSource,
      scope: "user",
      cwd: projectDir,
      select: ["alpha"],
      overwrite: true,
    });
    assert.equal(res.status, 200);
    assert.equal(await readFile(join(agentDir, "skills", "alpha", "SKILL.md"), "utf8"), updated);
    assert.deepEqual((await readdir(join(agentDir, "skills"))).sort(), ["alpha"], "不应残留临时或备份目录");
  });

  await t.test("安装到项目级技能目录", async () => {
    const res = await post("/api/manage/skill/install", {
      source: "local",
      target: localSource,
      scope: "project",
      cwd: projectDir,
      select: ["nested/gamma"],
      overwrite: false,
    });
    assert.equal(res.status, 200);
    const file = join(projectDir, ".pi", "skills", "gamma", "SKILL.md");
    assert.ok((await stat(file)).isFile());
  });

  await t.test("非法选择、缺失路径与项目级缺少 cwd 返回 400", async () => {
    const invalid = await post("/api/manage/skill/install", {
      source: "local",
      target: localSource,
      scope: "user",
      cwd: projectDir,
      select: ["bad"],
      overwrite: false,
    });
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json()).error, /不可安装/);

    const empty = await post("/api/manage/skill/install", {
      source: "local",
      target: localSource,
      scope: "user",
      cwd: projectDir,
      select: [],
      overwrite: false,
    });
    assert.equal(empty.status, 400);

    const missing = await post("/api/manage/skill/scan", {
      source: "local",
      target: join(temp, "not-exists"),
      cwd: projectDir,
    });
    assert.equal(missing.status, 400);
    assert.match((await missing.json()).error, /本地路径不存在/);

    const notSkillFile = await post("/api/manage/skill/scan", {
      source: "local",
      target: join(localSource, "alpha", "scripts", "run.sh"),
      cwd: projectDir,
    });
    assert.equal(notSkillFile.status, 400);
    assert.match((await notSkillFile.json()).error, /SKILL\.md/);

    const noCwd = await post("/api/manage/skill/install", {
      source: "local",
      target: localSource,
      scope: "project",
      cwd: null,
      select: ["nested/gamma"],
      overwrite: false,
    });
    assert.equal(noCwd.status, 400);
    assert.match((await noCwd.json()).error, /cwd/);
  });

  await t.test("GitHub 来源仅接受 github.com 仓库链接", async () => {
    const nonGh = await post("/api/manage/skill/scan", {
      source: "github",
      target: "https://gitlab.com/foo/bar",
      cwd: projectDir,
    });
    assert.equal(nonGh.status, 400);
    assert.match((await nonGh.json()).error, /github\.com/);

    const badLink = await post("/api/manage/skill/scan", {
      source: "github",
      target: "https://github.com/foo/bar/issues/1",
      cwd: projectDir,
    });
    assert.equal(badLink.status, 400);
    assert.match((await badLink.json()).error, /不支持的 GitHub 链接格式/);

    const expired = await post("/api/manage/skill/install", {
      source: "github",
      target: "https://github.com/foo/bar",
      token: "missing-token",
      scope: "user",
      cwd: projectDir,
      select: ["."],
      overwrite: false,
    });
    assert.equal(expired.status, 400);
    assert.match((await expired.json()).error, /过期/);
  });
});
