import { isRecord } from "./is-record.mjs";
/** Client/server helpers for the model directory's context-window overrides. */
                                     
                                                                           
 

export function withContextWindowOverride                              (
  config   ,
  providerId        ,
  modelId        ,
  value                             ,
)    {
  const providers = { ...config.providers };
  const provider = { ...(Object.hasOwn(providers, providerId) ? providers[providerId] : {}) };
  const modelOverrides = { ...provider.modelOverrides };
  const previous = Object.hasOwn(modelOverrides, modelId) ? modelOverrides[modelId] : undefined;
  if (previous !== undefined && !isRecord(previous)) throw new Error("Model override must be an object");
  const override                          = { ...previous                                        };
  if (value === undefined) delete override.contextWindow;
  else override.contextWindow = value;
  if (Object.keys(override).length) Object.defineProperty(modelOverrides, modelId, { value: override, enumerable: true, configurable: true });
  else delete modelOverrides[modelId];
  if (Object.keys(modelOverrides).length) provider.modelOverrides = modelOverrides;
  else delete provider.modelOverrides;
  if (Object.keys(provider).length) Object.defineProperty(providers, providerId, { value: provider, enumerable: true, configurable: true });
  else delete providers[providerId];
  return { ...config, providers };
}

/** `model` is the override's `provider/modelId`, so a refused save can name the field. */
export class ContextWindowError extends Error {
           model        ;

  constructor(model        ) {
    super(`Context window of ${model} must be a positive number of tokens`);
    this.name = "ContextWindowError";
    this.model = model;
  }
}

/**
 * The field's draft is text and must be a whole token count. A value already
 * in models.json only has to pass pi's own check, any positive number
 * (400000.5 loads), so one hand-edited override never blocks an unrelated save.
 * Undefined when the value is neither.
 */
export function parseContextWindow(value         )                     {
  if (typeof value === "string") {
    const parsed = /^\d+$/.test(value.trim()) ? Number(value.trim()) : 0;
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function normalizeContextWindowOverrides                              (config   )    {
  const result = structuredClone(config);
  if (!isRecord(result.providers)) return result;
  for (const [providerId, provider] of Object.entries(result.providers)) {
    if (!isRecord(provider) || !isRecord(provider.modelOverrides)) continue;
    for (const [modelId, override] of Object.entries(provider.modelOverrides)) {
      if (!isRecord(override) || !Object.hasOwn(override, "contextWindow")) continue;
      const parsed = parseContextWindow(override.contextWindow);
      if (parsed === undefined) throw new ContextWindowError(`${providerId}/${modelId}`);
      override.contextWindow = parsed;
    }
  }
  return result;
}
