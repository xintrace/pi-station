import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createModelsConfigService,
  normalizeModelsConfigCosts,
  ModelsConfigReadError,
} from "../server/models-config.mjs";
import {
  buildApiKeyProviderList,
  buildOAuthProviderList,
} from "../server/models-lib/provider-listing.mjs";
import {
  computeEnabledModelsState,
  setModelsEnabled,
} from "../server/models-lib/enabled-models.mjs";

function makeTempAgentDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "piweb-models-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("models.json 读取宽松支持注释与尾逗号，写入规范化 cost 并丢弃空 id 模型", async (t) => {
  const dir = makeTempAgentDir(t);
  writeFileSync(join(dir, "models.json"), `{
    // local gateway
    "providers": {
      "gw": {
        "baseUrl": "http://127.0.0.1:9/v1",
        "models": [
          { "id": "m1", "cost": { "input": 1.5 } },
          { "id": "   " }
        ]
      }
    },
  }`);

  const svc = createModelsConfigService({ agentDir: dir, piBin: "pi" });
  const cfg = svc.getModelsConfig();
  assert.equal(cfg.providers.gw.models.length, 2);
  assert.deepEqual(normalizeModelsConfigCosts(cfg).providers.gw.models[0].cost, {
    input: 1.5, output: 0, cacheRead: 0, cacheWrite: 0,
  });

  await svc.putModelsConfig(cfg);
  const saved = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
  assert.equal(saved.providers.gw.models.length, 1);
  assert.equal(saved.providers.gw.models[0].cost.cacheWrite, 0);
});

test("models.json 解析失败时读取抛 ModelsConfigReadError，写入拒绝覆盖原文件", (t) => {
  const dir = makeTempAgentDir(t);
  const broken = '{ "providers": { "gw": { "models": [ } } }';
  writeFileSync(join(dir, "models.json"), broken);
  const svc = createModelsConfigService({ agentDir: dir, piBin: "pi" });
  assert.throws(() => svc.getModelsConfig(), ModelsConfigReadError);
  return assert.rejects(() => svc.putModelsConfig({ providers: {} }), ModelsConfigReadError).then(() => {
    assert.equal(readFileSync(join(dir, "models.json"), "utf8"), broken);
  });
});

test("models.json 保存校验 contextWindow / provider 空条目，拒绝非法配置", async (t) => {
  const dir = makeTempAgentDir(t);
  const svc = createModelsConfigService({ agentDir: dir, piBin: "pi" });
  await assert.rejects(
    () => svc.putModelsConfig({ providers: { gw: {} } }),
    /Base URL/,
  );
  await assert.rejects(
    () => svc.putModelsConfig({
      providers: { gw: { baseUrl: "http://x/v1", modelOverrides: { m: { contextWindow: 0 } } } },
    }),
    /Context window/,
  );
});

test("provider 分类：OAuth 与 API Key 双模式供应商同时出现在两组，models.json 的 key 不重复列入 API Key 组", () => {
  const inputs = [
    {
      id: "anthropic", name: "Anthropic", hasApiKeyLogin: true, hasOAuth: true,
      oauthName: "Anthropic (Claude Pro/Max)",
      status: { configured: false }, modelCount: 20,
    },
    {
      id: "custom-gw", name: "GW", hasApiKeyLogin: true, hasOAuth: false,
      status: { configured: true, source: "models_json_key" }, modelCount: 2,
    },
    {
      id: "deepseek", name: "DeepSeek", hasApiKeyLogin: true, hasOAuth: false,
      status: { configured: true, source: "environment", label: "DEEPSEEK_API_KEY" },
      credentialType: "api_key", modelCount: 4,
    },
  ];
  const oauth = buildOAuthProviderList(inputs);
  const apiKeys = buildApiKeyProviderList(inputs);
  assert.deepEqual(oauth.map((p) => p.id), ["anthropic"]);
  assert.equal(oauth[0].supportsApiKey, true);
  assert.deepEqual(apiKeys.map((p) => p.id), ["anthropic", "deepseek"]);
  assert.equal(apiKeys[1].configured, true);
});

test("enabledModels 编辑保留未命中的陈旧模式与思考等级 pin", () => {
  const input = {
    patterns: ["anthropic/*:high", "old-gw/*"],
    availableRefs: ["anthropic/a", "anthropic/b", "openai/c"],
    resolutions: [
      { pattern: "anthropic/*:high", matched: ["anthropic/a", "anthropic/b"], pin: "high" },
      { pattern: "old-gw/*", matched: [] },
    ],
    providerGlobs: { anthropic: "anthropic/**", openai: "openai/**" },
  };
  const before = computeEnabledModelsState(input);
  assert.deepEqual(before.stalePatterns, ["old-gw/*"]);

  const edit = setModelsEnabled(input, ["anthropic/b"], false);
  assert.equal(edit.ok, true);
  // anthropic/b 被单独剔除并保留 :high，未命中的 old-gw/* 原样保留
  assert.ok(edit.patterns.includes("old-gw/*"));
  assert.ok(edit.patterns.includes("anthropic/a:high"));
  assert.ok(!edit.patterns.some((p) => p.startsWith("anthropic/b")));
});
