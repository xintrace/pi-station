/**
 * enabledModels 编辑器（../models-lib/enabled-models.mjs）与 pi SDK 之间的适配层。
 * 模式匹配由 SDK 的 resolveModelScopeWithDiagnostics 完成；这里逐个模式解析，
 * 以便只改动真正负责某个模型的那一条模式。
 */
import { sep } from "node:path";
import { homedir } from "node:os";

const modelNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function modelRef(model) {
  return `${model.provider}/${model.id}`;
}

/** 把配置的每个模式单独解析，保持输入顺序。 */
export async function resolvePatternMatches(patterns, models, sdk) {
  const snapshotRuntime = { getAvailable: async () => models };
  const resolutions = [];
  for (const pattern of patterns) {
    let scopedModels = [];
    try {
      ({ scopedModels } = await sdk.resolveModelScopeWithDiagnostics([pattern], snapshotRuntime));
    } catch {
      // 畸形条目仍属于用户配置，视为不匹配任何模型，原样保留。
      scopedModels = [];
    }
    const pin = scopedModels.find((scoped) => scoped.thinkingLevel)?.thinkingLevel;
    resolutions.push({
      pattern,
      matched: scopedModels.map((scoped) => modelRef(scoped.model)),
      ...(pin ? { pin } : {}),
    });
  }
  return resolutions;
}

/** 为一个 provider 尝试的最短 glob 形状。 */
const PROVIDER_GLOB_CANDIDATES = ["*", "**"];

/**
 * 为每个 provider 找出正好只匹配它自身模型的最短 glob。
 * `provider/*` 并不总是成立：minimatch 的 `*` 不跨越 `/`，
 * 因此带斜杠的模型 id（如 `commandcode/sakana/fugu-ultra`）会被漏掉。
 */
export async function resolveProviderGlobs(models, sdk) {
  const refsByProvider = new Map();
  for (const model of models) {
    const refs = refsByProvider.get(model.provider);
    if (refs) refs.add(modelRef(model));
    else refsByProvider.set(model.provider, new Set([modelRef(model)]));
  }

  const globs = {};
  for (const [provider, refs] of refsByProvider) {
    const candidates = PROVIDER_GLOB_CANDIDATES.map((suffix) => `${provider}/${suffix}`);
    for (const resolution of await resolvePatternMatches(candidates, models, sdk)) {
      if (resolution.matched.length !== refs.size) continue;
      if (!resolution.matched.every((ref) => refs.has(ref))) continue;
      globs[provider] = resolution.pattern;
      break;
    }
  }
  return globs;
}

export async function buildEnabledModelsInput(patterns, models, sdk, options = {}) {
  return {
    patterns,
    availableRefs: models.map(modelRef),
    resolutions: await resolvePatternMatches(patterns ?? [], models, sdk),
    ...(options.withProviderGlobs ? { providerGlobs: await resolveProviderGlobs(models, sdk) } : {}),
  };
}

/** 自定义 provider：pi 自带与本 runtime 注册的之外，其余都来自 models.json。 */
export function customProviderIds(modelRuntime, builtinProviderIds) {
  const known = new Set([...builtinProviderIds, ...modelRuntime.getRegisteredProviderIds()]);
  return new Set(
    modelRuntime.getProviders().map((provider) => provider.id).filter((id) => !known.has(id)),
  );
}

export function buildEnabledModelsView({
  input,
  models,
  providerNames,
  customProviders,
  scope,
  settingsPath,
  modelError,
  computeState,
}) {
  const state = computeState(input);
  const enabled = new Set(state.enabled);

  const byProvider = new Map();
  for (const model of models) {
    const ref = modelRef(model);
    const pin = state.pins[ref];
    const entry = {
      id: model.id,
      name: model.name || model.id,
      ref,
      enabled: enabled.has(ref),
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      ...(pin ? { thinkingPin: pin } : {}),
    };
    const list = byProvider.get(model.provider);
    if (list) list.push(entry);
    else byProvider.set(model.provider, [entry]);
  }

  const providers = [...byProvider.entries()].map(([id, entries]) => {
    entries.sort((a, b) => modelNameCollator.compare(a.name, b.name) || modelNameCollator.compare(a.id, b.id));
    return {
      id,
      name: providerNames.get(id) ?? id,
      kind: customProviders.has(id) ? "custom" : "builtin",
      enabledCount: entries.filter((entry) => entry.enabled).length,
      models: entries,
    };
  });
  providers.sort((a, b) => modelNameCollator.compare(a.name, b.name) || modelNameCollator.compare(a.id, b.id));

  return {
    allEnabled: state.allEnabled,
    patterns: input.patterns ?? null,
    stalePatterns: state.stalePatterns,
    enabledTotal: state.enabled.length,
    availableTotal: input.availableRefs.length,
    providers,
    scope,
    settingsPath,
    editable: scope === "global",
    ...(modelError ? { modelError } : {}),
  };
}

/** `~/.pi/agent/settings.json` 比完整路径更易读。 */
export function displaySettingsPath(path) {
  const home = homedir();
  if (!home || !path.startsWith(home)) return path;
  const rest = path.slice(home.length);
  return rest === "" || rest.startsWith(sep) ? `~${rest}` : path;
}

export { modelNameCollator };
