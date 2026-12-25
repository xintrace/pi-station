// 顶层块切分规则参考 pi-web 的 markdown-blocks（纯函数，零外部依赖，便于单测）
const FENCE = /^ {0,3}(`{3,}(?!.*`)|~{3,})/;
// 只有首个标记允许缩进：后续标记跟随前一个标记后的空格，避免 "*   *   *" 造成线性回溯
const LIST_ITEM_FENCE = /^( {0,3}(?:(?:[-+*]|\d{1,9}[.)]) {1,4})+)(`{3,}(?!.*`)|~{3,})/;
const LIST_ITEM = /^(?:[*+-]|\d{1,9}[.)])(?:[ \t]|$)/;
const HTML_TAG = /<[A-Za-z!/?]/;
const INLINE_CODE = /`[^`]*`/g;
const DEFINITION = /^ {0,3}\[[^\]]+\]:/;

/**
 * 在不可能属于上一块的顶层块边界切分 Markdown，使拼接结果与原文完全一致。
 * 只在空行后、行首无缩进且非列表项的行前切分：绝不在代码围栏、$$ 数学块、
 * 松散列表、缩进续行、裸 HTML 容器或链接引用定义中间切开。
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  if (!markdown) return [""];
  const lines = markdown.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: { marker: string; size: number; indent: number } | null = null;
  let inMath = false;
  let rawHtml = false;
  let afterBlank = false;

  for (const line of lines) {
    const blank = line.trim() === "";
    if (fence && !blank && !/^ *\t/.test(line) && line.search(/[^ ]/) < fence.indent) fence = null;
    if (
      afterBlank &&
      !blank &&
      !fence &&
      !inMath &&
      !rawHtml &&
      current.length > 0 &&
      !/^[ \t]/.test(line) &&
      !LIST_ITEM.test(line)
    ) {
      blocks.push(current.join("\n") + "\n");
      current = [];
    }
    current.push(line);

    const listItemFence: RegExpMatchArray | null = fence ? null : line.match(LIST_ITEM_FENCE);
    const fenceLine: string = line.slice(listItemFence?.[1].length ?? fence?.indent ?? 0);
    const fenceMatch = fenceLine.match(FENCE);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      const size = fenceMatch[1].length;
      if (!fence) fence = { marker, size, indent: listItemFence?.[1].length ?? 0 };
      else if (marker === fence.marker && size >= fence.size && /^[ \t]*\r?$/.test(fenceLine.slice(fenceMatch[0].length))) fence = null;
    } else if (!fence) {
      if (DEFINITION.test(line)) return [markdown];
      const prose = line.replace(INLINE_CODE, "");
      if (HTML_TAG.test(prose)) rawHtml = true;
      if ((prose.match(/\$\$/g)?.length ?? 0) % 2 === 1) inMath = !inMath;
    }
    afterBlank = blank;
  }
  blocks.push(current.join("\n"));
  return blocks;
}
