import assert from "node:assert/strict";
import test from "node:test";
import { formatFileLinkTarget, parseFileLinkHref, parseLineAnchor } from "../src/fileLinks.ts";

test("parseFileLinkHref 解析绝对文件路径与行号范围", () => {
  assert.deepEqual(parseFileLinkHref("file:///Users/ligudian/code/piweb/src/App.tsx"), {
    path: "/Users/ligudian/code/piweb/src/App.tsx",
  });
  assert.deepEqual(parseFileLinkHref("file:///Users/ligudian/code/piweb/src/App.tsx#L811-L829"), {
    path: "/Users/ligudian/code/piweb/src/App.tsx",
    line: 811,
    endLine: 829,
  });
  assert.deepEqual(parseFileLinkHref("file:///tmp/a.ts#L7"), { path: "/tmp/a.ts", line: 7 });
  assert.deepEqual(parseFileLinkHref("file:///tmp/a.ts#L7C2-L9C5"), { path: "/tmp/a.ts", line: 7, endLine: 9 });
  assert.deepEqual(parseFileLinkHref("file://localhost/tmp/a.ts#10"), { path: "/tmp/a.ts", line: 10 });
});

test("parseFileLinkHref 解码中文与空格路径", () => {
  assert.deepEqual(parseFileLinkHref("file:///tmp/%E4%B8%AD%E6%96%87%20file.ts#L3-L4"), {
    path: "/tmp/中文 file.ts",
    line: 3,
    endLine: 4,
  });
});

test("parseFileLinkHref 拒绝非本地或非法链接", () => {
  for (const href of [
    "https://example.com/a.ts",
    "mailto:a@example.com",
    "#session:abc",
    "./README.md",
    "/Users/a.ts",
    "file://remote-host/tmp/a.ts",
    "file://",
    "file:///",
    "https://file:///tmp/a.ts",
  ]) {
    assert.equal(parseFileLinkHref(href), null, href);
  }
});

test("无效行号锚点仍可打开文件", () => {
  assert.deepEqual(parseFileLinkHref("file:///tmp/a.ts#L0"), { path: "/tmp/a.ts" });
});

test("parseLineAnchor 支持单行、范围与列号", () => {
  assert.deepEqual(parseLineAnchor("#L1"), { line: 1 });
  assert.deepEqual(parseLineAnchor("#L10-L20"), { line: 10, endLine: 20 });
  assert.deepEqual(parseLineAnchor("#l10-l20"), { line: 10, endLine: 20 });
  assert.deepEqual(parseLineAnchor("#L10-20"), { line: 10, endLine: 20 });
  assert.deepEqual(parseLineAnchor("#20"), { line: 20 });
  assert.deepEqual(parseLineAnchor("L5"), { line: 5 });
  assert.deepEqual(parseLineAnchor("#L20-L10"), { line: 20 });
  assert.deepEqual(parseLineAnchor(""), {});
  assert.deepEqual(parseLineAnchor("#L"), {});
  assert.deepEqual(parseLineAnchor("#abc"), {});
});

test("formatFileLinkTarget 生成点击提示", () => {
  assert.equal(formatFileLinkTarget({ path: "/tmp/a.ts" }), "/tmp/a.ts");
  assert.equal(formatFileLinkTarget({ path: "/tmp/a.ts", line: 7 }), "/tmp/a.ts:7");
  assert.equal(formatFileLinkTarget({ path: "/tmp/a.ts", line: 7, endLine: 9 }), "/tmp/a.ts:7-9");
  assert.equal(formatFileLinkTarget({ path: "/tmp/a.ts", line: 7, endLine: 7 }), "/tmp/a.ts:7");
});
