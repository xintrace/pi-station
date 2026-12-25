import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createSseChannel, createDeltaCoalescer } from "../server/sse-stream.mjs";

function makeRes({ writeOk = true } = {}) {
  const res = new EventEmitter();
  res.chunks = [];
  res.writable = true;
  res.writableEnded = false;
  res.destroyed = false;
  res.writableLength = 0;
  res.write = (chunk) => {
    res.chunks.push(chunk);
    return writeOk;
  };
  res.destroy = () => {
    res.destroyed = true;
    res.writableEnded = true;
    res.emit("close");
  };
  return res;
}

test("SSE channel 正常写入、断连清理与心跳", () => {
  let beatFn = null;
  const channel = createSseChannel({
    heartbeatMs: 1000,
    setIntervalFn: (fn) => { beatFn = fn; return { unref() {} }; },
    clearIntervalFn: () => {},
  });
  const req = new EventEmitter();
  const res = makeRes();
  channel.register(res, req);
  channel.send(res, "data: hello\n\n");
  assert.deepEqual(res.chunks, ["data: hello\n\n"]);

  beatFn();
  assert.equal(res.chunks.at(-1), ": ping\n\n");

  req.emit("close");
  assert.equal(channel.clients.size, 0);
  channel.broadcast("data: after\n\n");
  assert.equal(res.chunks.length, 2);
  channel.stop();
});

test("SSE channel 遇到背压时暂停排空并在 drain 后继续，慢消费者超限会被断开", () => {
  const channel = createSseChannel({ maxQueueBytes: 100, heartbeatMs: 0 });
  const res = makeRes({ writeOk: false });
  channel.register(res, new EventEmitter());
  channel.send(res, "a".repeat(40));
  assert.equal(res.chunks.length, 1); // 第一次 write 返回 false 后暂停
  channel.send(res, "b".repeat(40));
  assert.equal(res.chunks.length, 1); // 仍在队列中等待 drain
  assert.equal(res.destroyed, false);
  res.emit("drain");
  assert.equal(res.chunks.length, 2);

  // 新的慢客户端超出队列上限被断开
  const slow = makeRes({ writeOk: false });
  channel.register(slow, new EventEmitter());
  channel.send(slow, "x".repeat(120));
  assert.equal(slow.destroyed, true);
  assert.equal(channel.clients.has(slow), false);
  channel.stop();
});

test("delta 合并器合并连续同类型 delta，并在非 delta 事件前保序 flush", () => {
  const timers = new Map();
  let nextId = 1;
  const emitted = [];
  const coalescer = createDeltaCoalescer({
    windowMs: 32,
    emit: (rec) => emitted.push(rec),
    setTimeoutFn: (fn) => { const id = nextId++; timers.set(id, fn); return id; },
    clearTimeoutFn: (id) => timers.delete(id),
  });

  const mk = (type, delta, key = "s1") => ({
    type: "message_update",
    _key: key,
    _sessionFile: "/tmp/a.jsonl",
    assistantMessageEvent: { type, delta },
  });

  coalescer.push(mk("text_delta", "你"));
  coalescer.push(mk("text_delta", "好"));
  coalescer.push(mk("text_delta", "呀"));
  assert.equal(emitted.length, 0); // 窗口内尚未发送

  // thinking_delta 切换类型立即 flush text_delta
  coalescer.push(mk("thinking_delta", "想"));
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].assistantMessageEvent.delta, "你好呀");

  // tool_execution_start 非 delta 事件：先 flush thinking，再发自身
  coalescer.push({ type: "tool_execution_start", _key: "s1" });
  assert.equal(emitted.length, 3);
  assert.equal(emitted[1].assistantMessageEvent.delta, "想");
  assert.equal(emitted[2].type, "tool_execution_start");

  // 定时器触发自动 flush，并保留最新 rec 字段
  coalescer.push(mk("text_delta", "A"));
  coalescer.push(mk("text_delta", "B"));
  for (const fn of [...timers.values()]) fn();
  assert.equal(emitted.at(-1).assistantMessageEvent.delta, "AB");
  assert.equal(emitted.length, 4);
  coalescer.dispose();
});

test("diffSessionList: 每个客户端独立指纹表，只产出变化的 upsert 与 removed", async () => {
  const { diffSessionList } = await import("../server/sse-stream.mjs");
  const prev = new Map();
  const a = { id: "a", mtime: 1, name: "A" };
  const b = { id: "b", mtime: 2, name: "B" };
  const first = diffSessionList(prev, [a, b]);
  assert.deepEqual(first.upsert, [a, b]);
  assert.deepEqual(first.removed, []);

  const unchanged = diffSessionList(prev, [a, b]);
  assert.equal(unchanged.upsert.length, 0);
  assert.equal(unchanged.removed.length, 0);

  const b2 = { id: "b", mtime: 3, name: "B2" };
  const second = diffSessionList(prev, [b2]);
  assert.deepEqual(second.upsert, [b2]);
  assert.deepEqual(second.removed, ["a"]);
});
