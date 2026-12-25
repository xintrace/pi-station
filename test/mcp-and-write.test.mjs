import test from "node:test";
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateMcpTestConfig, mcpConfigFingerprint, stableStringify } from "../server/mcp-test.mjs";
import { writeTextAtomic, writeTextAtomicUnlocked, withFileLock } from "../server/paths.mjs";

test("mcp test: validateMcpTestConfig 拦截非法配置与协议", () => {
  assert.equal(validateMcpTestConfig({ command: "npx", args: ["-y", "mcp-server"] }), null);
  assert.equal(validateMcpTestConfig({ url: "http://127.0.0.1:1234/mcp" }), null);
  assert.notEqual(validateMcpTestConfig({}), null);
  assert.notEqual(validateMcpTestConfig({ command: "" }), null);
  assert.notEqual(validateMcpTestConfig({ url: "file:///etc/passwd" }), null);
  assert.notEqual(validateMcpTestConfig({ url: "not-a-url" }), null);
  assert.notEqual(validateMcpTestConfig({ command: "ls", args: ["a", 1] }), null);
  assert.notEqual(validateMcpTestConfig({ command: "ls", env: { A: 1 } }), null);
});

test("mcp test: fingerprint 忽略对象键顺序但保留数组顺序，支持过期比对", () => {
  const a = { command: "npx", args: ["-y", "srv"], env: { B: "2", A: "1" } };
  const b = { env: { A: "1", B: "2" }, args: ["-y", "srv"], command: "npx" };
  const c = { command: "npx", args: ["srv", "-y"], env: { A: "1", B: "2" } };
  assert.equal(mcpConfigFingerprint(a), mcpConfigFingerprint(b));
  assert.notEqual(mcpConfigFingerprint(a), mcpConfigFingerprint(c));
  assert.equal(stableStringify([1, "x"]), '[1,"x"]');
});

test("config write: 写入与备份文件权限为 0o600，且同文件写锁串行化", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-station-perm-"));
  try {
    const file = join(dir, "settings.json");
    await writeTextAtomic(file, JSON.stringify({ apiKey: "secret" }));
    assert.equal(statSync(file).mode & 0o777, 0o600);

    await writeTextAtomic(file, JSON.stringify({ apiKey: "new" }));
    assert.equal(statSync(`${file}.bak`).mode & 0o777, 0o600);
    assert.equal(await readFile(`${file}.bak`, "utf8"), JSON.stringify({ apiKey: "secret" }));

    // 模拟 baseMtime 校验与写入放在同一把锁里：两个并发请求串行执行，不会交错
    const order = [];
    await Promise.all([
      withFileLock(file, async () => {
        order.push("t1-start");
        await new Promise((r) => setTimeout(r, 40));
        await writeTextAtomicUnlocked(file, "v1");
        order.push("t1-end");
      }),
      withFileLock(file, async () => {
        order.push("t2-start");
        await writeTextAtomicUnlocked(file, "v2");
        order.push("t2-end");
      }),
    ]);
    assert.deepEqual(order, ["t1-start", "t1-end", "t2-start", "t2-end"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
