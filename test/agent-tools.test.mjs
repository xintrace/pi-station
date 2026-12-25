import test from "node:test";
import assert from "node:assert/strict";
import {
  BUILTIN_AGENT_TOOLS,
  buildAgentToolCatalog,
  toggleToolInList,
  unavailableAgentTools,
} from "../src/agentToolConfig.ts";

const extensions = [
  { name: "billion-context", path: "/ext/bili.js", tools: ["compress", "search_context"] },
  { name: "other", path: "/ext/other.js", tools: [] },
];

test("agent tool catalog: 默认不启用扩展时不暴露扩展工具", () => {
  const catalog = buildAgentToolCatalog(extensions, []);
  assert.deepEqual(catalog.extension, []);
  assert.deepEqual(catalog.available, [...BUILTIN_AGENT_TOOLS]);
  assert.deepEqual(unavailableAgentTools(["read", "compress"], catalog), ["compress"]);
});

test("agent tool catalog: 已启用扩展声明的工具才计入可用集合", () => {
  const catalog = buildAgentToolCatalog(extensions, ["/ext/bili.js"]);
  assert.deepEqual(
    catalog.extension.map((x) => x.tool),
    ["compress", "search_context"],
  );
  assert.equal(catalog.available.includes("compress"), true);
  assert.deepEqual(unavailableAgentTools(["read", "compress", "acp_status"], catalog), ["acp_status"]);
});

test("agent tool catalog: 未提供 tools 的扩展不会贡献工具", () => {
  const catalog = buildAgentToolCatalog(extensions, ["/ext/other.js"]);
  assert.deepEqual(catalog.extension, []);
  assert.deepEqual(unavailableAgentTools(["read", "compress"], catalog), ["compress"]);
});

test("toggleToolInList: 勾选追加、取消移除", () => {
  assert.deepEqual(toggleToolInList(["read"], "grep"), ["read", "grep"]);
  assert.deepEqual(toggleToolInList(["read", "grep"], "read"), ["grep"]);
});
