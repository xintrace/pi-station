import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionParser } from "../server/session-reader.mjs";

const sid = (n) => `id-${n}`;
const msg = (id, parentId, role, text, extra = {}) => ({
  type: "message",
  id,
  parentId,
  message: { role, content: [{ type: "text", text }], ...extra },
});

async function makeFixture(t, lines) {
  const dir = await mkdtemp(join(tmpdir(), "pi-station-reader-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "s.jsonl");
  await writeFile(file, lines.join("\n") + "\n");
  return file;
}

test("增量解析：纯追加与全量解析结果一致，半行缓冲到完整换行后再消费", async (t) => {
  const base = [
    JSON.stringify({ type: "session", id: "sess-1", cwd: "/tmp/proj" }),
    JSON.stringify({ type: "model_change", id: sid(1), parentId: null, provider: "p", modelId: "m1" }),
    JSON.stringify(msg(sid(2), sid(1), "user", "你好")),
  ];
  const file = await makeFixture(t, base);
  const parser = createSessionParser();
  const v1 = parser.parseSessionFile(file);
  const r1 = await v1;
  assert.equal(r1.name, "你好");
  assert.equal(r1.messageCount, 1);
  assert.equal(r1.model, "p/m1");

  // 追加一条 assistant 消息，外加一段尚未写完的半行
  const full = [...base, JSON.stringify(msg(sid(3), sid(2), "assistant", "回复"))];
  const partial = JSON.stringify(msg(sid(4), sid(3), "user", "第二条"));
  await appendFile(file, full[3] + "\n" + partial.slice(0, 20));

  const r2 = await parser.parseSessionFile(file);
  assert.equal(r2.messageCount, 1, "未写完的半行不应计入");
  assert.equal(r2.entries.at(-1).id, sid(3));

  // 补齐半行
  await appendFile(file, partial.slice(20) + "\n");
  const r3 = await parser.parseSessionFile(file);
  assert.equal(r3.messageCount, 2);
  assert.equal(r3.entries.at(-1).id, sid(4));
  assert.equal(r3.entries.at(-1).message.content[0].text, "第二条");

  // 对照独立全量解析器（全新实例无增量缓存）验证完全一致
  const freshParser = createSessionParser();
  const fresh = await freshParser.parseSessionFile(file);
  assert.deepEqual({ ...r3, mtime: 0 }, { ...fresh, mtime: 0 });
});

test("增量解析：分支切换、model_change 与 session_info 在追加后正确重算", async (t) => {
  const lines = [
    JSON.stringify({ type: "session", id: "sess-2", cwd: "/tmp/p" }),
    JSON.stringify({ type: "model_change", id: sid(1), parentId: null, provider: "a", modelId: "x" }),
    JSON.stringify(msg(sid(2), sid(1), "user", "标题")),
  ];
  const file = await makeFixture(t, lines);
  const parser = createSessionParser();
  await parser.parseSessionFile(file);

  // 分叉：新 user 的 parentId 指回更早节点，后追加的 model_change 在链上生效
  await appendFile(file, [
    JSON.stringify(msg(sid(3), sid(1), "user", "另一条分支")),
    JSON.stringify({ type: "model_change", id: sid(4), parentId: sid(3), provider: "b", modelId: "y" }),
    JSON.stringify({ type: "session_info", id: sid(5), parentId: sid(4), name: "改名会话" }),
    "",
  ].join("\n"));

  const v = await parser.parseSessionFile(file);
  const fresh = await createSessionParser().parseSessionFile(file);
  assert.deepEqual({ ...v, mtime: 0 }, { ...fresh, mtime: 0 });
  assert.equal(v.model, "b/y");
  assert.equal(v.name, "改名会话");
  assert.equal(v.messageCount, 2);
});

test("增量解析：同 inode 覆写前部内容（size 增大）时哈希校验触发全量回退", async (t) => {
  const lines = [
    JSON.stringify({ type: "session", id: "sess-3", cwd: "/tmp/p" }),
    JSON.stringify(msg(sid(1), null, "user", "原始标题")),
  ];
  const file = await makeFixture(t, lines);
  const parser = createSessionParser();
  const before = await parser.parseSessionFile(file);
  assert.equal(before.name, "原始标题");

  // 覆写首行并扩展内容（inode 不变且 size 变大），校验必须识别出前部变化
  const rewritten = [
    JSON.stringify({ type: "session", id: "sess-3", cwd: "/tmp/p", extra: "xxxxxxxxxxxxxxxx" }),
    JSON.stringify(msg(sid(2), null, "user", "改写后的全新标题内容")),
    "",
  ];
  await writeFile(file, rewritten.join("\n"));
  const after = await parser.parseSessionFile(file);
  assert.equal(after.name, "改写后的全新标题内容");
  assert.equal(after.entries.at(-1).id, sid(2));

  // mtime/size 未变时直接命中缓存引用
  const cached = await parser.parseSessionFile(file);
  assert.equal(cached, after);
});

test("contextTokens 估算：压缩后尚未产生新 usage 时按摘要 + 保留消息估算，而不是返回 null", async (t) => {
  const asst = (id, parentId, text, totalTokens) => ({
    ...msg(id, parentId, "assistant", text),
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: "stop",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens },
    },
  });
  const lines = [
    JSON.stringify({ type: "session", id: "sess-c", cwd: "/tmp/p" }),
    JSON.stringify(msg(sid(1), null, "user", "旧消息")),
    JSON.stringify(asst(sid(2), sid(1), "旧回复", 5000)),
    JSON.stringify(msg(sid(3), sid(2), "user", "保留的消息")),
    JSON.stringify(asst(sid(4), sid(3), "保留的回复", 6000)),
    JSON.stringify({
      type: "compaction",
      id: sid(5),
      parentId: sid(4),
      timestamp: "2026-12-26T13:22:55.000Z",
      summary: "S".repeat(400),
      tokensBefore: 7000,
      firstKeptEntryId: sid(3),
    }),
  ];
  const file = await makeFixture(t, lines);
  const parser = createSessionParser();
  const v1 = await parser.parseSessionFile(file);

  // 摘要前后缀 + 400 字符摘要 ≈ 129 tokens，再加保留的两条短消息各 1 token
  const summaryTokens = Math.ceil((96 + 400 + 11) / 4);
  assert.ok(v1.contextTokens != null, "压缩后不应为空");
  assert.ok(v1.contextTokens >= summaryTokens, "应包含压缩摘要估算");
  assert.ok(v1.contextTokens < 1000, "不应沿用压缩前的旧 usage");
  assert.notEqual(v1.contextTokens, 6000);

  // 压缩后追加用户消息：先按估算增加，不沿用压缩前 usage
  await appendFile(file, JSON.stringify(msg(sid(6), sid(5), "user", "压缩后的新提问")) + "\n");
  const v2 = await parser.parseSessionFile(file);
  assert.ok(v2.contextTokens > v1.contextTokens);

  // 压缩后出现新 assistant usage：改用真实 usage + 其后消息估算
  await appendFile(file, JSON.stringify(asst(sid(7), sid(6), "新回复", 2000)) + "\n");
  const v3 = await parser.parseSessionFile(file);
  assert.equal(v3.contextTokens, 2000);
});
