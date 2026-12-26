/**
 * 模型管理（参考 pi-web）：models.json 读写、enabledModels 编辑、
 * 供应商登录（OAuth / API Key）、模型目录发现与连通性探测。
 *
 * 运行时直接复用 pi 自带的 SDK（ModelRuntime / SettingsManager），
 * 通过动态 import 从 pi 安装目录加载，因此 piweb 不依赖 @earendil-works 包。
 */
import { existsSync, lstatSync, readFileSync, realpathSync, mkdirSync } from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { writeTextAtomic, writeTextAtomicUnlocked, withFileLock } from "./paths.mjs";

// 纯函数库（从 src/ref-lib 去除类型后生成，见 scripts/sync-models-lib）
import { isRecord } from "./models-lib/is-record.mjs";
import { stripJsonComments } from "./models-lib/jsonc.mjs";
import {
  normalizeContextWindowOverrides,
  ContextWindowError,
} from "./models-lib/model-context.mjs";
import { checkProviderEntries, ProviderEntryError } from "./models-lib/model-provider-check.mjs";
import { checkImageMaxBytes, ImageMaxBytesError } from "./models-lib/model-image-limits.mjs";
import { checkSamplingParams, SamplingParamsError } from "./models-lib/model-sampling-params.mjs";
import { buildModelsListUrl, parseDiscoveredModels } from "./models-lib/model-discovery.mjs";
import {
  buildApiKeyProviderList,
  buildOAuthProviderList,
} from "./models-lib/provider-listing.mjs";
import {
  clearEnabledModels,
  computeEnabledModelsState,
  constrainProviderEntries,
  pruneStaleEnabledModels,
  renameModelPatterns,
  renameProviderPatterns,
  setModelsEnabled,
} from "./models-lib/enabled-models.mjs";
import {
  buildEnabledModelsInput,
  buildEnabledModelsView,
  customProviderIds,
  displaySettingsPath,
  modelRef,
  resolvePatternMatches,
} from "./models-lib/enabled-models-runtime.mjs";
import {
  flattenModelsDevCatalog,
  recommendModelCatalogPreset,
  searchModelCatalog,
} from "./models-lib/model-catalog.mjs";

const MODELS_DEV_URL = "https://models.dev/api.json";
const MODELS_DEV_TTL_MS = 60 * 60 * 1000;
const MODELS_DEV_TIMEOUT_MS = 15_000;
const DISCOVERY_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 20_000;
const CATALOG_REFRESH_TIMEOUT_MS = 15_000;

// ===== pi SDK 动态加载 =====

/** 定位并加载 pi 的 pi-coding-agent 入口（与 server.mjs 的 loadSessionManager 同一套候选路径）。 */
function createSdkLoader(agentDir, piBin) {
  let promise = null;
  async function resolveEntry() {
    const candidates = [];
    const push = (p) => {
      if (p && !candidates.includes(p)) candidates.push(p);
    };
    // 1) 指定 agentDir 的托管安装（PI_CODING_AGENT_DIR 指向真实 ~/.pi/agent 时可用）
    try {
      const ver = (await readFile(join(agentDir, "install", "current-version"), "utf8")).trim();
      if (ver) {
        push(join(agentDir, "install", "releases", ver, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"));
      }
    } catch {}
    // 2) pi 可执行文件所在安装（PATH 上的 pi，或其 PI_MANAGED_INSTALL_ROOT）
    const bins = [piBin, "pi"].filter(Boolean);
    for (const bin of bins) {
      try {
        const found = bin.includes("/") ? bin : whichSync(bin);
        if (!found) continue;
        const resolved = realpathSync(found);
        let dir = dirname(resolved);
        for (let i = 0; i < 8; i += 1) {
          const verFile = join(dir, "install", "current-version");
          if (existsSync(verFile)) {
            try {
              const ver = (await readFile(verFile, "utf8")).trim();
              push(join(dir, "install", "releases", ver, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"));
            } catch {}
          }
          push(join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"));
          push(join(dir, "node_modules", ".bin", "pi", "..", "..", "@earendil-works", "pi-coding-agent", "dist", "index.js"));
          const parent = dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      } catch {}
    }
    // 3) 环境变量指定的托管安装根
    const installRoot = process.env.PI_MANAGED_INSTALL_ROOT;
    if (installRoot) {
      try {
        const ver = (await readFile(join(installRoot, "current-version"), "utf8")).trim();
        push(join(installRoot, "releases", ver, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"));
      } catch {}
    }
    // 4) 真实 ~/.pi/agent（验证用临时 agentDir 未安装 pi 时回退）
    try {
      const homeAgent = join(process.env.HOME || "", ".pi", "agent");
      const ver = (await readFile(join(homeAgent, "install", "current-version"), "utf8")).trim();
      if (ver) push(join(homeAgent, "install", "releases", ver, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"));
    } catch {}
    for (const p of candidates) {
      if (existsSync(p)) return p;
    }
    throw new Error("无法加载 Pi 的 pi-coding-agent 模块");
  }
  function load() {
    promise ??= (async () => {
      const entry = await resolveEntry();
      const sdk = await import(pathToFileURL(entry).href);
      // pi-ai 的 providers/all 提供内置供应商 id 列表
      let builtinProviderIds = [];
      try {
        const pkgRoot = dirname(dirname(dirname(entry)));
        const allPath = join(pkgRoot, "pi-ai", "dist", "providers", "all.js");
        if (existsSync(allPath)) {
          const mod = await import(pathToFileURL(allPath).href);
          builtinProviderIds = mod.getBuiltinProviders().map((p) => p.id);
        }
      } catch {}
      return { sdk, builtinProviderIds };
    })().catch((e) => {
      promise = null;
      throw e;
    });
    return promise;
  }
  return { load };
}

function whichSync(cmd) {
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", [cmd], { encoding: "utf8" }).trim();
    return out.split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}

/** 按 key 串行执行（同一个 key 的异步任务不重叠）。 */
const chains = new Map();
function serializeByKey(key, task) {
  const prev = chains.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(task);
  const tail = run.then(() => undefined, () => undefined);
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}

function invalidateModelsCache() {
  globalThis.__piwebModelsCacheVersion = (globalThis.__piwebModelsCacheVersion ?? 0) + 1;
}

export { invalidateModelsCache };

// ===== models.json 存储 =====

const MODEL_COST_KEYS = ["input", "output", "cacheRead", "cacheWrite"];

function normalizeModelCost(value) {
  if (!isRecord(value)) return undefined;
  const providedKeys = MODEL_COST_KEYS.filter((key) => value[key] !== undefined);
  if (providedKeys.length === 0) return undefined;
  if (providedKeys.some((key) => typeof value[key] !== "number" || !Number.isFinite(value[key]))) return undefined;
  return Object.fromEntries([
    ...Object.entries(value),
    ...MODEL_COST_KEYS.map((key) => [key, value[key] ?? 0]),
  ]);
}

/** 不完整的 cost 组补 0；空组直接删掉。 */
export function normalizeModelsConfigCosts(data) {
  const normalized = structuredClone(data);
  if (!isRecord(normalized.providers)) return normalized;
  for (const provider of Object.values(normalized.providers)) {
    if (!isRecord(provider) || !Array.isArray(provider.models)) continue;
    for (const model of provider.models) {
      if (!isRecord(model) || !("cost" in model)) continue;
      const cost = normalizeModelCost(model.cost);
      if (cost) model.cost = cost;
      else delete model.cost;
    }
  }
  return normalized;
}

function sanitizeModelsConfig(data) {
  if (!isRecord(data.providers)) return data;
  const providers = Object.fromEntries(Object.entries(data.providers).map(([providerId, provider]) => {
    if (!isRecord(provider) || !Array.isArray(provider.models)) return [providerId, provider];
    const models = provider.models.filter((model) => (
      !isRecord(model) || typeof model.id !== "string" || model.id.trim().length > 0
    ));
    return [providerId, { ...provider, models }];
  }));
  return { ...data, providers };
}

/** models.json 存在但内容不可解析：不可被覆盖。 */
export class ModelsConfigReadError extends Error {
  constructor(message) {
    super(message);
    this.name = "ModelsConfigReadError";
  }
}

export function createModelsConfigService({ agentDir, piBin = "pi" }) {
  const sdkLoader = createSdkLoader(agentDir, piBin);
  const modelsPath = join(agentDir, "models.json");
  const authPath = join(agentDir, "auth.json");
  const modelsStorePath = join(agentDir, "models-store.json");
  const settingsPath = join(agentDir, "settings.json");

  // ===== 共用：读取 models.json（与 pi 相同的宽松解析）=====

  function readModelsConfig(file = modelsPath) {
    if (!existsSync(file)) return { providers: {} };
    let parsed;
    try {
      const content = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      if (!content.trim()) return { providers: {} };
      parsed = JSON.parse(stripJsonComments(content));
    } catch (error) {
      throw new ModelsConfigReadError(`Failed to read ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isRecord(parsed)) {
      throw new ModelsConfigReadError(`Failed to read ${file}: expected a JSON object`);
    }
    return parsed;
  }

  async function writeModelsConfig(data, file = modelsPath) {
    // 拒绝覆盖读取失败的文件：当前草稿不是基于它构建的，写入会悄悄丢掉原有内容。
    readModelsConfig(file);
    const dir = dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const normalized = normalizeModelsConfigCosts(sanitizeModelsConfig(data));
    let writePath = file;
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
      try {
        writePath = realpathSync(file);
      } catch {
        throw new ModelsConfigReadError(`Failed to write ${file}: dangling symbolic link`);
      }
    }
    await writeTextAtomic(writePath, JSON.stringify(normalized, null, 2));
    invalidateModelsCache();
  }

  // ===== pi SDK 运行时 =====

  /** 每个 agentDir 共享一个 ModelRuntime，构建成本高。 */
  let runtimePromise = null;
  let runtimeDir = null;
  async function getSdk() {
    const { sdk, builtinProviderIds } = await sdkLoader.load();
    return { sdk, builtinProviderIds };
  }

  async function getRuntime() {
    const { sdk } = await getSdk();
    if (!runtimePromise || runtimeDir !== agentDir) {
      runtimeDir = agentDir;
      runtimePromise = sdk.ModelRuntime.create({
        authPath,
        modelsPath,
        modelsStorePath,
        allowModelNetwork: false,
        refreshOnCreate: false,
      }).catch((e) => {
        runtimePromise = null;
        throw e;
      });
    }
    const runtime = await runtimePromise;
    return runtime;
  }

  /** 一次性构建一个「干净」runtime（用于登录 / 刷新 / 探测，不污染共享运行时）。 */
  async function createEphemeralRuntime(extra = {}) {
    const { sdk } = await getSdk();
    return sdk.ModelRuntime.create({
      authPath,
      modelsPath,
      modelsStorePath,
      allowModelNetwork: false,
      refreshOnCreate: false,
      ...extra,
    });
  }

  /** 按需刷新共享 runtime（读 models.json / auth.json 的最新内容，不联网）。 */
  async function refreshedRuntime() {
    const runtime = await getRuntime();
    await runtime.refresh({ allowNetwork: false });
    return runtime;
  }

  async function getAvailableModels() {
    const runtime = await getRuntime();
    return runtime.getAvailable();
  }

  // ===== /api/models-config =====

  function getModelsConfig() {
    return readModelsConfig();
  }

  async function putModelsConfig(body) {
    const config = normalizeContextWindowOverrides(body);
    checkProviderEntries(config);
    checkImageMaxBytes(config);
    checkSamplingParams(config);
    await writeModelsConfig(config);
    return { success: true };
  }

  // ===== /api/models-config/discover =====

  async function discoverModels(body) {
    const providerName = typeof body?.providerName === "string" ? body.providerName.trim() : "";
    if (!providerName) throw httpError(400, "providerName is required");
    if (!isRecord(body.provider)) throw httpError(400, "provider is required");

    const configuredBaseUrl = typeof body.provider.baseUrl === "string" ? body.provider.baseUrl.trim() : "";
    const configuredApi = typeof body.provider.api === "string" && body.provider.api ? body.provider.api : "";

    let auth;
    try {
      auth = await resolveDiscoveryAuth(providerName, body.provider);
    } catch (error) {
      if (!configuredBaseUrl) throw httpError(400, "Base URL is required");
      throw error;
    }
    if (typeof body.provider.apiKey === "string" && body.provider.apiKey.trim() && !auth.apiKey) {
      throw httpError(400, `No API key found for "${providerName}"`);
    }

    const baseUrl = configuredBaseUrl || auth.baseUrl || "";
    if (!baseUrl) throw httpError(400, "Base URL is required");
    const api = configuredApi || auth.api || "openai-completions";

    let endpoint;
    try {
      endpoint = buildModelsListUrl(baseUrl, api);
    } catch {
      throw httpError(400, "Base URL is invalid");
    }

    const headers = buildAuthHeaders(api, auth.apiKey, auth.headers);
    let response;
    try {
      response = await fetch(endpoint, {
        headers,
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
    } catch (error) {
      if (error?.name === "TimeoutError") throw httpError(504, "Upstream model list request timed out");
      throw httpError(502, error instanceof Error ? error.message : String(error));
    }
    const responseText = await response.text();
    if (!response.ok) {
      throw httpError(502, responseText.slice(0, 500) || `Upstream returned HTTP ${response.status}`);
    }
    let payload;
    try {
      payload = JSON.parse(responseText);
    } catch {
      throw httpError(502, "Upstream model list was not valid JSON");
    }
    const models = parseDiscoveredModels(payload);
    if (models.length === 0) throw httpError(502, "No models found in the upstream response");
    return { models, endpoint: endpoint.toString() };
  }

  function buildAuthHeaders(api, apiKey, configured) {
    const headers = new Headers(configured ?? {});
    if (!headers.has("accept")) headers.set("Accept", "application/json");
    if (!apiKey) return headers;
    if (api === "anthropic-messages") {
      if (!headers.has("x-api-key")) headers.set("x-api-key", apiKey);
      if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
    } else if (api === "google-generative-ai") {
      if (!headers.has("x-goog-api-key")) headers.set("x-goog-api-key", apiKey);
    } else if (!headers.has("authorization")) {
      headers.set("Authorization", `Bearer ${apiKey}`);
    }
    return headers;
  }

  async function resolveDiscoveryAuth(providerName, provider) {
    let tempDir;
    try {
      tempDir = mkdtempSync(join(tmpdir(), "piweb-model-discovery-"));
      const tempModels = join(tempDir, "models.json");
      const discoveryModelId = "__piweb_model_discovery__";
      writeFileSync(tempModels, JSON.stringify({
        providers: {
          [providerName]: { ...provider, models: [{ id: discoveryModelId }] },
        },
      }, null, 2), "utf8");
      const { sdk } = await getSdk();
      const runtime = await sdk.ModelRuntime.create({ modelsPath: tempModels });
      const loadError = runtime.getError();
      if (loadError) throw new Error(loadError);
      const model = runtime.getModel(providerName, discoveryModelId);
      if (!model) throw new Error(`Unable to load provider "${providerName}"`);

      const baseUrl = model.baseUrl?.trim() || runtime.getProvider(providerName)?.baseUrl?.trim() || undefined;
      const api = model.api ?? runtime.getModels(providerName)[0]?.api;
      const resolved = await runtime.getAuth(model);
      if (resolved) {
        return {
          apiKey: resolved.auth.apiKey,
          headers: stringRecord(resolved.auth.headers),
          baseUrl,
          api,
        };
      }
      return {
        headers: stringRecord(runtime.getCompatibilityRequestConfig(model).headers),
        baseUrl,
        api,
      };
    } finally {
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    }
  }

  // ===== /api/models-config/test =====

  async function testModel(body) {
    const providerName = typeof body?.providerName === "string" ? body.providerName.trim() : "";
    if (!providerName) throw httpError(400, "providerName is required");
    if (!isRecord(body.provider)) throw httpError(400, "provider is required");
    if (!isRecord(body.model)) throw httpError(400, "model is required");
    const modelId = typeof body.model.id === "string" ? body.model.id.trim() : "";
    if (!modelId) throw httpError(400, "Model ID is required");

    let tempDir;
    try {
      tempDir = mkdtempSync(join(tmpdir(), "piweb-model-test-"));
      const tempModels = join(tempDir, "models.json");
      writeFileSync(tempModels, JSON.stringify({
        providers: {
          [providerName]: { ...body.provider, models: [{ ...body.model, id: modelId }] },
        },
      }, null, 2), "utf8");

      const { sdk } = await getSdk();
      const modelRuntime = await sdk.ModelRuntime.create({ modelsPath: tempModels, authPath });
      const loadError = modelRuntime.getError();
      if (loadError) throw httpError(500, loadError);

      const model = modelRuntime.getModel(providerName, modelId);
      if (!model) throw httpError(404, `Model not found: ${providerName}/${modelId}`);

      if (!modelRuntime.getProviderAuthStatus(providerName).configured) {
        throw httpError(400, `No API key found for "${providerName}"`);
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
      let status;
      const startedAt = Date.now();
      try {
        const message = await modelRuntime.completeSimple(model, {
          messages: [{ role: "user", content: "Reply with OK only.", timestamp: Date.now() }],
        }, {
          sessionId: randomUUID(),
          maxTokens: 16,
          timeoutMs: TEST_TIMEOUT_MS,
          maxRetries: 0,
          cacheRetention: "none",
          signal: controller.signal,
          onResponse: (response) => { status = response.status; },
        });
        const latencyMs = Date.now() - startedAt;
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          return {
            ok: false,
            error: message.errorMessage ?? (controller.signal.aborted ? "Test timed out" : "Model returned an error"),
            latencyMs,
            status,
          };
        }
        return {
          ok: true,
          latencyMs,
          status,
          responseText: assistantText(message).slice(0, 300),
        };
      } finally {
        clearTimeout(timeout);
      }
    } finally {
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    }
  }

  function assistantText(message) {
    return (message.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
  }

  // ===== 一次性文本生成（会话标题等轻量请求）=====

  async function completeText({ provider, modelId, systemPrompt, prompt, maxTokens = 32, timeoutMs = 15_000, thinkingLevel }) {
    const providerId = typeof provider === "string" ? provider.trim() : "";
    const id = typeof modelId === "string" ? modelId.trim() : "";
    if (!providerId || !id) throw httpError(400, "provider and modelId are required");
    if (typeof prompt !== "string" || !prompt.trim()) throw httpError(400, "prompt is required");
    const runtime = await refreshedRuntime();
    const model = runtime.getModel(providerId, id);
    if (!model) throw httpError(404, `Model not found: ${providerId}/${id}`);
    if (!runtime.getProviderAuthStatus(providerId).configured) {
      throw httpError(400, `No API key found for "${providerId}"`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Text generation timed out")), timeoutMs);
    try {
      const message = await runtime.completeSimple(model, {
        ...(systemPrompt ? { systemPrompt } : {}),
        messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
      }, {
        sessionId: randomUUID(),
        maxTokens,
        ...(thinkingLevel && thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
        timeoutMs,
        maxRetries: 0,
        cacheRetention: "none",
        disableContinuation: true,
        signal: controller.signal,
      });
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw httpError(502, message.errorMessage ?? (controller.signal.aborted ? "Text generation timed out" : "Model returned an error"));
      }
      return assistantText(message);
    } finally {
      clearTimeout(timer);
    }
  }

  // ===== /api/models-config/catalog =====

  let catalogCache = { at: 0, value: null, inFlight: null };
  async function loadModelCatalog() {
    if (catalogCache.value && Date.now() - catalogCache.at < MODELS_DEV_TTL_MS) return catalogCache.value;
    catalogCache.inFlight ??= (async () => {
      const response = await fetch(MODELS_DEV_URL, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(MODELS_DEV_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`models.dev returned HTTP ${response.status}`);
      const entries = flattenModelsDevCatalog(await response.json());
      if (entries.length === 0) throw new Error("models.dev returned an empty catalog");
      return entries;
    })().finally(() => { catalogCache.inFlight = null; });
    try {
      const entries = await catalogCache.inFlight;
      catalogCache = { at: Date.now(), value: entries, inFlight: null };
      return entries;
    } catch (error) {
      if (catalogCache.value) return catalogCache.value;
      throw error;
    }
  }

  async function queryCatalog(params) {
    const query = String(params.q ?? "").slice(0, 120);
    const provider = String(params.provider ?? "").slice(0, 120);
    const baseUrl = String(params.baseUrl ?? "").slice(0, 500);
    const parsedLimit = Number.parseInt(String(params.limit ?? "50"), 10);
    const limit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
    const entries = await loadModelCatalog();
    const models = searchModelCatalog(entries, query, provider, limit);
    const recommendation = recommendModelCatalogPreset(entries, query, provider, baseUrl);
    return { models, recommendation, source: MODELS_DEV_URL };
  }

  // ===== /api/auth/providers =====

  function providersWithModelsJsonKey() {
    try {
      const { providers } = readModelsConfig();
      if (!isRecord(providers)) return new Set();
      return new Set(Object.keys(providers).filter((id) => {
        const entry = providers[id];
        return isRecord(entry) && typeof entry.apiKey === "string" && entry.apiKey !== "";
      }));
    } catch {
      return new Set();
    }
  }

  async function collectProviderListingInputs(runtime) {
    const models = runtime.getModels();
    const modelsJsonKeys = providersWithModelsJsonKey();
    const credentialTypes = new Map();
    try {
      for (const credential of await runtime.listCredentials()) {
        if (credential.type === "api_key" || credential.type === "oauth") {
          credentialTypes.set(credential.providerId, credential.type);
        }
      }
    } catch {
      // auth.json 损坏不应让整个列表为空
    }
    return runtime.getProviders().map((provider) => ({
      id: provider.id,
      name: provider.name,
      hasApiKeyLogin: Boolean(provider.auth.apiKey?.login),
      hasOAuth: Boolean(provider.auth.oauth),
      ...(provider.auth.oauth?.name ? { oauthName: provider.auth.oauth.name } : {}),
      status: runtime.getProviderAuthStatus(provider.id),
      ...(credentialTypes.has(provider.id) ? { credentialType: credentialTypes.get(provider.id) } : {}),
      ...(modelsJsonKeys.has(provider.id) ? { hasModelsJsonKey: true } : {}),
      modelCount: models.filter((model) => model.provider === provider.id).length,
    }));
  }

  async function listAuthProviders() {
    const runtime = await refreshedRuntime();
    const inputs = await collectProviderListingInputs(runtime);
    const oauthProviders = buildOAuthProviderList(inputs);
    const apiKeyProviders = buildApiKeyProviderList(inputs);
    const providerNames = Object.fromEntries(inputs.map((provider) => [provider.id, provider.name]));
    return { providers: oauthProviders, oauthProviders, apiKeyProviders, providerNames };
  }

  /** 当前登录 / key 状态（简化版：给 /api/providers 的旧面板留兼容）。 */
  async function getAuthStatus() {
    const runtime = await refreshedRuntime();
    return Object.fromEntries(runtime.getProviders().map((p) => [p.id, runtime.getProviderAuthStatus(p.id)]));
  }

  // ===== /api/auth/api-key/[provider] =====

  async function saveApiKey(provider, body, signal) {
    const { apiKey = "", serverUrl } = body ?? {};
    const llama = provider === "llama.cpp";
    if (typeof apiKey !== "string" || (!llama && !apiKey.trim())) {
      throw httpError(400, "apiKey is required");
    }
    const routerUrl = llama && typeof serverUrl === "string" ? parseHttpUrl(serverUrl) : null;
    if (llama && !routerUrl) {
      throw httpError(400, "Enter an http or https llama.cpp router URL");
    }
    const runtime = await createEphemeralRuntime();
    const apiKeyAuth = runtime.getProvider(provider)?.auth.apiKey;
    if (!apiKeyAuth?.login) throw httpError(400, `${provider} does not support API key login`);

    let keySubmitted = false;
    const credential = await apiKeyAuth.login({
      signal: signal ?? new AbortController().signal,
      notify: () => {},
      prompt: async (prompt) => {
        if (routerUrl && prompt.type === "text") return routerUrl.href;
        if (prompt.type === "select") {
          const keyOption = prompt.options.find((option) => option.id === "api-key" || option.id === "bearer-token");
          if (keyOption) return keyOption.id;
          throw new Error(`${provider} requires interactive authentication setup`);
        }
        if (!keySubmitted && prompt.type === "secret") {
          keySubmitted = true;
          return apiKey.trim();
        }
        throw new Error(`${provider} requires additional authentication settings`);
      },
    });
    // 直接写入凭据，不触发联网的目录刷新（与 pi-web 一致）。
    await storeProviderCredential(provider, credential);
    invalidateModelsCache();
    if (llama) {
      const catalog = await refreshModelCatalogs({ providers: [provider], signal });
      return { success: true, catalog };
    }
    const defaultModel = await saveProviderDefaultAfterAuth(await refreshedRuntime(), provider).catch(() => null);
    return { success: true, ...(defaultModel ? { defaultModel } : {}) };
  }

  function parseHttpUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:" ? url : null;
    } catch {
      return null;
    }
  }

  async function deleteApiKey(provider) {
    const removal = await removeStoredCredentialIfType(provider, "api_key");
    if (removal.status === "type_mismatch") {
      throw httpError(409, `${provider} is authenticated with OAuth, not an API key`);
    }
    if (removal.status === "not_found") {
      throw httpError(404, `No API key stored for ${provider}`);
    }
    invalidateModelsCache();
    return { success: true };
  }

  // ===== /api/auth/logout/[provider] =====

  async function logoutProvider(provider) {
    const runtime = await createEphemeralRuntime();
    if (!runtime.getProvider(provider)?.auth.oauth) {
      throw httpError(400, `Unknown provider: ${provider}`);
    }
    const removal = await removeStoredCredentialIfType(provider, "oauth");
    if (removal.status === "type_mismatch") {
      throw httpError(409, `${provider} is authenticated with an API key, not OAuth`);
    }
    invalidateModelsCache();
    return { ok: true };
  }

  // ===== auth.json 读写（参考 provider-credential-store）=====

  async function updateStoredCredentials(update) {
    await withFileLock(authPath, async () => {
      let content = "";
      try {
        content = await readFile(authPath, "utf8");
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      if (!existsSync(authPath)) {
        await writeTextAtomicUnlocked(authPath, "{}");
      }
      let parsed = {};
      try {
        const clean = content.replace(/^\uFEFF/, "");
        parsed = clean ? JSON.parse(clean) : {};
      } catch (error) {
        throw new Error(`Invalid auth.json: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!isRecord(parsed)) throw new Error("Invalid auth.json: expected an object");
      const { changed } = update(parsed);
      if (changed) await writeTextAtomicUnlocked(authPath, JSON.stringify(parsed, null, 2));
    });
  }

  async function storeProviderCredential(providerId, credential) {
    await updateStoredCredentials((credentials) => {
      credentials[providerId] = credential;
      return { changed: true };
    });
  }

  async function removeStoredCredentialIfType(providerId, expectedType) {
    let result = { status: "not_found" };
    await updateStoredCredentials((credentials) => {
      if (!Object.hasOwn(credentials, providerId)) {
        result = { status: "not_found" };
        return { changed: false };
      }
      const credential = credentials[providerId];
      const storedType = isRecord(credential) && typeof credential.type === "string" ? credential.type : "unknown";
      if (storedType !== expectedType) {
        result = { status: "type_mismatch", storedType };
        return { changed: false };
      }
      delete credentials[providerId];
      result = { status: "removed" };
      return { changed: true };
    });
    return result;
  }

  // ===== /api/auth/login/[provider]（SSE 状态机）=====

  // 等待浏览器粘贴的待处理回调：token -> { resolve, reject }
  const loginCallbacks = new Map();

  function resolveLoginCode(provider, token, code) {
    if (!token || !code) throw httpError(400, "token and code required");
    const callbacks = loginCallbacks.get(token);
    if (!callbacks) throw httpError(404, "No pending login for token");
    if (!token.startsWith(`${provider}-`)) throw httpError(400, "Token does not match provider");
    callbacks.resolve(code);
    loginCallbacks.delete(token);
    return { ok: true, provider };
  }

  /** 启动 OAuth 登录流程，通过 handlers 把事件推给 SSE 连接。 */
  async function startOAuthLogin(provider, handlers, signal) {
    const { sdk } = await getSdk();
    const runtime = await createEphemeralRuntime();
    if (!runtime.getProvider(provider)?.auth.oauth) {
      throw new Error(`Unknown provider: ${provider}`);
    }
    const settings = sdk.SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
    const loginOptions = { getDeviceId: () => settings.getOrCreateDeviceId() };

    const activeTokens = new Set();
    let pendingManualRequest;

    const createClientInputRequest = () => {
      const token = `${provider}-${randomUUID()}`;
      activeTokens.add(token);
      const promise = new Promise((resolve, reject) => {
        loginCallbacks.set(token, {
          resolve: (value) => {
            activeTokens.delete(token);
            loginCallbacks.delete(token);
            resolve(value);
          },
          reject: (error) => {
            activeTokens.delete(token);
            loginCallbacks.delete(token);
            reject(error);
          },
        });
      });
      return { token, promise };
    };
    const getManualInputRequest = () => {
      if (!pendingManualRequest) {
        pendingManualRequest = createClientInputRequest();
        pendingManualRequest.promise.finally(() => { pendingManualRequest = undefined; }).catch(() => {});
      }
      return pendingManualRequest;
    };
    const cleanup = () => {
      for (const token of activeTokens) {
        loginCallbacks.get(token)?.reject(new Error("Login cancelled"));
        loginCallbacks.delete(token);
      }
      activeTokens.clear();
    };
    signal?.addEventListener("abort", () => {
      cleanup();
      try { cleanup(); } catch {}
      handlers.onAbort?.();
    });

    try {
      await runtime.login(provider, "oauth", {
        prompt: async (prompt) => {
          const request = prompt.type === "manual_code" ? getManualInputRequest() : createClientInputRequest();
          if (prompt.type === "select") {
            handlers.send({
              type: "select_request",
              message: prompt.message,
              options: prompt.options,
              token: request.token,
            });
          } else {
            handlers.send({
              type: "prompt_request",
              message: prompt.message,
              placeholder: prompt.placeholder ?? null,
              token: request.token,
            });
          }
          return request.promise;
        },
        notify: (event) => {
          if (event.type === "auth_url") {
            const request = getManualInputRequest();
            handlers.send({
              type: "auth",
              url: event.url,
              instructions: event.instructions ?? null,
              token: request.token,
            });
          } else if (event.type === "device_code") {
            handlers.send({
              type: "device_code",
              userCode: event.userCode,
              verificationUri: event.verificationUri,
              intervalSeconds: event.intervalSeconds ?? null,
              expiresInSeconds: event.expiresInSeconds ?? null,
            });
          } else if (event.type === "info") {
            handlers.send({
              type: "info",
              message: event.message,
              links: (event.links ?? []).map((link) => ({ url: link.url, label: link.label ?? null })),
            });
          } else {
            handlers.send({ type: "progress", message: event.message });
          }
        },
        signal: signal ?? new AbortController().signal,
      }, loginOptions);

      // 登录成功后同步一次默认模型（与 pi 的 /login 行为一致）
      let defaultModel = null;
      try {
        defaultModel = await saveProviderDefaultAfterAuth(runtime, provider);
      } catch {}
      invalidateModelsCache();
      handlers.send({ type: "success", ...(defaultModel ? { defaultModel } : {}) });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg === "Login cancelled") handlers.send({ type: "cancelled" });
      else handlers.send({ type: "error", message: msg });
    } finally {
      cleanup();
      try { await settings.flush(); } catch {}
    }
  }

  // ===== /api/models/enabled =====

  async function loadEnabledContext() {
    const runtime = await refreshedRuntime();
    const models = await runtime.getAvailable();
    const { sdk, builtinProviderIds } = await getSdk();
    const settingsManager = sdk.SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
    return { runtime, models, settingsManager, builtinProviderIds, sdk };
  }

  function readEnabledSettings(settingsManager) {
    const projectPatterns = settingsManager.getProjectSettings().enabledModels;
    const scope = projectPatterns === undefined ? "global" : "project";
    return {
      patterns: settingsManager.getEnabledModels(),
      scope,
      path: displaySettingsPath(scope === "project" ? join(agentDir, ".pi", "settings.json") : settingsPath),
    };
  }

  async function writeEnabledModels(settingsManager, patterns) {
    const loadErrors = settingsManager.drainErrors();
    const globalLoadError = loadErrors.find((entry) => entry.scope === "global");
    if (globalLoadError) throw globalLoadError.error;
    settingsManager.setEnabledModels(patterns);
    await settingsManager.flush();
    const errors = settingsManager.drainErrors();
    if (errors.length > 0) throw errors[0].error;
  }

  async function buildEnabledView(context) {
    const { patterns, scope, path } = readEnabledSettings(context.settingsManager);
    const input = await buildEnabledModelsInput(patterns, context.models, context.sdk);
    const providerNames = new Map(context.runtime.getProviders().map((provider) => [provider.id, provider.name]));
    return buildEnabledModelsView({
      input,
      models: context.models,
      providerNames,
      customProviders: customProviderIds(context.runtime, context.builtinProviderIds),
      scope,
      settingsPath: path,
      computeState: computeEnabledModelsState,
      ...(context.runtime.getError() ? { modelError: context.runtime.getError() } : {}),
    });
  }

  async function getEnabledModels() {
    const context = await loadEnabledContext();
    return buildEnabledView(context);
  }

  async function putEnabledModels(body) {
    const op = body?.op;
    if (op !== "models" && op !== "provider" && op !== "clear" && op !== "prune" && op !== "resync") {
      throw httpError(400, "Invalid op");
    }
    if ((op === "models" || op === "provider") && typeof body.enabled !== "boolean") {
      throw httpError(400, "enabled must be a boolean");
    }
    const context = await loadEnabledContext();
    const { patterns, scope } = readEnabledSettings(context.settingsManager);
    if (scope === "project") {
      throw httpError(409, "Project settings override enabledModels", "project-scope");
    }

    const input = await buildEnabledModelsInput(patterns, context.models, context.sdk, { withProviderGlobs: true });
    let edit;
    if (op === "clear") {
      edit = clearEnabledModels(input);
    } else if (op === "prune") {
      edit = pruneStaleEnabledModels(input);
    } else if (op === "resync") {
      const renames = renamePairs(body.renames);
      const modelRenames = renamePairs(body.modelRenames ?? []);
      const fullyEnabled = stringArray(body.fullyEnabled ?? []);
      if (!renames || !modelRenames || !fullyEnabled) throw httpError(400, "Invalid resync payload");
      edit = await resyncAfterModelsConfigSave(context, input, { renames, modelRenames, fullyEnabled });
    } else {
      let refs;
      if (op === "provider") {
        if (typeof body.provider !== "string" || !body.provider) throw httpError(400, "provider is required");
        refs = context.models.filter((model) => model.provider === body.provider).map(modelRef);
      } else {
        const requested = stringArray(body.refs);
        if (!requested) throw httpError(400, "refs must be an array of strings");
        refs = requested;
      }
      edit = setModelsEnabled(input, refs, body.enabled === true);
    }

    if (!edit.ok) throw httpError(409, "At least one model must stay enabled", edit.reason);
    if (edit.changed) {
      await writeEnabledModels(context.settingsManager, edit.patterns);
      invalidateModelsCache();
    }
    return buildEnabledView(context);
  }

  function renamePairs(value) {
    if (!Array.isArray(value)) return null;
    const renames = [];
    for (const entry of value) {
      if (typeof entry !== "object" || entry === null) return null;
      const { from, to } = entry;
      if (typeof from !== "string" || typeof to !== "string" || !from || !to) return null;
      renames.push({ from, to });
    }
    return renames;
  }

  function stringArray(value) {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) return null;
    return value;
  }

  function samePatternList(a, b) {
    if (a === undefined || b === undefined) return a === b;
    return a.length === b.length && a.every((pattern, index) => pattern === b[index]);
  }

  async function resyncAfterModelsConfigSave(context, input, { renames, modelRenames, fullyEnabled }) {
    const original = input.patterns;
    const renamed = renameProviderPatterns(renameModelPatterns(original, modelRenames), renames);
    let current = renamed === original
      ? input
      : await buildEnabledModelsInput(renamed, context.models, context.sdk, { withProviderGlobs: true });
    const constrained = constrainProviderEntries(current);
    if (constrained.ok && constrained.changed) {
      current = await buildEnabledModelsInput(constrained.patterns, context.models, context.sdk, { withProviderGlobs: true });
    }
    const refs = fullyEnabled
      .map((id) => renames.find((rename) => rename.from === id)?.to ?? id)
      .flatMap((id) => context.models.filter((model) => model.provider === id).map(modelRef));
    const edit = setModelsEnabled(current, refs, true);
    if (!edit.ok) return edit;
    return { ok: true, patterns: edit.patterns, changed: !samePatternList(edit.patterns, original) };
  }

  // ===== /api/models/refresh =====

  const refreshPasses = new Map();
  function shareModelCatalogRefresh(options = {}) {
    const key = options.providers ? [...options.providers].sort().join(",") : "";
    const running = refreshPasses.get(key);
    if (running) return running;
    const pass = refreshModelCatalogs({ ...options, signal: undefined }).finally(() => {
      if (refreshPasses.get(key) === pass) refreshPasses.delete(key);
    });
    refreshPasses.set(key, pass);
    return pass;
  }

  async function refreshModelCatalogs(options = {}) {
    if (process.env.PI_OFFLINE !== undefined) return { completed: false, changed: false, reason: "offline" };
    const timeout = AbortSignal.timeout(CATALOG_REFRESH_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let runtime;
    try {
      runtime = await createEphemeralRuntime();
    } catch {
      return { completed: false, changed: false, reason: "runtime" };
    }
    const before = modelCatalogSignature(runtime.getModels());
    let completed = false;
    try {
      const result = await runtime.refresh({
        ...(options.providers ? { providers: options.providers } : {}),
        force: true,
        allowNetwork: true,
        signal,
      });
      completed = !result.aborted && result.errors.size === 0;
    } catch {
      completed = false;
    }
    const changed = modelCatalogSignature(runtime.getModels()) !== before;
    if (changed) invalidateModelsCache();
    return { completed, changed };
  }

  function modelCatalogSignature(models) {
    return models
      .map((model) => `${model.provider}\u0000${model.id}\u0000${model.name}`)
      .sort()
      .join("\n");
  }

  // ===== 默认模型（沿用 pi 内置的 provider 默认模型表）=====

  /** pi 的 defaultModelPerProvider（`/login` 为 provider 选中的默认模型）。 */
  const DEFAULT_MODEL_PER_PROVIDER = {
    "amazon-bedrock": "us.anthropic.claude-opus-5-5",
    "ant-ling": "Ling-3.1-flash",
    anthropic: "claude-opus-5-5",
    openai: "gpt-6.2-sol",
    azure: "gpt-6.2-sol",
    "openai-codex": "gpt-6.2-sol",
    radius: "deepseek-v4.1-flash",
    nvidia: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    deepseek: "deepseek-v4-pro",
    google: "gemini-4-argon",
    "google-vertex": "gemini-4-argon",
    "google-ai-ultra": "gemini-helium",
    "github-copilot": "gpt-6.1-sol",
    openrouter: "moonshotai/kimi-k2.7-code",
    "vercel-ai-gateway": "zai/glm-5.3",
    xai: "grok-4.7",
    groq: "openai/gpt-oss-120b",
    cerebras: "gpt-oss-120b",
    zai: "glm-5.3",
    "zai-coding-cn": "glm-5.3",
    mistral: "mistral-medium-latest",
    minimax: "MiniMax-M3",
    "minimax-cn": "MiniMax-M3",
    moonshotai: "kimi-k2.7-code",
    "moonshotai-cn": "kimi-k2.7-code",
    huggingface: "moonshotai/Kimi-K2.7-Code",
    fireworks: "accounts/fireworks/models/kimi-k3",
    together: "moonshotai/Kimi-K3",
    baseten: "zai-org/GLM-5.3",
    opencode: "kimi-k3.1-pro",
    "opencode-go": "kimi-k3.1-pro",
    "kimi-coding": "kimi-for-coding",
    meta: "muse-spark-1.3",
    "cloudflare-workers-ai": "@cf/zai-org/glm-5.3",
    "cloudflare-ai-gateway": "workers-ai/@cf/zai-org/glm-5.3",
    "qwen-token-plan": "qwen3.8-max",
    "qwen-token-plan-cn": "qwen3.8-max",
    "qwen-token-plan-individual": "qwen3.8-max",
    "qwen-token-plan-individual-cn": "qwen3.8-max",
    xiaomi: "mimo-v2.6-pro",
    "xiaomi-token-plan-cn": "mimo-v2.6-pro",
    "xiaomi-token-plan-ams": "mimo-v2.6-pro",
    "xiaomi-token-plan-sgp": "mimo-v2.6-pro",
  };

  /** 首次登录 / 保存 key 获得第一个模型时，写入 provider 的默认模型（与 pi 的 /login 一致）。 */
  async function saveProviderDefaultAfterAuth(runtime, provider) {
    try {
      if (runtime.getProvider(provider)?.getDefaultModelId) return null;
      const available = await runtime.getAvailable();
      const defaultId = DEFAULT_MODEL_PER_PROVIDER[provider];
      if (!defaultId) return null;
      if (!available.some((model) => model.provider === provider && model.id === defaultId)) return null;
      const { sdk } = await getSdk();
      const settings = sdk.SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
      settings.setDefaultModelAndProvider(provider, defaultId);
      await settings.flush();
      const errors = settings.drainErrors();
      if (errors.length > 0) throw errors[0].error;
      return { provider, modelId: defaultId };
    } catch (error) {
      console.error(`[piweb] 无法保存 ${provider} 的默认模型:`, error);
      return null;
    }
  }

  return {
    getModelsConfig,
    putModelsConfig,
    readModelsConfig,
    writeModelsConfig,
    discoverModels,
    testModel,
    completeText,
    getAvailableModels,
    queryCatalog,
    listAuthProviders,
    getAuthStatus,
    saveApiKey,
    deleteApiKey,
    logoutProvider,
    resolveLoginCode,
    startOAuthLogin,
    getEnabledModels,
    putEnabledModels,
    shareModelCatalogRefresh,
    refreshModelCatalogs,
    invalidateModelsCache,
    // 测试/调试
    _getSdk: () => getSdk(),
    _getRuntime: () => getRuntime(),
    _paths: { modelsPath, authPath, modelsStorePath, settingsPath },
  };
}

function stringRecord(value) {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry) => typeof entry[1] === "string"));
}

function httpError(status, message, reason) {
  const err = new Error(message);
  err.statusCode = status;
  if (reason) err.reason = reason;
  return err;
}
