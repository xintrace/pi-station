"use client";

import type { MessageKey } from "../i18n-types";
import { isEnvironmentVariableLabel, LLAMA_CPP_PROVIDER_ID } from "../ref-lib/provider-listing";
import { useState, useEffect, useCallback, useId, useMemo, useRef, type ButtonHTMLAttributes, type DragEvent } from "react";
import { useT } from "../i18n";
import type { ModelCatalogPreset, ModelCatalogRecommendation } from "../ref-lib/model-catalog";
import type { DiscoveredModel } from "../ref-lib/model-discovery";
import { ContextWindowError, normalizeContextWindowOverrides, withContextWindowOverride } from "../ref-lib/model-context";
import { sameModelsConfigDraft } from "../ref-lib/settings-draft";
import { checkProviderEntries, isOverridesOnly, ProviderEntryError, type ProviderEntryProblem } from "../ref-lib/model-provider-check";
import { checkImageMaxBytes, DEFAULT_IMAGE_MAX_BYTES, formatImageBytes, ImageMaxBytesError, imageMaxBytes, parseImageMaxBytes, withImageMaxBytes } from "../ref-lib/model-image-limits";
import { checkSamplingParams, parseSamplingParamsText, samplingParamsApply, SamplingParamsError, samplingParamsText, syncSamplingParamsText, validSamplingParams, type SamplingParamsField } from "../ref-lib/model-sampling-params";
import { isRecord } from "../ref-lib/is-record";
import type { ModelContextSettings } from "./ModelContextWindow";
import {
  getLastSettingsSelection,
  setLastSettingsSelection,
  type ModelsSettingsTarget,
} from "../ref-lib/settings-navigation";
import {
  hasModelCostDraftValue,
  modelCostToDraft,
  modelDropIndex,
  modelSidebarLabel,
  moveModelEntry,
  parseCompleteModelCost,
  providerRuntimeName,
  providerSidebarLabel,
  savedModelIds,
  savedProviderNames,
  serializeHeaderRows,
  setCompatBool,
  setCompatFlag,
  setProviderDisplayName,
  sortModelEntries,
  trackAddedModels,
  collectModelRenames,
  deleteProviderEntry,
  extendModelSelection,
  modifierClickSelection,
  renameProviderEntry,
  removeModelEntries,
  toggleModelSelection,
  updateHeaderRow,
  type HeaderRow,
  type ModelCostDraft,
  type ModelCostKey,
  type ModelOrderChange,
} from "./models-config-helpers";
import { EyeIcon, EyeOffIcon } from "./PasswordIcons";
import {
  ConfigButton,
  ConfigDetail,
  ConfigDetailActions,
  ConfigDetailHeader,
  ConfigDetailHeaderInfo,
  ConfigDetailStack,
  ConfigEmptyState,
  ConfigField,
  ConfigFooter,
  ConfigListAction,
  ConfigPanelShell,
  ConfigSectionTitle,
  ConfigSidebar,
  ConfigSidebarItem,
  ConfigSidebarList,
  ConfigSidebarText,
  ConfigSplitView,
  useConfigDetailNavigation,
} from "./SettingsUi";
import {
  EnabledModelsBanner,
  EnabledModelsProviderSwitch,
  EnabledModelsProviderSwitchNote,
  EnabledModelsSection,
  useEnabledModels,
  type EnabledModelsController,
} from "./EnabledModelsSection";
import { providerBadgeLabel } from "./enabled-models-helpers";
import { OAuthPastePanel, oauthInfoLink } from "./OAuthPastePanel";
import { localizeOAuthText } from "../ref-lib/oauth-login-text";
import { ProviderIcon } from "./ProviderIcon";
import { BulbIcon } from "./Icons";
import { readJsonBody, readJsonOrThrow } from "../ref-lib/fetch-json";
import { errorMessage } from "../ref-lib/errors";

// ── Types ─────────────────────────────────────────────────────────────────────

interface OAuthProvider {
  id: string;
  name: string;
  usesCallbackServer: boolean;
  loggedIn: boolean;
  /** Provider also accepts an API key, so it appears in both picker sections. */
  supportsApiKey?: boolean;
}

interface ApiKeyProvider {
  id: string;
  displayName: string;
  configured: boolean;
  source?: string;
  /** What the server's environment has for it, when the key comes from there. */
  sourceLabel?: string;
  /** auth.json holds a key for it that does not resolve (a failing `!command`). */
  unresolved?: true;
  modelCount: number;
  /** Provider also supports OAuth, so it appears in both picker sections. */
  supportsOAuth?: boolean;
}

type OAuthLoginState =
  | { phase: "idle" }
  | { phase: "connecting" }
  // `message` and `placeholder`: the provider's own paste prompt, when it asks
  // for the redirect with the token the sign-in link already gave.
  | { phase: "auth"; url: string; instructions: string | null; token: string; message: string | null; placeholder: string | null }
  | { phase: "device_code"; userCode: string; verificationUri: string; intervalSeconds: number | null; expiresInSeconds: number | null }
  | { phase: "prompt"; message: string; placeholder: string | null; token: string }
  | { phase: "select"; message: string; options: { id: string; label: string }[]; token: string }
  | { phase: "progress"; message: string }
  | { phase: "success" }
  | { phase: "error"; message: string };

/** A provider's notice during sign-in (`info`); it stays up through the later steps, as in pi's login dialog. */
interface OAuthLoginNote {
  message: string;
  links: { url: string; label: string | null }[];
}

interface ModelEntry {
  id: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  input?: string[];
  inputLimits?: Record<string, unknown>;
  contextWindow?: number;
  maxTokens?: number;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; tiers?: unknown };
  /** An object, or the typed text while it is not one (Save refuses it). */
  samplingParams?: unknown;
  samplingParamsByThinkingLevel?: unknown;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
}

interface ProviderEntry {
  name?: string;
  baseUrl?: string;
  api?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  models?: ModelEntry[];
  modelOverrides?: Record<string, unknown>;
}

interface ModelsJson {
  providers?: Record<string, ProviderEntry>;
}

type ModelTestState =
  | { phase: "idle" }
  | { phase: "testing" }
  | { phase: "success"; latencyMs?: number; status?: number; responseText?: string }
  | { phase: "error"; message: string; latencyMs?: number; status?: number };

type ModelDiscoveryState =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "success"; models: DiscoveredModel[]; endpoint: string }
  | { phase: "error"; message: string };

type ModelCatalogState =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "success"; recommendation: ModelCatalogRecommendation; appliedCount: number }
  | { phase: "error"; message: string };

type Selection =
  | { type: "provider"; name: string }
  | { type: "model"; providerName: string; index: number }
  | { type: "oauth"; providerId: string }
  | { type: "apikey"; providerId: string }
  | { type: "add" };

function readRememberedSelection(): Selection | null {
  const raw = getLastSettingsSelection("models");
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== "object") return null;
    const selection = value as Record<string, unknown>;
    if (selection.type === "provider" && typeof selection.name === "string") {
      return { type: "provider", name: selection.name };
    }
    if (selection.type === "model"
      && typeof selection.providerName === "string"
      && typeof selection.index === "number"
      && Number.isInteger(selection.index)
      && selection.index >= 0) {
      return { type: "model", providerName: selection.providerName, index: selection.index };
    }
    if ((selection.type === "oauth" || selection.type === "apikey")
      && typeof selection.providerId === "string") {
      return { type: selection.type, providerId: selection.providerId };
    }
  } catch {
    // Ignore malformed browser state.
  }
  return null;
}

function customSelectionExists(config: ModelsJson, selection: Selection): boolean {
  if (selection.type === "provider") return Boolean(config.providers?.[selection.name]);
  if (selection.type !== "model") return true;
  return Boolean(config.providers?.[selection.providerName]?.models?.[selection.index]);
}

const API_OPTIONS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;

const PROVIDER_ENTRY_MESSAGES: Record<ProviderEntryProblem, MessageKey> = {
  empty: "{provider} 需要 Base URL 或至少一个模型。请补全，或删除该 Provider。",
  baseUrl: "{provider} 需要填写 Base URL。",
};

// ── Form field helpers ────────────────────────────────────────────────────────

const inputStyle = {
  padding: "6px 9px",
  background: "var(--bg-panel)",
  border: "1px solid var(--border)",
  borderRadius: 5,
  color: "var(--text)",
  fontSize: 12,
  outline: "none",
  width: "100%",
  boxSizing: "border-box" as const,
};

function TextInput({ value, onChange, placeholder, mono, inputMode }: { value: string; onChange: (v: string) => void; placeholder?: string; mono?: boolean; inputMode?: React.HTMLAttributes<HTMLInputElement>["inputMode"] }) {
  return <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} inputMode={inputMode}
    style={{ ...inputStyle, fontFamily: mono ? "var(--font-mono)" : "inherit" }} />;
}

function SecretTextInput({
  value,
  onChange,
  placeholder,
  mono,
  onKeyDown,
  autoComplete = "off",
  spellCheck = false,
  enterKeyHint,
  style,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  mono?: boolean;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
  autoComplete?: string;
  spellCheck?: boolean;
  enterKeyHint?: React.HTMLAttributes<HTMLInputElement>["enterKeyHint"];
  style?: React.CSSProperties;
}) {
  const [visible, setVisible] = useState(false);
  const t = useT();

  useEffect(() => {
    if (!value) setVisible(false);
  }, [value]);

  return (
    <div style={{ position: "relative", width: "100%", ...style }}>
      <input
        type={visible ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        style={{ ...inputStyle, paddingRight: 34, fontFamily: mono ? "var(--font-mono)" : "inherit" }}
        autoComplete={autoComplete}
        spellCheck={spellCheck}
        enterKeyHint={enterKeyHint}
      />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
         aria-label={visible ? t("隐藏详情") : t("显示详情")}
         title={visible ? t("隐藏详情") : t("显示详情")}
        style={{
          position: "absolute",
          right: 5,
          top: "50%",
          transform: "translateY(-50%)",
          width: 24,
          height: 24,
          padding: 0,
          border: "none",
          background: "transparent",
          color: "var(--text-dim)",
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {visible ? <EyeOffIcon size={15} /> : <EyeIcon size={15} />}
      </button>
    </div>
  );
}

function NumInput({ value, onChange, placeholder, invalid }: { value: string; onChange: (v: string) => void; placeholder?: string; invalid?: boolean }) {
  return <input type="number" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder}
    aria-invalid={invalid || undefined} style={invalid ? { ...inputStyle, borderColor: "var(--danger)" } : inputStyle} />;
}

function Select({ value, onChange, options, required }: { value: string; onChange: (v: string) => void; options: readonly string[]; required?: boolean }) {
  const t = useT();
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}
      style={{ ...inputStyle, color: value ? "var(--text)" : "var(--text-dim)" }}>
       {!required && <option value="">— {t("默认")} / none —</option>}
      {options.map((o) => <option key={o} value={o}>{o}</option>)}
    </select>
  );
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", fontSize: 12, color: "var(--text-muted)" }}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)}
        style={{ width: 13, height: 13, accentColor: "var(--accent)", cursor: "pointer" }} />
      {label}
    </label>
  );
}

/** 仅允许 http/https 链接通过新标签页打开，避免 javascript: 等危险协议。 */
function openExternalUrl(raw: unknown): void {
  if (typeof raw !== "string" || !/^https?:\/\//i.test(raw)) return;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;
    const a = document.createElement("a");
    a.href = parsed.href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    document.body.appendChild(a);
    a.click();
    a.remove();
  } catch {
    // 非法 URL 忽略
  }
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <ConfigSectionTitle>{children}</ConfigSectionTitle>;
}

// ── Provider detail ───────────────────────────────────────────────────────────

function ProviderDetail({ name, editingName, fallbackLabel, provider, onChange, onEditingNameChange, onRename, onDelete, onAddModels, enabledModels }: {
  name: string; editingName: string; fallbackLabel: string; provider: ProviderEntry;
  onChange: (p: ProviderEntry) => void; onEditingNameChange: (n: string) => void;
  onRename: (n: string) => void; onDelete: () => void;
  onAddModels: (models: DiscoveredModel[]) => void; enabledModels: EnabledModelsController;
}) {
  const t = useT();
  const [discoveryState, setDiscoveryState] = useState<ModelDiscoveryState>({ phase: "idle" });
  const [discoveryQuery, setDiscoveryQuery] = useState("");
  const [selectedModelIds, setSelectedModelIds] = useState<string[]>([]);
  const discoveryRequestIdRef = useRef(0);
  const selectShownRef = useRef<HTMLInputElement>(null);
  const switchNoteId = useId();
  const set = <K extends keyof ProviderEntry>(k: K, v: ProviderEntry[K]) => onChange({ ...provider, [k]: v });

  useEffect(() => {
    discoveryRequestIdRef.current += 1;
    setDiscoveryState({ phase: "idle" });
    setDiscoveryQuery("");
    setSelectedModelIds([]);
  }, [name, provider.baseUrl, provider.api, provider.apiKey]);

  const handleDiscoverModels = useCallback(async () => {
    if (discoveryState.phase === "loading") return;
    const requestId = ++discoveryRequestIdRef.current;
    setDiscoveryState({ phase: "loading" });
    setSelectedModelIds([]);
    try {
      const res = await fetch("/api/models-config/discover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerName: name, provider: { ...provider, models: undefined } }),
      });
      const data = await readJsonOrThrow<{ models?: DiscoveredModel[]; endpoint?: string }>(res);
      if (requestId !== discoveryRequestIdRef.current) return;
      if (!data.models) {
        setDiscoveryState({ phase: "error", message: `HTTP ${res.status}` });
        return;
      }
      setDiscoveryState({ phase: "success", models: data.models, endpoint: data.endpoint ?? provider.baseUrl ?? "" });
    } catch (error) {
      if (requestId !== discoveryRequestIdRef.current) return;
      setDiscoveryState({ phase: "error", message: errorMessage(error) });
    }
  }, [discoveryState.phase, name, provider]);

  const existingModelIds = new Set((provider.models ?? []).map((model) => model.id));
  const discoveredModels = discoveryState.phase === "success" ? discoveryState.models : [];
  const normalizedDiscoveryQuery = discoveryQuery.trim().toLocaleLowerCase();
  const filteredDiscoveredModels = discoveredModels.filter((model) => !normalizedDiscoveryQuery
    || model.id.toLocaleLowerCase().includes(normalizedDiscoveryQuery)
    || model.name?.toLocaleLowerCase().includes(normalizedDiscoveryQuery));
  const shownDiscoveredModels = filteredDiscoveredModels.slice(0, 300);
  const selectableShownIds = shownDiscoveredModels
    .filter((model) => !existingModelIds.has(model.id))
    .map((model) => model.id);
  const selectedCount = selectedModelIds.filter((id) => !existingModelIds.has(id)).length;
  const allShownSelected = selectableShownIds.length > 0
    && selectableShownIds.every((id) => selectedModelIds.includes(id));
  const someShownSelected = !allShownSelected
    && selectableShownIds.some((id) => selectedModelIds.includes(id));

  useEffect(() => {
    if (selectShownRef.current) selectShownRef.current.indeterminate = someShownSelected;
  }, [someShownSelected]);

  const toggleDiscoveredModel = (id: string) => {
    setSelectedModelIds((current) => current.includes(id)
      ? current.filter((entry) => entry !== id)
      : [...current, id]);
  };

  const toggleShownModels = () => {
    const shownIds = new Set(selectableShownIds);
    setSelectedModelIds((current) => allShownSelected
      ? current.filter((id) => !shownIds.has(id))
      : Array.from(new Set([...current, ...selectableShownIds])));
  };

  const addSelectedModels = () => {
    if (discoveryState.phase !== "success") return;
    const selected = new Set(selectedModelIds);
    const additions = discoveryState.models.filter((model) => selected.has(model.id) && !existingModelIds.has(model.id));
    if (additions.length === 0) return;
    onAddModels(additions);
    setSelectedModelIds([]);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="config-detail-heading">
        <ConfigDetailHeader>
          <ConfigDetailHeaderInfo>
            <SectionTitle>{t("Provider")}</SectionTitle>
          </ConfigDetailHeaderInfo>
          <ConfigDetailActions>
            <EnabledModelsProviderSwitch providerId={name} controller={enabledModels} noteId={switchNoteId} />
            <ConfigButton variant="danger" size="small" onClick={onDelete}>{t("删除")}</ConfigButton>
          </ConfigDetailActions>
        </ConfigDetailHeader>
        <EnabledModelsProviderSwitchNote providerId={name} controller={enabledModels} id={switchNoteId} />
      </div>

       <ConfigField label={t("Provider ID")}>
        <TextInput value={editingName} onChange={onEditingNameChange} placeholder="provider-id" mono />
        {editingName !== name && editingName.trim() && (
          <button onClick={() => onRename(editingName.trim())}
            style={{ marginTop: 4, padding: "3px 10px", background: "var(--accent)", border: "none", borderRadius: 4, color: "var(--accent-contrast)", cursor: "pointer", fontSize: 11, alignSelf: "flex-start" }}>
             {t("重命名")}
          </button>
        )}
      </ConfigField>

      {/* models.json `name`: the label the sidebar and the selector show (#1567). */}
      <ConfigField label={t("显示名称")}>
        <TextInput value={provider.name ?? ""} onChange={(v) => onChange(setProviderDisplayName(provider, v))}
          placeholder={fallbackLabel} />
      </ConfigField>

      <ConfigField label="Base URL">
        <TextInput value={provider.baseUrl ?? ""} onChange={(v) => set("baseUrl", v || undefined)}
          placeholder="https://api.example.com/v1" inputMode="url" mono />
      </ConfigField>

      <ConfigField label="API Key">
        <SecretTextInput value={provider.apiKey ?? ""} onChange={(v) => set("apiKey", v || undefined)}
          placeholder={t("环境变量名、!shell 命令或密钥")} mono />
      </ConfigField>

      <ConfigField label="API">
        <Select value={provider.api ?? ""} onChange={(v) => set("api", v || undefined)} options={API_OPTIONS} />
      </ConfigField>

      <ConfigField label="Headers">
        <HeaderListEditor
          headers={provider.headers}
          onChange={(headers) => set("headers", headers)}
        />
      </ConfigField>

      <div style={{ borderTop: "1px solid var(--border)", paddingTop: 14, display: "flex", flexDirection: "column", gap: 10 }}>
        {discoveryState.phase !== "success" && (
          <button
            onClick={handleDiscoverModels}
            disabled={discoveryState.phase === "loading"}
            style={{
              alignSelf: "flex-start", height: 30, padding: "0 12px", border: "1px solid var(--border)", borderRadius: 5,
              background: "var(--bg-panel)", color: discoveryState.phase === "loading" ? "var(--text-dim)" : "var(--text-muted)",
              cursor: discoveryState.phase === "loading" ? "not-allowed" : "pointer", fontSize: 11,
            }}
          >
            {discoveryState.phase === "loading" ? t("正在导入模型…") : t("导入模型…")}
          </button>
        )}

        {discoveryState.phase === "error" && (
          <div style={{ padding: "7px 9px", border: "1px solid rgba(239,68,68,0.3)", borderRadius: 5, color: "var(--danger)", fontSize: 11, lineHeight: 1.4 }}>
            {discoveryState.message}
          </div>
        )}

        {discoveryState.phase === "success" && (
          <>
            <input
              value={discoveryQuery}
              onChange={(event) => setDiscoveryQuery(event.target.value)}
              placeholder={t("筛选 {count} 个模型…", { count: discoveryState.models.length })}
              aria-label={t("筛选上游模型")}
              style={{ ...inputStyle, width: "100%", minWidth: 0 }}
            />

            <div style={{ maxHeight: 220, overflowY: "auto", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-panel)" }}>
              <label
                style={{
                  minHeight: 32, padding: "5px 9px", display: "flex", alignItems: "center", gap: 8,
                  position: "sticky", top: 0, zIndex: 1, borderBottom: "1px solid var(--border)",
                  background: "var(--bg)", cursor: selectableShownIds.length ? "pointer" : "default",
                  color: "var(--text-muted)", fontSize: 10, fontWeight: 600,
                }}
              >
                <input
                  ref={selectShownRef}
                  type="checkbox"
                  checked={allShownSelected}
                  disabled={selectableShownIds.length === 0}
                  onChange={toggleShownModels}
                  style={{ width: 13, height: 13, accentColor: "var(--accent)", flexShrink: 0 }}
                />
                {t("选择当前结果")}
              </label>
              {shownDiscoveredModels.length === 0 ? (
                <div style={{ padding: 12, color: "var(--text-dim)", fontSize: 11 }}>{t("没有匹配的模型。")}</div>
              ) : shownDiscoveredModels.map((model, index) => {
                const alreadyAdded = existingModelIds.has(model.id);
                const checked = selectedModelIds.includes(model.id);
                return (
                  <label
                    key={model.id}
                    style={{
                      minHeight: 36, padding: "6px 9px", display: "flex", alignItems: "center", gap: 8,
                      borderTop: index === 0 ? "none" : "1px solid var(--border)", cursor: alreadyAdded ? "default" : "pointer",
                      opacity: alreadyAdded ? 0.65 : 1,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked || alreadyAdded}
                      disabled={alreadyAdded}
                      onChange={() => toggleDiscoveredModel(model.id)}
                      style={{ width: 13, height: 13, accentColor: "var(--accent)", flexShrink: 0 }}
                    />
                    <span style={{ minWidth: 0, flex: 1 }}>
                      <span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text)", fontSize: 11 }}>{model.name ?? model.id}</span>
                      {model.name && <code style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", fontSize: 10, fontFamily: "var(--font-mono)" }}>{model.id}</code>}
                    </span>
                    {alreadyAdded && <span style={{ color: "var(--text-dim)", fontSize: 10 }}>{t("已添加")}</span>}
                  </label>
                );
              })}
            </div>

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <span title={discoveryState.endpoint} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", fontSize: 10 }}>
                {filteredDiscoveredModels.length > shownDiscoveredModels.length
                  ? t("显示前 {shown} 个，共 {total} 个", { shown: shownDiscoveredModels.length, total: filteredDiscoveredModels.length })
                  : t("已获取 {count} 个模型", { count: discoveryState.models.length })}
              </span>
              <button
                onClick={addSelectedModels}
                disabled={selectedCount === 0}
                style={{ height: 28, padding: "0 11px", border: "none", borderRadius: 5, background: selectedCount ? "var(--accent)" : "var(--bg-panel)", color: selectedCount ? "var(--accent-contrast)" : "var(--text-dim)", cursor: selectedCount ? "pointer" : "not-allowed", fontSize: 11, fontWeight: 600, whiteSpace: "nowrap" }}
              >
                {selectedCount
                  ? t("添加所选模型（{count}）", { count: selectedCount })
                  : t("添加所选模型")}
              </button>
            </div>
          </>
        )}
      </div>

    </div>
  );
}

// ── ThinkingLevelMap editor ───────────────────────────────────────────────────

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevel = typeof THINKING_LEVELS[number];

const LEVEL_COLORS: Record<ThinkingLevel, string> = {
  off:     "var(--text-dim)",
  minimal: "#6b7280",
  low:     "#60a5fa",
  medium:  "#a78bfa",
  high:    "#f472b6",
  xhigh:   "#fb923c",
  max:     "#ef4444",
};

function ThinkingLevelMapEditor({
  value,
  onChange,
}: {
  value: Record<string, string | null> | undefined;
  onChange: (v: Record<string, string | null> | undefined) => void;
}) {
  const t = useT();
  const map = value ?? {};

  const setLevel = (level: ThinkingLevel, entry: string | null | "omit") => {
    const next = { ...map };
    if (entry === "omit") {
      delete next[level];
    } else {
      next[level] = entry;
    }
    onChange(Object.keys(next).length ? next : undefined);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      {THINKING_LEVELS.map((level) => {
        const raw = map[level];
        const state: "omit" | "null" | "string" =
          !(level in map) ? "omit" : raw === null ? "null" : "string";
        const strVal = typeof raw === "string" ? raw : "";
        const color = LEVEL_COLORS[level];

        const btnBase: React.CSSProperties = {
          padding: "4px 10px",
          fontSize: 10,
          border: "none",
          cursor: "pointer",
          fontWeight: 400,
          transition: "background 0.1s, color 0.1s",
          whiteSpace: "nowrap",
          background: "var(--bg-panel)",
          color: "var(--text-dim)",
        };
        const btnActive: React.CSSProperties = {
          background: "var(--accent)",
          color: "var(--accent-contrast)",
          fontWeight: 600,
        };
        const btnActiveDisabled: React.CSSProperties = {
          background: "#ef4444",
          color: "#fff",
          fontWeight: 600,
        };

        return (
          <div
            key={level}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "5px 4px",
              borderRadius: 6,
              background: "transparent",
              border: "1px solid transparent",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 5, width: 68, flexShrink: 0 }}>
              <span style={{ width: 6, height: 6, borderRadius: "50%", background: color, flexShrink: 0, opacity: state === "null" ? 0.3 : 1 }} />
              <span style={{
                fontSize: 11,
                fontFamily: "var(--font-mono)",
                color: state === "null" ? "var(--text-dim)" : "var(--text-muted)",
                textDecoration: state === "null" ? "line-through" : "none",
              }}>
                {level}
              </span>
            </div>

            <div style={{ display: "flex", borderRadius: 5, border: "1px solid var(--border)", overflow: "hidden", flexShrink: 0 }}>
              <button
                onClick={() => setLevel(level, "omit")}
                style={{ ...btnBase, ...(state === "omit" ? btnActive : {}) }}
              >
                {t("默认")}
              </button>
              <button
                onClick={() => setLevel(level, null)}
                style={{ ...btnBase, borderLeft: "1px solid var(--border)", ...(state === "null" ? btnActiveDisabled : {}) }}
              >
                {t("已禁用")}
              </button>
            </div>

            <div style={{ display: "flex", borderRadius: 5, border: `1px solid ${state === "string" ? "var(--accent)" : "var(--border)"}`, overflow: "hidden", transition: "border-color 0.1s" }}>
              <button
                onClick={() => setLevel(level, strVal || level)}
                style={{ ...btnBase, ...(state === "string" ? btnActive : {}), borderRight: "1px solid var(--border)", flexShrink: 0 }}
              >
                {t("自定义")}
              </button>
              <input
                value={strVal}
                onChange={(e) => setLevel(level, e.target.value)}
                onFocus={() => { if (state !== "string") setLevel(level, strVal || level); }}
                placeholder={level}
                maxLength={10}
                style={{
                  width: "12ch",
                  background: state === "string" ? "var(--bg)" : "var(--bg-panel)",
                  border: "none",
                  outline: "none",
                  color: state === "string" ? "var(--text)" : "var(--text-dim)",
                  fontFamily: "var(--font-mono)",
                  fontSize: 11,
                  padding: "4px 7px",
                  transition: "background 0.1s, color 0.1s",
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ── Sampling params editor ────────────────────────────────────────────────────

// JSON text for `samplingParams` / `samplingParamsByThinkingLevel`. The text
// stays local while it parses to the stored object, so typing is never
// reformatted; a change from outside (Clear, catalog undo) replaces it.
function SamplingParamsEditor({ field, label, placeholder, value, onChange }: {
  field: SamplingParamsField;
  label: string;
  placeholder: string;
  value: unknown;
  onChange: (v: unknown) => void;
}) {
  const t = useT();
  const id = useId();
  const [text, setText] = useState(() => samplingParamsText(value));
  const [shown, setShown] = useState(value);
  if (shown !== value) {
    setShown(value);
    setText(syncSamplingParamsText(text, value));
  }
  const invalid = !validSamplingParams(field, value);

  return (
    <div className="config-field">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
        <label htmlFor={id} className="config-field-label">{label}</label>
        {value !== undefined && (
          <button
            type="button"
            onClick={() => onChange(undefined)}
            style={{ fontSize: 10, padding: "2px 5px", background: "none", border: "none", color: "var(--text-dim)", cursor: "pointer" }}
          >
            {t("全部清除")}
          </button>
        )}
      </div>
      <textarea
        id={id}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          onChange(parseSamplingParamsText(e.target.value));
        }}
        placeholder={placeholder}
        spellCheck={false}
        rows={Math.min(10, Math.max(3, text.split("\n").length))}
        aria-invalid={invalid || undefined}
        style={{
          ...inputStyle,
          fontFamily: "var(--font-mono)",
          fontSize: 11,
          resize: "vertical",
          ...(invalid ? { borderColor: "var(--danger)" } : {}),
        }}
      />
      <code style={{ fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono)" }}>{field}</code>
    </div>
  );
}

// ── Model detail ──────────────────────────────────────────────────────────────

const DEEPSEEK_COMPAT = {
  thinkingFormat: "deepseek",
  requiresReasoningContentOnAssistantMessages: true,
} as const;

function hasDeepseekCompat(model: ModelEntry): boolean {
  return model.compat?.thinkingFormat === "deepseek";
}

function setDeepseekCompat(model: ModelEntry, enabled: boolean): ModelEntry {
  if (enabled) {
    return { ...model, compat: { ...(model.compat ?? {}), ...DEEPSEEK_COMPAT } };
  }
  if (!model.compat) return model;
  const rest = { ...model.compat };
  delete rest.thinkingFormat;
  delete rest.requiresReasoningContentOnAssistantMessages;
  return { ...model, compat: Object.keys(rest).length ? rest : undefined };
}

// Compat can be configured at the provider or model level; provider-composer
// merges them (model wins) at runtime. The UI reads the effective value so
// hand-edited models.json settings are reflected correctly, while toggles
// write to the model entry so a per-model override is explicit.
function effectiveCompat(provider: ProviderEntry, model: ModelEntry): Record<string, unknown> {
  return { ...(provider.compat ?? {}), ...(model.compat ?? {}) };
}

// Editable key/value request-header list for a provider or model. Rows stay
// local so a blank draft is never persisted as an invalid HTTP header name.
function HeaderListEditor({ headers, onChange }: {
  headers: Record<string, string> | undefined;
  onChange: (h: Record<string, string> | undefined) => void;
}) {
  const t = useT();
  const [rows, setRows] = useState<HeaderRow[]>(() => Object.entries(headers ?? {}).map(
    ([name, value], id) => ({ id, name, value }),
  ));
  const nextRowIdRef = useRef(rows.length);

  const applyRows = (next: HeaderRow[]): void => {
    setRows(next);
    onChange(serializeHeaderRows(next));
  };
  const setEntry = (id: number, changes: Partial<Pick<HeaderRow, "name" | "value">>): void => {
    applyRows(updateHeaderRow(rows, id, changes));
  };
  const removeEntry = (id: number): void => {
    applyRows(rows.filter((row) => row.id !== id));
  };
  const rowBtnStyle = {
    padding: "6px 9px",
    background: "none",
    border: "1px solid rgba(239,68,68,0.3)",
    borderRadius: 4,
    color: "var(--danger)",
    cursor: "pointer",
    fontSize: 11,
    lineHeight: 1,
  } satisfies React.CSSProperties;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {rows.map((row) => (
        <div key={row.id} style={{ display: "flex", gap: 6 }}>
          <input value={row.name} onChange={(e) => setEntry(row.id, { name: e.target.value })}
            aria-label={t("Header 名称")} placeholder="Header-Name" style={{ ...inputStyle, fontFamily: "var(--font-mono)", flex: 1 }} />
          <input value={row.value} onChange={(e) => setEntry(row.id, { value: e.target.value })}
            aria-label={t("Header 值")} placeholder="value" style={{ ...inputStyle, fontFamily: "var(--font-mono)", flex: 1 }} />
          <button aria-label={t("移除 Header")} onClick={() => removeEntry(row.id)} style={rowBtnStyle}>✕</button>
        </div>
      ))}
      <button onClick={() => setRows((current) => [
        ...current,
        { id: nextRowIdRef.current++, name: "", value: "" },
      ])}
        style={{ padding: "5px 9px", background: "none", border: "1px solid var(--border)", borderRadius: 4, color: "var(--text-muted)", cursor: "pointer", fontSize: 11, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 5, alignSelf: "flex-start" }}>
        + {t("添加 Header")}
      </button>
    </div>
  );
}

function fillEmptyModelFields(
  model: ModelEntry,
  preset: ModelCatalogPreset,
): { model: ModelEntry; appliedCount: number } {
  const next = { ...model };
  let appliedCount = 0;
  if (!model.name?.trim() && preset.name) {
    next.name = preset.name;
    appliedCount += 1;
  }
  if (model.reasoning === undefined && preset.reasoning === true) {
    next.reasoning = true;
    appliedCount += 1;
  }
  if (!model.input?.length && preset.input?.length) {
    next.input = [...preset.input];
    appliedCount += 1;
  }
  if (model.contextWindow === undefined && preset.contextWindow !== undefined) {
    next.contextWindow = preset.contextWindow;
    appliedCount += 1;
  }
  if (model.maxTokens === undefined && preset.maxTokens !== undefined) {
    next.maxTokens = preset.maxTokens;
    appliedCount += 1;
  }

  if (preset.cost) {
    const cost = { ...(model.cost ?? {}) };
    let filledCostCount = 0;
    for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      if (cost[key] === undefined && preset.cost[key] !== undefined) {
        cost[key] = preset.cost[key];
        filledCostCount += 1;
      }
    }
    const completeCost = parseCompleteModelCost(modelCostToDraft(cost));
    if (filledCostCount > 0 && completeCost) {
      next.cost = { ...cost, ...completeCost };
      appliedCount += filledCostCount;
    }
  }
  return { model: next, appliedCount };
}

function ModelDetail({
  providerName,
  provider,
  model,
  onChange,
  onDelete,
}: {
  providerName: string;
  provider: ProviderEntry;
  model: ModelEntry;
  onChange: (m: ModelEntry) => void;
  onDelete: () => void;
}) {
  const [testState, setTestState] = useState<ModelTestState>({ phase: "idle" });
  const t = useT();
  const [catalogState, setCatalogState] = useState<ModelCatalogState>({ phase: "idle" });
  const [costEditing, setCostEditing] = useState(false);
  const [costDraft, setCostDraft] = useState<ModelCostDraft>(() => modelCostToDraft(model.cost));
  const costDraftRef = useRef(costDraft);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const testRequestIdRef = useRef(0);
  const effectiveBaseUrl = model.baseUrl ?? provider.baseUrl;
  const catalogRequestIdRef = useRef(0);
  const catalogUndoRef = useRef<ModelEntry | null>(null);
  const costTemplateRef = useRef(model.cost);
  const set = <K extends keyof ModelEntry>(k: K, v: ModelEntry[K]) => onChange({ ...model, [k]: v });
  const setCost = (key: ModelCostKey, value: string) => {
    const nextDraft = { ...costDraftRef.current, [key]: value };
    const completeCost = parseCompleteModelCost(nextDraft);
    const nextModel = { ...model };
    costDraftRef.current = nextDraft;
    setCostDraft(nextDraft);
    if (completeCost) {
      nextModel.cost = { ...(costTemplateRef.current ?? {}), ...completeCost };
      costTemplateRef.current = nextModel.cost;
    } else {
      delete nextModel.cost;
    }
    onChange(nextModel);
  };
  const toggleCostEditing = () => {
    if (costEditing) {
      setCostEditing(false);
      return;
    }
    costTemplateRef.current = model.cost;
    const nextDraft = modelCostToDraft(model.cost);
    costDraftRef.current = nextDraft;
    setCostDraft(nextDraft);
    setCostEditing(true);
  };
  const testSummary = (() => {
    if (testState.phase === "idle") return null;
     if (testState.phase === "testing") return t("正在测试模型连接...");
    const meta = [
      testState.latencyMs !== undefined ? `${testState.latencyMs}ms` : null,
      testState.status !== undefined ? `HTTP ${testState.status}` : null,
    ].filter(Boolean);
    if (testState.phase === "success") {
       return [t("已连接"), ...meta, testState.responseText || null].filter(Boolean).join(" · ");
    }
     return [t("失败"), ...meta, testState.message].filter(Boolean).join(" · ");
  })();

  useEffect(() => {
    testRequestIdRef.current += 1;
    setTestState({ phase: "idle" });
    // An in-flight result belongs to the old draft, including after unmount.
    return () => { testRequestIdRef.current += 1; };
  }, [providerName, provider, model]);

  useEffect(() => {
    catalogRequestIdRef.current += 1;
    setCatalogState({ phase: "idle" });
    catalogUndoRef.current = null;
  }, [providerName, effectiveBaseUrl, model.id]);

  const handleTest = useCallback(async () => {
    if (!model.id.trim() || testState.phase === "testing") return;
    const requestId = ++testRequestIdRef.current;
    setTestState({ phase: "testing" });
    try {
      const res = await fetch("/api/models-config/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerName, provider, model }),
      });
      // A failed test answers its own fields (latency, the provider's status) with `ok: false`.
      const d = await readJsonBody<{
        ok?: boolean;
        error?: string;
        latencyMs?: number;
        status?: number;
        responseText?: string;
      }>(res);
      if (requestId !== testRequestIdRef.current) return;
      if (!res.ok || !d.ok) {
        setTestState({
          phase: "error",
          message: d.error ?? `HTTP ${res.status}`,
          latencyMs: d.latencyMs,
          status: d.status,
        });
        return;
      }
      setTestState({
        phase: "success",
        latencyMs: d.latencyMs,
        status: d.status,
        responseText: d.responseText,
      });
    } catch (e) {
      if (requestId !== testRequestIdRef.current) return;
      setTestState({ phase: "error", message: errorMessage(e) });
    }
  }, [model, provider, providerName, testState.phase]);

  const handleCatalogFill = useCallback(async () => {
    const query = model.id.trim();
    if (!query || catalogState.phase === "loading") return;
    const requestId = ++catalogRequestIdRef.current;
    setCatalogState({ phase: "loading" });
    try {
      const params = new URLSearchParams({ q: query, provider: providerName, limit: "50" });
      if (effectiveBaseUrl?.trim()) params.set("baseUrl", effectiveBaseUrl.trim());
      const res = await fetch(`/api/models-config/catalog?${params}`);
      const data = await readJsonOrThrow<{ recommendation?: ModelCatalogRecommendation }>(res);
      if (requestId !== catalogRequestIdRef.current) return;
      if (!data.recommendation) {
        setCatalogState({ phase: "error", message: `HTTP ${res.status}` });
        return;
      }
      const filled = fillEmptyModelFields(model, data.recommendation.preset);
      if (filled.appliedCount > 0) {
        catalogUndoRef.current = model;
        onChange(filled.model);
      }
      setCostEditing(false);
      setCatalogState({
        phase: "success",
        recommendation: data.recommendation,
        appliedCount: filled.appliedCount,
      });
    } catch (error) {
      if (requestId !== catalogRequestIdRef.current) return;
      setCatalogState({ phase: "error", message: errorMessage(error) });
    }
  }, [catalogState.phase, model, onChange, effectiveBaseUrl, providerName]);

  const undoCatalogFill = () => {
    const previous = catalogUndoRef.current;
    if (!previous) return;
    catalogUndoRef.current = null;
    onChange(previous);
    setCatalogState({ phase: "idle" });
  };

  const catalogResultSummary = (() => {
    if (catalogState.phase !== "success") return null;
    const { recommendation, appliedCount } = catalogState;
    const applied = appliedCount > 0
      ? t("已填入 {count} 个字段", { count: appliedCount })
      : t("没有需要填入的空字段");
    if (recommendation.price.status === "unreliable") {
      const price = recommendation.price.reason === "no-exact-match"
        ? t("models.dev 中没有精确匹配")
        : t("未找到可靠价格");
      return `${applied} · ${price}`;
    }
    const price = recommendation.price.method === "provider"
      ? t("价格已匹配 Provider {provider}", { provider: recommendation.price.providerName ?? recommendation.price.providerId ?? providerName })
      : recommendation.price.method === "base-url"
        ? t("价格已按 Base URL 匹配 {provider}", { provider: recommendation.price.providerName ?? recommendation.price.providerId ?? providerName })
        : t("价格得到 {support}/{total} 条记录支持", {
            support: recommendation.price.support,
            total: recommendation.price.total,
          });
    return `${applied} · ${price}`;
  })();
  const catalogStatusText = catalogState.phase === "error"
    ? catalogState.message
    : catalogResultSummary;
  const catalogStatusColor = catalogState.phase === "error"
    ? "var(--danger)"
    : catalogState.phase === "success" && catalogState.recommendation.price.status === "unreliable"
      ? "var(--warning)"
      : "var(--text-dim)";
  const costFields = [
    { key: "input", label: t("输入") },
    { key: "output", label: t("输出") },
    { key: "cacheRead", label: t("缓存读取") },
    { key: "cacheWrite", label: t("缓存写入") },
  ] as const;
  const formatCost = (key: ModelCostKey): string => {
    const value = model.cost?.[key];
    return value === undefined ? t("未提供") : `$${String(value)}`;
  };
  const remainingCompatKeys = new Set(Object.keys(model.compat ?? {}));
  let compatibilityOverrideCount = 0;
  if (hasDeepseekCompat(model)) {
    compatibilityOverrideCount += 1;
    remainingCompatKeys.delete("thinkingFormat");
    remainingCompatKeys.delete("requiresReasoningContentOnAssistantMessages");
  }
  if (Object.prototype.hasOwnProperty.call(model.compat ?? {}, "supportsDeveloperRole")) {
    compatibilityOverrideCount += 1;
    remainingCompatKeys.delete("supportsDeveloperRole");
  }
  compatibilityOverrideCount += remainingCompatKeys.size;
  const imageLimit = imageMaxBytes(model);
  const parsedImageLimit = parseImageMaxBytes(imageLimit);
  const advancedSummaryParts = [
    model.baseUrl ? t("Base URL 覆盖") : null,
    model.api ? `API: ${model.api}` : null,
    Object.keys(model.headers ?? {}).length
      ? t("Headers：{count}", { count: Object.keys(model.headers ?? {}).length })
      : null,
    compatibilityOverrideCount
      ? t("兼容性：{count}", { count: compatibilityOverrideCount })
      : null,
    Object.keys(model.thinkingLevelMap ?? {}).length
      ? t("思考等级：{count}", { count: Object.keys(model.thinkingLevelMap ?? {}).length })
      : null,
    parsedImageLimit !== undefined
      ? t("图片 ≤ {size}", { size: formatImageBytes(parsedImageLimit) })
      : null,
    isRecord(model.samplingParams) && Object.keys(model.samplingParams).length
      ? t("采样参数：{count}", { count: Object.keys(model.samplingParams).length })
      : null,
    isRecord(model.samplingParamsByThinkingLevel) && Object.keys(model.samplingParamsByThinkingLevel).length
      ? t("分等级采样：{count}", { count: Object.keys(model.samplingParamsByThinkingLevel).length })
      : null,
  ].filter((part): part is string => Boolean(part));
  // pi sends sampling params only on OpenAI-compatible APIs; a value already set stays editable.
  // The per-level overrides show only once models.json sets them, so the section keeps one field.
  const showSampling = samplingParamsApply(model.api ?? provider.api) || model.samplingParams !== undefined;
  const showSamplingByLevel = model.samplingParamsByThinkingLevel !== undefined;
  const advancedSummary = advancedSummaryParts.length
    ? advancedSummaryParts.join(" · ")
    : t("沿用 Provider 默认设置");

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <ConfigDetailHeader>
        <ConfigDetailHeaderInfo>
          <SectionTitle>{t("模型")}</SectionTitle>
        </ConfigDetailHeaderInfo>
        <ConfigDetailActions>
          {testSummary && (
            <span
              title={testSummary}
              style={{
                maxWidth: 260,
                height: 28,
                padding: "0 8px",
                border: `1px solid ${testState.phase === "error" ? "#fecaca" : testState.phase === "success" ? "#bbf7d0" : "var(--border)"}`,
                borderRadius: 4,
                background: testState.phase === "error" ? "#fee2e2" : testState.phase === "success" ? "#dcfce7" : "#e5e7eb",
                color: "#111827",
                fontSize: 11,
                display: "inline-flex",
                alignItems: "center",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                boxSizing: "border-box",
              }}
            >
              {testSummary}
            </span>
          )}
          <ConfigButton
            size="small"
            variant={testState.phase === "success" ? "primary" : "secondary"}
            onClick={testState.phase === "success" ? () => setTestState({ phase: "idle" }) : handleTest}
            disabled={!model.id.trim() || testState.phase === "testing"}
            title={t("测试模型连接")}
            className={testState.phase === "success" ? "is-success" : undefined}
          >
            {testState.phase === "success" && (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            )}
             {testState.phase === "testing" ? t("检查中...") : testState.phase === "success" ? t("确定") : t("测试")}
          </ConfigButton>
          <ConfigButton variant="danger" size="small" onClick={onDelete}>{t("移除")}</ConfigButton>
        </ConfigDetailActions>
      </ConfigDetailHeader>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <ConfigField label="ID *"><TextInput value={model.id} onChange={(v) => set("id", v)} placeholder="model-id" mono /></ConfigField>
        <ConfigField label="Name"><TextInput value={model.name ?? ""} onChange={(v) => set("name", v || undefined)} placeholder={t("显示名称")} /></ConfigField>
      </div>

      <div style={{ padding: "2px 0" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <button
            onClick={() => void handleCatalogFill()}
            disabled={!model.id.trim() || catalogState.phase === "loading"}
            style={{
              height: 28, padding: "0 10px", border: "1px solid var(--border)", borderRadius: 5,
              background: "var(--bg-panel)",
              color: !model.id.trim() || catalogState.phase === "loading" ? "var(--text-dim)" : "var(--text-muted)",
              cursor: !model.id.trim() || catalogState.phase === "loading" ? "not-allowed" : "pointer",
              fontSize: 11,
            }}
          >
            {catalogState.phase === "loading" ? t("正在填入模型信息…") : t("填入模型信息")}
          </button>
          <a
            href="https://github.com/anomalyco/models.dev"
            target="_blank"
            rel="noreferrer"
            style={{ marginLeft: "auto", color: "var(--text-dim)", fontSize: 10, textDecoration: "none" }}
          >
            {t("来源：models.dev ↗")}
          </a>
        </div>

        {catalogStatusText && (
          <div
            aria-live="polite"
            style={{
              marginTop: 8, display: "flex", alignItems: "center",
              justifyContent: "space-between", gap: 8, color: catalogStatusColor, fontSize: 10,
            }}
          >
            <span
              title={catalogStatusText}
              style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            >
              {catalogStatusText}
            </span>
            {catalogUndoRef.current && (
              <button
                onClick={undoCatalogFill}
                style={{ flexShrink: 0, padding: "0 2px", border: "none", background: "none", color: "var(--accent)", cursor: "pointer", fontSize: 10 }}
              >
                {t("撤销")}
              </button>
            )}
          </div>
        )}
      </div>

      <div>
        <SectionTitle>{t("能力")}</SectionTitle>
        <div style={{ display: "flex", gap: 20, flexWrap: "wrap", marginTop: 8 }}>
          <Check label={t("推理 / 思考")} checked={model.reasoning ?? false} onChange={(v) => set("reasoning", v || undefined)} />
          <Check label={t("图片输入")} checked={model.input?.includes("image") ?? false}
            onChange={(v) => set("input", v ? ["text", "image"] : undefined)} />
        </div>
      </div>

      <section>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <SectionTitle>{t("模型规格")}</SectionTitle>
          <button
            type="button"
            onClick={toggleCostEditing}
            aria-expanded={costEditing}
            style={{ padding: "2px 4px", border: "none", background: "transparent", color: "var(--accent)", cursor: "pointer", fontSize: 10 }}
          >
            {costEditing ? t("完成") : t("编辑价格")}
          </button>
        </div>

        <div style={{ marginTop: 10, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10 }}>
          <ConfigField label={t("上下文窗口（tokens）")}>
            <NumInput value={model.contextWindow !== undefined ? String(model.contextWindow) : ""}
              onChange={(v) => set("contextWindow", v ? parseInt(v) : undefined)} placeholder="128000" />
          </ConfigField>
          <ConfigField label={t("最大输出 tokens")}>
            <NumInput value={model.maxTokens !== undefined ? String(model.maxTokens) : ""}
              onChange={(v) => set("maxTokens", v ? parseInt(v) : undefined)} placeholder="16384" />
          </ConfigField>
        </div>

        <div style={{ marginTop: 16 }}>
          <div style={{ fontSize: 10, color: "var(--text-dim)", fontWeight: 600, textTransform: "uppercase" }}>
            {t("每百万 tokens 价格")}
          </div>
          {costEditing ? (
            <div style={{ marginTop: 8, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", gap: 8 }}>
              {costFields.map(({ key, label }) => (
                <ConfigField key={key} label={label}>
                  <NumInput value={costDraft[key]} onChange={(v) => setCost(key, v)} placeholder="0" />
                </ConfigField>
              ))}
              {hasModelCostDraftValue(costDraft) && !parseCompleteModelCost(costDraft) && (
                <div aria-live="polite" style={{ gridColumn: "1 / -1", color: "var(--warning)", fontSize: 10 }}>
                  {t("请输入有效的非负价格；留空项将按 0 保存。")}
                </div>
              )}
            </div>
          ) : (
            <div style={{ marginTop: 8, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(105px, 1fr))", gap: "8px 16px" }}>
              {costFields.map(({ key, label }) => {
                const missing = model.cost?.[key] === undefined;
                return (
                  <div key={key} style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 10, color: "var(--text-dim)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{label}</div>
                    <div style={{ marginTop: 3, color: missing ? "var(--text-dim)" : "var(--text)", fontSize: 12, fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}>
                      {formatCost(key)}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      <section style={{ borderTop: "1px solid var(--border)", paddingTop: 4 }}>
        <button
          type="button"
          onClick={() => setAdvancedOpen((open) => !open)}
          aria-expanded={advancedOpen}
          aria-controls="model-advanced-settings"
          style={{
            width: "100%", minHeight: 48, padding: "8px 0", border: "none", background: "transparent",
            display: "grid", gridTemplateColumns: "minmax(0, 1fr) 18px", alignItems: "center", gap: 10,
            color: "var(--text)", cursor: "pointer", textAlign: "left",
          }}
        >
          <span style={{ minWidth: 0 }}>
            <span style={{ display: "block", fontSize: 11, fontWeight: 600 }}>{t("高级设置")}</span>
            <span style={{ display: "block", marginTop: 3, color: "var(--text-dim)", fontSize: 10, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {advancedSummary}
            </span>
          </span>
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            style={{ color: "var(--text-dim)", transform: advancedOpen ? "rotate(180deg)" : "none", transition: "transform 0.15s ease" }}
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </button>

        {advancedOpen && (
          <div id="model-advanced-settings" style={{ display: "flex", flexDirection: "column", gap: 14, padding: "4px 0 16px" }}>
            <ConfigField label={t("Base URL 覆盖")}>
              <TextInput value={model.baseUrl ?? ""} onChange={(v) => set("baseUrl", v.trim() || undefined)}
                placeholder={provider.baseUrl ?? t("沿用 Provider 默认设置")} inputMode="url" mono />
            </ConfigField>

            <ConfigField label={t("API 覆盖")}>
              <Select value={model.api ?? ""} onChange={(v) => set("api", v || undefined)} options={API_OPTIONS} />
            </ConfigField>

            <ConfigField label={t("Headers")}>
              <HeaderListEditor
                headers={model.headers}
                onChange={(headers) => set("headers", headers)}
              />
              <span style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 2 }}>
                {t("覆盖 Provider 的同名 Header。")}
              </span>
            </ConfigField>

            {(model.input?.includes("image") || imageLimit !== undefined) && (
              <ConfigField label={t("图片大小上限（字节）")}>
                <NumInput
                  value={imageLimit === undefined ? "" : String(imageLimit)}
                  onChange={(v) => onChange(withImageMaxBytes(model, v.trim() || undefined))}
                  placeholder={String(DEFAULT_IMAGE_MAX_BYTES)}
                  invalid={parsedImageLimit === undefined && imageLimit !== undefined}
                />
                <span style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 2 }}>
                  {parsedImageLimit !== undefined && `${formatImageBytes(parsedImageLimit)} · `}
                  {t("单张图片 base64 后的上限，留空使用默认 {size}。", { size: formatImageBytes(DEFAULT_IMAGE_MAX_BYTES) })}
                </span>
                <code style={{ fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono)" }}>
                  inputLimits.images.resize.maxBytes
                </code>
              </ConfigField>
            )}

            {model.reasoning && (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <SectionTitle>{t("兼容性")}</SectionTitle>
                <Check
                  label={t("DeepSeek 思考兼容")}
                  checked={hasDeepseekCompat(model)}
                  onChange={(v) => onChange(setDeepseekCompat(model, v))}
                />
                <Check
                  label={t("使用 developer role 传递系统提示词")}
                  checked={effectiveCompat(provider, model)["supportsDeveloperRole"] !== false}
                  onChange={(v) => onChange(setCompatBool(model, "supportsDeveloperRole", v))}
                />
                {(model.api ?? provider.api) === "anthropic-messages" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                    <Check
                      label={t("Claude 自适应思考（effort 等级）")}
                      checked={effectiveCompat(provider, model)["forceAdaptiveThinking"] === true}
                      onChange={(v) => onChange(setCompatFlag(model, "forceAdaptiveThinking", v, provider.compat?.["forceAdaptiveThinking"] === true))}
                    />
                    <code style={{ fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono)", paddingLeft: 19 }}>
                      compat.forceAdaptiveThinking
                    </code>
                  </div>
                )}
                <div style={{ marginTop: 4 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 8 }}>
                    <SectionTitle>{t("思考等级映射")}</SectionTitle>
                    {model.thinkingLevelMap && (
                      <button
                        type="button"
                        onClick={() => set("thinkingLevelMap", undefined)}
                        style={{ fontSize: 10, padding: "2px 5px", background: "none", border: "none", color: "var(--text-dim)", cursor: "pointer" }}
                      >
                        {t("全部清除")}
                      </button>
                    )}
                  </div>
                  <ThinkingLevelMapEditor
                    value={model.thinkingLevelMap}
                    onChange={(v) => set("thinkingLevelMap", v)}
                  />
                </div>
              </div>
            )}

            {showSampling && (
              <SamplingParamsEditor
                field="samplingParams"
                label={t("采样参数")}
                placeholder={'{ "temperature": 0.7, "top_p": 0.8 }'}
                value={model.samplingParams}
                onChange={(v) => set("samplingParams", v)}
              />
            )}
            {showSamplingByLevel && (
              <SamplingParamsEditor
                field="samplingParamsByThinkingLevel"
                label={t("按思考等级采样")}
                placeholder={'{ "off": { "temperature": 0.7 }, "high": { "top_k": 20 } }'}
                value={model.samplingParamsByThinkingLevel}
                onChange={(v) => set("samplingParamsByThinkingLevel", v)}
              />
            )}
          </div>
        )}
      </section>
    </div>
  );
}

// ── OAuth detail ──────────────────────────────────────────────────────────────

function OAuthDetail({ provider, onRefresh, enabledModels, contextSettings, onSwitchToApiKey, onCancel }: {
  provider: OAuthProvider; onRefresh: () => void; enabledModels: EnabledModelsController;
  contextSettings: ModelContextSettings;
  onSwitchToApiKey?: () => void;
  onCancel?: () => void;
}) {
  const [loginState, setLoginState] = useState<OAuthLoginState>({ phase: "idle" });
  const [loginNotes, setLoginNotes] = useState<OAuthLoginNote[]>([]);
  const t = useT();
  const [inputValue, setInputValue] = useState("");
  const eventSourceRef = useRef<EventSource | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // A sign-in link alone has no box: only some sign-ins take a pasted redirect,
  // and they ask for it with a prompt (`manual_code`), which gives the link's box its words.
  const pasting = loginState.phase === "prompt" || (loginState.phase === "auth" && loginState.message !== null);
  useEffect(() => {
    if (pasting) setTimeout(() => inputRef.current?.focus(), 50);
  }, [pasting]);

  // Reset state when provider changes
  useEffect(() => {
    setLoginState({ phase: "idle" });
    setLoginNotes([]);
    setInputValue("");
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
  }, [provider.id]);

  useEffect(() => {
    return () => { eventSourceRef.current?.close(); };
  }, []);

  const handleLogin = useCallback(() => {
    eventSourceRef.current?.close();
    setLoginState({ phase: "connecting" });
    setLoginNotes([]);
    setInputValue("");

    const es = new EventSource(`/api/auth/login/${encodeURIComponent(provider.id)}`);
    eventSourceRef.current = es;

    es.onmessage = (e) => {
      const data = JSON.parse(e.data) as {
        type: string; url?: string; instructions?: string | null;
        token?: string; message?: string; placeholder?: string | null;
        userCode?: string; verificationUri?: string; intervalSeconds?: number | null; expiresInSeconds?: number | null;
        options?: { id: string; label: string }[];
        links?: { url: string; label: string | null }[];
      };
      if (data.type === "auth") {
        setLoginState({ phase: "auth", url: data.url!, instructions: data.instructions ?? null, token: data.token!, message: null, placeholder: null });
        openExternalUrl(data.url);
      } else if (data.type === "device_code") {
        setLoginState({
          phase: "device_code",
          userCode: data.userCode!,
          verificationUri: data.verificationUri!,
          intervalSeconds: data.intervalSeconds ?? null,
          expiresInSeconds: data.expiresInSeconds ?? null,
        });
        openExternalUrl(data.verificationUri);
      } else if (data.type === "prompt_request") {
        const prompt = { message: data.message!, placeholder: data.placeholder ?? null, token: data.token! };
        // The paste box the sign-in link opened: keep the link, take the provider's words.
        setLoginState((prev) => prev.phase === "auth" && prev.token === prompt.token
          ? { ...prev, message: prompt.message, placeholder: prompt.placeholder }
          : { phase: "prompt", ...prompt });
      } else if (data.type === "select_request") {
        setLoginState({ phase: "select", message: data.message!, options: data.options ?? [], token: data.token! });
      } else if (data.type === "info") {
        const note = { message: data.message!, links: data.links ?? [] };
        setLoginNotes((notes) => [...notes, note]);
      } else if (data.type === "progress") {
        setLoginState({ phase: "progress", message: data.message! });
      } else if (data.type === "success") {
        es.close();
        setLoginState({ phase: "success" });
        setLoginNotes([]);
        onRefresh();
      } else if (data.type === "error") {
        es.close();
        setLoginState({ phase: "error", message: data.message! });
      } else if (data.type === "cancelled") {
        es.close();
        setLoginState({ phase: "idle" });
        setLoginNotes([]);
      }
    };
    es.onerror = () => {
      es.close();
      setLoginState((prev) => prev.phase === "success" ? prev : { phase: "error", message: t("连接已断开") });
    };
  }, [provider.id, onRefresh, t]);

  const handleLogout = useCallback(async () => {
    await fetch(`/api/auth/logout/${encodeURIComponent(provider.id)}`, { method: "POST" });
    setLoginState({ phase: "idle" });
    setLoginNotes([]);
    onRefresh();
  }, [provider.id, onRefresh]);

  const submitCode = useCallback(async (token: string, code: string) => {
    if (!code.trim()) return;
    setLoginState({ phase: "progress", message: t("正在验证…") });
    try {
      const res = await fetch(`/api/auth/login/${encodeURIComponent(provider.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, code: code.trim() }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({})) as { error?: string };
        setLoginState({ phase: "error", message: d.error ?? t("服务器错误 {status}", { status: res.status }) });
        return;
      }
      setInputValue("");
      // Success path: SSE stream will emit "success" and update state
    } catch (e) {
      setLoginState({ phase: "error", message: e instanceof Error ? e.message : t("网络错误") });
    }
  }, [provider.id, t]);

  const submitSelection = useCallback(async (token: string, value: string) => {
    setLoginState({ phase: "progress", message: t("继续中…") });
    try {
      const res = await fetch(`/api/auth/login/${encodeURIComponent(provider.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, code: value }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({})) as { error?: string };
        setLoginState({ phase: "error", message: d.error ?? t("服务器错误 {status}", { status: res.status }) });
      }
    } catch (e) {
      setLoginState({ phase: "error", message: e instanceof Error ? e.message : t("网络错误") });
    }
  }, [provider.id, t]);

  // pi's sign-ins speak English; the lines Pi Web knows are shown in the user's locale.
  const piText = (text: string) => localizeOAuthText(text, t);

  const loginPageLink = (url: string) => (
    <>
      {t("浏览器没有自动打开？")}{" "}
      <a href={url} target="_blank" rel="noopener noreferrer">
        {t("点这里打开登录页")}
      </a>
      {t("")}
    </>
  );

  const isWorking = loginState.phase === "connecting" || loginState.phase === "progress" ||
    loginState.phase === "auth" || loginState.phase === "device_code" ||
    loginState.phase === "prompt" || loginState.phase === "select";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: provider.loggedIn && loginState.phase === "idle" ? 0 : 16 }}>
      <ConfigDetailHeader>
        <ConfigDetailHeaderInfo>
          <ProviderIcon id={provider.id} size={18} />
          <ConfigSectionTitle>{provider.name} · {t("订阅")}</ConfigSectionTitle>
        </ConfigDetailHeaderInfo>
        <ConfigDetailActions>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span style={{ width: 7, height: 7, borderRadius: "50%", background: provider.loggedIn ? "var(--success)" : "var(--border)", display: "inline-block" }} />
            <span style={{ fontSize: 11, color: provider.loggedIn ? "var(--success)" : "var(--text-dim)" }}>
               {provider.loggedIn ? t("已连接") : t("未连接")}
            </span>
          </div>
          {!isWorking && !provider.loggedIn && onCancel && (
            <ConfigButton size="small" onClick={onCancel}>{t("取消")}</ConfigButton>
          )}
          {isWorking ? (
            <ConfigButton
              size="small"
              onClick={() => { eventSourceRef.current?.close(); setLoginState({ phase: "idle" }); setLoginNotes([]); }}
            >
              {t("取消")}
            </ConfigButton>
          ) : (
            <>
              {provider.supportsApiKey && onSwitchToApiKey && (
                <ConfigButton size="small" onClick={onSwitchToApiKey}>
                  {t("使用 API Key")}
                </ConfigButton>
              )}
              <ConfigButton
                variant="primary"
                size="small"
                onClick={handleLogin}
              >
                 {provider.loggedIn ? t("重新登录") : t("登录")}
              </ConfigButton>
              {provider.loggedIn && (
                <ConfigButton
                  variant="danger"
                  size="small"
                  onClick={handleLogout}
                >
                   {t("删除")}
                </ConfigButton>
              )}
            </>
          )}
        </ConfigDetailActions>
      </ConfigDetailHeader>

      {/* Status */}
      <div style={{ minHeight: provider.loggedIn && loginState.phase === "idle" ? 0 : 48 }}>
        {loginState.phase === "idle" && (
          !provider.loggedIn && (
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
              {t("连接你的 {provider} 账号。", { provider: provider.name })}
            </p>
          )
        )}
        {loginState.phase === "connecting" && (
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>{t("正在打开浏览器…")}</p>
        )}
        {loginState.phase === "select" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
              {piText(loginState.message)}
            </p>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {loginState.options.map((option) => (
                <button
                  key={option.id}
                  onClick={() => submitSelection(loginState.token, option.id)}
                  style={{ padding: "6px 9px", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 5, color: "var(--text)", cursor: "pointer", fontSize: 12, textAlign: "left" }}
                >
                  {piText(option.label)}
                </button>
              ))}
            </div>
          </div>
        )}
        {loginNotes.length > 0 && loginState.phase !== "idle" && loginState.phase !== "success" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 10 }}>
            {loginNotes.map((note, index) => (
              <p key={index} style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
                {piText(note.message)}
                {note.links.map((link) => {
                  const href = oauthInfoLink(link.url);
                  const text = link.label === null ? link.url : piText(link.label);
                  return (
                    <span key={link.url}>
                      {" "}
                      {href ? (
                        <a href={href} target="_blank" rel="noopener noreferrer" style={{ color: "var(--accent)", wordBreak: "break-all" }}>{text}</a>
                      ) : text}
                    </span>
                  );
                })}
              </p>
            ))}
          </div>
        )}
        {loginState.phase === "auth" && loginState.message === null && (
          <div className="oauth-paste-panel">
            <p className="oauth-paste-message">{t("请在浏览器中完成登录。")}</p>
            <p className="oauth-paste-hint">{loginPageLink(loginState.url)}</p>
          </div>
        )}
        {pasting && (loginState.phase === "auth" || loginState.phase === "prompt") && (
          <OAuthPastePanel
            message={piText(loginState.message!)}
            hint={loginState.phase === "auth" ? loginPageLink(loginState.url) : undefined}
            value={inputValue}
            placeholder={loginState.placeholder ?? t("输入内容…")}
            submitLabel={t("提交")}
            inputRef={inputRef}
            onValueChange={setInputValue}
            onSubmit={() => void submitCode(loginState.token, inputValue)}
          />
        )}
        {loginState.phase === "device_code" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
              {t("打开验证页面，输入下面的代码：")}
            </p>
            <div style={{ padding: "8px 10px", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 5, color: "var(--text)", fontSize: 16, fontWeight: 700, fontFamily: "var(--font-mono)", letterSpacing: 0 }}>
              {loginState.userCode}
            </div>
            <p style={{ margin: 0, fontSize: 11, color: "var(--text-dim)", lineHeight: 1.5 }}>
              <a href={loginState.verificationUri} target="_blank" rel="noopener noreferrer" style={{ color: "var(--accent)", wordBreak: "break-all" }}>
                {loginState.verificationUri}
              </a>
              {loginState.expiresInSeconds ? ` ${t("将在 {minutes} 分钟后过期。", { minutes: Math.ceil(loginState.expiresInSeconds / 60) })}` : ""}
            </p>
          </div>
        )}
        {loginState.phase === "progress" && (
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>{piText(loginState.message)}</p>
        )}
        {loginState.phase === "success" && (
             <p style={{ margin: 0, fontSize: 12, color: "var(--success)" }}>{t("连接成功。")}</p>
        )}
        {loginState.phase === "error" && (
          <p style={{ margin: 0, fontSize: 12, color: "var(--danger)" }}>{loginState.message}</p>
        )}
      </div>

      {provider.loggedIn && <EnabledModelsSection providerId={provider.id} controller={enabledModels} contextSettings={contextSettings} />}
    </div>
  );
}

// ── API Key detail ────────────────────────────────────────────────────────────

// pi's default router address (`/login llama.cpp`, docs/llama-cpp.md).
const DEFAULT_LLAMA_ROUTER_URL = "http://127.0.0.1:9931";

function ApiKeyDetail({ provider, onRefresh, enabledModels, contextSettings, onSwitchToOAuth, onCancel }: {
  provider: ApiKeyProvider; onRefresh: () => void; enabledModels: EnabledModelsController;
  contextSettings: ModelContextSettings;
  onSwitchToOAuth?: () => void;
  onCancel?: () => void;
}) {
  const llama = provider.id === LLAMA_CPP_PROVIDER_ID;
  const [serverUrl, setServerUrl] = useState(llama && !provider.configured ? DEFAULT_LLAMA_ROUTER_URL : "");
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedOk, setSavedOk] = useState(false);
  const t = useT();
  const canSave = Boolean(llama ? serverUrl.trim() : apiKey.trim());
  const hasKey = provider.configured || Boolean(provider.unresolved);
  // Delete removes the key in auth.json. One from the server's environment is not there.
  const hasStoredKey = provider.source === "stored" || Boolean(provider.unresolved);
  const configuredText = !provider.sourceLabel
    ? t("已配置")
    : isEnvironmentVariableLabel(provider.sourceLabel)
      ? t("环境变量 {name}", { name: provider.sourceLabel })
      : provider.sourceLabel;
  const statusColor = provider.configured ? "var(--success)" : provider.unresolved ? "var(--danger)" : undefined;

  async function handleSave() {
    if (!canSave || saving) return;
    setSaving(true);
    setError(null);
    setSavedOk(false);
    try {
      const res = await fetch(`/api/auth/api-key/${encodeURIComponent(provider.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: apiKey.trim(), ...(llama ? { serverUrl: serverUrl.trim() } : {}) }),
      });
      const d = await readJsonOrThrow<{ catalog?: { completed: boolean; reason?: string } }>(res);
      setApiKey("");
      if (llama) {
        setServerUrl("");
        if (!d.catalog?.completed) setError(t(d.catalog?.reason === "offline" ? "已设置 PI_OFFLINE，pi-web 不会联网获取模型目录。" : "无法获取模型目录。请检查网络连接和该 provider 的凭据后重试。"));
      }
      setSavedOk(true);
      setTimeout(() => setSavedOk(false), 2000);
      onRefresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  const handleRemove = useCallback(async () => {
    setRemoving(true);
    setError(null);
    try {
      const res = await fetch(`/api/auth/api-key/${encodeURIComponent(provider.id)}`, { method: "DELETE" });
      await readJsonOrThrow(res);
      onRefresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRemoving(false);
    }
  }, [provider.id, onRefresh]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <ConfigDetailHeader>
        <ConfigDetailHeaderInfo>
          <ProviderIcon id={provider.id} size={18} />
          <ConfigSectionTitle>{llama ? provider.displayName : `${provider.displayName} · API Key`}</ConfigSectionTitle>
        </ConfigDetailHeaderInfo>
        <ConfigDetailActions>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span style={{ width: 7, height: 7, borderRadius: "50%", background: statusColor ?? "var(--border)", display: "inline-block" }} />
            <span style={{ fontSize: 11, color: statusColor ?? "var(--text-dim)" }}>
               {provider.configured ? configuredText : provider.unresolved ? t("已保存的 API Key 无法解析") : t("未配置")}
            </span>
          </div>
          {!provider.configured && onCancel && (
            <ConfigButton size="small" onClick={onCancel}>{t("取消")}</ConfigButton>
          )}
          {provider.supportsOAuth && onSwitchToOAuth && (
            <ConfigButton size="small" onClick={onSwitchToOAuth}>
              {t("使用订阅登录（OAuth）")}
            </ConfigButton>
          )}
          {hasStoredKey && (
            <ConfigButton
              variant="danger"
              size="small"
              onClick={handleRemove}
              disabled={removing}
            >
               {removing ? t("移除中…") : t("删除")}
            </ConfigButton>
          )}
        </ConfigDetailActions>
      </ConfigDetailHeader>

      {llama && (
        <label style={{ display: "grid", gap: 6 }}>
          {t("llama.cpp 路由服务器 URL")}
          <input type="url" style={inputStyle} value={serverUrl} placeholder={DEFAULT_LLAMA_ROUTER_URL}
            onChange={(event) => setServerUrl(event.target.value)} spellCheck={false} />
        </label>
      )}
      {!llama && !hasKey && (
        <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
          {provider.modelCount === 1
            ? t("输入 {provider} 的 API Key，即可启用 1 个模型。", { provider: provider.displayName })
            : t("输入 {provider} 的 API Key，即可启用 {count} 个模型。", { provider: provider.displayName, count: provider.modelCount })}
        </p>
      )}

      <div style={{ display: "flex", gap: 6 }}>
        <SecretTextInput
          value={apiKey}
          onChange={setApiKey}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter") handleSave();
          }}
          enterKeyHint="done"
          placeholder={llama ? t("API 密钥（可选）") : hasKey ? t("输入新的 API Key 以替换…") : "sk-…"}
          style={{ flex: 1 }}
          autoComplete="off"
          spellCheck={false}
          mono
        />
        <button
          onClick={handleSave}
          disabled={saving || !canSave || savedOk}
          style={{
            padding: "6px 12px",
            background: savedOk ? "#16a34a" : canSave ? "var(--accent)" : "var(--bg-panel)",
            border: "none", borderRadius: 5,
            color: savedOk ? "#fff" : canSave ? "var(--accent-contrast)" : "var(--text-dim)",
            cursor: (saving || !canSave || savedOk) ? "not-allowed" : "pointer",
            fontSize: 12, fontWeight: 600, flexShrink: 0,
            display: "flex", alignItems: "center", gap: 5,
          }}
        >
          {savedOk && (
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          )}
           {savedOk ? t("已保存") : saving ? t("保存中…") : t("保存")}
        </button>
      </div>

      {error && <p style={{ margin: 0, fontSize: 12, color: "var(--danger)" }}>{error}</p>}

      {provider.configured && (
        <EnabledModelsSection
          providerId={provider.id}
          controller={enabledModels}
          contextSettings={contextSettings}
          emptyCatalogHint={llama ? t("在 llama.cpp 路由服务器中加载一个聊天模型，然后刷新模型目录。") : undefined}
        />
      )}
    </div>
  );
}

// ── Add provider picker ───────────────────────────────────────────────────────

const PROVIDER_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

interface AddProviderInlineProps {
  oauthProviders: OAuthProvider[];
  apiKeyProviders: ApiKeyProvider[];
  authListError?: string | null;
  onRetryAuthList?: () => void;
  customIds: string[];
  disabled: boolean;
  onSelectOAuth: (id: string) => void;
  onSelectApiKey: (id: string) => void;
  onCreateCustom: (id: string, entry: ProviderEntry) => Promise<void>;
  onCancel: () => void;
}

/** 内联「添加供应商」页：参考子代理 / 技能的新建页，右侧直接展开表单，不弹窗。 */
function AddProviderInline({
  oauthProviders, apiKeyProviders, authListError, onRetryAuthList, customIds, disabled,
  onSelectOAuth, onSelectApiKey, onCreateCustom, onCancel,
}: AddProviderInlineProps) {
  const t = useT();
  const [tab, setTab] = useState<"custom" | "builtin">("custom");
  const [providerId, setProviderId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [api, setApi] = useState<string>("openai-completions");
  const [savingCustom, setSavingCustom] = useState(false);
  const [customError, setCustomError] = useState<string | null>(null);

  const [search, setSearch] = useState("");
  const q = search.trim().toLowerCase();
  const matches = (id: string, name: string) => !q || id.toLowerCase().includes(q) || name.toLowerCase().includes(q);
  const availableOAuth = oauthProviders.filter((p) => !p.loggedIn && matches(p.id, p.name));
  const availableApiKey = apiKeyProviders.filter((p) => !p.configured && !p.unresolved && matches(p.id, p.displayName));

  async function submitCustom() {
    const id = providerId.trim();
    if (!PROVIDER_ID_PATTERN.test(id)) {
      setCustomError(t("ID 只能包含字母、数字、点、下划线和连字符。"));
      return;
    }
    if (customIds.includes(id)) {
      setCustomError(t("已存在 ID 为“{name}”的 Provider，请换一个 ID。", { name: id }));
      return;
    }
    if (!baseUrl.trim()) {
      setCustomError(t("请填写 Base URL。"));
      return;
    }
    setSavingCustom(true);
    setCustomError(null);
    const entry: ProviderEntry = {
      api: api || "openai-completions",
      baseUrl: baseUrl.trim(),
      ...(displayName.trim() ? { name: displayName.trim() } : {}),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      models: [],
    };
    try {
      await onCreateCustom(id, entry);
    } catch (e) {
      setCustomError(errorMessage(e));
    } finally {
      setSavingCustom(false);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <ConfigDetailHeader>
        <ConfigDetailHeaderInfo>
          <SectionTitle>{t("添加供应商")}</SectionTitle>
        </ConfigDetailHeaderInfo>
        <ConfigDetailActions>
          <ConfigButton size="small" onClick={onCancel} disabled={savingCustom}>{t("取消")}</ConfigButton>
        </ConfigDetailActions>
      </ConfigDetailHeader>

      <div className="set-seg add-provider-seg" role="group" aria-label={t("添加供应商")}>
        <button type="button" className={tab === "custom" ? "on" : ""} onClick={() => setTab("custom")}>
          {t("自定义供应商")}
        </button>
        <button type="button" className={tab === "builtin" ? "on" : ""} onClick={() => setTab("builtin")}>
          {t("内置供应商")}
        </button>
      </div>

      {tab === "custom" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
            {t("添加兼容 OpenAI / Anthropic 协议的自定义端点，保存后可在详情中拉取模型。")}
          </p>
          <ConfigField label={t("Provider ID")}>
            <TextInput value={providerId} onChange={setProviderId} placeholder="my-provider" mono />
          </ConfigField>
          <ConfigField label={t("显示名称")}>
            <TextInput value={displayName} onChange={setDisplayName} placeholder={t("可选")} />
          </ConfigField>
          <ConfigField label="Base URL">
            <TextInput value={baseUrl} onChange={setBaseUrl} placeholder="https://api.example.com/v1" mono />
          </ConfigField>
          <ConfigField label="API Key">
            <SecretTextInput value={apiKey} onChange={setApiKey}
              placeholder={t("环境变量名、!shell 命令或密钥")} mono />
          </ConfigField>
          <ConfigField label="API">
            <Select value={api} onChange={setApi} options={API_OPTIONS} required />
          </ConfigField>
          {customError && <p style={{ margin: 0, fontSize: 12, color: "var(--danger)" }}>{customError}</p>}
          <div>
            <ConfigButton
              variant="primary"
              disabled={disabled || savingCustom || !providerId.trim() || !baseUrl.trim()}
              onClick={() => void submitCustom()}
            >
              {savingCustom ? t("保存中…") : t("保存并继续配置模型")}
            </ConfigButton>
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
            {t("选择内置供应商：订阅服务通过浏览器 OAuth 登录，API Key 服务填写密钥启用。")}
          </p>
          <TextInput value={search} onChange={setSearch} placeholder={t("搜索 Provider…")} />
          {authListError && (
            <div className="set-banner warn" style={{ fontSize: 12, display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ flex: 1 }}>{authListError}</span>
              {onRetryAuthList && <ConfigButton size="small" onClick={onRetryAuthList}>{t("重试")}</ConfigButton>}
            </div>
          )}
          {availableOAuth.length === 0 && availableApiKey.length === 0 && !authListError && (
            <div style={{ padding: "16px 0", fontSize: 12, color: "var(--text-dim)", textAlign: "center" }}>{t("没有匹配的 Provider")}</div>
          )}

          {availableOAuth.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div className="add-provider-group-label">{t("订阅服务（OAuth 登录）")}</div>
              <div className="add-provider-card-list">
                {availableOAuth.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="add-provider-card"
                    onClick={() => onSelectOAuth(p.id)}
                  >
                    <span className="add-provider-card-ico"><ProviderIcon id={p.id} size={18} /></span>
                    <span className="add-provider-card-text">
                      <span className="add-provider-card-name">{p.name}</span>
                      <span className="add-provider-card-sub"><span className="mc-badge-oauth">OAuth</span></span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {availableApiKey.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div className="add-provider-group-label">API Key</div>
              <div className="add-provider-card-list">
                {availableApiKey.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="add-provider-card"
                    onClick={() => onSelectApiKey(p.id)}
                  >
                    <span className="add-provider-card-ico"><ProviderIcon id={p.id} size={18} /></span>
                    <span className="add-provider-card-text">
                      <span className="add-provider-card-name">{p.displayName}</span>
                      <span className="add-provider-card-sub">
                        <span className="mc-badge-apikey">API Key</span>
                        <span className="mc-card-count">{p.modelCount === 1 ? t("1 个模型") : t("{count} 个模型", { count: p.modelCount })}</span>
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

export function ModelsConfig({ onClose, embedded = false, cwd = null, initialTarget = null, onDirtyChange, onSavedConfig }: {
  onClose: () => void; embedded?: boolean; cwd?: string | null;
  /** The pane to open on instead of the remembered one, or the inline Add provider page. */
  initialTarget?: ModelsSettingsTarget | null;
  /** Reports whether closing Settings would discard a models.json draft. */
  onDirtyChange?: (dirty: boolean) => void;
  /** models.json 成功写入后回调（用于刷新默认模型候选等派生数据）。 */
  onSavedConfig?: () => void;
}) {
  const t = useT();
  const { openDetail, closeDetail } = useConfigDetailNavigation();
  // `enabledModels` lives in pi's settings, not models.json, so these switches
  // apply immediately instead of waiting for this panel's Save button.
  const enabledModels = useEnabledModels(cwd);
  const [config, setConfig] = useState<ModelsJson>({ providers: {} });
  /** models.json as last loaded or saved; the draft is dirty once it differs. */
  const [savedConfig, setSavedConfig] = useState<ModelsJson | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Set when models.json could not be read. Saving stays disabled: the draft
  // would not contain the file's providers, and a save replaces the whole file.
  const [loadError, setLoadError] = useState<string | null>(null);
  /** true 表示接口根本没返回 JSON（多半是 piweb 服务进程未重启，而非 models.json 坏了） */
  const [loadErrorIsTransport, setLoadErrorIsTransport] = useState(false);
  const [savedOk, setSavedOk] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(() => initialTarget?.type === "add-provider"
    ? { type: "add" }
    : initialTarget
      ? { type: initialTarget.type, providerId: initialTarget.providerId }
      : readRememberedSelection());
  const [oauthProviders, setOauthProviders] = useState<OAuthProvider[]>([]);
  const [apiKeyProviders, setApiKeyProviders] = useState<ApiKeyProvider[]>([]);
  /** Runtime display names of every provider, including ones with no chat models. */
  const [providerNames, setProviderNames] = useState<Record<string, string>>({});
  /** Each provider's models.json `name` as saved, which pi also reports as its runtime name. */
  const [savedNames, setSavedNames] = useState<Map<string, string>>(() => new Map());
  /** Set once the provider lists have answered; until then an overrides-only entry may be a managed provider's. */
  const [authListed, setAuthListed] = useState(false);
  // A provider's pane asked for is the detail, on a phone too, as a row's click opens it.
  const openTargetDetailRef = useRef(initialTarget !== null && initialTarget.type !== "add-provider");
  useEffect(() => {
    if (!openTargetDetailRef.current) return;
    openTargetDetailRef.current = false;
    openDetail();
  }, [openDetail]);
  /** Provider ids as models.json has them on disk, and where renames moved them. */
  const savedProvidersRef = useRef<Set<string>>(new Set());
  const renamesRef = useRef<Map<string, string>>(new Map());
  /**
   * Per provider, the model id saved at each slot, or null for a model added
   * since. Mirroring the draft's array moves is what lets a save tell a rename
   * from an unrelated edit without guessing.
   */
  const savedModelIdsRef = useRef<Map<string, (string | null)[]>>(new Map());
  /** Sidebar row keys by model object: a moved row stays mounted, and keeps focus. */
  const modelKeysRef = useRef(new WeakMap<ModelEntry, string>());
  const modelKeySequenceRef = useRef(0);
  /** The model row being dragged, and the row its drop line is on. */
  const draggedModelRef = useRef<{ providerName: string; index: number } | null>(null);
  const [modelDrop, setModelDrop] = useState<{ providerName: string; index: number; after: boolean } | null>(null);
  /**
   * Models picked for bulk deletion, scoped to one provider's footer. Entering
   * closes a model detail; switching to another row leaves the mode.
   */
  const [modelSelection, setModelSelection] = useState<{ providerName: string; indices: Set<number> } | null>(null);
  const selectionAnchorRef = useRef<number | null>(null);
  /** Receives the focus a removed Select button cannot keep, so Escape still reaches the panel. */
  const selectAllModelsRef = useRef<HTMLButtonElement | null>(null);
  const selectingProviderRef = useRef<string | null>(null);
  /**
   * The provider name field while it differs from the provider's id. Save
   * applies it like every other visible edit; Rename applies it right away.
   */
  const [providerNameDraft, setProviderNameDraft] = useState<{ provider: string; name: string } | null>(null);

  /** Resolves true once the lists and runtime names have been replaced. */
  const [authListError, setAuthListError] = useState<string | null>(null);
  const refreshAuthProviders = useCallback(() => fetch("/api/auth/providers")
    .then((r) => readJsonOrThrow<{ oauthProviders?: OAuthProvider[]; apiKeyProviders?: ApiKeyProvider[]; providerNames?: Record<string, string> }>(r))
    .then((d) => {
      if (Array.isArray(d.oauthProviders)) setOauthProviders(d.oauthProviders);
      if (Array.isArray(d.apiKeyProviders)) setApiKeyProviders(d.apiKeyProviders);
      setProviderNames(d.providerNames ?? {});
      setAuthListError(null);
      return true;
    })
    .catch((e: unknown) => {
      const msg = errorMessage(e);
      setAuthListError(msg.includes("non-JSON response")
        ? t("无法加载内置供应商列表：服务端接口未返回 JSON，请重启 piweb 服务后重试。")
        : t("无法加载内置供应商列表：{error}", { error: msg }));
      return false;
    })
    .finally(() => setAuthListed(true)), [t]);

  // A key or a sign-in decides which providers have models, so the switches are read again too.
  const { refresh: refreshEnabledModels } = enabledModels;
  const refreshAfterAuthChange = useCallback(() => {
    void refreshAuthProviders();
    refreshEnabledModels();
  }, [refreshAuthProviders, refreshEnabledModels]);

  useEffect(() => {
    fetch("/api/models-config")
      .then((r) => readJsonOrThrow<ModelsJson>(r))
      .then((d) => {
        setLoadError(null);
        setLoadErrorIsTransport(false);
        const normalized = d.providers ? d : { ...d, providers: {} };
        setConfig(normalized);
        setSavedConfig(normalized);
        savedProvidersRef.current = new Set(Object.keys(normalized.providers ?? {}));
        savedModelIdsRef.current = savedModelIds(normalized);
        setSavedNames(savedProviderNames(normalized));
        const keys = Object.keys(normalized.providers ?? {});
        setSelection((current) => current && customSelectionExists(normalized, current)
          ? current
          : keys[0]
            ? { type: "provider", name: keys[0] }
            : null);
      })
      .catch((e: unknown) => {
        const msg = errorMessage(e);
        if (msg.includes("non-JSON response")) {
          setLoadErrorIsTransport(true);
          setLoadError(t("接口未返回 JSON（当前 piweb 服务进程尚未加载模型管理的新接口）。请重启 piweb 服务后刷新页面，无需修改 models.json 文件。（{detail}）", { detail: msg }));
        } else {
          setLoadErrorIsTransport(false);
          setLoadError(msg);
        }
      })
      .finally(() => setLoading(false));
    refreshAuthProviders();
  }, [refreshAuthProviders]);

  useEffect(() => {
    if (!selection) return;
    // 只记忆已正式添加的供应商（已登录 OAuth / 已配置 API Key / models.json 中的项），
    // 不记忆「添加供应商」页或尚未登录成功的预览，避免下次打开像已添加一样出现在列表里。
    const confirmed = selection.type === "provider" || selection.type === "model"
      || (selection.type === "oauth" && oauthProviders.some((item) => item.id === selection.providerId && item.loggedIn))
      || (selection.type === "apikey" && apiKeyProviders.some((item) => item.id === selection.providerId && (item.configured || item.unresolved)));
    if (confirmed) setLastSettingsSelection("models", JSON.stringify(selection));
  }, [apiKeyProviders, oauthProviders, selection]);

  // A provider name typed but not applied is part of the draft, as Save writes it.
  const pendingProviderName = providerNameDraft?.name.trim() ?? "";
  const dirty = useMemo(() => {
    if (loading || loadError || !savedConfig) return false;
    if (providerNameDraft && config.providers?.[providerNameDraft.provider]
      && pendingProviderName && pendingProviderName !== providerNameDraft.provider) return true;
    return !sameModelsConfigDraft(config, savedConfig);
  }, [config, loadError, loading, pendingProviderName, providerNameDraft, savedConfig]);

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  // A provider switch, or any other row opening its detail, leaves selection mode.
  useEffect(() => {
    if (!modelSelection) return;
    if (selection?.type === "provider" && selection.name === modelSelection.providerName) return;
    setModelSelection(null);
    selectionAnchorRef.current = null;
    draggedModelRef.current = null;
    setModelDrop(null);
  }, [modelSelection, selection]);

  // Entering replaces the Select button that had focus with the selection footer.
  useEffect(() => {
    const providerName = modelSelection?.providerName ?? null;
    if (providerName && providerName !== selectingProviderRef.current) {
      // A row click keeps focus on that row; only a removed Select button needs a new target.
      const active = document.activeElement;
      if (!active || active === document.body || !active.isConnected) {
        selectAllModelsRef.current?.focus({ preventScroll: true });
      }
    }
    selectingProviderRef.current = providerName;
  }, [modelSelection]);

  // An overrides-only entry belongs to its managed provider, not a duplicate custom provider.
  useEffect(() => {
    if (selection?.type !== "provider") return;
    const entry = config.providers?.[selection.name];
    // Clearing a saved display name leaves only overrides: keep the panel until the name is saved away.
    if (!entry || !isOverridesOnly(entry) || savedNames.has(selection.name)) return;
    if (oauthProviders.some((provider) => provider.id === selection.name)) {
      setSelection({ type: "oauth", providerId: selection.name });
    } else if (apiKeyProviders.some((provider) => provider.id === selection.name)) {
      setSelection({ type: "apikey", providerId: selection.name });
    }
  }, [apiKeyProviders, config.providers, oauthProviders, savedNames, selection]);

  const contextSettings = (providerId: string): ModelContextSettings => ({
    overrides: config.providers?.[providerId]?.modelOverrides,
    disabled: loading || saving || loadError !== null,
    onChange: (modelId, value) => {
      try {
        setConfig(withContextWindowOverride(config, providerId, modelId, value));
        setSavedOk(false);
        setSaveError(null);
      } catch (error) {
        setSaveError(errorMessage(error));
      }
    },
  });

  const updateProvider = useCallback((name: string, p: ProviderEntry) => {
    setConfig((prev) => ({ ...prev, providers: { ...(prev.providers ?? {}), [name]: p } }));
  }, []);

  /** Moves a provider in `draft`; returns the moved config, or null when the id is taken. */
  const applyProviderRename = useCallback((draft: ModelsJson, oldName: string, newName: string): ModelsJson | null => {
    // Remember where each saved provider ended up, so the enabledModels entries
    // can follow it on save instead of pointing at an id that no longer exists.
    const next = renameProviderEntry(draft, {
      savedProviders: savedProvidersRef.current,
      renames: renamesRef.current,
      slots: savedModelIdsRef.current,
    }, oldName, newName);
    if (!next) return null;
    setConfig(next);
    setProviderNameDraft(null);
    setSelection((prev) => {
      if (!prev) return prev;
      if (prev.type === "provider" && prev.name === oldName) return { type: "provider", name: newName };
      if (prev.type === "model" && prev.providerName === oldName) return { ...prev, providerName: newName };
      return prev;
    });
    return next;
  }, []);

  const renameProvider = useCallback((oldName: string, newName: string) => {
    if (applyProviderRename(config, oldName, newName)) setSaveError(null);
    else setSaveError(t("已存在 ID 为“{name}”的 Provider，请换一个 ID。", { name: newName }));
  }, [applyProviderRename, config, t]);

  const deleteProvider = useCallback((name: string) => {
    const next = deleteProviderEntry(config, {
      savedProviders: savedProvidersRef.current,
      renames: renamesRef.current,
      slots: savedModelIdsRef.current,
    }, name);
    const remaining = Object.keys(next.providers ?? {});
    setProviderNameDraft((prev) => prev?.provider === name ? null : prev);
    setConfig(next);
    setSelection(remaining.length > 0 ? { type: "provider", name: remaining[0] } : null);
    // A phone goes back to the list the provider left, not to another provider's detail.
    closeDetail();
  }, [config, closeDetail]);

  const addModel = useCallback((providerName: string) => {
    trackAddedModels(savedModelIdsRef.current, providerName, 1);
    setConfig((prev) => {
      const provider = prev.providers?.[providerName] ?? {};
      const models = [...(provider.models ?? []), { id: "" }];
      return { ...prev, providers: { ...(prev.providers ?? {}), [providerName]: { ...provider, models } } };
    });
    setConfig((prev) => {
      const idx = (prev.providers?.[providerName]?.models?.length ?? 1) - 1;
      setSelection({ type: "model", providerName, index: idx });
      return prev;
    });
  }, []);

  const addDiscoveredModels = useCallback((providerName: string, discovered: DiscoveredModel[]) => {
    setConfig((prev) => {
      const known = new Set((prev.providers?.[providerName]?.models ?? []).map((model) => model.id));
      trackAddedModels(
        savedModelIdsRef.current,
        providerName,
        discovered.filter((model) => !known.has(model.id)).length,
      );
      const provider = prev.providers?.[providerName] ?? {};
      const models = [...(provider.models ?? [])];
      const existingIds = new Set(models.map((model) => model.id));
      for (const discoveredModel of discovered) {
        if (existingIds.has(discoveredModel.id)) continue;
        existingIds.add(discoveredModel.id);
        // Keeps the capabilities the upstream published (#856).
        models.push({ ...discoveredModel });
      }
      return { ...prev, providers: { ...(prev.providers ?? {}), [providerName]: { ...provider, models } } };
    });
  }, []);

  const updateModel = useCallback((providerName: string, index: number, m: ModelEntry) => {
    setConfig((prev) => {
      const provider = prev.providers?.[providerName] ?? {};
      const models = [...(provider.models ?? [])];
      // The edited model keeps its row key, so its sidebar row is not remounted on every keystroke.
      const key = modelKeysRef.current.get(models[index]);
      if (key) modelKeysRef.current.set(m, key);
      models[index] = m;
      return { ...prev, providers: { ...(prev.providers ?? {}), [providerName]: { ...provider, models } } };
    });
  }, []);

  const applyModelOrder = useCallback((change: ModelOrderChange<ModelsJson> | null) => {
    if (!change) return;
    setConfig(change.config);
    setSavedOk(false);
    setSaveError(null);
    setSelection((current) => current?.type === "model" && current.providerName === change.providerName
      ? { ...current, index: change.order.indexOf(current.index) }
      : current);
  }, []);

  const moveModel = useCallback((providerName: string, from: number, to: number) => {
    if (saving || loadError) return;
    applyModelOrder(moveModelEntry(config, savedModelIdsRef.current, providerName, from, to));
  }, [applyModelOrder, config, loadError, saving]);

  /**
   * Native drag and drop of a model row within its provider, as the right
   * panel's tabs do: desktop only (iOS never starts it from a touch), with the
   * browser's own edge scrolling.
   */
  const modelDragProps = (providerName: string, index: number, modelId: string): ButtonHTMLAttributes<HTMLButtonElement> => {
    // Rows toggle instead of moving while the provider's models are being picked.
    if (modelSelection) return {};
    const target = (event: DragEvent<HTMLButtonElement>) => {
      const dragged = draggedModelRef.current;
      if (dragged?.providerName !== providerName) return null;
      const rect = event.currentTarget.getBoundingClientRect();
      const after = event.clientY >= rect.top + rect.height / 2;
      return { from: dragged.index, to: modelDropIndex(dragged.index, index, after), after };
    };
    const endDrag = () => {
      draggedModelRef.current = null;
      setModelDrop(null);
    };
    return {
      draggable: !saving && !loadError,
      onDragStart: (event) => {
        draggedModelRef.current = { providerName, index };
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", modelId);
      },
      onDragOver: (event) => {
        const drop = target(event);
        if (!drop) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        // No line where the drop would leave the order as it is.
        const next = drop.to === drop.from ? null : { providerName, index, after: drop.after };
        setModelDrop((prev) => prev?.providerName === next?.providerName && prev?.index === next?.index && prev?.after === next?.after ? prev : next);
      },
      onDragLeave: (event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setModelDrop((prev) => prev?.providerName === providerName && prev.index === index ? null : prev);
      },
      onDrop: (event) => {
        const drop = target(event);
        if (!drop) return;
        event.preventDefault();
        moveModel(providerName, drop.from, drop.to);
        endDrag();
      },
      onDragEnd: endDrag,
    };
  };

  const sortModels = useCallback((providerName: string) => {
    if (saving || loadError) return;
    applyModelOrder(sortModelEntries(config, savedModelIdsRef.current, providerName));
  }, [applyModelOrder, config, loadError, saving]);

  const removeModel = useCallback((providerName: string, index: number) => {
    savedModelIdsRef.current.get(providerName)?.splice(index, 1);
    setConfig((prev) => {
      const provider = prev.providers?.[providerName] ?? {};
      const models = [...(provider.models ?? [])];
      models.splice(index, 1);
      return { ...prev, providers: { ...(prev.providers ?? {}), [providerName]: { ...provider, models: models.length ? models : undefined } } };
    });
    setSelection({ type: "provider", name: providerName });
    closeDetail();
  }, [closeDetail]);

  const startModelSelection = useCallback((providerName: string, indices: Iterable<number> = [], anchor: number | null = null) => {
    // Entering closes the model detail and leaves no drag state behind.
    setSelection({ type: "provider", name: providerName });
    setModelSelection({ providerName, indices: new Set(indices) });
    selectionAnchorRef.current = anchor;
    draggedModelRef.current = null;
    setModelDrop(null);
  }, []);

  const exitModelSelection = useCallback(() => {
    setModelSelection(null);
    selectionAnchorRef.current = null;
    draggedModelRef.current = null;
    setModelDrop(null);
  }, []);

  const toggleSelectedModel = (providerName: string, index: number, shiftKey: boolean) => {
    if (!modelSelection || modelSelection.providerName !== providerName) return;
    const anchor = selectionAnchorRef.current;
    if (shiftKey && anchor !== null) {
      setModelSelection({ providerName, indices: extendModelSelection(modelSelection.indices, anchor, index) });
      return;
    }
    selectionAnchorRef.current = index;
    setModelSelection({ providerName, indices: toggleModelSelection(modelSelection.indices, index) });
  };

  const selectAllModels = (providerName: string) => {
    const count = config.providers?.[providerName]?.models?.length ?? 0;
    setModelSelection({ providerName, indices: new Set(Array.from({ length: count }, (_, index) => index)) });
    selectionAnchorRef.current = null;
  };

  const clearModelSelection = () => {
    setModelSelection((current) => current ? { ...current, indices: new Set() } : current);
    selectionAnchorRef.current = null;
  };

  const deleteSelectedModels = useCallback((providerName: string) => {
    if (saving || loadError || !modelSelection || modelSelection.providerName !== providerName) return;
    const next = removeModelEntries(config, savedModelIdsRef.current, providerName, [...modelSelection.indices]);
    if (!next) return;
    setConfig(next);
    setModelSelection({ providerName, indices: new Set() });
    selectionAnchorRef.current = null;
    setSavedOk(false);
    setSaveError(null);
    // The Delete button may have just disabled itself; keep focus inside the panel for Escape.
    selectAllModelsRef.current?.focus({ preventScroll: true });
  }, [config, loadError, modelSelection, saving]);

  const handleSave = useCallback(async (draftOverride?: ModelsJson, afterSaved?: () => void): Promise<boolean> => {
    if (loadError) return false;
    setSaving(true);
    setSaveError(null);
    setSavedOk(false);
    // A provider name typed but not applied with Rename is still a visible
    // edit: move the provider before writing, like every other field.
    let draft = draftOverride ?? config;
    const pendingName = providerNameDraft?.name.trim();
    if (providerNameDraft && pendingName && config.providers?.[providerNameDraft.provider]) {
      const renamed = applyProviderRename(config, providerNameDraft.provider, pendingName);
      if (!renamed) {
        setSaveError(t("已存在 ID 为“{name}”的 Provider，请换一个 ID。", { name: pendingName }));
        setSaving(false);
        return false;
      }
      draft = renamed;
    }
    try {
      draft = normalizeContextWindowOverrides(draft);
      checkProviderEntries(draft);
      checkImageMaxBytes(draft);
      checkSamplingParams(draft);
      const res = await fetch("/api/models-config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
      await readJsonOrThrow(res);
      setSavedOk(true);
      setSavedConfig(draft);
      setTimeout(() => setSavedOk(false), 2000);
      // models.json just changed under the switches: providers may have been
      // renamed, models added, deleted or renamed. Re-verify the stored
      // patterns against the new catalog and re-read.
      const renames = [...renamesRef.current].map(([from, to]) => ({ from, to }));
      const modelRenames = collectModelRenames(draft, savedModelIdsRef.current, renamesRef.current);
      savedProvidersRef.current = new Set(Object.keys(draft.providers ?? {}));
      savedModelIdsRef.current = savedModelIds(draft);
      renamesRef.current.clear();
      enabledModels.resync(renames, modelRenames);
      // Runtime names follow the saved ids and `name`s. Until they arrive, the old runtime
      // name still equals the old saved `name`, so both move together.
      const nextSavedNames = savedProviderNames(draft);
      void refreshAuthProviders().then((refreshed) => { if (refreshed) setSavedNames(nextSavedNames); });
      onSavedConfig?.();
      afterSaved?.();
      return true;
    } catch (e) {
      if (e instanceof ProviderEntryError) {
        setSaveError(t(PROVIDER_ENTRY_MESSAGES[e.problem], { provider: e.provider }));
        // pi would not load the entry: show it, to be filled in or deleted.
        setSelection({ type: "provider", name: e.provider });
      } else if (e instanceof ContextWindowError) setSaveError(t("{model} 的上下文窗口：请输入正整数 tokens 数量。", { model: e.model }));
      else if (e instanceof SamplingParamsError) {
        setSaveError(t(e.field === "samplingParams" ? "{model} 的采样参数：请输入 JSON 对象。" : "{model} 的按思考等级采样：请输入 JSON 对象，每个等级对应一个对象。", { model: e.model }));
      } else setSaveError(e instanceof ImageMaxBytesError ? t("{model} 的图片大小上限：请输入正整数字节数。", { model: e.model }) : errorMessage(e));
      return false;
    } finally {
      setSaving(false);
    }
  }, [applyProviderRename, config, enabledModels, loadError, onSavedConfig, providerNameDraft, refreshAuthProviders, t]);

  const providers = Object.entries(config.providers ?? {}).filter(([id, entry]) => {
    if (!isOverridesOnly(entry) || savedNames.has(id)) return true;
    const managed = oauthProviders.some((provider) => provider.id === id) || apiKeyProviders.some((provider) => provider.id === id);
    return authListed && !managed;
  });
  const customProviderLabel = (providerId: string, entry: ProviderEntry) => providerSidebarLabel(
    providerId,
    entry,
    providerRuntimeName(
      providerNames[providerId] ?? enabledModels.view?.providers.find((provider) => provider.id === providerId)?.name,
      savedNames.get(providerId),
    ),
  );
  // `12/40` next to a provider makes a narrowed selector visible at a glance.
  const scopeBadge = (providerId: string) => {
    const label = providerBadgeLabel(enabledModels.view, providerId);
    return label ? <span className="models-sidebar-badge">{label}</span> : null;
  };
  const activeOAuth = oauthProviders.filter((p) => p.loggedIn);
  // An unresolved stored key still owns its provider, so it is listed with the configured ones.
  const activeApiKey = apiKeyProviders.filter((p) => p.configured || p.unresolved);
  const pendingOAuth = selection?.type === "oauth" && !activeOAuth.some((p) => p.id === selection.providerId)
    ? oauthProviders.find((p) => p.id === selection.providerId)
    : undefined;
  const pendingApiKey = selection?.type === "apikey" && !activeApiKey.some((p) => p.id === selection.providerId)
    ? apiKeyProviders.find((p) => p.id === selection.providerId)
    : undefined;

  // Resolve current detail
  const detailContent = (() => {
    if (!selection) return null;
    if (selection.type === "add") {
      return (
        <AddProviderInline
          oauthProviders={oauthProviders}
          apiKeyProviders={apiKeyProviders}
          authListError={authListError}
          onRetryAuthList={() => void refreshAuthProviders()}
          customIds={Object.keys(config.providers ?? {})}
          disabled={saving || loadError !== null}
          onSelectOAuth={(id) => { setSelection({ type: "oauth", providerId: id }); openDetail(); }}
          onSelectApiKey={(id) => { setSelection({ type: "apikey", providerId: id }); openDetail(); }}
          onCreateCustom={async (id, entry) => {
            const draft: ModelsJson = { ...config, providers: { ...(config.providers ?? {}), [id]: entry } };
            setConfig(draft);
            const ok = await handleSave(draft, () => setSelection({ type: "provider", name: id }));
            if (!ok) throw new Error(t("保存失败，请查看底部错误信息。"));
          }}
          onCancel={() => setSelection(providers[0] ? { type: "provider", name: providers[0][0] } : null)}
        />
      );
    }
    if (selection.type === "oauth") {
      const p = oauthProviders.find((p) => p.id === selection.providerId);
      if (!p) return null;
      return <OAuthDetail key={p.id} provider={p} onRefresh={refreshAfterAuthChange} enabledModels={enabledModels} contextSettings={contextSettings(p.id)} onSwitchToApiKey={() => setSelection({ type: "apikey", providerId: p.id })} onCancel={() => setSelection(providers[0] ? { type: "provider", name: providers[0][0] } : null)} />;
    }
    if (selection.type === "apikey") {
      const p = apiKeyProviders.find((p) => p.id === selection.providerId);
      if (!p) return null;
      return <ApiKeyDetail key={p.id} provider={p} onRefresh={refreshAfterAuthChange} enabledModels={enabledModels} contextSettings={contextSettings(p.id)} onSwitchToOAuth={() => setSelection({ type: "oauth", providerId: p.id })} onCancel={() => setSelection(providers[0] ? { type: "provider", name: providers[0][0] } : null)} />;
    }
    if (selection.type === "provider") {
      const provider = config.providers?.[selection.name];
      // Only an entry the list shows as custom: an overrides-only one waits for the provider lists.
      if (!provider || !providers.some(([id]) => id === selection.name)) return null;
      return (
        <ProviderDetail
          key={selection.name}
          name={selection.name}
          editingName={providerNameDraft?.provider === selection.name ? providerNameDraft.name : selection.name}
          fallbackLabel={customProviderLabel(selection.name, {})}
          provider={provider}
          onChange={(p) => updateProvider(selection.name, p)}
          onEditingNameChange={(n) => setProviderNameDraft(n === selection.name ? null : { provider: selection.name, name: n })}
          onRename={(n) => renameProvider(selection.name, n)}
          onDelete={() => deleteProvider(selection.name)}
          onAddModels={(models) => addDiscoveredModels(selection.name, models)}
          enabledModels={enabledModels}
        />
      );
    }
    const provider = config.providers?.[selection.providerName];
    const model = provider?.models?.[selection.index];
    if (!model) return null;
    return (
      <ModelDetail
        key={`${selection.providerName}-${selection.index}`}
        providerName={selection.providerName}
        provider={provider}
        model={model}
        onChange={(m) => updateModel(selection.providerName, selection.index, m)}
        onDelete={() => removeModel(selection.providerName, selection.index)}
      />
    );
  })();

  return (
    <div className="models-config-scope" style={{ display: "contents" }}>
    <ConfigPanelShell embedded={embedded} title={t("模型")} subtitle="~/.pi/agent/models.json" closeLabel={t("关闭")} onClose={onClose}>
      <div
        style={{ display: "contents" }}
        onKeyDown={(event) => {
          // Escape leaves selection mode before Settings' own Escape closes the panel.
          if (!modelSelection || event.key !== "Escape" || event.defaultPrevented) return;
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          exitModelSelection();
        }}
      >

        <EnabledModelsBanner controller={enabledModels} />

        {/* Body */}
        <ConfigSplitView>

          {/* Left: tree */}
          <ConfigSidebar>
            <ConfigSidebarList>
              {/* Active OAuth subscriptions */}
              {activeOAuth.map((p) => {
                const isSelected = selection?.type === "oauth" && selection.providerId === p.id;
                return (
                  <ConfigSidebarItem
                    key={p.id}
                    active={isSelected}
                    onClick={() => setSelection({ type: "oauth", providerId: p.id })}
                  >
                    <ProviderIcon id={p.id} size={16} />
                    <ConfigSidebarText className="is-grow">{p.name}</ConfigSidebarText>
                    {scopeBadge(p.id)}
                  </ConfigSidebarItem>
                );
              })}

              {/* Active API key providers */}
              {activeApiKey.map((p) => {
                const isSelected = selection?.type === "apikey" && selection.providerId === p.id;
                return (
                  <ConfigSidebarItem
                    key={p.id}
                    active={isSelected}
                    onClick={() => setSelection({ type: "apikey", providerId: p.id })}
                  >
                    <ProviderIcon id={p.id} size={16} />
                    <ConfigSidebarText className="is-grow">{p.displayName}</ConfigSidebarText>
                    {p.unresolved && (
                      <span role="img" aria-label={t("已保存的 API Key 无法解析")} title={t("已保存的 API Key 无法解析")}
                        style={{ width: 7, height: 7, borderRadius: "50%", background: "#f87171", flexShrink: 0 }} />
                    )}
                    {scopeBadge(p.id)}
                  </ConfigSidebarItem>
                );
              })}

              {/* Divider before custom providers */}
              {(activeOAuth.length > 0 || activeApiKey.length > 0) && providers.length > 0 && (
                <div style={{ margin: "4px 8px", borderTop: "1px solid var(--border)" }} />
              )}

              {/* Custom providers */}
              {loading ? (
                 <div style={{ padding: "10px 8px", fontSize: 12, color: "var(--text-muted)" }}>{t("加载中...")}</div>
              ) : providers.map(([pName, pData]) => {
                const isProviderSelected = selection?.type === "provider" && selection.name === pName;
                const models = pData.models ?? [];
                const selecting = modelSelection?.providerName === pName;
                const selectedCount = selecting ? modelSelection.indices.size : 0;
                return (
                  <div key={pName} style={{ marginBottom: 2 }}>
                    <ConfigSidebarItem
                      onClick={() => setSelection({ type: "provider", name: pName })}
                      active={isProviderSelected}
                    >
                      <ProviderIcon id={pName} size={16} />
                      <ConfigSidebarText className="is-grow">
                        {customProviderLabel(pName, pData)}
                      </ConfigSidebarText>
                      {scopeBadge(pName)}
                    </ConfigSidebarItem>

                    {models.map((m, i) => {
                      const isModelSelected = selection?.type === "model" && selection.providerName === pName && selection.index === i;
                      const isChecked = selecting && modelSelection.indices.has(i);
                      let modelKey = modelKeysRef.current.get(m);
                      if (!modelKey) {
                        modelKey = `model-${++modelKeySequenceRef.current}`;
                        modelKeysRef.current.set(m, modelKey);
                      }
                      const drop = modelDrop?.providerName === pName && modelDrop.index === i ? modelDrop : null;
                      return (
                        <ConfigSidebarItem
                          key={modelKey}
                          active={!selecting && isModelSelected}
                          aria-pressed={selecting ? isChecked : undefined}
                          className={`models-sidebar-indented-item${isChecked ? " is-model-selected" : ""}`}
                          style={drop ? { boxShadow: `inset 0 ${drop.after ? "-2px" : "2px"} 0 var(--accent)` } : undefined}
                          aria-keyshortcuts={selecting ? undefined : "Alt+ArrowUp Alt+ArrowDown"}
                          onClick={(event) => {
                            if (selecting) {
                              event.preventDefault();
                              toggleSelectedModel(pName, i, event.shiftKey);
                              return;
                            }
                            const openModel = selection?.type === "model" && selection.providerName === pName
                              ? selection.index
                              : null;
                            if (openModel !== null && (event.shiftKey || event.ctrlKey || event.metaKey)) {
                              event.preventDefault();
                              startModelSelection(pName, modifierClickSelection(openModel, i, event.shiftKey), i);
                              return;
                            }
                            setSelection({ type: "model", providerName: pName, index: i });
                          }}
                          onKeyDown={(event) => {
                            if (modelSelection || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                            const direction = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : null;
                            if (direction === null) return;
                            event.preventDefault();
                            moveModel(pName, i, i + direction);
                          }}
                          {...modelDragProps(pName, i, m.id)}
                        >
                          <ConfigSidebarText className="is-grow models-sidebar-model-label" style={{ color: m.id ? undefined : "var(--faint)" }}>
                            {modelSidebarLabel(m) || t("新模型")}
                          </ConfigSidebarText>
                          {isChecked && (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ color: "var(--blue)", flexShrink: 0 }}>
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          )}
                          {m.reasoning && (
                            <span className="models-sidebar-reasoning-ico" title={t("推理 / 思考")} role="img" aria-label={t("推理 / 思考")}>
                              <BulbIcon size={12} />
                            </span>
                          )}
                        </ConfigSidebarItem>
                      );
                    })}

                    {selecting ? (
                      <div key="selecting" className="models-sidebar-model-footer models-sidebar-selection-footer">
                        <button type="button" ref={selectAllModelsRef} className="models-sidebar-selection-action is-grow" onClick={() => selectAllModels(pName)}>
                          {t("全选")}
                        </button>
                        <button type="button" className="models-sidebar-selection-action" onClick={clearModelSelection}>
                          {t("清除")}
                        </button>
                        <button
                          type="button"
                          className="models-sidebar-selection-action is-danger"
                          disabled={saving || loadError !== null || selectedCount === 0}
                          onClick={() => deleteSelectedModels(pName)}
                        >
                          {t("删除 ({count})", { count: selectedCount })}
                        </button>
                        <button type="button" className="models-sidebar-selection-action" onClick={exitModelSelection}>
                          {t("完成")}
                        </button>
                      </div>
                    ) : (
                      <div key="footer" className="models-sidebar-model-footer">
                        <ConfigSidebarItem
                          className="models-sidebar-indented-item models-sidebar-add-item"
                          onClick={(e) => { e.stopPropagation(); addModel(pName); openDetail(); }}
                        >
                          <ConfigSidebarText>+ {t("模型")}</ConfigSidebarText>
                        </ConfigSidebarItem>
                        <button
                          type="button"
                          className="models-sidebar-sort-button"
                          aria-label={t("按显示名称排序模型（A–Z）")}
                          title={t("按显示名称排序模型（A–Z）")}
                          disabled={saving || loadError !== null || models.length < 2}
                          onClick={() => sortModels(pName)}
                        >
                          A–Z
                        </button>
                        <button
                          type="button"
                          className="models-sidebar-select-button"
                          disabled={saving || loadError !== null || models.length === 0}
                          onClick={() => startModelSelection(pName)}
                        >
                          {t("选择")}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </ConfigSidebarList>

            <ConfigListAction
              active={selection?.type === "add" || Boolean(pendingOAuth || pendingApiKey)}
              onClick={() => { setSelection({ type: "add" }); openDetail(); }}
            >{t("添加供应商")}</ConfigListAction>
          </ConfigSidebar>

          {/* Right: detail */}
          <ConfigDetail>
            <ConfigDetailStack className="is-fill">
              {loading ? null : detailContent ?? (
                <ConfigEmptyState>{t("选择 Provider 或模型")}</ConfigEmptyState>
              )}
            </ConfigDetailStack>
          </ConfigDetail>
        </ConfigSplitView>

        {/* Footer */}
        <ConfigFooter status={(loadError || saveError) ? (
          <span style={{ color: "var(--danger)" }}>
            {loadError
              ? (loadErrorIsTransport ? loadError : t("无法读取 models.json，为避免覆盖已禁用保存。请修复该文件后重新打开此面板。{error}", { error: loadError }))
              : saveError}
          </span>
        ) : t("已打开的会话：重选该模型后生效。")}>
          {!embedded && <ConfigButton onClick={onClose}>{t("取消")}</ConfigButton>}
          <ConfigButton
            variant="primary"
            onClick={() => void handleSave()}
            disabled={saving || savedOk || !dirty}
            className={savedOk ? "is-success" : undefined}
          >
            {savedOk && (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"
                className="config-button-success-icon" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            )}
             <span>{savedOk ? t("已保存") : saving ? t("保存中…") : t("保存")}</span>
          </ConfigButton>
        </ConfigFooter>
      </div>
    </ConfigPanelShell>
    </div>
  );
}
