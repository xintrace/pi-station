/**
 * 供应商配置：内置供应商目录（来自 pi 的模型目录）、自定义供应商（models.json）、
 * 远程模型自动拉取，以及首次启动引导状态。
 */
import { readFile, stat, access, readdir } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { execFile } from "node:child_process";
import { join, dirname, delimiter, resolve } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { writeTextAtomic } from "./paths.mjs";

const FETCH_TIMEOUT_MS = 12000;
const FETCH_BODY_LIMIT = 4 * 1024 * 1024;

/** pi 内置供应商的展示名与环境变量（源自 pi 1.11 providers 文档）。 */
const BUILTIN_META = {
  "amazon-bedrock": { name: "Amazon Bedrock", env: ["AWS_PROFILE", "AWS_ACCESS_KEY_ID"] },
  "ant-ling": { name: "Ant Ling", env: ["ANT_LING_API_KEY"] },
  anthropic: { name: "Anthropic", env: ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"] },
  azure: { name: "Azure OpenAI", env: ["AZURE_OPENAI_API_KEY"] },
  baseten: { name: "Baseten", env: ["BASETEN_API_KEY"] },
  cerebras: { name: "Cerebras", env: ["CEREBRAS_API_KEY"] },
  "cloudflare-ai-gateway": { name: "Cloudflare AI Gateway", env: ["CLOUDFLARE_API_KEY"] },
  "cloudflare-workers-ai": { name: "Cloudflare Workers AI", env: ["CLOUDFLARE_API_KEY"] },
  deepseek: { name: "DeepSeek", env: ["DEEPSEEK_API_KEY"] },
  fireworks: { name: "Fireworks AI", env: ["FIREWORKS_API_KEY"] },
  "github-copilot": { name: "GitHub Copilot", env: ["COPILOT_GITHUB_TOKEN"] },
  google: { name: "Google Gemini", env: ["GEMINI_API_KEY"] },
  "google-ai-ultra": { name: "Google AI Ultra", env: ["GEMINI_API_KEY"] },
  "google-vertex": { name: "Google Vertex AI", env: ["GOOGLE_CLOUD_API_KEY"] },
  groq: { name: "Groq", env: ["GROQ_API_KEY"] },
  huggingface: { name: "Hugging Face", env: ["HF_TOKEN"] },
  "kimi-coding": { name: "Kimi For Coding", env: ["KIMI_API_KEY"] },
  meta: { name: "Meta", env: ["META_API_KEY"] },
  minimax: { name: "MiniMax", env: ["MINIMAX_API_KEY"] },
  "minimax-cn": { name: "MiniMax (China)", env: ["MINIMAX_CN_API_KEY"] },
  mistral: { name: "Mistral", env: ["MISTRAL_API_KEY"] },
  moonshotai: { name: "Moonshot AI", env: ["MOONSHOT_API_KEY"] },
  "moonshotai-cn": { name: "Moonshot AI (China)", env: ["MOONSHOT_API_KEY"] },
  nvidia: { name: "NVIDIA NIM", env: ["NVIDIA_API_KEY"] },
  openai: { name: "OpenAI", env: ["OPENAI_API_KEY"] },
  "openai-codex": { name: "OpenAI Codex", env: [] },
  opencode: { name: "OpenCode Zen", env: ["OPENCODE_API_KEY"] },
  "opencode-go": { name: "OpenCode Go", env: ["OPENCODE_API_KEY"] },
  openrouter: { name: "OpenRouter", env: ["OPENROUTER_API_KEY"] },
  "qwen-token-plan": { name: "Qwen Token Plan Team", env: ["QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"] },
  "qwen-token-plan-cn": { name: "Qwen Token Plan Team (China)", env: ["QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"] },
  "qwen-token-plan-individual": { name: "Qwen Token Plan Individual", env: ["QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"] },
  "qwen-token-plan-individual-cn": { name: "Qwen Token Plan Individual (China)", env: ["QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"] },
  radius: { name: "Radius", env: ["RADIUS_API_KEY"] },
  together: { name: "Together AI", env: ["TOGETHER_API_KEY"] },
  typesafe: { name: "TypeSafe", env: ["TYPESAFE_API_KEY"] },
  "vercel-ai-gateway": { name: "Vercel AI Gateway", env: ["AI_GATEWAY_API_KEY"] },
  xai: { name: "xAI", env: ["XAI_API_KEY"] },
  xiaomi: { name: "Xiaomi MiMo", env: ["XIAOMI_API_KEY"] },
  "xiaomi-token-plan-ams": { name: "Xiaomi MiMo Token Plan (AMS)", env: ["XIAOMI_TOKEN_PLAN_AMS_API_KEY"] },
  "xiaomi-token-plan-cn": { name: "Xiaomi MiMo Token Plan (CN)", env: ["XIAOMI_TOKEN_PLAN_CN_API_KEY"] },
  "xiaomi-token-plan-sgp": { name: "Xiaomi MiMo Token Plan (SGP)", env: ["XIAOMI_TOKEN_PLAN_SGP_API_KEY"] },
  zai: { name: "ZAI Coding Plan", env: ["ZAI_API_KEY"] },
  "zai-coding-cn": { name: "ZAI Coding Plan (China)", env: ["ZAI_CODING_CN_API_KEY"] },
};

/** 常用 API 协议（供 UI 下拉与数据校验参考）。 */
export const API_PROTOCOLS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "azure-openai-responses",
  "bedrock-converse-stream",
  "mistral-conversations",
];

/** 供自定义供应商选择的“常见内置供应商”排序（设置与引导里优先展示）。 */
export const POPULAR_PROVIDERS = [
  "anthropic", "openai", "google", "deepseek", "openrouter", "xai", "groq", "mistral",
  "moonshotai", "moonshotai-cn", "zai", "zai-coding-cn", "minimax", "minimax-cn",
  "xiaomi", "kimi-coding", "opencode", "together", "fireworks", "huggingface", "nvidia",
];

const PLACEHOLDER_RE = /\{[^}]+\}/;
const PROVIDER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function titleCase(id) {
  return String(id)
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => (w.length <= 3 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)))
    .join(" ");
}

/** 展开 apiKey 中的 $VAR / ${VAR} 环境变量引用，返回实际值。 */
function resolveSecret(raw) {
  if (typeof raw !== "string") return "";
  const value = raw.trim();
  if (!value) return "";
  if (value.startsWith("!")) return ""; // 不在这里执行命令，交由 pi 运行时解析
  return value
    .replace(/\$\$|\$!/g, (m) => (m === "$$" ? "$" : "!"))
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, a, b) => process.env[a || b] ?? "");
}

/** 从候选位置定位 pi-ai 的 models.generated.js。 */
async function resolveCatalogFile(agentDir, piBin) {
  const candidates = [];
  const push = (p) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };

  const envDir = process.env.PIWEB_PI_AI_DIR ?? process.env.PI_STATION_PI_AI_DIR;
  if (envDir) {
    push(join(envDir, "models.generated.js"));
    push(join(envDir, "dist", "models.generated.js"));
  }

  const tryManaged = async (root) => {
    try {
      const version = (await readFile(join(root, "install", "current-version"), "utf8")).trim();
      if (!version) return;
      for (const pkg of ["@earendil-works/pi-ai", "@mariozechner/pi-ai"]) {
        push(join(root, "install", "releases", version, "node_modules", pkg, "dist", "models.generated.js"));
      }
    } catch {}
  };

  // agentDir 恰好是 pi agent 目录时（~/.pi/agent），直接走 managed install
  await tryManaged(agentDir);
  await tryManaged(join(homedir(), ".pi", "agent"));

  const locateBin = async (bin) => {
    if (!bin) return null;
    if (bin.includes("/") || bin.includes("\\")) return resolve(bin);
    const dirs = String(process.env.PATH ?? "").split(delimiter).filter(Boolean);
    for (const dir of dirs) {
      const full = join(dir, bin);
      try {
        await access(full, fsConstants.X_OK);
        return full;
      } catch {}
    }
    return null;
  };

  const bin = await locateBin(piBin || process.env.PIWEB_PI_BIN || process.env.PI_STATION_PI_BIN || "pi");
  if (bin) {
    // wrapper 上两级是 agent 目录（~/.pi/agent/bin/pi → ~/.pi/agent）
    await tryManaged(dirname(dirname(bin)));
    await tryManaged(dirname(bin));
    // 遍历 bin 所在路径向上查找 node_modules/pi-ai
    let dir = dirname(bin);
    for (let i = 0; i < 8 && dir && dir !== dirname(dir); i += 1) {
      for (const pkg of ["@earendil-works/pi-ai", "@mariozechner/pi-ai"]) {
        push(join(dir, "node_modules", pkg, "dist", "models.generated.js"));
      }
      dir = dirname(dir);
    }
  }

  for (const root of ["/opt/homebrew/lib/node_modules", "/usr/local/lib/node_modules"]) {
    for (const pkg of ["@earendil-works/pi-ai", "@mariozechner/pi-ai"]) {
      push(join(root, pkg, "dist", "models.generated.js"));
    }
  }

  // npm 全局 root 作为最后兜底
  try {
    const npmRoot = await new Promise((resolvePromise) => {
      execFile("npm", ["root", "-g"], { timeout: 4000 }, (err, stdout) => {
        resolvePromise(err ? null : String(stdout).trim());
      });
    });
    if (npmRoot) {
      for (const pkg of ["@earendil-works/pi-ai", "@mariozechner/pi-ai"]) {
        push(join(npmRoot, pkg, "dist", "models.generated.js"));
      }
    }
  } catch {}

  for (const file of candidates) {
    try {
      const st = await stat(file);
      if (st.isFile()) return file;
    } catch {}
  }
  return null;
}

function emptyCatalog() {
  return { available: false, file: null, providers: {} };
}

async function normalizeCatalog(rawModels) {
  const providers = {};
  if (!isPlainObject(rawModels)) return providers;
  for (const [pid, group] of Object.entries(rawModels)) {
    if (!isPlainObject(group)) continue;
    const models = [];
    for (const m of Object.values(group)) {
      if (!isPlainObject(m) || typeof m.id !== "string" || !m.id) continue;
      if (typeof m.type === "string" && m.type !== "chat") continue;
      models.push({
        id: m.id,
        name: typeof m.name === "string" && m.name ? m.name : m.id,
        api: typeof m.api === "string" ? m.api : undefined,
        baseUrl: typeof m.baseUrl === "string" ? m.baseUrl : undefined,
        reasoning: typeof m.reasoning === "boolean" ? m.reasoning : undefined,
        input: Array.isArray(m.input) ? m.input.filter((x) => x === "text" || x === "image") : undefined,
        cost: isPlainObject(m.cost) ? m.cost : undefined,
        contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : undefined,
        maxTokens: typeof m.maxTokens === "number" ? m.maxTokens : undefined,
        compatKeys: isPlainObject(m.compat) ? Object.keys(m.compat) : undefined,
      });
    }
    if (models.length === 0) continue;
    const apiCounts = new Map();
    for (const m of models) if (m.api) apiCounts.set(m.api, (apiCounts.get(m.api) ?? 0) + 1);
    const api = [...apiCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const baseUrl = models.map((m) => m.baseUrl).find((u) => typeof u === "string" && u && !PLACEHOLDER_RE.test(u))
      ?? models.map((m) => m.baseUrl).find(Boolean);
    providers[pid] = {
      id: pid,
      name: BUILTIN_META[pid]?.name ?? titleCase(pid),
      api,
      baseUrl,
      models,
    };
  }
  return providers;
}

/** 供 pi 保存时使用的模型条目：保留内置目录元数据，去掉会覆盖 provider baseUrl 的字段。 */
function toStoredModel(model, defaultApi) {
  if (!model || typeof model !== "object") return null;
  const id = typeof model.id === "string" ? model.id.trim() : "";
  if (!id) return null;
  const out = { id };
  if (typeof model.name === "string" && model.name.trim() && model.name.trim() !== id) {
    out.name = model.name.trim();
  }
  if (typeof model.api === "string" && model.api && model.api !== defaultApi) out.api = model.api;
  if (typeof model.reasoning === "boolean") out.reasoning = model.reasoning;
  if (Array.isArray(model.input) && model.input.length > 0) {
    out.input = model.input.filter((x) => x === "text" || x === "image");
    if (out.input.length === 0) delete out.input;
  }
  if (isPlainObject(model.cost)) out.cost = model.cost;
  if (typeof model.contextWindow === "number" && model.contextWindow > 0) out.contextWindow = model.contextWindow;
  if (typeof model.maxTokens === "number" && model.maxTokens > 0) out.maxTokens = model.maxTokens;
  if (isPlainObject(model.thinkingLevelMap)) {
    const map = {};
    for (const [k, v] of Object.entries(model.thinkingLevelMap)) {
      if (v === null || typeof v === "string") map[k] = v;
    }
    if (Object.keys(map).length > 0) out.thinkingLevelMap = map;
  }
  return out;
}

// 参考 pi-web lib/model-discovery.ts：只提取跨网关语义稳定的能力字段，
// 不猜 max_tokens（有的网关填的是输入上限）和 pricing（单位可能是 per-token 或 per-million）。
const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const CONTEXT_WINDOW_FIELDS = [
  "context_length", "contextLength", "context_window", "contextWindow",
  "max_model_len", "max_input_tokens", "inputTokenLimit",
];
const MAX_TOKENS_FIELDS = ["max_output_tokens", "maxOutputTokens", "max_completion_tokens", "outputTokenLimit"];
const REASONING_FIELDS = ["supports_reasoning", "supportsReasoning", "reasoning", "thinking"];
const EFFORT_LIST_FIELDS = ["supported_efforts", "supportedEfforts", "reasoning_levels"];
const EFFORT_OBJECT_LIST_FIELDS = ["supported_levels", "supportedLevels"];
const INPUT_MODALITIES = new Set(["text", "image"]);
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function cleanString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function firstPositiveInteger(obj, fields) {
  for (const field of fields) {
    const raw = obj[field];
    const n = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : raw;
    if (typeof n === "number" && Number.isSafeInteger(n) && n > 0) return n;
  }
  return undefined;
}

function inputModalitiesFromValue(item) {
  const candidates = [
    isPlainObject(item.modalities) ? item.modalities.input : undefined,
    item.input_modalities,
    isPlainObject(item.architecture) ? item.architecture.input_modalities : undefined,
    item.input,
  ];
  const list = candidates.find(Array.isArray);
  if (!list) return undefined;
  const input = Array.from(new Set(list
    .filter((x) => typeof x === "string")
    .map((x) => x.trim().toLowerCase())
    .filter((x) => INPUT_MODALITIES.has(x))));
  return input.length ? input : undefined;
}

function thinkingLevelMapFromEfforts(item) {
  const effort = isPlainObject(item.effort) ? item.effort : null;
  const list = [
    ...EFFORT_LIST_FIELDS.map((field) => item[field]),
    ...(effort ? EFFORT_OBJECT_LIST_FIELDS.map((field) => effort[field]) : []),
  ].find(Array.isArray);
  if (!list) return undefined;
  const advertised = new Set(list.filter((x) => typeof x === "string"));
  if (!EFFORT_LEVELS.some((level) => advertised.has(level))) return undefined;
  const map = {};
  for (const level of EFFORT_LEVELS) {
    if (!advertised.has(level)) map[level] = null;
    else if (level === "xhigh" || level === "max") map[level] = level;
  }
  return map;
}

function remoteCapabilities(item) {
  const reasoning = REASONING_FIELDS.some((field) => item[field] === true);
  const thinkingLevelMap = reasoning ? thinkingLevelMapFromEfforts(item) : undefined;
  const input = inputModalitiesFromValue(item);
  const contextWindow = firstPositiveInteger(item, CONTEXT_WINDOW_FIELDS);
  const maxTokens = firstPositiveInteger(item, MAX_TOKENS_FIELDS);
  return {
    ...(reasoning ? { reasoning: true } : {}),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(input ? { input } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {}),
  };
}

function extractRemoteModels(payload) {
  let list = [];
  if (Array.isArray(payload)) list = payload;
  else if (isPlainObject(payload)) {
    for (const key of ["data", "models", "results", "items"]) {
      const candidate = payload[key];
      if (Array.isArray(candidate)) { list = candidate; break; }
      if (isPlainObject(candidate)) { list = Object.values(candidate); break; }
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item === "string") {
      const id = item.trim().replace(/^models\//, "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id });
      continue;
    }
    if (!isPlainObject(item)) continue;
    if (Array.isArray(item.supportedGenerationMethods) && !item.supportedGenerationMethods.includes("generateContent")) {
      continue;
    }
    let id = item.id ?? item.model ?? item.name ?? item.slug;
    if (typeof id !== "string" || !id.trim()) continue;
    id = id.trim().replace(/^models\//, "");
    if (seen.has(id)) continue;
    seen.add(id);
    const rawName = cleanString(item.display_name) ?? cleanString(item.displayName)
      ?? (cleanString(item.id) || cleanString(item.model) ? cleanString(item.name) : undefined)
      ?? cleanString(item.name);
    const cleanName = rawName && rawName.replace(/^models\//, "") !== id ? rawName : undefined;
    out.push({ id, ...(cleanName ? { name: cleanName } : {}), ...remoteCapabilities(item) });
  }
  return out;
}

/** 过滤用户填写的自定义请求头，去掉非法头名和含换行的值。 */
function sanitizeHeaders(raw) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!key || !HEADER_NAME_RE.test(key)) continue;
    if (typeof v !== "string" || /[\r\n]/.test(v)) continue;
    if (!v.trim()) continue;
    out[key] = v.trim();
  }
  return out;
}

async function fetchJsonWithTimeout(urlStr, headers) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(urlStr, { headers, signal: controller.signal, redirect: "follow" });
    const text = await r.text();
    if (text.length > FETCH_BODY_LIMIT) throw new Error("响应过大");
    if (!r.ok) {
      const snippet = text.slice(0, 200).replace(/\s+/g, " ").trim();
      const err = new Error(`HTTP ${r.status}${snippet ? `：${snippet}` : ""}`);
      err.status = r.status;
      throw err;
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("响应不是 JSON");
    }
  } catch (e) {
    if (e?.name === "AbortError") throw new Error(`请求超时（${Math.round(FETCH_TIMEOUT_MS / 1000)}s）`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function isVersionedBase(base) {
  return /\/v\d+(?:alpha|beta)?(?:\/|$)|\/compatible-mode\/v\d+\/?$|\/coding\/v\d+\/?$/i.test(base);
}

function joinUrl(base, suffix) {
  return String(base).replace(/\/+$/, "") + suffix;
}

/** 按协议尝试远程模型列表端点。 */
async function fetchRemoteModels({ api, baseUrl, apiKey, extraHeaders }) {
  if (!baseUrl) throw new Error("缺少 baseUrl");
  if (PLACEHOLDER_RE.test(baseUrl)) throw new Error("baseUrl 含占位符，请填写真实地址");
  const base = String(baseUrl).trim();
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    throw new Error("baseUrl 不是合法的 URL");
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error("baseUrl 必须是 http(s) URL");
  const key = resolveSecret(apiKey);
  const apiName = String(api || "openai-completions");

  if (apiName === "anthropic-messages" || apiName === "openai-completions" || apiName === "openai-responses"
    || apiName === "azure-openai-responses" || apiName === "openai-codex-responses" || apiName === "google-generative-ai"
    || apiName === "google-vertex" || apiName === "google-interactions") {
    // 可尝试远程列表
  } else {
    const err = new Error(`协议 ${apiName} 不支持自动拉取模型`);
    err.unsupported = true;
    throw err;
  }

  const custom = sanitizeHeaders(extraHeaders);

  if (apiName === "anthropic-messages") {
    const headers = { accept: "application/json", "anthropic-version": "2023-06-01", ...custom };
    if (key) headers["x-api-key"] = key;
    const urls = isVersionedBase(base)
      ? [joinUrl(base, "/models")]
      : [joinUrl(base, "/v1/models"), joinUrl(base, "/models")];
    let lastErr;
    for (const u of urls) {
      try {
        return { payload: await fetchJsonWithTimeout(u, headers), endpoint: u };
      } catch (e) {
        lastErr = e;
        if (e?.status === 401 || e?.status === 403 || e?.status === 404) continue;
        break;
      }
    }
    throw lastErr;
  }

  if (apiName.startsWith("google-")) {
    const headers = { accept: "application/json", ...custom };
    if (key) headers["x-goog-api-key"] = key;
    const sep = key ? `?key=${encodeURIComponent(key)}` : "";
    const urls = isVersionedBase(base)
      ? [joinUrl(base, `/models${sep}`)]
      : [joinUrl(base, `/v1beta/models${sep}`), joinUrl(base, `/models${sep}`)];
    let lastErr;
    for (const u of urls) {
      try {
        return { payload: await fetchJsonWithTimeout(u, headers), endpoint: u };
      } catch (e) {
        lastErr = e;
        if (e?.status === 401 || e?.status === 403 || e?.status === 404) continue;
        break;
      }
    }
    throw lastErr;
  }

  // OpenAI 兼容（含 responses / codex / azure）
  const headers = { accept: "application/json", ...custom };
  if (key) headers.authorization = `Bearer ${key}`;
  const urls = isVersionedBase(base)
    ? [joinUrl(base, "/models")]
    : [joinUrl(base, "/v1/models"), joinUrl(base, "/models")];
  let lastErr;
  for (const u of urls) {
    try {
      return { payload: await fetchJsonWithTimeout(u, headers), endpoint: u };
    } catch (e) {
      lastErr = e;
      if (e?.status === 401 || e?.status === 403 || e?.status === 404) continue;
      break;
    }
  }
  throw lastErr;
}

export function createProviderService({ agentDir, piBin = "pi" }) {
  const modelsFile = join(agentDir, "models.json");
  const onboardingFile = join(agentDir, "pi-station-onboarding.json");

  let catalogCache = { at: 0, value: emptyCatalog() };
  const CATALOG_TTL_MS = 5 * 60 * 1000;

  async function loadCatalog(force = false) {
    if (!force && catalogCache.at && Date.now() - catalogCache.at < CATALOG_TTL_MS) {
      return catalogCache.value;
    }
    let value = emptyCatalog();
    try {
      const file = await resolveCatalogFile(agentDir, piBin);
      if (file) {
        const mod = await import(pathToFileURL(file).href);
        const providers = await normalizeCatalog(mod?.MODELS);
        if (Object.keys(providers).length > 0) {
          value = { available: true, file, providers };
        }
      }
    } catch {
      // 目录加载失败时退回静态供应商表
    }
    catalogCache = { at: Date.now(), value };
    return value;
  }

  async function readModelsConfig() {
    try {
      const raw = await readFile(modelsFile, "utf8");
      const st = await stat(modelsFile);
      if (!raw.trim()) return { exists: true, data: {}, error: null, mtime: st.mtimeMs };
      try {
        const data = JSON.parse(raw);
        if (!isPlainObject(data)) {
          return { exists: true, data: {}, error: "models.json 顶层必须是 JSON 对象", mtime: st.mtimeMs };
        }
        return { exists: true, data, error: null, mtime: st.mtimeMs };
      } catch (e) {
        return { exists: true, data: {}, error: `JSON 解析失败：${e.message}`, mtime: st.mtimeMs };
      }
    } catch (e) {
      if (e?.code === "ENOENT") return { exists: false, data: {}, error: null, mtime: null };
      return { exists: true, data: {}, error: String(e?.message ?? e), mtime: null };
    }
  }

  function isBuiltinProvider(id, catalog) {
    return Boolean(BUILTIN_META[id] || catalog.providers[id]);
  }

  function envState(id) {
    const envKeys = BUILTIN_META[id]?.env ?? [];
    const found = envKeys.filter((k) => Boolean(process.env[k]));
    return { envKeys, envConfigured: found.length > 0, envFound: found };
  }

  function builtinConfigSummary(id, cfg, catalog) {
    const info = catalog.providers[id];
    const meta = BUILTIN_META[id];
    const env = envState(id);
    const cfgObj = isPlainObject(cfg) ? cfg : null;
    const hasApiKey = Boolean(cfgObj?.apiKey);
    const storedModels = Array.isArray(cfgObj?.models) ? cfgObj.models.filter((m) => isPlainObject(m) && m.id) : [];
    const catalogModels = info?.models ?? [];
    // 内置目录里存在的模型 + models.json 中额外/覆盖的模型
    const catalogIds = new Set(catalogModels.map((m) => m.id));
    const extraModels = storedModels.filter((m) => !catalogIds.has(m.id));
    return {
      id,
      name: (typeof cfgObj?.name === "string" && cfgObj.name) || info?.name || meta?.name || titleCase(id),
      builtin: true,
      api: (typeof cfgObj?.api === "string" && cfgObj.api) || info?.api || "",
      defaultApi: info?.api || "",
      baseUrl: (typeof cfgObj?.baseUrl === "string" && cfgObj.baseUrl) || info?.baseUrl || "",
      defaultBaseUrl: info?.baseUrl || "",
      baseUrlOverridden: Boolean(cfgObj?.baseUrl),
      ...env,
      apiKeySource: hasApiKey ? "models" : env.envConfigured ? "env" : "none",
      hasApiKey,
      configured: Boolean(cfgObj),
      customModelCount: extraModels.length,
      modelCount: catalogModels.length + extraModels.length,
      catalogModelCount: catalogModels.length,
      models: catalogModels.slice(0, 6).map((m) => ({ id: m.id, name: m.name })),
      hasCatalog: Boolean(info),
    };
  }

  async function listProviders() {
    const catalog = await loadCatalog();
    const cfg = await readModelsConfig();
    const providersCfg = isPlainObject(cfg.data?.providers) ? cfg.data.providers : {};
    const ids = new Set([...Object.keys(BUILTIN_META), ...Object.keys(catalog.providers)]);

    const providers = [];
    for (const id of ids) {
      providers.push(builtinConfigSummary(id, providersCfg[id], catalog));
    }

    // models.json 中非内置的供应商即自定义供应商
    for (const [id, raw] of Object.entries(providersCfg)) {
      if (ids.has(id) || !isPlainObject(raw)) continue;
      const envKeys = [];
      const found = envKeys.filter((k) => Boolean(process.env[k]));
      const models = (Array.isArray(raw.models) ? raw.models : []).filter(
        (m) => isPlainObject(m) && typeof m.id === "string" && m.id.trim(),
      );
      providers.push({
        id,
        name: typeof raw.name === "string" && raw.name ? raw.name : titleCase(id),
        builtin: false,
        api: typeof raw.api === "string" ? raw.api : "",
        defaultApi: "",
        baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl : "",
        defaultBaseUrl: "",
        baseUrlOverridden: Boolean(raw.baseUrl),
        envKeys,
        envConfigured: found.length > 0,
        envFound: found,
        apiKeySource: raw.apiKey ? "models" : found.length ? "env" : "none",
        hasApiKey: Boolean(raw.apiKey),
        configured: true,
        customModelCount: models.length,
        modelCount: models.length,
        catalogModelCount: 0,
        models: models.slice(0, 6).map((m) => ({ id: m.id, name: typeof m.name === "string" && m.name ? m.name : m.id })),
        hasCatalog: false,
      });
    }

    providers.sort((a, b) => {
      if (a.builtin !== b.builtin) return a.builtin ? -1 : 1;
      const ai = POPULAR_PROVIDERS.indexOf(a.id);
      const bi = POPULAR_PROVIDERS.indexOf(b.id);
      if (ai !== -1 || bi !== -1) return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
      return a.id.localeCompare(b.id);
    });

    return {
      path: modelsFile,
      exists: cfg.exists,
      mtime: cfg.mtime,
      error: cfg.error,
      catalogAvailable: catalog.available,
      catalogFile: catalog.file,
      popular: POPULAR_PROVIDERS,
      apiProtocols: API_PROTOCOLS,
      providers,
    };
  }

  /** 单个供应商的完整模型列表（内置目录 + 覆盖/自定义）。 */
  async function getProviderModels(id) {
    const catalog = await loadCatalog();
    const cfg = await readModelsConfig();
    const providersCfg = isPlainObject(cfg.data?.providers) ? cfg.data.providers : {};
    const raw = isPlainObject(providersCfg[id]) ? providersCfg[id] : {};
    const builtin = isBuiltinProvider(id, catalog);

    if (builtin) {
      const summary = builtinConfigSummary(id, raw, catalog);
      const info = catalog.providers[id];
      const catalogModels = info?.models ?? [];
      const stored = (Array.isArray(raw.models) ? raw.models : []).filter((m) => isPlainObject(m) && m.id);
      const byId = new Map();
      for (const m of catalogModels) byId.set(m.id, { ...m });
      for (const m of stored) {
        if (!byId.has(m.id)) {
          byId.set(m.id, {
            id: m.id,
            name: typeof m.name === "string" && m.name ? m.name : m.id,
            api: m.api,
            reasoning: m.reasoning,
            input: m.input,
            cost: m.cost,
            contextWindow: m.contextWindow,
            maxTokens: m.maxTokens,
            thinkingLevelMap: m.thinkingLevelMap,
          });
        }
      }
      return {
        ...summary,
        headers: isPlainObject(raw.headers) ? raw.headers : {},
        models: [...byId.values()],
        storedModels: stored,
        modelsFileExists: cfg.exists,
        error: cfg.error,
      };
    }

    const models = (Array.isArray(raw.models) ? raw.models : []).filter(
      (m) => isPlainObject(m) && typeof m.id === "string" && m.id.trim(),
    );
    return {
      id,
      name: typeof raw.name === "string" && raw.name ? raw.name : titleCase(id),
      builtin: false,
      api: typeof raw.api === "string" ? raw.api : "",
      defaultApi: "",
      baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl : "",
      defaultBaseUrl: "",
      baseUrlOverridden: Boolean(raw.baseUrl),
      envKeys: [],
      envConfigured: false,
      envFound: [],
      apiKeySource: raw.apiKey ? "models" : "none",
      hasApiKey: Boolean(raw.apiKey),
      configured: Boolean(providersCfg[id]),
      customModelCount: models.length,
      modelCount: models.length,
      catalogModelCount: 0,
      hasCatalog: false,
      models: models.map((m) => ({
        id: m.id,
        name: typeof m.name === "string" && m.name ? m.name : m.id,
        api: m.api,
        reasoning: m.reasoning,
        input: m.input,
        cost: m.cost,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        thinkingLevelMap: m.thinkingLevelMap,
      })),
      headers: isPlainObject(raw.headers) ? raw.headers : {},
      storedModels: models,
      modelsFileExists: cfg.exists,
      error: cfg.error,
    };
  }

  /**
   * 拉取模型：优先请求远程 /models；内置供应商失败时回退到 pi 内置目录。
   * payload: { id?, baseUrl?, api?, apiKey?, headers? }
   */
  async function fetchModels(payload = {}) {
    const catalog = await loadCatalog();
    const cfg = await readModelsConfig();
    const providersCfg = isPlainObject(cfg.data?.providers) ? cfg.data.providers : {};
    const id = typeof payload.id === "string" ? payload.id.trim() : "";
    const builtin = Boolean(id && isBuiltinProvider(id, catalog));
    const info = builtin ? catalog.providers[id] : null;
    const existing = id && isPlainObject(providersCfg[id]) ? providersCfg[id] : {};
    const meta = builtin ? BUILTIN_META[id] : null;

    const api = String(payload.api || existing.api || info?.api || (builtin ? "" : "openai-completions")).trim();
    const baseUrl = String(payload.baseUrl || existing.baseUrl || info?.baseUrl || "").trim();
    let apiKey = typeof payload.apiKey === "string" && payload.apiKey.trim() && payload.apiKey !== "__KEEP__"
      ? payload.apiKey
      : existing.apiKey;
    if (!apiKey && meta) {
      const envKey = meta.env.find((k) => process.env[k]);
      if (envKey) apiKey = `$${envKey}`;
    }

    const catalogModels = info?.models ?? [];
    const remoteCaps = (rm) => ({
      ...(typeof rm.contextWindow === "number" ? { contextWindow: rm.contextWindow } : {}),
      ...(typeof rm.maxTokens === "number" ? { maxTokens: rm.maxTokens } : {}),
      ...(rm.reasoning === true ? { reasoning: true } : {}),
      ...(Array.isArray(rm.input) && rm.input.length > 0 ? { input: rm.input } : {}),
      ...(isPlainObject(rm.thinkingLevelMap) ? { thinkingLevelMap: rm.thinkingLevelMap } : {}),
    });
    const enrich = (remoteList) => remoteList.map((rm) => {
      const known = catalogModels.find((m) => m.id === rm.id);
      // 远程列表自带的能力字段优先，缺失的再回落到 pi 内置目录（参考 pi-web 的 discovery 元数据）
      const merged = {
        id: rm.id,
        ...(known ?? {}),
        ...(rm.name && rm.name !== rm.id ? { name: rm.name } : {}),
        ...remoteCaps(rm),
      };
      const stored = toStoredModel(merged, api);
      if (!stored) return null;
      return {
        ...stored,
        name: stored.name ?? known?.name ?? rm.name ?? rm.id,
        ...(merged.contextWindow ? { contextWindow: merged.contextWindow } : {}),
        ...(merged.maxTokens ? { maxTokens: merged.maxTokens } : {}),
        ...(merged.reasoning !== undefined ? { reasoning: merged.reasoning } : {}),
        ...(merged.input ? { input: merged.input } : {}),
        ...(known?.cost || stored.cost ? { cost: known?.cost ?? stored.cost } : {}),
        ...(merged.thinkingLevelMap ? { thinkingLevelMap: merged.thinkingLevelMap } : {}),
      };
    }).filter(Boolean);

    const fallbackCatalog = () => {
      if (builtin && catalogModels.length > 0) {
        return enrich(catalogModels.map((m) => ({ id: m.id, name: m.name })));
      }
      return null;
    };

    if (!baseUrl) {
      const fb = fallbackCatalog();
      if (fb) return { ok: true, models: fb, source: "catalog", providerId: id, api, baseUrl };
      throw Object.assign(new Error("缺少 baseUrl，无法拉取模型"), { statusCode: 400 });
    }

    try {
      const { payload: remote, endpoint } = await fetchRemoteModels({
        api, baseUrl, apiKey, extraHeaders: payload.headers,
      });
      const parsed = extractRemoteModels(remote);
      if (parsed.length === 0) throw new Error("远程接口返回了空模型列表");
      const models = enrich(parsed);
      return { ok: true, models, source: "remote", endpoint, providerId: id || null, api, baseUrl };
    } catch (e) {
      const fb = fallbackCatalog();
      if (fb) {
        return {
          ok: true,
          models: fb,
          source: "catalog",
          providerId: id,
          api,
          baseUrl,
          warning: `远程拉取失败（${e?.message ?? e}），已使用 pi 内置模型目录`,
        };
      }
      throw Object.assign(new Error(`拉取模型失败：${e?.message ?? e}`), { statusCode: 502 });
    }
  }

  /**
   * 新增/更新供应商配置到 models.json。
   * payload: { id, name?, baseUrl?, api?, apiKey?, keepApiKey?, models?, autoFetch? }
   */
  async function saveProvider(payload = {}) {
    const id = typeof payload.id === "string" ? payload.id.trim() : "";
    if (!PROVIDER_ID_RE.test(id)) {
      throw Object.assign(new Error("供应商 ID 只能包含字母、数字、点、下划线和连字符，且以字母或数字开头（最长 64）"), { statusCode: 400 });
    }
    const catalog = await loadCatalog();
    const cfg = await readModelsConfig();
    if (cfg.error) {
      throw Object.assign(new Error(`models.json 无法解析（${cfg.error}），请先在「编辑 JSON」中修复`), { statusCode: 409 });
    }
    if (!isPlainObject(cfg.data.providers)) cfg.data.providers = {};
    const providers = cfg.data.providers;
    const builtin = isBuiltinProvider(id, catalog);
    const info = builtin ? catalog.providers[id] : null;
    const prev = isPlainObject(providers[id]) ? { ...providers[id] } : {};
    const next = { ...prev };

    // name
    if (Object.prototype.hasOwnProperty.call(payload, "name")) {
      const name = typeof payload.name === "string" ? payload.name.trim() : "";
      if (name && name !== (info?.name ?? BUILTIN_META[id]?.name ?? titleCase(id))) next.name = name;
      else delete next.name;
    }

    // api
    const requestedApi = typeof payload.api === "string" ? payload.api.trim() : "";
    if (builtin) {
      // 内置供应商默认沿用 pi 自带 api；仅在显式提供且不同于默认时写入
      const defaultApi = info?.api || "";
      if (requestedApi && requestedApi !== defaultApi) next.api = requestedApi;
      else if (Object.prototype.hasOwnProperty.call(payload, "api")) delete next.api;
    } else {
      if (!requestedApi) throw Object.assign(new Error("自定义供应商必须填写 API 协议"), { statusCode: 400 });
      next.api = requestedApi;
    }

    // baseUrl
    if (Object.prototype.hasOwnProperty.call(payload, "baseUrl")) {
      const baseUrl = typeof payload.baseUrl === "string" ? payload.baseUrl.trim() : "";
      if (baseUrl) {
        try {
          const u = new URL(baseUrl);
          if (!/^https?:$/.test(u.protocol)) throw new Error();
        } catch {
          throw Object.assign(new Error("Base URL 必须是 http(s) 地址"), { statusCode: 400 });
        }
      }
      const defaultUrl = info?.baseUrl ?? "";
      if (builtin) {
        if (!baseUrl || baseUrl === defaultUrl) delete next.baseUrl;
        else next.baseUrl = baseUrl;
      } else {
        if (!baseUrl) throw Object.assign(new Error("自定义供应商必须填写 Base URL"), { statusCode: 400 });
        next.baseUrl = baseUrl;
      }
    } else if (!builtin && !next.baseUrl) {
      throw Object.assign(new Error("自定义供应商必须填写 Base URL"), { statusCode: 400 });
    }

    // apiKey
    const keep = payload.keepApiKey === true || payload.apiKey === "__KEEP__";
    if (!keep && Object.prototype.hasOwnProperty.call(payload, "apiKey")) {
      const key = typeof payload.apiKey === "string" ? payload.apiKey.trim() : "";
      if (key) next.apiKey = key;
      else delete next.apiKey;
    }

    // headers（自定义请求头；未传则保留原值）
    if (Object.prototype.hasOwnProperty.call(payload, "headers")) {
      if (payload.headers !== undefined && payload.headers !== null && !isPlainObject(payload.headers)) {
        throw Object.assign(new Error("headers 必须是键值对象"), { statusCode: 400 });
      }
      const cleanHeaders = sanitizeHeaders(payload.headers);
      if (Object.keys(cleanHeaders).length > 0) next.headers = cleanHeaders;
      else delete next.headers;
    }

    // models
    let explicitModels = null;
    if (Array.isArray(payload.models)) {
      explicitModels = payload.models
        .map((m) => (typeof m === "string" ? { id: m } : m))
        .filter((m) => isPlainObject(m) && typeof m.id === "string" && m.id.trim());
    }

    if (!builtin) {
      // 自定义供应商：首次保存时若未给模型，尝试自动拉取
      if (!explicitModels && payload.autoFetch !== false) {
        try {
          const fetched = await fetchModels({
            id, api: next.api, baseUrl: next.baseUrl,
            apiKey: next.apiKey, modelOptions: "auto", headers: next.headers,
          });
          explicitModels = fetched.models.map((m) => ({ ...m }));
        } catch {
          explicitModels = Array.isArray(prev.models) ? prev.models : [];
        }
      }
      if (!explicitModels) explicitModels = Array.isArray(prev.models) ? prev.models : [];
      const seen = new Set();
      const models = [];
      for (const m of explicitModels) {
        const stored = toStoredModel(m, next.api);
        if (!stored || seen.has(stored.id)) continue;
        seen.add(stored.id);
        models.push(stored);
      }
      next.models = models;
    } else if (explicitModels) {
      // 内置供应商：只把目录之外的模型（或显式覆盖的模型）写入，避免把整个内置目录落盘
      const catalogModels = info?.models ?? [];
      const extra = [];
      const seen = new Set();
      for (const m of explicitModels) {
        const idm = typeof m.id === "string" ? m.id.trim() : "";
        if (!idm || seen.has(idm)) continue;
        const known = catalogModels.find((c) => c.id === idm);
        // 与内置目录完全一致的模型无需落盘
        if (known && !m.override) continue;
        const stored = toStoredModel(known ? { ...known, ...m } : m, next.api || info?.api);
        if (!stored) continue;
        seen.add(idm);
        extra.push(stored);
      }
      if (extra.length > 0) next.models = extra;
      else delete next.models;
    }

    providers[id] = next;
    if (!cfg.exists || !Object.prototype.hasOwnProperty.call(cfg.data, "$schema")) {
      const out = { $schema: "https://pi.dev/schemas/models.schema.json", ...cfg.data };
      out.providers = providers;
      cfg.data = out;
    }
    const saved = await writeTextAtomic(modelsFile, JSON.stringify(cfg.data, null, 2) + "\n");
    return { ok: true, id, builtin, path: modelsFile, mtime: saved.mtime };
  }

  async function deleteProvider(id) {
    const providerId = typeof id === "string" ? id.trim() : "";
    if (!providerId) throw Object.assign(new Error("缺少供应商 ID"), { statusCode: 400 });
    const cfg = await readModelsConfig();
    if (cfg.error) throw Object.assign(new Error(`models.json 无法解析（${cfg.error}）`), { statusCode: 409 });
    const providers = isPlainObject(cfg.data.providers) ? { ...cfg.data.providers } : {};
    if (!isPlainObject(providers[providerId])) {
      return { ok: true, id: providerId, removed: false, path: modelsFile };
    }
    delete providers[providerId];
    cfg.data.providers = providers;
    const saved = await writeTextAtomic(modelsFile, JSON.stringify(cfg.data, null, 2) + "\n");
    return { ok: true, id: providerId, removed: true, path: modelsFile, mtime: saved.mtime };
  }

  async function getOnboarding() {
    let stored = {};
    try {
      stored = JSON.parse(await readFile(onboardingFile, "utf8"));
      if (!isPlainObject(stored)) stored = {};
    } catch {}
    const catalog = await loadCatalog();
    const cfg = await readModelsConfig();
    const providersCfg = isPlainObject(cfg.data?.providers) ? cfg.data.providers : {};
    const configuredIds = Object.keys(providersCfg);
    const credentialIds = [...new Set([...Object.keys(BUILTIN_META), ...Object.keys(catalog.providers)])]
      .filter((id) => Boolean(providersCfg[id]?.apiKey) || (BUILTIN_META[id]?.env ?? []).some((k) => Boolean(process.env[k])));
    return {
      completed: stored.completed === true,
      skipped: stored.skipped === true,
      completedAt: stored.completedAt ?? null,
      configuredProviders: configuredIds.length,
      credentialProviders: credentialIds.length,
      hasConfig: configuredIds.length > 0 || credentialIds.length > 0 || catalog.available,
      modelsPath: modelsFile,
    };
  }

  async function saveOnboarding(body = {}) {
    const next = {
      version: 1,
      completed: body.completed === true,
      skipped: body.skipped === true,
      completedAt: new Date().toISOString(),
    };
    await writeTextAtomic(onboardingFile, JSON.stringify(next, null, 2) + "\n");
    return { ok: true, ...(await getOnboarding()) };
  }

  return {
    listProviders,
    getProviderModels,
    fetchModels,
    saveProvider,
    deleteProvider,
    getOnboarding,
    saveOnboarding,
    _loadCatalog: loadCatalog,
  };
}

export { extractRemoteModels, resolveSecret, resolveCatalogFile };
