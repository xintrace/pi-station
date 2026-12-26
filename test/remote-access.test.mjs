import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  controlText,
  decodeFrame,
  encodeFrame,
  parseRelayMessage,
} from "../server/relay/protocol.mjs";
import {
  buildLoopbackHeaders,
  RELAY_PRINCIPAL_HEADER,
  RELAY_SECRET_HEADER,
  RELAY_SUBJECT_HEADER,
  relayMarkFromHeaders,
} from "../server/relay/headers.mjs";
import { addressesOf, heartbeat } from "../server/relay/host-link.mjs";
import { httpChannel } from "../server/relay/http-channel.mjs";
import { socketChannel } from "../server/relay/socket-channel.mjs";
import { requestOriginAllowed } from "../server/http.mjs";
import { WebSocket, WebSocketServer } from "ws";
import { generatePKCE, loginWithBrowser, loginWithDeviceCode } from "../server/radius-oauth.mjs";
import {
  createRadiusRemote,
  extractShareName,
  extractShareUid,
  shellPageOf,
} from "../server/radius-remote.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("protocol: 二进制帧编码解码往返一致，非法帧拒绝", () => {
  const id = randomUUID();
  const payload = Buffer.from("hello piweb 远程", "utf8");
  const encoded = encodeFrame(id, "binary", payload);
  assert.equal(encoded.length, 18 + payload.length);
  const decoded = decodeFrame(encoded);
  assert.equal(decoded.channel, id);
  assert.equal(decoded.type, "binary");
  assert.equal(decoded.payload.toString("utf8"), "hello piweb 远程");

  const endFrame = decodeFrame(encodeFrame(id, "end", new Uint8Array(0)));
  assert.equal(endFrame.type, "end");
  assert.equal(endFrame.payload.length, 0);

  assert.equal(decodeFrame(Buffer.from([1, 1])), undefined);
  assert.equal(decodeFrame(Buffer.from([2, 9, 0])), undefined);
  assert.throws(() => encodeFrame("not-a-uuid", "text", "x"));
});

test("protocol: 控制消息解析与大小限制", () => {
  const cid = randomUUID();
  assert.equal(parseRelayMessage("not json").kind, "invalid");
  assert.equal(parseRelayMessage('{"version":3,"type":"ping"}').kind, "invalid");
  assert.equal(parseRelayMessage(JSON.stringify({ version: 2, type: "ping" })).kind, "message");

  const openUser = {
    version: 2,
    type: "connection_open",
    connection_id: cid,
    kind: "http",
    public_origin: "https://abc.rdtun.com",
    principal: { kind: "user", id: "usr_1", organization_id: "org_1" },
    request: { method: "GET", path: "/api/sessions", headers: [["accept", "application/json"]] },
  };
  assert.equal(parseRelayMessage(JSON.stringify(openUser)).kind, "message");

  // guest 没有 organization_id 也是合法的（由后面的 channel 权限层拒绝）
  const openGuest = {
    ...openUser,
    principal: { kind: "guest", id: "guest-1" },
  };
  assert.equal(parseRelayMessage(JSON.stringify(openGuest)).kind, "message");

  assert.equal(
    parseRelayMessage(JSON.stringify({ version: 2, type: "credit", connection_id: cid, bytes: 0 })).kind,
    "invalid",
  );
  assert.equal(controlText({ data: "a".repeat(17 * 1024) }), undefined);
  assert.notEqual(controlText({ version: 2, type: "pong" }), undefined);
});

test("headers: loopback 请求头剥掉伪造与敏感头并重写 Host/Origin", () => {
  const out = buildLoopbackHeaders(
    [
      ["Host", "evil.example"],
      ["Origin", "https://abc.rdtun.com"],
      ["Cookie", "session=secret"],
      ["Connection", "keep-alive"],
      ["X-Piweb-Relay-Secret", "spoofed"],
      ["x-piweb-relay-principal", "owner"],
      ["Content-Type", "application/json"],
      ["X-Custom", "a"],
      ["X-Custom", "b"],
    ],
    {
      port: 30142,
      publicOrigin: "https://abc.rdtun.com",
      secret: "real-secret",
      principalKind: "user",
      subject: "usr_friend",
    },
  );
  assert.ok(out.every((entry) => Array.isArray(entry) && entry.length === 2), "返回键值对数组供 WS 和 HTTP 共用");
  const map = new Map(out);
  const pairHeaders = Object.fromEntries(map.entries());
  assert.equal(map.get("host"), "127.0.0.1:30142");
  assert.equal(map.get("origin"), "http://127.0.0.1:30142");
  assert.equal(map.get("cookie"), undefined);
  const withCookies = buildLoopbackHeaders([["Cookie", "__Host-pi_cortex=gatewaySecret; piweb_watch=AbCdEfGhIjKlMnOpQrSt_123"]], { port: 30142, publicOrigin: "https://abc.rdtun.com", secret: "s", principalKind: "owner" });
  assert.equal(new Map(withCookies).get("cookie"), "piweb_watch=AbCdEfGhIjKlMnOpQrSt_123", "只放行合法的 piweb_watch，网关 cookie 丢弃");
  assert.equal(map.get("connection"), undefined);
  assert.equal(map.get(RELAY_SECRET_HEADER), "real-secret");
  assert.equal(map.get(RELAY_PRINCIPAL_HEADER), "user");
  assert.equal(map.get(RELAY_SUBJECT_HEADER), "usr_friend");
  assert.equal(map.get("content-type"), "application/json");
  assert.equal(out.filter(([k]) => k === "x-custom").length, 2);

  // 伪造 secret 不被认可
  const fakeHeaders = { [RELAY_SECRET_HEADER]: "wrong", [RELAY_PRINCIPAL_HEADER]: "owner" };
  assert.equal(relayMarkFromHeaders(fakeHeaders, "real-secret"), null);
  assert.deepEqual(relayMarkFromHeaders(pairHeaders, "real-secret"), { kind: "user", subject: "usr_friend" });
});

test("host-link: 心跳阈值与 upgrade 地址头解析", () => {
  assert.equal(heartbeat(10_000, 0, 0), "wait");
  assert.equal(heartbeat(20_500, 0, 0), "ping");
  assert.equal(heartbeat(60_000, 0, 30_000), "lost");
  assert.equal(heartbeat(50_000, 0, 40_000), "wait"); // ping 后 10s，继续等

  const ok = addressesOf({
    "x-radius-origin": "https://pi-label-123.rdtun.com",
    "x-radius-join-url": "https://radius.earendil.com/j/abcd1234/",
  });
  assert.equal(ok.origin, "https://pi-label-123.rdtun.com");
  assert.equal(ok.joinUrl, "https://radius.earendil.com/j/abcd1234");
  assert.equal(addressesOf({ "x-radius-origin": "javascript:alert(1)" }), null);
});

test("share 辅助函数：名片提取 ID 与昵称、shell 地址拼接", () => {
  assert.equal(extractShareUid("usr_01J9K7M4Q2"), "usr_01J9K7M4Q2");
  assert.equal(extractShareUid("请把电脑共享给我，我的 ID 是 usr_abC123 谢谢"), "usr_abC123");
  assert.equal(extractShareUid("没有ID"), null);
  assert.equal(extractShareName("【piweb 远程邀请】我是 小明同学，我的 ID 是 usr_abC123", "usr_abC123"), "小明同学");
  assert.equal(extractShareName("usr_abC123", "usr_abC123"), "usr_abC123");
  assert.equal(shellPageOf("https://radius.earendil.com", "org_a", "srv_1"), "https://radius.earendil.com/pi/org_a/srv_1");
});

test("httpChannel: 初始小窗口流控暂停发送，补发 credit 后完整结束（SSE 同源机制）", async () => {
  const fullText = "X".repeat(300);
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "x-accel-buffering": "no" });
    res.end(fullText);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const id = randomUUID();
    let received = "";
    let endedYet = false;
    const controls = [];
    let channel;
    const loopHeaders = buildLoopbackHeaders([], {
      port, publicOrigin: "https://abc.rdtun.com", secret: "s", principalKind: "owner",
    });
    const done = new Promise((resolve) => {
      channel = httpChannel(
        { id, head: { method: "GET", path: "/events", headers: [] }, headers: loopHeaders, target: { host: "127.0.0.1", port }, window: 10 },
        {
          data: (_cid, type, bytes) => {
            if (type === "binary") received += Buffer.from(bytes).toString("utf8");
          },
          control: (msg) => { controls.push(msg); return true; },
          ended: () => { endedYet = true; resolve(); },
        },
      );
    });
    // relay 对无请求体的 GET 也会发送一个 type=end 的数据帧表示请求头与请求体结束
    channel.data("end", new Uint8Array(0));

    await sleep(150);
    // 服务端早已写完 300 字节，但窗口只有 10 字节，channel 必须暂停在窗口内
    assert.ok(received.length <= 10, `窗口受限时不应多输出，实际收到 ${received.length}`);
    assert.equal(endedYet, false);

    channel.credit(1024);
    await done;
    assert.equal(received, fullText);
    assert.ok(controls.some((m) => m.type === "response" && m.status === 200));
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r()));
  }
});

test("socketChannel: WebSocket 通道真实配对转发且通过 piweb 的 Origin/Host 校验", async () => {
  // 模拟 piweb 本机终端 WS 服务：挂上 piweb 真实的 requestOriginAllowed 检查
  let targetHeaders = null;
  const targetWss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((r) => targetWss.once("listening", r));
  const targetPort = targetWss.address().port;
  targetWss.on("connection", (ws, req) => {
    targetHeaders = req.headers;
    ws.on("message", (raw) => ws.send(`echo:${String(raw)}`));
  });

  // 模拟 relay 的 WebSocket channel socket：验证 ticket 头并充当浏览器对端收发消息
  let relayTicketHeader = null;
  const relayWss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((r) => relayWss.once("listening", r));
  const relayPort = relayWss.address().port;

  const ac = new AbortController();
  try {
    const pairedRelaySocket = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("relay channel socket timeout")), 3000);
      relayWss.once("connection", (ws, req) => {
        clearTimeout(timer);
        relayTicketHeader = req.headers["x-radius-channel-ticket"];
        resolve(ws);
      });
    });

    const loopHeaders = buildLoopbackHeaders(
      [["Origin", "https://piweb-mbp.rdtun.com"], ["Cookie", "secret-cookie"]],
      { port: targetPort, publicOrigin: "https://piweb-mbp.rdtun.com", secret: "s3cr3t", principalKind: "owner", websocket: true },
    );

    const channel = socketChannel(
      {
        id: randomUUID(),
        head: { method: "GET", path: "/api/terminal?cwd=/tmp", headers: [] },
        headers: loopHeaders,
        target: { host: "127.0.0.1", port: targetPort },
        url: new URL(`ws://127.0.0.1:${relayPort}/v1/servers/s/channels/c`),
        ticket: "ticket-abc",
        bearer: async () => "bearer-fallback",
      },
      { data: () => {}, credit: () => {}, control: () => true, ended: () => {} },
      ac.signal,
    );

    const relayPeer = await pairedRelaySocket;
    const roundTrip = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("ws roundtrip timeout")), 3000);
      relayPeer.on("message", (raw) => {
        clearTimeout(timer);
        resolve(String(raw));
      });
    });
    relayPeer.send("hello-terminal");
    assert.equal(await roundTrip, "echo:hello-terminal");

    assert.equal(relayTicketHeader, "ticket-abc");
    assert.ok(targetHeaders, "本机 WS 服务应收到连接");
    // 直接调用 piweb terminal.mjs 所用的真实 Origin/Host 校验函数，证明它放行 relay 转发的 WS
    assert.equal(requestOriginAllowed({ headers: targetHeaders }, "127.0.0.1"), true);
    assert.equal(targetHeaders.cookie, undefined, "cookie 不应传入 loopback");
    channel.close();
  } finally {
    ac.abort();
    for (const ws of [...targetWss.clients]) ws.terminate();
    for (const ws of [...relayWss.clients]) ws.terminate();
    await new Promise((r) => targetWss.close(() => r()));
    await new Promise((r) => relayWss.close(() => r()));
  }
});

test("oauth: PKCE 生成与浏览器 loopback 回调换 token 全流程", async () => {
  const gateway = "https://radius.test";
  const { challenge: sampleChallenge } = await generatePKCE();
  assert.ok(sampleChallenge.length >= 40 && !sampleChallenge.includes("+"));

  let capturedTokenBody = null;
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === "/v1/oauth") {
      return new Response(JSON.stringify({ authorizationEndpoint: "https://auth.test/authorize" }), { status: 200 });
    }
    if (u.pathname === "/v1/oauth/token") {
      capturedTokenBody = Object.fromEntries(new URLSearchParams(init.body));
      return new Response(JSON.stringify({ access_token: "at-123", refresh_token: "rt-456", expires_in: 3600, scope: "gateway offline_access" }), { status: 200 });
    }
    throw new Error("unexpected fetch " + u.pathname);
  };

  let authUrl = null;
  const loginPromise = loginWithBrowser({
    gateway,
    product: "pi-roam",
    fetchImpl,
    onAuthUrl: (url) => { authUrl = url; },
  });
  // 等待回调 server 启动并回调 onAuthUrl
  for (let i = 0; i < 50 && !authUrl; i++) await sleep(20);
  assert.ok(authUrl, "应拿到授权 URL");
  const au = new URL(authUrl);
  assert.equal(au.searchParams.get("client_id"), "pi-gateway");
  assert.equal(au.searchParams.get("code_challenge_method"), "S256");
  assert.equal(au.searchParams.get("handoff"), "url");
  const redirectUri = au.searchParams.get("redirect_uri");
  const state = au.searchParams.get("state");

  // 模拟用户在浏览器完成授权跳回本地回调
  const cbRes = await fetch(`${redirectUri}?code=auth-code-xyz&state=${encodeURIComponent(state)}`);
  assert.equal(cbRes.status, 200);
  await cbRes.text();

  const cred = await loginPromise;
  assert.equal(cred.access, "at-123");
  assert.equal(cred.refresh, "rt-456");
  assert.equal(cred.gateway, gateway);
  assert.equal(capturedTokenBody.code, "auth-code-xyz");
  const expectChallenge = createHash("sha256").update(capturedTokenBody.code_verifier).digest("base64url");
  assert.equal(expectChallenge, au.searchParams.get("code_challenge"));
});

test("oauth: 设备码轮询处理 pending 与 slow_down 后换取 token", async () => {
  const waits = [];
  let tokenCalls = 0;
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === "/v1/oauth/device") {
      return new Response(JSON.stringify({
        device_code: "dev-code",
        user_code: "ABCD-1234",
        verification_uri: "https://radius.earendil.com/pair",
        expires_in: 300,
        interval: 2,
      }), { status: 200 });
    }
    if (u.pathname === "/v1/oauth/token") {
      tokenCalls += 1;
      if (tokenCalls === 1) return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 });
      if (tokenCalls === 2) return new Response(JSON.stringify({ error: "slow_down" }), { status: 400 });
      assert.equal(new URLSearchParams(init.body).get("device_code"), "dev-code");
      return new Response(JSON.stringify({ access_token: "dev-at", refresh_token: "dev-rt", expires_in: 1800 }), { status: 200 });
    }
    throw new Error("unexpected fetch");
  };
  let codeInfo = null;
  const cred = await loginWithDeviceCode({
    gateway: "https://radius.test",
    product: "pi-roam",
    fetchImpl,
    onDeviceCode: (info) => { codeInfo = info; },
    sleepFn: async (ms) => { waits.push(ms); },
  });
  assert.equal(codeInfo.userCode, "ABCD-1234");
  assert.equal(tokenCalls, 3);
  assert.deepEqual(waits, [2000, 2000, 7000]); // 第2次轮询返回 slow_down 后，后续间隔 +5s
  assert.equal(cred.access, "dev-at");
  assert.equal(cred.refresh, "dev-rt");
});

test("manager: 完整登录、持久化权限、分享增删、设备列表与 /open 安全校验", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "piweb-remote-test-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const ownerUid = "usr_owner999";
  const openedServers = [];
  const mockServers = [
    { serverId: randomUUID(), kind: "pi", name: "Anna 的 Mac", organization: { id: "org_anna", name: "Anna Org" }, status: "online", shared: true },
    { serverId: randomUUID(), kind: "env", name: "PiEnv 机器不应混入", organization: { id: "org_1", name: "Org1" }, status: "online" },
  ];
  const targetServer = mockServers[0].serverId;
  let openReturnUrl = "https://piweb-anna.rdtun.com/?grant=abc";

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method || "GET";
    if (u.pathname === "/v1/oauth/device" && method === "POST") {
      return new Response(JSON.stringify({ device_code: "dc1", user_code: "ZZZZ-0001", verification_uri: "https://radius.earendil.com/pair", expires_in: 300, interval: 1 }), { status: 200 });
    }
    if (u.pathname === "/v1/oauth/token" && method === "POST") {
      return new Response(JSON.stringify({ access_token: "secret-access-token", refresh_token: "secret-refresh-token", expires_in: 3600, scope: "gateway offline_access" }), { status: 200 });
    }
    if (u.pathname === "/v1/context" && method === "GET") {
      assert.equal(init.headers.authorization, "Bearer secret-access-token");
      return new Response(JSON.stringify({ actor: { principal_id: ownerUid, email: "owner@example.com" }, organization: { id: "org_1", name: "My Org" } }), { status: 200 });
    }
    if (u.pathname === `/v1/organizations/org_1/members/${ownerUid}` && method === "GET") {
      return new Response(JSON.stringify({ member: { email: "owner@example.com", display_name: "机主本人" } }), { status: 200 });
    }
    if (u.pathname === "/v1/organizations/org_1/members" && method === "GET") {
      return new Response(JSON.stringify({ ok: true, members: [
        { user_id: ownerUid, email: "owner@example.com", display_name: "机主昵称" },
        { user_id: "usr_colleague", email: "colleague@example.com", display_name: "同事小李" },
      ] }), { status: 200 });
    }
    if (u.pathname === "/v1/pi/servers" && method === "GET") {
      assert.equal(u.searchParams.get("kind"), "pi");
      return new Response(JSON.stringify({ servers: mockServers }), { status: 200 });
    }
    if (u.pathname === `/v1/pi/servers/org_anna/${targetServer}/open` && method === "POST") {
      openedServers.push(u.pathname);
      return new Response(JSON.stringify({ url: openReturnUrl }), { status: 200 });
    }
    throw new Error("unexpected fetch " + method + " " + u.pathname);
  };

  const manager = createRadiusRemote({ agentDir: dir, getPort: () => 30142, fetchImpl, openBrowserFn: () => true, logger: { warn: () => {} } });
  t.after(async () => { await manager.dispose(); });

  assert.equal(manager.getSnapshot().signedIn, false);
  manager.startDeviceLogin();
  let snap = manager.getSnapshot();
  for (let i = 0; i < 100 && !snap.signedIn; i++) {
    await sleep(30);
    snap = manager.getSnapshot();
  }
  assert.equal(snap.signedIn, true, "设备码登录后应进入已登录状态");
  assert.equal(snap.user.name, "机主本人", "姓名优先取自单成员接口的 display_name，而不是 usr_ ID");
  assert.equal(snap.remote.on, false, "登录后默认不自动开启远程被控");

  // 持久化文件 0600 且不通过快照泄露 token
  const storePath = join(dir, "piweb-radius.json");
  const st = await stat(storePath);
  assert.equal(st.mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(snap).includes("secret-access-token"));
  assert.ok(!JSON.stringify(snap).includes("secret-refresh-token"));
  assert.ok((await readFile(storePath, "utf8")).includes("secret-access-token"));

  // 组织成员接口剔除自己
  const members = await manager.listOrgMembers();
  assert.deepEqual(members.map((m) => m.name), ["同事小李"]);

  // 名片添加 / 重复添加 / 自添加拒绝 / 撤销
  snap = await manager.addShare({ text: "【piweb 远程邀请】我是 小王，我的 ID 是 usr_friend42，麻烦加一下" });
  assert.equal(snap.sharedUsers.length, 1);
  assert.equal(snap.sharedUsers[0].uid, "usr_friend42");
  assert.equal(snap.sharedUsers[0].name, "小王");
  await assert.rejects(() => manager.addShare({ uid: ownerUid }), /所有者/);
  await assert.rejects(() => manager.addShare({ text: "没有ID文本" }), /usr_/);
  snap = await manager.removeShare("usr_friend42");
  assert.equal(snap.sharedUsers.length, 0);

  // 设备列表过滤非 pi 类型
  const devices = await manager.listDevices();
  assert.equal(devices.length, 1);
  assert.equal(devices[0].name, "Anna 的 Mac");
  assert.equal(devices[0].shared, true);

  // /open 返回链接经 https 校验
  const opened = await manager.openDevice({ organization: "org_anna", server: targetServer });
  assert.equal(opened.url, openReturnUrl);
  assert.equal(openedServers.length, 1);
  openReturnUrl = "javascript:alert(1)";
  await assert.rejects(() => manager.openDevice({ organization: "org_anna", server: targetServer }), /格式不正确/);
  await assert.rejects(() => manager.openDevice({ organization: "org_anna", server: "not-uuid" }), /server id/);

  // 未开启 Remote 开关时，非所有者本地请求不被拦截，但隧道保持未启动（status off）
  assert.equal(manager.getSnapshot().remote.status, "off");

  await manager.logout();
  assert.equal(manager.getSnapshot().signedIn, false);
  const persistedAfterLogout = JSON.parse(await readFile(storePath, "utf8"));
  assert.equal(persistedAfterLogout.credential, null);
});
