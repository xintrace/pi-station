import test from "node:test";
import assert from "node:assert/strict";
import { buildOutline, filterOutline, formatOutlineTime } from "../src/outline.ts";

test("buildOutline 只收集用户消息与助手文本回复", () => {
  const messages = [
    { kind: "user", key: "u1", entryId: "u1", text: "你好", timestamp: "2026-12-24T10:05:00.000Z" },
    {
      kind: "assistant",
      key: "a1",
      entryId: "a1",
      parts: [
        { kind: "thinking", text: "思考中" },
        { kind: "text", text: "第一行\n第二行" },
      ],
      timestamp: "2026-12-24T10:05:02.000Z",
    },
    { kind: "divider", key: "c1", entryId: "c1", label: "上下文已压缩", tone: "info" },
  ];
  const items = buildOutline(messages);
  assert.equal(items.length, 2);
  assert.equal(items[0].role, "user");
  assert.equal(items[0].preview, "你好");
  assert.equal(items[0].entryId, "u1");
  assert.equal(items[1].role, "assistant");
  assert.equal(items[1].preview, "第一行 第二行");
  assert.equal(items[1].entryId, "a1");
});

test("buildOutline 清理用户消息中的文件引用与图片标记", () => {
  const messages = [
    {
      kind: "user",
      key: "u1",
      entryId: "u1",
      text: '<file name="a.ts">\nconst a = 1;\n</file>\n请检查这个文件 [图片×2]',
    },
    { kind: "user", key: "u2", text: "没有 entryId 的乐观消息" },
  ];
  const items = buildOutline(messages);
  assert.equal(items.length, 2);
  assert.equal(items[0].preview, "请检查这个文件");
  assert.equal(items[0].entryId, "u1");
  assert.equal(items[1].entryId, null);
});

test("buildOutline 忽略纯工具调用与纯思考的助手消息", () => {
  const messages = [
    {
      kind: "assistant",
      key: "a1",
      entryId: "a1",
      parts: [
        { kind: "tool", name: "bash", arg: "ls -la", status: "ok", statusText: "✓ 完成", open: false },
      ],
    },
    { kind: "assistant", key: "a2", entryId: "a2", parts: [{ kind: "thinking", text: "想一下" }] },
    { kind: "assistant", key: "a3", entryId: "a3", parts: [] },
    { kind: "assistant", key: "a4", parts: [{ kind: "text", text: "最终回复" }] },
  ];
  const items = buildOutline(messages);
  assert.equal(items.length, 1);
  assert.equal(items[0].role, "assistant");
  assert.equal(items[0].preview, "最终回复");
  assert.equal(items[0].entryId, null);
});

test("filterOutline 不区分大小写匹配预览文本", () => {
  const items = buildOutline([
    { kind: "user", key: "u1", entryId: "u1", text: "Fix the Layout bug" },
    { kind: "assistant", key: "a1", entryId: "a1", parts: [{ kind: "text", text: "已修复" }] },
  ]);
  assert.equal(filterOutline(items, "").length, 2);
  assert.equal(filterOutline(items, "layout").length, 1);
  assert.equal(filterOutline(items, "layout")[0].entryId, "u1");
  assert.equal(filterOutline(items, "zzz").length, 0);
});

test("formatOutlineTime 格式化有效时间并忽略无效输入", () => {
  const out = formatOutlineTime("2026-12-24T10:05:00.000Z", "zh");
  assert.match(out, /^\d{2}:\d{2}$/);
  assert.equal(formatOutlineTime(undefined, "zh"), "");
  assert.equal(formatOutlineTime("not-a-date", "zh"), "");
});
