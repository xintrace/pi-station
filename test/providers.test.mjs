import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderService, extractRemoteModels } from "../server/providers.mjs";

test("extractRemoteModels 解析各网关的能力字段并忽略有歧义字段", () => {
  const payload = {
    data: [
      {
        id: "vendor/model-a",
        display_name: "Model A",
        context_length: "200000",
        max_output_tokens: 16384,
        supports_reasoning: true,
        supported_efforts: ["low", "medium", "high"],
        architecture: { input_modalities: ["text", "image", "audio"] },
        max_tokens: 999999, // 歧义字段：不应被采用
      },
      {
        id: "model-b",
        name: "Model B",
        contextWindow: 32000,
        input: ["text"],
        thinking: true,
        effort: { supported_levels: ["minimal", "high", "max"] },
      },
      { id: "vendor/model-a", context_length: 1 }, // 重复 id 去重
      { id: "", name: "empty" },
    ],
  };
  const list = extractRemoteModels(payload);
  assert.equal(list.length, 2);

  const a = list.find((m) => m.id === "vendor/model-a");
  assert.ok(a);
  assert.equal(a.name, "Model A");
  assert.equal(a.contextWindow, 200000);
  assert.equal(a.maxTokens, 16384);
  assert.equal(a.reasoning, true);
  assert.deepEqual(a.input, ["text", "image"]);
  // pi 的 thinkingLevelMap 省略项默认按同名 effort 发送，故只需写出不支持的 null 与 xhigh/max 映射
  assert.deepEqual(a.thinkingLevelMap, {
    minimal: null,
    xhigh: null,
    max: null,
  });

  const b = list.find((m) => m.id === "model-b");
  assert.ok(b);
  assert.equal(b.contextWindow, 32000);
  assert.deepEqual(b.thinkingLevelMap, {
    low: null,
    medium: null,
    xhigh: null,
    max: "max",
  });
});

test("extractRemoteModels 兼容 Gemini 与字典形式响应，剥离 models/ 前缀并过滤非聊天模型", () => {
  const gemini = extractRemoteModels({
    models: [
      {
        name: "models/gemini-3-pro",
        displayName: "Gemini 3 Pro",
        inputTokenLimit: 1048576,
        outputTokenLimit: 65536,
        supportedGenerationMethods: ["generateContent"],
      },
      {
        name: "models/embedding-only",
        supportedGenerationMethods: ["embedContent"],
      },
    ],
  });
  assert.equal(gemini.length, 1);
  assert.equal(gemini[0].id, "gemini-3-pro");
  assert.equal(gemini[0].name, "Gemini 3 Pro");
  assert.equal(gemini[0].contextWindow, 1048576);
  assert.equal(gemini[0].maxTokens, 65536);

  const dictResp = extractRemoteModels({ results: { "a/1": { model: "a/1", max_model_len: 4096 } } });
  assert.equal(dictResp.length, 1);
  assert.equal(dictResp[0].id, "a/1");
  assert.equal(dictResp[0].contextWindow, 4096);
});

test("provider service：拉取携带自定义 headers、追加保留能力字段、保存不丢失", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "piweb-providers-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const providerId = "my-test-gateway-xyz";
  const baseUrl = "http://127.0.0.1:54991/v1";
  const remoteBody = {
    data: [
      {
        id: "gw/chat-large",
        context_length: 256000,
        max_completion_tokens: 32768,
        supports_reasoning: true,
        supported_efforts: ["low", "medium", "high", "xhigh"],
        input_modalities: ["text", "image"],
      },
      { id: "gw/embed-not-only", context_length: 8192 },
    ],
  };

  const origFetch = globalThis.fetch;
  const seenRequests = [];
  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.startsWith("http://127.0.0.1:54991/")) {
      seenRequests.push({ url: urlStr, headers: init.headers ?? {} });
      return new Response(JSON.stringify(remoteBody), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error("unexpected fetch: " + urlStr);
  };
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const service = createProviderService({ agentDir: dir });

  const fetched = await service.fetchModels({
    baseUrl,
    api: "openai-completions",
    apiKey: "sk-test-key",
    headers: { "X-Gateway-Token": "tok123", "Bad\nHeader": "evil", "Empty": "   " },
  });
  assert.equal(fetched.source, "remote");
  assert.equal(fetched.models.length, 2);
  assert.equal(seenRequests.length, 1);
  const reqHeaders = Object.fromEntries(
    Object.entries(seenRequests[0].headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  assert.equal(reqHeaders["x-gateway-token"], "tok123");
  assert.equal(reqHeaders.authorization, "Bearer sk-test-key");
  assert.equal("bad\nheader" in reqHeaders, false);
  assert.equal("empty" in reqHeaders, false);

  const largeModel = fetched.models.find((m) => m.id === "gw/chat-large");
  assert.ok(largeModel);
  assert.equal(largeModel.contextWindow, 256000);
  assert.equal(largeModel.maxTokens, 32768);
  assert.equal(largeModel.reasoning, true);
  assert.deepEqual(largeModel.input, ["text", "image"]);
  assert.ok(largeModel.thinkingLevelMap);

  // 模拟前端提交「追加选中的模型」（完整带能力字段 + 一个纯手动添加的模型）
  await service.saveProvider({
    id: providerId,
    name: "测试网关",
    baseUrl,
    api: "openai-completions",
    apiKey: "sk-test-key",
    headers: { "X-Gateway-Token": "tok123" },
    models: [
      largeModel,
      { id: "manual/model", contextWindow: 64000 },
    ],
  });

  const savedRaw = JSON.parse(await readFile(join(dir, "models.json"), "utf8"));
  const entry = savedRaw.providers[providerId];
  assert.equal(entry.name, "测试网关");
  assert.equal(entry.api, "openai-completions");
  assert.deepEqual(entry.headers, { "X-Gateway-Token": "tok123" });
  assert.equal(entry.models.length, 2);
  assert.equal(entry.models[0].contextWindow, 256000);
  assert.equal(entry.models[0].maxTokens, 32768);
  assert.equal(entry.models[0].reasoning, true);
  assert.deepEqual(entry.models[0].input, ["text", "image"]);
  assert.ok(entry.models[0].thinkingLevelMap);
  assert.equal(entry.models[1].contextWindow, 64000);

  const detail = await service.getProviderModels(providerId);
  assert.deepEqual(detail.headers, { "X-Gateway-Token": "tok123" });
  assert.equal(detail.models[0].contextWindow, 256000);

  // 未传 headers 字段时保留原 headers；传空对象时清除
  await service.saveProvider({
    id: providerId,
    baseUrl,
    api: "openai-completions",
    models: [{ id: "manual/model", contextWindow: 64000 }],
    keepApiKey: true,
  });
  let cfg = JSON.parse(await readFile(join(dir, "models.json"), "utf8")).providers[providerId];
  assert.deepEqual(cfg.headers, { "X-Gateway-Token": "tok123" });
  assert.equal(cfg.models[0].contextWindow, 64000);

  await service.saveProvider({
    id: providerId,
    baseUrl,
    api: "openai-completions",
    models: [],
    headers: {},
    keepApiKey: true,
  });
  cfg = JSON.parse(await readFile(join(dir, "models.json"), "utf8")).providers[providerId];
  assert.equal("headers" in cfg, false);
});

test("provider service：自定义供应商 autoFetch 首次自动拉取也写入能力字段", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "piweb-providers-auto-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("http://127.0.0.1:54992/")) {
      return new Response(JSON.stringify({ data: [{ id: "auto/m1", context_length: 131072 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error("unexpected fetch: " + String(url));
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const service = createProviderService({ agentDir: dir });
  await service.saveProvider({
    id: "auto-gw-test",
    baseUrl: "http://127.0.0.1:54992/v1",
    api: "openai-completions",
    autoFetch: true,
  });
  const cfg = JSON.parse(await readFile(join(dir, "models.json"), "utf8"));
  assert.equal(cfg.providers["auto-gw-test"].models[0].id, "auto/m1");
  assert.equal(cfg.providers["auto-gw-test"].models[0].contextWindow, 131072);
});
