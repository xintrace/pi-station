import test from "node:test";
import assert from "node:assert/strict";
import { moveQueueEntry, queueMatchesOutgoing, queuedOutgoingIds, reconcileQueue } from "../src/appHelpers.ts";

test("reconcileQueue: 把远端 steering/followUp 文本映射为带稳定 id 的队列", () => {
  const first = reconcileQueue([], ["a", "b"], ["c"]);
  assert.equal(first.length, 3);
  assert.deepEqual(
    first.map((q) => [q.text, q.kind]),
    [
      ["a", "steer"],
      ["b", "steer"],
      ["c", "followUp"],
    ],
  );
  // 相同文本按出现次数复用旧 id
  const again = reconcileQueue(first, ["a", "b"], ["c"]);
  assert.deepEqual(
    again.map((q) => q.id),
    first.map((q) => q.id),
  );
  assert.equal(reconcileQueue(first, ["a", "z"], ["c"]).find((q) => q.text === "z")?.id !== first[1]?.id, true);
});

test("reconcileQueue: 部分消费后保留其余条目的 id，无变化返回原引用", () => {
  const first = reconcileQueue([], ["a", "a", "b"], []);
  const consumed = reconcileQueue(first, ["a", "b"], []);
  assert.equal(consumed.length, 2);
  assert.equal(consumed[0]?.id, first[0]?.id);
  assert.equal(consumed[1]?.id, first[2]?.id);
  assert.equal(reconcileQueue(consumed, ["a", "b"], []), consumed);
});

test("moveQueueEntry: 同类型相邻交换且不变更 kind", () => {
  const items = reconcileQueue([], ["a", "b"], ["c"]);
  const moved = moveQueueEntry(items, items[0].id, 1);
  assert.deepEqual(
    moved.map((q) => [q.text, q.kind]),
    [
      ["b", "steer"],
      ["a", "steer"],
      ["c", "followUp"],
    ],
  );
  // 越界返回原引用
  assert.equal(moveQueueEntry(items, items[0].id, -1), items);
  assert.equal(moveQueueEntry(items, items[2].id, 1), items);
});

test("moveQueueEntry: 跨类型移动后归一为 steer 在前，保证显示顺序与投递顺序一致", () => {
  const items = reconcileQueue([], ["a"], ["b"]);
  const expected = [
    ["b", "steer"],
    ["a", "followUp"],
  ];
  const movedUp = moveQueueEntry(items, items[1].id, -1);
  assert.deepEqual(
    movedUp.map((q) => [q.text, q.kind]),
    expected,
  );
  const movedDown = moveQueueEntry(items, items[0].id, 1);
  assert.deepEqual(
    movedDown.map((q) => [q.text, q.kind]),
    expected,
  );
});

test("queueMatchesOutgoing: 排队文本匹配原文与带后缀的乐观展示文本", () => {
  assert.equal(queueMatchesOutgoing("hello", "hello"), true);
  assert.equal(queueMatchesOutgoing("hello", "hello\n[图片×1]"), true);
  assert.equal(queueMatchesOutgoing("hello", "hello world"), false);
  assert.equal(queueMatchesOutgoing("hello", "hello\nsecond"), true);
});

test("queuedOutgoingIds: 同文本按出现次数一一对应，未入队的乐观消息保留", () => {
  const queue = reconcileQueue([], ["a", "b"], []);
  const outgoing = [
    { id: "o1", text: "a" },
    { id: "o2", text: "a" },
    { id: "o3", text: "c" },
  ];
  const ids = queuedOutgoingIds(outgoing, queue);
  assert.deepEqual([...ids], ["o1"]);
  // 队列为空时不接管任何乐观消息
  assert.equal(queuedOutgoingIds(outgoing, []).size, 0);
});

test("queuedOutgoingIds: 图片后缀与引用块展示文本也能命中队列原文", () => {
  const queue = reconcileQueue([], ["describe this"], []);
  const ids = queuedOutgoingIds([{ id: "o1", text: "describe this\n[图片×2]" }], queue);
  assert.deepEqual([...ids], ["o1"]);
});
