import assert from "node:assert/strict";
import test from "node:test";
import { buildRoundProcess, isRoundProcessCollapsed, loadRoundFold, saveRoundFold } from "../src/roundProcess.ts";

const user = (key) => ({ kind: "user", key, text: "问题" });
const thinking = (text = "思考内容") => ({ kind: "thinking", text });
const tool = (name = "bash") => ({ kind: "tool", name, arg: "", status: "ok", statusText: "✓" });
const text = (value = "回复") => ({ kind: "text", text: value });
const assistant = (key, parts) => ({ kind: "assistant", key, parts });

test("buildRoundProcess: 按 user 划分轮次并统计思考/工具/bash", () => {
  const messages = [
    user("u1"),
    assistant("a1", [thinking(), tool("bash")]),
    assistant("a2", [thinking(), tool("read"), tool("bash"), text("最终回复")]),
    user("u2"),
    assistant("a3", [thinking("  "), tool("grep")]),
  ];
  const info = buildRoundProcess(messages);
  assert.equal(info.rounds.length, 2);
  const r1 = info.rounds[0];
  assert.equal(r1.key, "r:u1");
  assert.equal(r1.thinking, 2);
  assert.equal(r1.tools, 3);
  assert.equal(r1.bash, 2);
  assert.equal(r1.hasText, true);
  const r2 = info.rounds[1];
  assert.equal(r2.thinking, 0, "空白思考不计入");
  assert.equal(r2.tools, 1);
  assert.equal(r2.hasText, false);
  assert.deepEqual(info.roundKeyOf, ["r:u1", "r:u1", "r:u1", "r:u2", "r:u2"]);
});

test("buildRoundProcess: divider 不归属轮次，无 user 的轮次以首条 assistant 为起点", () => {
  const messages = [
    assistant("a1", [thinking(), tool("bash")]),
    { kind: "divider", key: "d1", label: "上下文已压缩" },
    assistant("a2", [text("回复")]),
  ];
  const info = buildRoundProcess(messages);
  assert.equal(info.rounds.length, 1);
  assert.equal(info.rounds[0].key, "r:a:a1");
  assert.equal(info.rounds[0].thinking, 1);
  assert.equal(info.rounds[0].bash, 1);
  assert.equal(info.rounds[0].hasText, true);
  assert.deepEqual(info.roundKeyOf, ["r:a:a1", null, "r:a:a1"]);
});

test("isRoundProcessCollapsed: 手动覆盖优先；自动折叠全部收起；有回复默认收起", () => {
  const withText = { key: "r:u1", thinking: 2, tools: 1, bash: 1, hasText: true };
  const running = { key: "r:u2", thinking: 1, tools: 1, bash: 1, hasText: false };
  assert.equal(isRoundProcessCollapsed(withText, false, undefined), true, "有回复的轮次默认折叠");
  assert.equal(isRoundProcessCollapsed(running, false, undefined), false, "运行中的轮次默认展开");
  assert.equal(isRoundProcessCollapsed(running, true, undefined), true, "开启自动折叠后运行中也折叠");
  assert.equal(isRoundProcessCollapsed(withText, true, false), false, "手动展开覆盖自动折叠");
  assert.equal(isRoundProcessCollapsed(running, false, true), true, "手动折叠覆盖默认展开");
  assert.equal(isRoundProcessCollapsed(undefined, false, undefined), false);
});

test("round fold storage: 按会话持久化手动折叠覆盖，过滤非法值并清理空映射", () => {
  const store = new Map();
  const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
  });
  try {
    assert.deepEqual(loadRoundFold("s1"), {});
    saveRoundFold("s1", { "r:u1": false, "r:u2": true });
    saveRoundFold("s2", { "r:u9": false });
    assert.deepEqual(loadRoundFold("s1"), { "r:u1": false, "r:u2": true }, "切回会话仍读回手动展开/折叠状态");
    assert.deepEqual(loadRoundFold("s2"), { "r:u9": false }, "不同会话互不影响");
    assert.deepEqual(loadRoundFold(null), {});

    store.set("pi-station:round-fold:bad", "{\"a\":false,\"b\":\"yes\"}");
    assert.deepEqual(loadRoundFold("bad"), { a: false });
    store.set("pi-station:round-fold:broken", "not-json");
    assert.deepEqual(loadRoundFold("broken"), {});

    saveRoundFold("s1", {});
    assert.equal(store.has("pi-station:round-fold:s1"), false);
  } finally {
    if (prev) Object.defineProperty(globalThis, "localStorage", prev);
    else delete globalThis.localStorage;
  }
});
