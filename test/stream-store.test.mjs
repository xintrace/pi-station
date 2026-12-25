import assert from "node:assert/strict";
import test from "node:test";
import { createStreamTurnStore } from "../src/streamTurn.ts";

test("streamStore 合帧通知：多次 delta 只产生一次快照更新", () => {
  const frames = [];
  const store = createStreamTurnStore((cb) => frames.push(cb));
  let notified = 0;
  const unsub = store.subscribe("s1", () => { notified += 1; });

  store.appendDelta("s1", "text", "你");
  store.appendDelta("s1", "text", "好");
  store.appendDelta("s1", "thinking", "思考");
  assert.equal(notified, 0, "rAF 前不触发通知");
  assert.equal(store.getDraft("s1").text, "你好", "draft 立即可读");

  assert.equal(frames.length, 1, "同帧只排一个任务");
  frames.shift()();
  assert.equal(notified, 1);
  assert.equal(store.getCommitted("s1").text, "你好");
  assert.equal(store.getCommitted("s1").thinking, "思考");

  unsub();
});

test("streamStore 离散 reset 立即同步并丢弃排队脏通知", () => {
  const frames = [];
  const store = createStreamTurnStore((cb) => frames.push(cb));
  let notified = 0;
  store.subscribe("s1", () => { notified += 1; });
  store.appendDelta("s1", "text", "partial");
  store.reset("s1", { running: true, startedAt: 123 });
  assert.equal(notified, 1);
  assert.equal(store.getCommitted("s1").text, "");
  assert.equal(store.getCommitted("s1").running, true);
  frames.forEach((f) => f());
  assert.equal(notified, 1, "旧的排队帧不会重复通知");
});

test("streamStore 工具 upsert/update/remove 无变化时返回原引用", () => {
  const store = createStreamTurnStore(() => {});
  store.upsertTool("s1", { kind: "tool", id: "t1", name: "bash", arg: "ls", status: "run", body: "a", open: true });
  store.flushAll();
  const snap = store.getCommitted("s1");
  store.upsertTool("s1", { kind: "tool", id: "t1", name: "bash", arg: "ls", status: "run", body: "b", open: true });
  assert.equal(store.getDraft("s1"), snap, "重复 id upsert 忽略");
  store.updateToolBody("s1", "missing", "x");
  assert.equal(store.getDraft("s1"), snap, "不存在的工具更新不产生新对象");
  store.updateToolBody("s1", "t1", "ab");
  assert.equal(store.getDraft("s1").tools[0].body, "ab");
  store.removeTools("s1", (t) => t.id !== "t1");
  assert.equal(store.getDraft("s1").tools.length, 0);
});
