import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listProjectFiles, rankProjectFiles } from "../server/project-files.mjs";

test("listProjectFiles: 非 git 目录回退目录遍历并跳过依赖目录", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "piweb-files-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
  await writeFile(join(dir, "src", "app.ts"), "export const hello = 1;\n");
  await writeFile(join(dir, "node_modules", "pkg", "index.js"), "module.exports = {};\n");

  const files = await listProjectFiles(dir);
  assert.deepEqual(files, ["src/app.ts"]);
});

test("rankProjectFiles: 按文件名优先排序", () => {
  const files = ["src/app/user.ts", "docs/user.md", "src/user-service.ts"];
  const ranked = rankProjectFiles(files, "user");
  assert.equal(ranked.length, 3);
  assert.ok(ranked.every((f) => f.toLowerCase().includes("user")));
  assert.ok(ranked.includes("src/app/user.ts"));
  assert.ok(ranked.includes("src/user-service.ts"));
  assert.deepEqual(rankProjectFiles(["a/b.ts", "a/c.ts"], ""), ["a/b.ts", "a/c.ts"]);
});
