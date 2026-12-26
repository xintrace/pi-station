import test from "node:test";
import assert from "node:assert/strict";
import { formatSessionsPath } from "../src/appHelpers.ts";

test("formatSessionsPath: 主目录前缀显示为 ~", () => {
  assert.equal(formatSessionsPath("/Users/alice/.pi/agent/sessions", "/Users/alice"), "~/.pi/agent/sessions");
  assert.equal(formatSessionsPath("/Users/alice", "/Users/alice/"), "~");
  assert.equal(formatSessionsPath("/Users/alice", "/Users/alice"), "~");
});

test("formatSessionsPath: 自定义或非主目录路径保持原样", () => {
  assert.equal(formatSessionsPath("/data/sessions", "/Users/alice"), "/data/sessions");
  assert.equal(formatSessionsPath("/Users/alice2/sessions", "/Users/alice"), "/Users/alice2/sessions");
  assert.equal(formatSessionsPath("/Users/alice/.pi/agent/sessions", null), "/Users/alice/.pi/agent/sessions");
  assert.equal(formatSessionsPath("", "/Users/alice"), "");
});
