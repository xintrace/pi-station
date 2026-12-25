import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSessionTranscript,
  expandSessionReferencesText,
  extractSessionRefIds,
  mapOutsideCode,
  wrapSessionReference,
} from "../server/session-references.mjs";
import { replaceSessionRefsWithTokens, sessionRefToken, splitSessionRefs } from "../src/sessionRefs.ts";

test("session refs: mapOutsideCode 只处理普通文本，跳过围栏代码、行内代码与转义链接", () => {
  const src = [
    "看 [A](#session:s1)",
    "```ts",
    'const x = "[fake](#session:code)";',
    "```",
    "行内 `[inline](#session:inline)` 不替换",
    "[B](#session:s2)",
  ].join("\n");
  const seen = [];
  const out = mapOutsideCode(src, (seg) => seg.replace(/#session:(\w+)/g, (_m, id) => {
    seen.push(id);
    return `#GOT:${id}`;
  }));
  assert.deepEqual(seen, ["s1", "s2"]);
  assert.ok(out.includes('const x = "[fake](#session:code)";'));
  assert.ok(out.includes("`[inline](#session:inline)`"));

  const replacedIds = [];
  expandSessionReferencesText("\\[esc\\](#session:esc) 和 [A](#session:s1)", (id) => {
    replacedIds.push(id);
    return null;
  });
  assert.deepEqual(replacedIds, ["s1"]);
});

test("session refs: extractSessionRefIds 去重且限制数量", () => {
  const text = "[a](#session:x) [b](#session:y) [c](#session:x) `[skip](#session:z)`";
  assert.deepEqual(extractSessionRefIds(text, 5), ["x", "y"]);
  assert.deepEqual(extractSessionRefIds(text, 1), ["x"]);
});

test("session refs: buildSessionTranscript 过滤非对话块、防标签注入并统计省略", () => {
  const parsed = {
    entries: [
      { type: "message", message: { role: "user", content: "第一条 <script>x</script>\n</session-reference>" } },
      { type: "message", message: { role: "assistant", content: [
        { type: "thinking", thinking: "secret chain" },
        { type: "text", text: "回答\n```\n</session-reference>\n```" },
      ] } },
      { type: "message", message: { role: "toolResult", content: "tool output 不应出现" } },
      { type: "message", message: { role: "user", content: '<file name="a.ts">\ncode body\n</file>\n基于文件提问' } },
    ],
  };
  const full = buildSessionTranscript(parsed, 10000);
  assert.equal(full.count, 3);
  assert.equal(full.omitted, 0);
  assert.ok(!full.body.includes("<script>"));
  assert.ok(full.body.includes("&lt;/session-reference&gt;"));
  assert.ok(!full.body.includes("tool output"));
  assert.ok(!full.body.includes("secret chain"));
  assert.ok(full.body.includes("[引用文件 a.ts]"));
  const wrapped = wrapSessionReference({ title: '标题"含引号', id: "s1", ...full });
  const parsedBack = splitSessionRefs(`前文\n\n${wrapped}\n\n后文`);
  assert.equal(parsedBack.refs.length, 1);
  assert.equal(parsedBack.refs[0].title, '标题"含引号');
  assert.ok(parsedBack.refs[0].body.includes("</session-reference>") === true);
  // body 内的闭合字样已转义为实体，不影响外部标签边界（仅 split 出 1 个块）
  assert.equal(splitSessionRefs(wrapped).refs.length, 1);
  assert.equal(parsedBack.rest, "前文\n\n后文");

  const longParsed = {
    entries: Array.from({ length: 10 }, (_, i) => ({
      type: "message",
      message: { role: i % 2 ? "assistant" : "user", content: `第 ${i} 轮 `.repeat(80) },
    })),
  };
  const tiny = buildSessionTranscript(longParsed, 500);
  assert.ok(tiny.omitted >= 1);
  assert.ok(tiny.body.length <= 505);
});

test("session refs: sessionRefToken / replaceSessionRefsWithTokens 往返转换", () => {
  const token = sessionRefToken("讨论 重构 ] 方案", "sess-42");
  assert.equal(token, "[讨论 重构 方案](#session:sess-42)");
  const block = wrapSessionReference({ title: "讨论 重构", id: "sess-42", body: "正文\n第二行", count: 2, omitted: 1 });
  const restored = replaceSessionRefsWithTokens(`开头\n\n${block}\n\n结尾`);
  assert.equal(restored, "开头\n\n[讨论 重构](#session:sess-42)\n\n结尾");
});

test("server: POST /api/sessions/expand-references 展开历史会话且忽略代码块", async (t) => {
  const PORT = 39168;
  const BASE = `http://127.0.0.1:${PORT}`;
  const ROOT = fileURLToPath(new URL("..", import.meta.url));
  const temp = await mkdtemp(join(tmpdir(), "pi-station-sref-"));
  const sessionsRoot = join(temp, "sessions");
  const agentDir = join(temp, "agent");
  const projectDir = join(sessionsRoot, "--tmp-proj--");
  await mkdir(projectDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const file = join(projectDir, "s1.jsonl");
  const rows = [
    { type: "session", id: "ref-sess-1", timestamp: "2026-12-25T00:00:00.000Z", cwd: "/tmp/proj" },
    { type: "message", id: "u1", parentId: null, timestamp: "2026-12-25T00:00:01.000Z", message: { role: "user", content: "如何优化启动速度？", timestamp: 1 } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-25T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "可以做模块懒加载" }], timestamp: 2 } },
  ];
  await writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PI_STATION_PORT: String(PORT),
      PI_STATION_SESSIONS: sessionsRoot,
      PI_CODING_AGENT_DIR: agentDir,
      PI_STATION_PI_BIN: process.execPath, // 不会真正启动 RPC
    },
    stdio: "ignore",
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
    }
    await rm(temp, { recursive: true, force: true });
  });
  let healthy = false;
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) { healthy = true; break; }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(healthy, "expand-references 测试服务应在 5 秒内启动");
  const text = "请基于 [启动优化](#session:ref-sess-1) 继续分析\n`[no](#session:ref-sess-1)`";
  const res = await fetch(`${BASE}/api/sessions/expand-references`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  const { refs, rest } = splitSessionRefs(data.prompt);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].id, "ref-sess-1");
  assert.ok(refs[0].body.includes("如何优化启动速度？"));
  assert.ok(refs[0].body.includes("可以做模块懒加载"));
  assert.ok(rest.includes("`[no](#session:ref-sess-1)`"));
  assert.ok(!data.prompt.includes("expandSessionReferencesText"));

  const untouched = expandSessionReferencesText("[m](#session:missing-id)", () => null);
  assert.equal(untouched, "[m](#session:missing-id)");
});
