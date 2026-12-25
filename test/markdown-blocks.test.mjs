import assert from "node:assert/strict";
import test from "node:test";
import { splitMarkdownBlocks } from "../src/markdownBlocks.ts";

test("splitMarkdownBlocks 拼接结果与原文一致", () => {
  const samples = [
    "",
    "hello",
    "第一段\n\n第二段\n\n## 标题\n\n- 列表 1\n- 列表 2\n\n结尾段落",
    "```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n后续说明",
    "* 列表项\n\n  缩进续行\n* 第二项\n\n新段落",
    "[$x$]\n\n$$\n\\int_0^1 x dx\n\n= 1\n$$\n\n数学结束",
    "<details>\n<summary>标题</summary>\n\n内部段落\n\n</details>\n\n外部段落",
  ];
  for (const s of samples) {
    const blocks = splitMarkdownBlocks(s);
    assert.equal(blocks.join(""), s, "切分后拼接必须等于原文");
  }
});

test("已完成块与流式增长前缀保持稳定", () => {
  const part1 = "第一段介绍。\n\n```js\nconsole.log(1);\n```\n\n";
  const full = part1 + "第二段还在生成中";
  const b1 = splitMarkdownBlocks(part1);
  const b2 = splitMarkdownBlocks(full);
  assert.ok(b1.length >= 2);
  // 第一段与代码块已成形，新增内容只影响末尾块（或追加新块）
  assert.equal(b2[0], b1[0]);
  assert.equal(b2[1], b1[1]);
});

test("代码围栏、列表、定义与裸 HTML 内不切开", () => {
  assert.equal(splitMarkdownBlocks("```\na\n\nb\n```\n\ntext").length, 2);
  assert.equal(splitMarkdownBlocks("> quote\n\n> more").length, 2); // 引用块间空行后 col0 行允许切开
  assert.equal(splitMarkdownBlocks("- a\n\n  cont\n- b").length, 1);
  assert.equal(splitMarkdownBlocks("text\n\n[ref]: https://example.com").length, 1);
  assert.equal(splitMarkdownBlocks("<div>\n\na\n\nb\n</div>\n\nafter").length, 1);
  assert.equal(splitMarkdownBlocks("使用 `a < b` 比较\n\n下一段").length, 2);
});
