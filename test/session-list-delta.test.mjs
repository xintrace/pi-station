import test from "node:test";
import assert from "node:assert/strict";
import { applySessionDelta } from "../src/sessionListDelta.ts";

test("applySessionDelta: 合并 upsert、剔除 removed、按 mtime 降序；空增量返回原引用", () => {
  const prev = [
    { id: "b", mtime: 20, name: "B" },
    { id: "a", mtime: 10, name: "A" },
  ];
  assert.equal(applySessionDelta(prev, {}), prev);
  const next = applySessionDelta(prev, {
    upsert: [{ id: "c", mtime: 30, name: "C" }, { id: "a", mtime: 40, name: "A2" }],
    removed: ["b"],
  });
  assert.deepEqual(next.map((s) => s.id), ["a", "c"]);
  assert.equal(next[0].name, "A2");
});
