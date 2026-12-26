import assert from "node:assert/strict";
import test from "node:test";
import { collectRoundStats } from "../src/roundStats.ts";

const user = { kind: "user", text: "请运行工具", timestamp: "2026-12-24T00:00:00Z" };
const assistant = (output, fields = {}) => ({ kind: "assistant", parts: [], usage: { input: 10, output }, ...fields });
const afterTool = "2026-12-24T00:01:00Z";

test("主速度按解码窗口加权，排除首 token 延迟和工具等待", () => {
  const stats = collectRoundStats([
    user,
    assistant(100, { timestamp: "2026-12-24T00:00:10Z", durationMs: 10_000, ttftMs: 9_000, decodeMs: 1_000 }),
    assistant(300, { timestamp: afterTool, durationMs: 2_000, ttftMs: 1_000, decodeMs: 1_000 }),
  ]);
  assert.equal(stats.output, 400);
  assert.equal(stats.durationSec, 60);
  assert.equal(stats.decodeSec, 2);
  assert.equal(stats.outputTps, 200);
  assert.equal(stats.requestSec, 12);
  assert.ok(Math.abs(stats.output / stats.requestSec - 33.333) < 0.001);
});

test("缺少 decodeMs 时可由请求耗时减首 token 延迟得到解码窗口", () => {
  const stats = collectRoundStats([
    user,
    assistant(80, { timestamp: afterTool, durationMs: 2_000, ttftMs: 500 }),
  ]);
  assert.equal(stats.decodeSec, 1.5);
  assert.ok(Math.abs(stats.outputTps - 80 / 1.5) < 1e-9);
});

test("有输出的请求缺解码计时时，不拿整轮或请求总耗时兜底", () => {
  for (const timing of [{}, { ttftMs: 500 }, { decodeMs: 0 }, { decodeMs: -1 }, { durationMs: Infinity, ttftMs: 100 }]) {
    const stats = collectRoundStats([
      user,
      assistant(100, { durationMs: 1_000, ttftMs: 200, decodeMs: 800 }),
      assistant(300, { ...timing, timestamp: afterTool }),
    ]);
    assert.equal(stats.durationSec, 60);
    assert.equal(stats.decodeSec, null);
    assert.equal(stats.outputTps, null);
  }
});

test("零输出消息不要求有计时，耗时保留高精度参与计算", () => {
  const stats = collectRoundStats([
    assistant(0, { stopReason: "error" }),
    assistant(1, { durationMs: 2.5, ttftMs: 2, decodeMs: 0.5 }),
  ]);
  assert.equal(stats.decodeSec, 0.0005);
  assert.equal(stats.outputTps, 2_000);
});
