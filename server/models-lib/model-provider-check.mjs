import { isRecord } from "./is-record.mjs";
/**
 * Client/server check of the models.json provider entries Settings › Models
 * saves. pi composes every provider when it loads models.json; an entry that
 * breaks one of its rules loses that provider and shows in every chat's model
 * error banner, while the others keep working (#1353). Only the rules an entry
 * breaks on its own are mirrored (the top of `applyModelsJson()` in
 * pi-coding-agent's provider-composer.js); what depends on pi's catalog, such
 * as a custom model's inherited Base URL, is left to pi's own report.
 */

                                                       

const PROBLEM_MESSAGES                                                             = {
  empty: (provider) => `Provider ${provider} needs a Base URL or at least one model`,
  baseUrl: (provider) => `Provider ${provider} needs a Base URL`,
};

/** `provider` is the entry's id, so a refused save can select it. */
export class ProviderEntryError extends Error {
           provider        ;
           problem                      ;

  constructor(provider        , problem                      ) {
    super(PROBLEM_MESSAGES[problem](provider));
    this.name = "ProviderEntryError";
    this.provider = provider;
    this.problem = problem;
  }
}

const OVERRIDE_FIELDS = ["modelOverrides", "imageModelOverrides", "classifierModelOverrides"]         ;

/** Whether the entry overrides any built-in model; an empty map overrides nothing. */
export function hasModelOverrides(entry        )          {
  return OVERRIDE_FIELDS.some((field) => {
    const overrides = (entry                           )[field];
    return isRecord(overrides) && Object.keys(overrides).length > 0;
  });
}

/**
 * Whether the entry holds model overrides and nothing else: it belongs to its
 * managed provider. An empty override map overrides nothing and pi refuses it,
 * so that entry stays a listed custom provider Save can select to be deleted
 * (#1353).
 */
export function isOverridesOnly(entry        )          {
  return hasModelOverrides(entry) && Object.keys(entry).every((key) => (OVERRIDE_FIELDS                     ).includes(key));
}

/** The store drops models with a blank id before writing, so pi never sees them. */
function isWrittenModel(model         )          {
  return !isRecord(model) || typeof model.id !== "string" || model.id.trim().length > 0;
}

/** Throws a ProviderEntryError for the first provider entry pi would refuse to load. */
export function checkProviderEntries(config                         )       {
  if (!isRecord(config.providers)) return;
  for (const [providerId, entry] of Object.entries(config.providers)) {
    // Anything else fails pi's schema, which models.json readers report on their own.
    if (!isRecord(entry)) continue;
    if (entry.oauth && !entry.baseUrl) throw new ProviderEntryError(providerId, "baseUrl");
    const hasModels = Array.isArray(entry.models) && entry.models.some(isWrittenModel);
    if (!hasModels && !entry.baseUrl && !entry.headers && !entry.compat && !hasModelOverrides(entry)
      && !entry.apiKey && !entry.oauth && entry.authHeader === undefined) {
      throw new ProviderEntryError(providerId, "empty");
    }
  }
}
