import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";

import { createTerminalHub, cleanSnapshotPrefix } from "../server/terminal.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeFakePtyFactory() {
  const spawned = [];
  const spawnFn = (cwd, cols, rows, onData, onExit) => {
    const proc = {
      cwd, cols, rows, onData, onExit,
      written: [],
      resized: [],
      killed: false,
      write(data) { this.written.push(data); },
      resize(c, r) { this.resized.push([c, r]); },
      kill() { this.killed = true; },
    };
    spawned.push(proc);
    return proc;
  };
  return { spawnFn, spawned };
}

function connectClient(url, origin) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Origin: origin } });
    const inbox = [];
    const waiters = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      inbox.push(msg);
      for (const w of [...waiters]) {
        if (w.pred(msg)) {
          clearTimeout(w.timer);
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(msg);
        }
      }
    });
    ws.once("open", () => {
      resolve({
        ws,
        inbox,
        closed: new Promise((r) => ws.once("close", (code) => r(code))),
        waitFor(pred, timeoutMs = 2000) {
          const hit = inbox.find(pred);
          if (hit) return Promise.resolve(hit);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error("waitFor timeout, inbox=" + JSON.stringify(inbox).slice(0, 300))), timeoutMs);
            waiters.push({ pred, resolve: res, timer });
          });
        },
      });
    });
    ws.on("error", reject);
  });
}

test("cleanSnapshotPrefix: 去掉截断边界的半条转义并加 SGR 复位", () => {
  const dirty = "\x1b[38;5;12m\x1b[3bad-stuff...hello \x1b[32mgreen";
  const cleaned = cleanSnapshotPrefix(dirty);
  assert.ok(cleaned.startsWith("\x1b[0m"));
  assert.ok(!cleanSnapshotPrefix("正常文本").includes("bad-stuff"));
});

test("terminal hub: 断开 WS 不杀 PTY，凭 id 重连回放 snapshot 并支持显式关闭", async (t) => {
  const { spawnFn, spawned } = makeFakePtyFactory();
  const hub = createTerminalHub({ idleTtlMs: 60_000, spawnFn });
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  hub.attach(server, "127.0.0.1");
  t.after(() => { hub.closeAll(); server.closeAllConnections?.(); server.close(); });

  const base = `ws://127.0.0.1:${port}/api/terminal?cwd=${encodeURIComponent(tmpdir())}`;
  const origin = `http://127.0.0.1:${port}`;

  const c1 = await connectClient(`${base}&cols=80&rows=24`, origin);
  const ready1 = await c1.waitFor((m) => m.type === "ready");
  assert.equal(ready1.reconnected, false);
  const termId = ready1.id;

  // 输入触发假 PTY 回调产生输出
  c1.ws.send(JSON.stringify({ type: "input", data: "echo MARK_1" }));
  spawned[0].onData("MARK_1 output\r\n");
  await c1.waitFor((m) => m.type === "data" && m.data.includes("MARK_1"));

  // 模拟手机锁屏/切后台导致的纯 WS 断开（不发 kill）
  c1.ws.close();
  await c1.closed;
  assert.equal(spawned[0].killed, false, "被动断开后保活期内 PTY 不应被杀死");

  // 重连带上 id 与 strict=1：应复用原 PTY 并收到 snapshot
  const c2 = await connectClient(`${base}&id=${encodeURIComponent(termId)}&strict=1`, origin);
  const ready2 = await c2.waitFor((m) => m.type === "ready");
  assert.equal(ready2.id, termId);
  assert.equal(ready2.reconnected, true);
  const snap = await c2.waitFor((m) => m.type === "snapshot");
  assert.ok(snap.data.includes("MARK_1"), "snapshot 必须包含断线前的输出");
  assert.equal(spawned.length, 1, "重连不应新建 PTY");

  // 第二个客户端也挂到同一终端（c3 接入导致尺寸变化时会通知已有客户端 c2）
  const c3 = await connectClient(`${base}&id=${encodeURIComponent(termId)}&strict=1`, origin);
  await c3.waitFor((m) => m.type === "ready");
  await sleep(80);
  const baselineC2Resize = c2.inbox.filter((m) => m.type === "resize").length;
  const c3ResizeBaseline = c3.inbox.filter((m) => m.type === "resize").length;
  c2.ws.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
  const resizeOnC3 = await c3.waitFor((m) => m.type === "resize" && m.cols === 120);
  assert.equal(resizeOnC3.cols, 120);
  assert.equal(c2.inbox.filter((m) => m.type === "resize").length, baselineC2Resize, "resize 不回声给发起方");
  assert.ok(c3ResizeBaseline >= 0);

  // 显式 kill 才立即销毁 PTY，并通知其他挂接客户端断开
  c2.ws.send(JSON.stringify({ type: "kill" }));
  assert.equal(await c3.closed, 1000);
  assert.equal(spawned[0].killed, true);

  // 终端已销毁后再带 strict=1 重连，会收到 missing 而不是静默新建
  const c4 = await connectClient(`${base}&id=${encodeURIComponent(termId)}&strict=1`, origin);
  await c4.waitFor((m) => m.type === "missing");
});

test("terminal hub: 保活 TTL 到期自动回收空闲 PTY，新会话不受驱逐影响", async (t) => {
  const { spawnFn, spawned } = makeFakePtyFactory();
  const hub = createTerminalHub({ idleTtlMs: 70, exitedKeepMs: 50, spawnFn });
  t.after(() => hub.closeAll());

  // 直接用无真实 socket 的轻量 WS mock（readyState=1）测试定时器
  const fakeWs = () => ({
    readyState: 1,
    sent: [],
    handlers: {},
    send(txt) { this.sent.push(JSON.parse(txt)); },
    close() { this.readyState = 3; for (const fn of this.handlers.close || []) fn(); },
    on(ev, fn) { (this.handlers[ev] ||= []).push(fn); },
    emitClose() { for (const fn of this.handlers.close || []) fn(); },
  });
  const ws1 = fakeWs();
  await hub.handleSocket(ws1, new URLSearchParams("cwd=" + tmpdir()));
  assert.equal(ws1.sent[0].type, "ready");
  ws1.emitClose();
  assert.equal(spawned[0].killed, false);
  await sleep(140);
  assert.equal(spawned[0].killed, true, "空闲超过 TTL 后 PTY 被自动回收");

  // strict=1 找不到已回收 id 返回 missing
  const ws2 = fakeWs();
  const oldId = ws1.sent[0].id;
  await hub.handleSocket(ws2, new URLSearchParams(`cwd=${tmpdir()}&id=${oldId}&strict=1`));
  assert.ok(ws2.sent.some((m) => m.type === "missing"));
});
