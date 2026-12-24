import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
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
    { type: "message", id: "e2", parentId: "e1", message: { role: "assistant", content: [{ type: "text", text: "hi there" }], timestamp: 1798000001000 } },
  ];
  await writeFile(sessionFile, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PI_STATION_PORT: String(PORT),
      PI_STATION_SESSIONS: sessionsRoot,
      PI_CODING_AGENT_DIR: agentDir,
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

  await t.test("路径穿越不会读取 dist 之外的文件", async () => {
    const res = await fetch(`${BASE}/%2e%2e%2f%2e%2e%2fetc%2fhosts`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes("<!doctype html>") || text.includes("<!DOCTYPE html>"));
  });
});
