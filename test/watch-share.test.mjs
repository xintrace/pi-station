import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createNetServer } from "node:net";
import WebSocket from "ws";

import { createWatchShare } from "../server/watch-share.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("watch-share manager: token 只存哈希、可重载持久化、过期与撤销生效、SSE 按会话过滤", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "piweb-watch-unit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let clock = 1_000_000;
  const buildInfo = async (link) => ({ title: link.label || "测试会话", expiresAt: link.expiresAt, entries: [{ type: "message" }] });
  const fetchLive = () => ({ running: true, live: { text: "partial", thinking: "", running: true, thinkingActive: true } });

  const mgr = createWatchShare({ agentDir: dir, buildInfo, fetchLive, now: () => clock, logger: { warn: () => {} } });
  await mgr.init();
  t.after(() => mgr.dispose());

  const sessionA = "/tmp/sessions/A.jsonl";
  const sessionB = "/tmp/sessions/B.jsonl";
  const a = await mgr.createLink({ sessionFile: sessionA, ttlSeconds: 60, label: "A 会话" });
  assert.ok(a.token.length >= 30);

  // 磁盘上只有哈希没有明文 token
  const onDisk = await readFile(join(dir, "piweb-watch-links.json"), "utf8");
  assert.ok(!onDisk.includes(a.token), "明文 token 绝不能写入磁盘");
  assert.ok(onDisk.includes("tokenHash"));

  const wrong = await mgr.redeem(a.token + "x", false);
  assert.equal(wrong, null);
  const good = await mgr.redeem(a.token, false);
  assert.ok(good.setCookie.includes("piweb_watch=") && good.setCookie.includes("HttpOnly"));
  assert.equal(good.info.title, "A 会话");

  // 模拟重启：新建 manager 实例从磁盘恢复后仍能兑换原 token
  const mgr2 = createWatchShare({ agentDir: dir, buildInfo, fetchLive, now: () => clock, logger: { warn: () => {} } });
  await mgr2.init();
  t.after(() => mgr2.dispose());
  assert.ok(await mgr2.redeem(a.token, false), "重启后原 token 仍可兑换");

  // cookie 沙箱识别与 session 绑定
  const cookieHeader = good.setCookie.split(";")[0];
  assert.equal(mgr.hasWatchCredential({ headers: { cookie: cookieHeader } }, null), true);
  assert.equal(mgr.hasWatchCredential({ headers: {} }, null), false);
  assert.ok(good.ticket && typeof good.ticket === "string");
  assert.ok(await mgr.getInfo({ headers: {} }, good.ticket), "无 cookie 仅凭 ticket 也应能取到围观信息");
  const info = await mgr.getInfo({ headers: { cookie: cookieHeader, "x-session-file": sessionB } });
  assert.ok(info, "带有效 cookie 能拿到信息");

  // SSE 事件只按 link 绑定的会话过滤（不发给其他会话）
  const written = [];
  let endedCalled = false;
  const fakeRes = {
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    writeHead() { return this; },
    write(s) { written.push(String(s)); return true; },
    end() { this.writableEnded = true; endedCalled = true; },
    on() {},
    socket: { setKeepAlive() {} },
  };
  assert.equal(mgr.openEvents({ headers: {} }, fakeRes, good.ticket), true, "仅凭 ticket（无 cookie）也能打开 SSE");

  await mgr.createLink({ sessionFile: sessionB, ttlSeconds: 60 });
  mgr.notifyRpcEvent({ _sessionFile: sessionB, type: "message_update", delta: "other" });
  await sleep(380);
  assert.ok(!written.some((s) => s.includes('"type":"live"')), "其他会话的事件不能推给本链接的围观者");

  mgr.notifyRpcEvent({ _sessionFile: sessionA, type: "message_update", delta: "mine" });
  await sleep(380);
  assert.ok(written.some((s) => s.includes('"type":"live"')), "本会话事件应推给围观者");

  // 撤销：推送 ended 并关闭连接
  await mgr.revokeLink(a.id);
  assert.ok(endedCalled, "撤销后应关闭围观 SSE 连接");
  assert.ok(written.some((s) => s.includes("revoked")));
  assert.equal(await mgr.getInfo({ headers: { cookie: cookieHeader } }), null);

  // 过期：时钟推进超过 TTL 后兑换与查询均失效
  const c = await mgr.createLink({ sessionFile: sessionA, ttlSeconds: 60 });
  clock += 61_000;
  assert.equal(await mgr.redeem(c.token, false), null);
});

test("watch 集成（独立 piweb 子进程）：redeem 种 cookie、围观请求硬沙箱 403、静态页可访问、撤销立即生效", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "piweb-watch-e2e-"));
  const sessionsRoot = join(dir, "sessions");
  const projDir = join(sessionsRoot, "--tmp-demo--");
  await mkdir(projDir, { recursive: true });

  // 构造最小合法 pi JSONL 会话
  const sessionFile = join(projDir, "watch-test.jsonl");
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: "watch-test-001", timestamp: "2026-12-26T10:00:00.000Z", cwd: "/tmp/demo" }),
    JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-12-26T10:00:05.000Z", message: { role: "user", content: "围观测试问题" } }),
  ];
  await writeFile(sessionFile, lines.join("\n") + "\n", "utf8");

  const port = await new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });

  const child = spawn(process.execPath, [join(process.cwd(), "server.mjs"), "--port", String(port), "--host", "127.0.0.1"], {
    env: { ...process.env, PI_CODING_AGENT_DIR: join(dir, "agent"), PIWEB_SESSIONS: sessionsRoot, PI_CODING_AGENT_DIR_OVERRIDE: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  t.after(async () => {
    try { child.kill("SIGKILL"); } catch {}
    await sleep(200);
    await rm(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  const origin = base;
  const commonHeaders = { Origin: origin, "content-type": "application/json" };
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  assert.ok(up, "独立测试 piweb 启动失败: " + stderr);

  // 主人在本地创建围观链接
  const createRes = await fetch(`${base}/api/watch-share/create`, {
    method: "POST", headers: commonHeaders, body: JSON.stringify({ sessionFile, ttlSeconds: 3600 }),
  });
  const created = await createRes.json();
  assert.equal(createRes.status, 200, "创建围观链接失败: " + JSON.stringify(created));

  // /watch/<token> 页面 HTML 可直接访问（SPA 回退）
  const pageRes = await fetch(`${base}${created.urlPath}`);
  assert.equal(pageRes.status, 200);
  assert.ok((await pageRes.text()).includes("<div id=\"root\">"));

  // 未 redeem 之前直接访问围观数据接口返回 401
  const unauthInfo = await fetch(`${base}/api/watch/info`);
  assert.equal(unauthInfo.status, 401);

  // 用 token 兑换 cookie
  const redeemRes = await fetch(`${base}/api/watch/redeem`, {
    method: "POST", headers: commonHeaders, body: JSON.stringify({ token: created.token }),
  });
  assert.equal(redeemRes.status, 200);
  const cookiePair = redeemRes.headers.get("set-cookie").split(";")[0];
  assert.ok(cookiePair.startsWith("piweb_watch="));
  assert.ok(redeemRes.headers.get("set-cookie").includes("Path=/api/watch"), "Cookie Path 必须收窄到 /api/watch，避免影响主人同浏览器主界面");
  const infoData = await redeemRes.json();
  assert.ok(infoData.info.title);

  // 携带围观 cookie 的请求：只读数据接口放行，其它所有 API 硬 403
  const watchHeaders = { ...commonHeaders, Cookie: cookiePair };
  const wInfo = await fetch(`${base}/api/watch/info`, { headers: { Cookie: cookiePair } });
  assert.equal(wInfo.status, 200);
  const wInfoBody = await wInfo.json();
  assert.equal(wInfoBody.info.missing, false);

  for (const [method, url] of [
    ["GET", "/api/sessions"],
    ["POST", "/api/rpc/command"],
    ["POST", "/api/rpc/restart"],
    ["GET", "/api/config/settings"],
    ["GET", "/api/remote/status"],
    ["POST", "/api/watch-share/create"],
    ["GET", "/api/terminal/list"],
  ]) {
    const r = await fetch(`${base}${url}`, { method, headers: watchHeaders, ...(method === "POST" ? { body: "{}" } : {}) });
    assert.equal(r.status, 403, `围观 cookie 请求 ${method} ${url} 必须被拒绝，实际 ${r.status}`);
    const body = await r.json().catch(() => ({}));
    assert.equal(body.code, "WATCH_ONLY");
  }

  // 围观 cookie 连终端 WebSocket 也必须被 403 拒绝
  const wsBlockedStatus = await new Promise((resolve) => {
    const ws = new WebSocket(`${base.replace("http:", "ws:")}/api/terminal?cwd=${encodeURIComponent("/tmp")}`, {
      headers: { Origin: origin, Cookie: cookiePair },
    });
    ws.on("unexpected-response", (_q, res) => { res.resume(); resolve(res.statusCode); });
    ws.on("open", () => { ws.close(); resolve(101); });
    ws.on("error", () => {});
    setTimeout(() => resolve(-1), 4000);
  });
  assert.equal(wsBlockedStatus, 403, "围观者不能通过 WebSocket 打开 PTY 终端");

  // 不带 cookie 的主人本地访问完全不受影响
  assert.equal((await fetch(`${base}/api/sessions`)).status, 200);

  // 撤销后围观凭证立即失效
  const rev = await fetch(`${base}/api/watch-share/revoke`, {
    method: "POST", headers: commonHeaders, body: JSON.stringify({ id: created.id }),
  });
  assert.equal(rev.status, 200);
  assert.equal((await fetch(`${base}/api/watch/info`, { headers: { Cookie: cookiePair } })).status, 401);
  assert.equal((await fetch(`${base}/api/watch/redeem`, {
    method: "POST", headers: commonHeaders, body: JSON.stringify({ token: created.token }),
  })).status, 401);
});
