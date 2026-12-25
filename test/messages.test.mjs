import test from "node:test";
import assert from "node:assert/strict";
import { entriesToMessages } from "../src/messages.ts";

test("user + assistant + toolResult 合并为工具卡", () => {
  const entries = [
    { id: "u1", type: "message", timestamp: "2026-12-24T00:00:00.000Z", message: { role: "user", content: "hi" } },
    {
      id: "a1",
      type: "message",
      parentId: "u1",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "let me think" },
          { type: "text", text: "checking file" },
          { type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } },
        ],
      },
    },
    {
      id: "tr1",
      type: "message",
      parentId: "a1",
      message: { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "file content" }] },
    },
  ];
  const msgs = entriesToMessages(entries);
  assert.equal(msgs.length, 2);
  const user = msgs[0];
  assert.equal(user.kind, "user");
  if (user.kind === "user") assert.equal(user.text, "hi");
  const assistant = msgs[1];
  assert.equal(assistant.kind, "assistant");
  if (assistant.kind === "assistant") {
    const tool = assistant.parts.find((p) => p.kind === "tool");
    assert.ok(tool && tool.kind === "tool");
    if (tool && tool.kind === "tool") {
      assert.equal(tool.name, "read");
      assert.equal(tool.arg, "a.ts");
      assert.equal(tool.status, "ok");
      assert.equal(tool.body, "file content");
    }
  }
});

test("toolResult 标记错误时工具卡为 err", () => {
  const entries = [
    {
      id: "a1",
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "false" } }],
      },
    },
    {
      id: "tr1",
      type: "message",
      message: { role: "toolResult", toolCallId: "t1", toolName: "bash", isError: true, content: [{ type: "text", text: "boom" }] },
    },
  ];
  const msgs = entriesToMessages(entries);
  const assistant = msgs[0];
  assert.equal(assistant.kind, "assistant");
  if (assistant.kind === "assistant") {
    const tool = assistant.parts[0];
    assert.equal(tool.kind, "tool");
    if (tool.kind === "tool") {
      assert.equal(tool.status, "err");
      assert.equal(tool.body, "boom");
    }
  }
});

test("bashExecution 渲染为 bash 工具卡", () => {
  const msgs = entriesToMessages([
    { id: "b1", type: "message", message: { role: "bashExecution", command: "echo hi", output: "hi\n", exitCode: 0 } },
  ]);
  assert.equal(msgs.length, 1);
  const msg = msgs[0];
  if (msg.kind === "assistant") {
    const tool = msg.parts[0];
    assert.ok(tool && tool.kind === "tool");
    if (tool && tool.kind === "tool") {
      assert.equal(tool.name, "bash");
      assert.equal(tool.arg, "echo hi");
      assert.equal(tool.status, "ok");
      assert.equal(tool.body, "hi");
    }
  } else {
    assert.fail("expected assistant message");
  }
});

test("compaction 渲染为分隔消息", () => {
  const msgs = entriesToMessages([{ id: "c1", type: "compaction", tokensBefore: 42000, summary: "summary" }]);
  assert.equal(msgs.length, 1);
  const msg = msgs[0];
  assert.equal(msg.kind, "divider");
  if (msg.kind === "divider") {
    assert.match(msg.label, /42k/);
    assert.equal(msg.detail, "summary");
  }
});

test("图片消息保留 src 并带数量标记", () => {
  const msgs = entriesToMessages([
    {
      id: "u1",
      type: "message",
      message: { role: "user", content: [{ type: "text", text: "看图" }, { type: "image", src: "/api/sessions/image?x=1" }] },
    },
  ]);
  const msg = msgs[0];
  assert.equal(msg.kind, "user");
  if (msg.kind === "user") {
    assert.equal(msg.text, "看图\n[图片×1]");
    assert.deepEqual(msg.images, ["/api/sessions/image?x=1"]);
  }
});

test("图片消息去掉 pi 追加的图片尺寸提示", () => {
  const hint =
    "[Image: original 2708x1594, displayed at 2000x1177. Multiply coordinates by 1.35 to map to original image.]";
  const msgs = entriesToMessages([
    {
      id: "u1",
      type: "message",
      message: {
        role: "user",
        content: [
          { type: "text", text: `看看这张图\n\n${hint}` },
          { type: "image", src: "/api/sessions/image?x=1" },
        ],
      },
    },
  ]);
  const msg = msgs[0];
  assert.equal(msg.kind, "user");
  if (msg.kind === "user") {
    assert.equal(msg.text, "看看这张图\n[图片×1]");
    assert.deepEqual(msg.images, ["/api/sessions/image?x=1"]);
  }
});

test("没有图片时保留图片提示文本（不误删用户内容）", () => {
  const hint =
    "[Image: original 2708x1594, displayed at 2000x1177. Multiply coordinates by 1.35 to map to original image.]";
  const msgs = entriesToMessages([
    { id: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: hint }] } },
  ]);
  const msg = msgs[0];
  assert.equal(msg.kind, "user");
  if (msg.kind === "user") assert.equal(msg.text, hint);
});

test("出错的 assistant 空消息仍保留并携带错误信息", () => {
  const msgs = entriesToMessages([
    { id: "a1", type: "message", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "rate limited" } },
  ]);
  assert.equal(msgs.length, 1);
  const msg = msgs[0];
  assert.equal(msg.kind, "assistant");
  if (msg.kind === "assistant") {
    assert.equal(msg.errorMessage, "rate limited");
    assert.equal(msg.stopReason, "error");
  }
});

test("assistant 携带模型耗时与首字延迟字段", () => {
  const msgs = entriesToMessages([
    {
      id: "a1",
      type: "message",
      timestamp: "2026-12-24T00:00:01.200Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        timestamp: 1798000000000,
        durationMs: 1200,
        decodeMs: 800,
        ttftMs: 400,
      },
    },
  ]);
  const msg = msgs[0];
  assert.equal(msg.kind, "assistant");
  if (msg.kind === "assistant") {
    assert.equal(msg.durationMs, 1200);
    assert.equal(msg.decodeMs, 800);
    assert.equal(msg.ttftMs, 400);
  }
});
