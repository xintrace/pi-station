import test from "node:test";
import assert from "node:assert/strict";
import { parseKeybindingsInterrupt } from "../server/keybindings.mjs";
import { matchesInterruptKeys, parseKeyId } from "../src/interruptKey.ts";
import { extensionStatusCommand, parseAnsi, plainAnsiLabel, stripAnsiText } from "../src/ansi.ts";

test("keybindings: 读取 pi app.interrupt 配置，兼容 BOM/旧字段/空数组，坏 JSON 回退默认", () => {
  assert.deepEqual(parseKeybindingsInterrupt(""), ["escape"]);
  assert.deepEqual(parseKeybindingsInterrupt("{bad"), ["escape"]);
  assert.deepEqual(parseKeybindingsInterrupt('{"app.interrupt":"ctrl+g"}'), ["ctrl+g"]);
  assert.deepEqual(parseKeybindingsInterrupt('﻿{"app.interrupt":["escape","ctrl+c"]}'), ["escape", "ctrl+c"]);
  assert.deepEqual(parseKeybindingsInterrupt('{"interrupt":"alt+i"}'), ["alt+i"]);
  assert.deepEqual(parseKeybindingsInterrupt('{"app.interrupt":[]}'), []);
  assert.deepEqual(parseKeybindingsInterrupt('{"app.interrupt":["escape",5]}'), ["escape"]);
  assert.deepEqual(parseKeybindingsInterrupt('{"other":1}'), ["escape"]);
});

test("interrupt keys: Esc 与自定义组合键匹配、macOS Option 字符与复制保护", () => {
  assert.equal(matchesInterruptKeys(["escape"], { key: "Escape" }), true);
  assert.equal(matchesInterruptKeys(["escape"], { key: "Escape", ctrlKey: true }), false);
  assert.equal(matchesInterruptKeys(["ctrl+g"], { key: "g", ctrlKey: true }), true);
  assert.equal(matchesInterruptKeys(["ctrl+g"], { key: "g" }), false);
  // 裸字母不作为中断键，避免打字时误触发
  assert.equal(matchesInterruptKeys(["x"], { key: "x" }), false);
  assert.equal(parseKeyId("ctrl+ctrl+a"), null);
  // macOS Option+X 输入字符 ≈ 时用物理键位 code 匹配
  assert.equal(matchesInterruptKeys(["alt+x"], { key: "≈", code: "KeyX", altKey: true }), true);
  // Ctrl/Cmd+C 在选中文字时是复制
  assert.equal(matchesInterruptKeys(["ctrl+c"], { key: "c", ctrlKey: true }, true), false);
  assert.equal(matchesInterruptKeys(["ctrl+c"], { key: "c", ctrlKey: true }, false), true);
});

test("ansi: SGR 颜色/粗体/反色解析与样式合并，清理非 SGR 序列", () => {
  const spans = parseAnsi("\x1b[32mOK\x1b[0m plain \x1b[1;31mB\x1b[1;31mC\x1b[0m");
  assert.equal(spans.length, 3);
  assert.deepEqual(spans[0], { text: "OK", fg: "var(--ansi-2)" });
  assert.equal(spans[1].text, " plain ");
  assert.equal(spans[1].fg, undefined);
  assert.deepEqual(spans[2], { text: "BC", bold: true, fg: "var(--ansi-1)" });

  const c256 = parseAnsi("\x1b[38;5;196mX\x1b[39mY");
  assert.equal(c256[0].fg, "rgb(255, 0, 0)");
  assert.equal(c256[1].fg, undefined);

  const cleaned = parseAnsi("a\x1b[2K\x1b]8;;http://x\x07link\x1b]8;;\x07");
  assert.equal(stripAnsiText("a\x1b[2Kok"), "aok");
  assert.equal(cleaned.map((s) => s.text).join(""), "alink");
  assert.equal(plainAnsiLabel("\x1b[2mLSP\x1b[22m   Active\n"), "LSP Active");
});

test("extension status command: command: 前缀解析为 slash 命令", () => {
  assert.equal(extensionStatusCommand("command:/mode toggle"), "/mode toggle");
  assert.equal(extensionStatusCommand("command:"), null);
  assert.equal(extensionStatusCommand("lsp-status"), null);
  assert.equal(extensionStatusCommand("command:not-slash"), null);
});
