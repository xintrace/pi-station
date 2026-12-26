import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  deleteProviderConfig,
  fetchProviderModels,
  fetchProviderRemoteModels,
  saveProviderConfig,
  type ProviderModelDetail,
  type SaveProviderModelInput,
  type ProviderSummary,
  type ProvidersResponse,
} from "../api";
import { PlusIcon, TrashIcon } from "./Icons";
import { SettingSelect, type SettingOption } from "./SettingSelect";
import { useT } from "../i18n";
import { askConfirm } from "./ConfirmHost";

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/** 模型列表中的一行：保留拉取/目录给出的能力字段，避免保存时被剥成只有 id/name */
interface EditableModel {
  uid: number;
  id: string;
  name: string;
  contextWindowText: string;
  maxTokensText: string;
  reasoning?: boolean;
  input?: string[];
  cost?: ProviderModelDetail["cost"];
  thinkingLevelMap?: Record<string, string | null>;
  api?: string;
}

let rowUidSeq = 0;

function toEditableModels(models: ProviderModelDetail[]): EditableModel[] {
  return models.map((m) => ({
    uid: ++rowUidSeq,
    id: m.id,
    name: m.name && m.name !== m.id ? m.name : "",
    contextWindowText: m.contextWindow ? String(m.contextWindow) : "",
    maxTokensText: m.maxTokens ? String(m.maxTokens) : "",
    reasoning: m.reasoning,
    input: Array.isArray(m.input) && m.input.length > 0 ? m.input : undefined,
    cost: m.cost,
    thinkingLevelMap: m.thinkingLevelMap,
    api: m.api,
  }));
}

interface HeaderRow {
  uid: number;
  name: string;
  value: string;
}

function toHeaderRows(headers?: Record<string, string>): HeaderRow[] {
  if (!headers || typeof headers !== "object") return [];
  return Object.entries(headers).map(([name, value]) => ({ uid: ++rowUidSeq, name, value: String(value) }));
}

function serializeHeaders(rows: HeaderRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) {
    const key = r.name.trim();
    if (!key || !r.value.trim()) continue;
    out[key] = r.value.trim();
  }
  return out;
}

interface FetchState {
  phase: "idle" | "loading" | "success" | "error";
  models: ProviderModelDetail[];
  source: "remote" | "catalog" | null;
  endpoint?: string;
  warning?: string;
  error?: string;
}

const EMPTY_FETCH: FetchState = { phase: "idle", models: [], source: null };

/** 带显示/隐藏切换的密钥输入框（参考 pi-web SecretTextInput） */
function SecretInput(props: {
  id?: string;
  value: string;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel: string;
  onChange: (v: string) => void;
}) {
  const tr = useT();
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!props.value) setVisible(false);
  }, [props.value]);

  return (
    <div className="pv-secret">
      <input
        id={props.id}
        className="pv-input"
        type={visible ? "text" : "password"}
        autoComplete="off"
        spellCheck={false}
        value={props.value}
        disabled={props.disabled}
        placeholder={props.placeholder}
        aria-label={props.ariaLabel}
        onChange={(e) => props.onChange(e.target.value)}
      />
      <button
        type="button"
        className="pv-secret-toggle"
        disabled={props.disabled || !props.value}
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? tr("隐藏密钥") : tr("显示密钥")}
        title={visible ? tr("隐藏密钥") : tr("显示密钥")}
      >
        {visible ? tr("隐藏") : tr("显示")}
      </button>
    </div>
  );
}

export interface ProviderEditorProps {
  /** 编辑既有供应商；省略表示新建 */
  initial?: ProviderSummary | null;
  /** 新建内置供应商时默认选中的供应商 ID（用于选择器或引导页预选） */
  initialBuiltinId?: string;
  defaultMode?: "builtin" | "custom";
  providersData: ProvidersResponse | null;
  /** 是否展示“删除供应商”（仅自定义且已存在时有效） */
  allowDelete?: boolean;
  onSaved: (id: string, result: { fetched: number; warning?: string }) => void | Promise<void>;
  onDeleted?: (id: string) => void | Promise<void>;
  onCancel?: () => void;
  onError?: (e: unknown) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export function ProviderEditor({
  initial,
  initialBuiltinId,
  defaultMode = "builtin",
  providersData,
  allowDelete = true,
  onSaved,
  onDeleted,
  onCancel,
  onError,
  onDirtyChange,
}: ProviderEditorProps) {
  const tr = useT();
  const editing = Boolean(initial);
  const editingBuiltin = Boolean(initial?.builtin);
  const [mode, setMode] = useState<"builtin" | "custom">(
    editing ? (editingBuiltin ? "builtin" : "custom") : defaultMode,
  );
  const builtinList = useMemo(
    () => (providersData?.providers ?? []).filter((p) => p.builtin),
    [providersData],
  );
  const [builtinId, setBuiltinId] = useState(
    editingBuiltin && initial
      ? initial.id
      : initialBuiltinId && builtinList.some((p) => p.id === initialBuiltinId)
        ? initialBuiltinId
        : builtinList[0]?.id ?? "",
  );
  const [customId, setCustomId] = useState(!editingBuiltin && initial ? initial.id : "");
  const [customName, setCustomName] = useState(
    !editingBuiltin && initial && initial.name !== initial.id ? initial.name : "",
  );
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrlOverridden ? initial.baseUrl : "");
  const [api, setApi] = useState(
    initial && initial.api && initial.api !== initial.defaultApi
      ? initial.api
      : (!initial && defaultMode === "custom" ? "openai-completions" : ""),
  );
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [models, setModels] = useState<EditableModel[]>([]);
  const [headers, setHeaders] = useState<HeaderRow[]>([]);
  const [modelLoading, setModelLoading] = useState(false);
  const [fetched, setFetched] = useState<FetchState>(EMPTY_FETCH);
  const [discoveryQuery, setDiscoveryQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [addedNotice, setAddedNotice] = useState<number | null>(null);
  const [dragUid, setDragUid] = useState<number | null>(null);
  const [dropHint, setDropHint] = useState<{ uid: number; pos: "before" | "after" } | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchSeqRef = useRef(0);
  const selectShownRef = useRef<HTMLInputElement>(null);
  const modelListRef = useRef<HTMLDivElement>(null);

  const selectedBuiltin = builtinList.find((p) => p.id === builtinId) ?? null;
  const current = mode === "builtin"
    ? selectedBuiltin
    : (initial && !editingBuiltin ? initial : null);

  // 编辑既有供应商时补齐详情（已存储模型、自定义 headers）
  useEffect(() => {
    if (!initial) return;
    let alive = true;
    setModelLoading(true);
    fetchProviderModels(initial.id)
      .then((detail) => {
        if (!alive) return;
        if (!detail.builtin) {
          setModels(toEditableModels(detail.models));
        }
        setHeaders(toHeaderRows(detail.headers));
      })
      .catch((e) => {
        if (alive) setError(errMsg(e));
      })
      .finally(() => {
        if (alive) setModelLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [initial]);

  // 切换内置供应商时重置表单（编辑模式下仅初始那一个）
  useEffect(() => {
    if (mode !== "builtin" || !selectedBuiltin) return;
    if (initial && initial.id === selectedBuiltin.id) return;
    setBaseUrl("");
    setApi("");
    setApiKey("");
    setClearKey(false);
    setFetched(EMPTY_FETCH);
    setSelectedIds([]);
    setDiscoveryQuery("");
    setError(null);
  }, [mode, selectedBuiltin, initial]);

  // 端点或协议变化后，旧的拉取结果不再适用（参考 pi-web discovery 重置规则）
  const endpointKey = `${baseUrl.trim()}|${api}`;
  const prevEndpointKeyRef = useRef(endpointKey);
  useEffect(() => {
    if (prevEndpointKeyRef.current === endpointKey) return;
    prevEndpointKeyRef.current = endpointKey;
    fetchSeqRef.current += 1;
    setFetched(EMPTY_FETCH);
    setSelectedIds([]);
    setDiscoveryQuery("");
    setAddedNotice(null);
  }, [endpointKey]);

  // 未保存草稿追踪（关闭弹窗时确认丢弃）
  const formSnapshot = JSON.stringify([
    mode, builtinId, customId.trim(), customName, baseUrl.trim(), api,
    apiKey, clearKey,
    headers.map((h) => [h.name, h.value]),
    models.map((m) => [m.id, m.name, m.contextWindowText, m.maxTokensText, m.reasoning]),
  ]);
  const [baseline, setBaseline] = useState(formSnapshot);
  const prevLoadingRef = useRef(modelLoading);
  useEffect(() => {
    if (prevLoadingRef.current && !modelLoading) {
      setBaseline(formSnapshot);
    }
    prevLoadingRef.current = modelLoading;
  }, [modelLoading, formSnapshot]);
  const dirty = formSnapshot !== baseline;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const hasStoredKey = Boolean(current?.hasApiKey);
  const envKeys = current?.envKeys ?? [];
  const envFound = current?.envFound ?? [];
  const apiProtocols = providersData?.apiProtocols ?? [
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
    "google-generative-ai",
  ];

  const builtinProviderOptions = useMemo<SettingOption[]>(
    () =>
      builtinList.map((p) => ({
        value: p.id,
        label: p.name ? `${p.name} (${p.id})` : p.id,
        sub: p.configured ? tr("已配置") : undefined,
      })),
    [builtinList, tr],
  );
  const apiProtocolOptions = useMemo<SettingOption[]>(() => {
    const list = apiProtocols.map((p) => ({ value: p, label: p }));
    if (mode === "builtin") {
      return [
        {
          value: "",
          label: tr("默认（{api}）", { api: selectedBuiltin?.defaultApi || tr("pi 默认") }),
        },
        ...list,
      ];
    }
    return [{ value: "", label: tr("请选择协议") }, ...list];
  }, [apiProtocols, mode, selectedBuiltin, tr]);

  function buildFetchPayload() {
    const cleanHeaders = serializeHeaders(headers);
    const headerPart = Object.keys(cleanHeaders).length > 0 ? { headers: cleanHeaders } : {};
    if (mode === "builtin") {
      return {
        id: builtinId,
        baseUrl: baseUrl.trim() || undefined,
        api: api || undefined,
        apiKey: apiKey.trim() || undefined,
        ...headerPart,
      };
    }
    return {
      baseUrl: baseUrl.trim(),
      api,
      apiKey: apiKey.trim() || undefined,
      ...headerPart,
    };
  }

  async function handleFetchModels() {
    if (fetched.phase === "loading") return;
    const seq = ++fetchSeqRef.current;
    setFetched({ ...EMPTY_FETCH, phase: "loading" });
    setSelectedIds([]);
    setAddedNotice(null);
    setError(null);
    try {
      const res = await fetchProviderRemoteModels(buildFetchPayload());
      if (seq !== fetchSeqRef.current) return;
      setFetched({
        phase: "success",
        models: res.models,
        source: res.source,
        endpoint: res.endpoint,
        warning: res.warning,
      });
    } catch (e) {
      if (seq !== fetchSeqRef.current) return;
      const msg = errMsg(e);
      setFetched({ phase: "error", models: [], source: null, error: msg });
      if (mode === "builtin") setError(msg);
    }
  }

  // ===== 拉取候选模型多选（参考 pi-web 的 Fetch models 面板） =====
  const existingModelIds = useMemo(
    () => new Set(models.map((m) => m.id.trim()).filter(Boolean)),
    [models],
  );
  const discoveredModels = fetched.phase === "success" ? fetched.models : [];
  const normalizedQuery = discoveryQuery.trim().toLowerCase();
  const filteredDiscovered = discoveredModels.filter((m) => !normalizedQuery
    || m.id.toLowerCase().includes(normalizedQuery)
    || (m.name ?? "").toLowerCase().includes(normalizedQuery));
  const shownDiscovered = filteredDiscovered.slice(0, 300);
  const selectableShownIds = shownDiscovered
    .map((m) => m.id)
    .filter((id) => !existingModelIds.has(id));
  const selectedCount = selectedIds.filter((id) => !existingModelIds.has(id)).length;
  const allShownSelected = selectableShownIds.length > 0
    && selectableShownIds.every((id) => selectedIds.includes(id));
  const someShownSelected = !allShownSelected
    && selectableShownIds.some((id) => selectedIds.includes(id));

  useEffect(() => {
    if (selectShownRef.current) selectShownRef.current.indeterminate = someShownSelected;
  }, [someShownSelected]);

  function toggleDiscoveredModel(id: string) {
    setSelectedIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
  }

  function toggleShownModels() {
    const shownSet = new Set(selectableShownIds);
    setSelectedIds((prev) => allShownSelected
      ? prev.filter((id) => !shownSet.has(id))
      : Array.from(new Set([...prev, ...selectableShownIds])));
  }

  function addSelectedModels() {
    if (fetched.phase !== "success") return;
    const selected = new Set(selectedIds);
    const additions = fetched.models.filter((m) => selected.has(m.id) && !existingModelIds.has(m.id));
    if (additions.length === 0) return;
    setModels((prev) => [...prev, ...toEditableModels(additions)]);
    const addedIds = new Set(additions.map((m) => m.id));
    setSelectedIds((prev) => prev.filter((id) => !addedIds.has(id)));
    setAddedNotice(additions.length);
  }

  // ===== 模型行编辑与排序（拖拽 + Alt+↑/↓，参考 pi-web 排序交互） =====
  function updateModel(uid: number, patch: Partial<EditableModel>) {
    setModels((prev) => prev.map((m) => (m.uid === uid ? { ...m, ...patch } : m)));
  }

  function moveModelByOffset(uid: number, offset: -1 | 1) {
    setModels((prev) => {
      const from = prev.findIndex((m) => m.uid === uid);
      const to = from + offset;
      if (from < 0 || to < 0 || to >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item!);
      return next;
    });
  }

  function dropModelOn(targetUid: number, pos: "before" | "after") {
    if (dragUid === null || dragUid === targetUid) return;
    setModels((prev) => {
      const from = prev.findIndex((m) => m.uid === dragUid);
      const targetIdx = prev.findIndex((m) => m.uid === targetUid);
      if (from < 0 || targetIdx < 0) return prev;
      const next = [...prev];
      const [item] = next.splice(from, 1);
      let insertAt = next.findIndex((m) => m.uid === targetUid);
      if (pos === "after") insertAt += 1;
      next.splice(insertAt, 0, item!);
      return next;
    });
    setDragUid(null);
    setDropHint(null);
  }

  function addEmptyModel() {
    setModels((prev) => [...prev, {
      uid: ++rowUidSeq,
      id: "",
      name: "",
      contextWindowText: "",
      maxTokensText: "",
    }]);
    setTimeout(() => {
      const inputs = modelListRef.current?.querySelectorAll<HTMLInputElement>("input[data-pv-model-id]");
      inputs?.[inputs.length - 1]?.focus();
    }, 0);
  }

  function validate(): string | null {
    if (mode === "builtin") {
      if (!builtinId) return tr("请选择内置供应商");
      if (baseUrl.trim()) {
        try {
          const u = new URL(baseUrl.trim());
          if (!/^https?:$/.test(u.protocol)) return tr("Base URL 必须是 http(s) 地址");
        } catch {
          return tr("Base URL 必须是合法的 http(s) 地址");
        }
      }
      return null;
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(customId.trim())) {
      return tr("供应商 ID 只能包含字母、数字、点、下划线和连字符，且以字母或数字开头");
    }
    if (builtinList.some((p) => p.id === customId.trim())) {
      return tr("该 ID 与内置供应商重名，请换一个 ID 或直接在“内置供应商”中配置");
    }
    if (!baseUrl.trim()) return tr("请填写 Base URL");
    try {
      const u = new URL(baseUrl.trim());
      if (!/^https?:$/.test(u.protocol)) return tr("Base URL 必须是 http(s) 地址");
    } catch {
      return tr("Base URL 必须是合法的 http(s) 地址");
    }
    if (!api) return tr("请选择 API 协议");
    for (const m of models) {
      const label = m.id.trim() || m.name.trim() || "?";
      for (const raw of [m.contextWindowText, m.maxTokensText]) {
        const s = raw.trim();
        if (s && (!/^\d+$/.test(s) || Number(s) <= 0)) {
          return tr("模型「{id}」的上下文/输出上限必须是正整数", { id: label });
        }
      }
    }
    return null;
  }

  async function handleSave() {
    const invalid = validate();
    if (invalid) {
      setError(invalid);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      const id = mode === "builtin" ? builtinId : customId.trim();
      const payload: Parameters<typeof saveProviderConfig>[0] = { id };
      const key = apiKey.trim();
      if (mode === "builtin") {
        const info = selectedBuiltin;
        if (editing && info) {
          if (baseUrl.trim() !== (info.baseUrlOverridden ? info.baseUrl : "")) {
            payload.baseUrl = baseUrl.trim();
          }
          if (api !== (info.api && info.defaultApi && info.api !== info.defaultApi ? info.api : "")) {
            payload.api = api;
          }
        } else if (baseUrl.trim() || api) {
          payload.baseUrl = baseUrl.trim();
          payload.api = api;
        }
        if (clearKey) payload.apiKey = "";
        else if (key) payload.apiKey = key;
        else payload.keepApiKey = true;
      } else {
        if (customName.trim()) payload.name = customName.trim();
        payload.baseUrl = baseUrl.trim();
        payload.api = api;
        payload.headers = serializeHeaders(headers);
        if (clearKey) payload.apiKey = "";
        else if (key) payload.apiKey = key;
        else if (editing) payload.keepApiKey = true;
        const clean: SaveProviderModelInput[] = [];
        const seen = new Set<string>();
        for (const m of models) {
          const mid = m.id.trim();
          if (!mid || seen.has(mid)) continue;
          seen.add(mid);
          const name = m.name.trim();
          const ctx = m.contextWindowText.trim() ? Number(m.contextWindowText.trim()) : undefined;
          const maxOut = m.maxTokensText.trim() ? Number(m.maxTokensText.trim()) : undefined;
          const item: SaveProviderModelInput = {
            id: mid,
            ...(name ? { name } : {}),
            ...(ctx ? { contextWindow: ctx } : {}),
            ...(maxOut ? { maxTokens: maxOut } : {}),
            ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
            ...(m.input?.length ? { input: m.input } : {}),
            ...(m.cost ? { cost: m.cost } : {}),
            ...(m.thinkingLevelMap ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
            ...(m.api ? { api: m.api } : {}),
          };
          clean.push(item);
        }
        if (clean.length > 0) payload.models = clean;
        else if (editing) payload.models = [];
        else payload.autoFetch = true;
      }
      const res = await saveProviderConfig(payload);
      await onSaved(res.id, {
        fetched: mode === "custom"
          ? (payload.models?.length ?? 0)
          : fetched.models.length,
        warning: fetched.warning,
      });
    } catch (e) {
      const msg = errMsg(e);
      setError(msg);
      onError?.(e);
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!initial) return;
    if (!(await askConfirm(tr("确认删除供应商「{id}」？将从 models.json 移除其配置。", { id: initial.id }), { danger: true }))) {
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      await deleteProviderConfig(initial.id);
      await onDeleted?.(initial.id);
    } catch (e) {
      const msg = errMsg(e);
      setError(msg);
      onError?.(e);
    } finally {
      setDeleting(false);
    }
  }

  const info = mode === "builtin" ? (mode === "builtin" ? current : null) : (initial ?? null);

  return (
    <div className="pv-card">
      <div className="pv-head">
        <div className="pv-title">
          {editing ? tr("编辑供应商：{name}", { name: initial?.name || initial?.id || "" }) : tr("添加供应商")}
        </div>
        <div className="pv-mode-tabs" role="tablist" aria-label={tr("供应商类型")}>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "builtin"}
            className={`pv-mode-tab ${mode === "builtin" ? "on" : ""}`}
            disabled={editing && !editingBuiltin}
            onClick={() => setMode("builtin")}
          >
            {tr("内置供应商")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "custom"}
            className={`pv-mode-tab ${mode === "custom" ? "on" : ""}`}
            disabled={editing && editingBuiltin}
            onClick={() => {
              if (!api) setApi("openai-completions");
              setMode("custom");
            }}
          >
            {tr("自定义供应商")}
          </button>
        </div>
      </div>

      {error && <div className="set-banner warn pv-error">{error}</div>}

      {mode === "builtin" ? (
        <>
          <div className="pv-field">
            <label className="pv-label" htmlFor="pv-builtin-filter">{tr("内置供应商")}</label>
            <SettingSelect
              value={builtinId}
              options={builtinProviderOptions}
              ariaLabel={tr("选择内置供应商")}
              placeholder={tr("请选择内置供应商")}
              searchable
              disabled={editing}
              onChange={setBuiltinId}
            />
          </div>
          {selectedBuiltin && (hasStoredKey || envFound.length > 0) && (
            <div className="pv-meta">
              {hasStoredKey && <span className="mg-pill ok">{tr("API Key 已配置")}</span>}
              {envFound.length > 0 && (
                <span className="mg-pill ok" title={envFound.join(", ")}>
                  {tr("环境变量 {name}", { name: envFound[0] ?? "" })}
                </span>
              )}
            </div>
          )}
          {selectedBuiltin && !selectedBuiltin.hasCatalog && (
            <div className="pv-hint">{tr("无内置模型目录，可保存后拉取模型。")}</div>
          )}
          <div className="pv-field">
            <label className="pv-label" htmlFor="pv-key">{tr("API Key")}</label>
            <SecretInput
              id="pv-key"
              value={apiKey}
              disabled={clearKey}
              ariaLabel={tr("API Key")}
              placeholder={hasStoredKey ? tr("已配置，留空保持不变") : tr("粘贴 API Key，留空则使用环境变量")}
              onChange={setApiKey}
            />
            {hasStoredKey && (
              <label className="pv-check">
                <input
                  type="checkbox"
                  checked={clearKey}
                  onChange={(e) => {
                    setClearKey(e.target.checked);
                    if (e.target.checked) setApiKey("");
                  }}
                />
                {tr("清除 models.json 中保存的 API Key")}
              </label>
            )}
            {!hasStoredKey && envFound.length === 0 && envKeys.length > 0 && (
              <div className="pv-hint">{tr("未检测到环境变量")}</div>
            )}
          </div>
          <div className="pv-grid">
            <div className="pv-field">
              <label className="pv-label" htmlFor="pv-builtin-base">{tr("Base URL（可选）")}</label>
              <input
                id="pv-builtin-base"
                className="pv-input"
                value={baseUrl}
                placeholder={selectedBuiltin?.defaultBaseUrl || tr("留空使用 pi 默认地址")}
                onChange={(e) => setBaseUrl(e.target.value)}
                autoComplete="off"
              />
            </div>
            <div className="pv-field">
              <span className="pv-label">{tr("API 协议（可选）")}</span>
              <SettingSelect
                value={api}
                options={apiProtocolOptions}
                ariaLabel={tr("API 协议（可选）")}
                onChange={setApi}
              />
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="pv-grid">
            <div className="pv-field">
              <label className="pv-label" htmlFor="pv-id">{tr("供应商 ID")}</label>
              <input
                id="pv-id"
                className="pv-input"
                value={customId}
                disabled={editing}
                placeholder={tr("例如 my-proxy")}
                onChange={(e) => setCustomId(e.target.value)}
                autoComplete="off"
              />
            </div>
            <div className="pv-field">
              <label className="pv-label" htmlFor="pv-name">{tr("显示名称（可选）")}</label>
              <input
                id="pv-name"
                className="pv-input"
                value={customName}
                placeholder={tr("例如 公司中转站")}
                onChange={(e) => setCustomName(e.target.value)}
                autoComplete="off"
              />
            </div>
          </div>
          <div className="pv-field">
            <label className="pv-label" htmlFor="pv-base">{tr("Base URL")}</label>
            <input
              id="pv-base"
              className="pv-input"
              value={baseUrl}
              placeholder={tr("例如 https://api.example.com/v1")}
              onChange={(e) => setBaseUrl(e.target.value)}
              autoComplete="off"
            />
            {baseUrl.trim() && (
              <div className="pv-hint">{baseUrl.trim().replace(/\/+$/, "")}/models</div>
            )}
          </div>
          <div className="pv-grid">
            <div className="pv-field">
              <span className="pv-label">{tr("API 协议")}</span>
              <SettingSelect
                value={api}
                options={apiProtocolOptions}
                ariaLabel={tr("API 协议")}
                placeholder={tr("请选择协议")}
                onChange={setApi}
              />
            </div>
            <div className="pv-field">
              <label className="pv-label" htmlFor="pv-key">{tr("API Key")}</label>
              <SecretInput
                id="pv-key"
                value={apiKey}
                disabled={clearKey}
                ariaLabel={tr("API Key")}
                placeholder={hasStoredKey ? tr("已配置，留空保持不变") : tr("也可填 $ENV_NAME 引用环境变量")}
                onChange={setApiKey}
              />
            </div>
          </div>
          {hasStoredKey && (
            <label className="pv-check">
              <input
                type="checkbox"
                checked={clearKey}
                onChange={(e) => {
                  setClearKey(e.target.checked);
                  if (e.target.checked) setApiKey("");
                }}
              />
              {tr("清除已保存的 API Key")}
            </label>
          )}
          <div className="pv-field">
            <span className="pv-label">{tr("自定义请求头（可选）")}</span>
            <div className="pv-headers">
              {headers.map((h) => (
                <div className="pv-header-row" key={h.uid}>
                  <input
                    className="pv-input pv-mono"
                    value={h.name}
                    placeholder="Header-Name"
                    aria-label={tr("请求头名称")}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setHeaders((prev) => prev.map((x) => (x.uid === h.uid ? { ...x, name: e.target.value } : x)))}
                  />
                  <input
                    className="pv-input pv-mono"
                    value={h.value}
                    placeholder={tr("请求头值")}
                    aria-label={tr("请求头值")}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setHeaders((prev) => prev.map((x) => (x.uid === h.uid ? { ...x, value: e.target.value } : x)))}
                  />
                  <button
                    type="button"
                    className="pv-icon-btn"
                    title={tr("移除请求头")}
                    aria-label={tr("移除请求头")}
                    onClick={() => setHeaders((prev) => prev.filter((x) => x.uid !== h.uid))}
                  >
                    <TrashIcon />
                  </button>
                </div>
              ))}
              <div>
                <button
                  type="button"
                  className="set-mini-btn"
                  onClick={() => setHeaders((prev) => [...prev, { uid: ++rowUidSeq, name: "", value: "" }])}
                >
                  <PlusIcon />
                  {tr("添加请求头")}
                </button>
              </div>
            </div>
            <div className="pv-hint">{tr("请求自定义请求头时也会携带到模型拉取请求。")}</div>
          </div>
        </>
      )}

      {mode === "custom" && (
        <div className="pv-field">
          <div className="pv-label-row">
            <span className="pv-label">{tr("模型列表")}</span>
            <button
              type="button"
              className="set-mini-btn"
              disabled={fetched.phase === "loading"}
              onClick={() => void handleFetchModels()}
            >
              {fetched.phase === "loading"
                ? tr("拉取中…")
                : fetched.phase === "success"
                  ? tr("重新拉取")
                  : tr("拉取模型")}
            </button>
          </div>

          {fetched.phase === "error" && (
            <div className="pv-disc-error">
              <span>{fetched.error}</span>
              <button type="button" className="set-mini-btn" onClick={() => void handleFetchModels()}>
                {tr("重试")}
              </button>
            </div>
          )}

          {fetched.phase === "success" && (
            <div className="pv-disc">
              <input
                className="pv-input"
                value={discoveryQuery}
                onChange={(e) => setDiscoveryQuery(e.target.value)}
                placeholder={tr("筛选模型（共 {n} 个）…", { n: fetched.models.length })}
                aria-label={tr("筛选模型")}
              />
              <div className="pv-disc-list">
                <label className="pv-disc-row pv-disc-all">
                  <input
                    ref={selectShownRef}
                    type="checkbox"
                    checked={allShownSelected}
                    disabled={selectableShownIds.length === 0}
                    onChange={toggleShownModels}
                  />
                  <span>{tr("全选当前显示")}</span>
                  {selectableShownIds.length !== shownDiscovered.length && (
                    <span className="pv-hint">（{tr("{n} 个未添加", { n: selectableShownIds.length })}）</span>
                  )}
                </label>
                {shownDiscovered.length === 0 ? (
                  <div className="pv-disc-empty">{tr("没有匹配的模型")}</div>
                ) : shownDiscovered.map((m) => {
                  const alreadyAdded = existingModelIds.has(m.id);
                  const checked = selectedIds.includes(m.id) || alreadyAdded;
                  return (
                    <label key={m.id} className={`pv-disc-row ${alreadyAdded ? "added" : ""}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={alreadyAdded}
                        onChange={() => toggleDiscoveredModel(m.id)}
                      />
                      <span className="pv-disc-names">
                        <span className="pv-disc-name">{m.name || m.id}</span>
                        {m.name && m.name !== m.id && <code className="pv-disc-id">{m.id}</code>}
                      </span>
                      <span className="pv-disc-tags">
                        {m.contextWindow ? <span className="mg-tag">{formatTokens(m.contextWindow)}</span> : null}
                        {m.reasoning ? <span className="mg-tag">thinking</span> : null}
                        {alreadyAdded && <span className="pv-hint">{tr("已添加")}</span>}
                      </span>
                    </label>
                  );
                })}
              </div>
              <div className="pv-disc-foot">
                <span className="pv-hint pv-disc-src" title={fetched.endpoint || ""}>
                  {filteredDiscovered.length > shownDiscovered.length
                    ? tr("显示 {shown} / {total} 个匹配模型", { shown: shownDiscovered.length, total: filteredDiscovered.length })
                    : tr("已拉取 {n} 个模型", { n: fetched.models.length })}
                </span>
                <div className="pv-disc-actions">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setFetched(EMPTY_FETCH);
                      setSelectedIds([]);
                      setDiscoveryQuery("");
                    }}
                  >
                    {tr("收起")}
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={selectedCount === 0}
                    onClick={addSelectedModels}
                  >
                    {selectedCount
                      ? tr("添加所选（{n}）", { n: selectedCount })
                      : tr("添加所选模型")}
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="pv-models">
            {models.length > 0 && (
              <div className="pv-model-row pv-model-head" aria-hidden="true">
                <span />
                <span className="pv-model-col-label">{tr("模型 ID")}</span>
                <span className="pv-model-col-label">{tr("显示名称（可选）")}</span>
                <span />
              </div>
            )}
            <div className="pv-model-list pv-model-list-tall" ref={modelListRef}>
              {models.map((m, idx) => {
                const ctxInvalid = m.contextWindowText.trim() !== ""
                  && (!/^\d+$/.test(m.contextWindowText.trim()) || Number(m.contextWindowText.trim()) <= 0);
                const maxInvalid = m.maxTokensText.trim() !== ""
                  && (!/^\d+$/.test(m.maxTokensText.trim()) || Number(m.maxTokensText.trim()) <= 0);
                const itemClass = [
                  "pv-model-item",
                  dragUid === m.uid ? "dragging" : "",
                  dropHint?.uid === m.uid ? (dropHint.pos === "before" ? "drop-before" : "drop-after") : "",
                ].filter(Boolean).join(" ");
                return (
                  <div
                    className={itemClass}
                    key={m.uid}
                    onDragOver={(e) => {
                      if (dragUid === null || dragUid === m.uid) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      const rect = e.currentTarget.getBoundingClientRect();
                      const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                      setDropHint((prev) => (prev?.uid === m.uid && prev.pos === pos ? prev : { uid: m.uid, pos }));
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (dragUid !== null) dropModelOn(m.uid, dropHint?.uid === m.uid ? dropHint.pos : "before");
                    }}
                    onDragEnd={() => {
                      setDragUid(null);
                      setDropHint(null);
                    }}
                    onKeyDown={(e) => {
                      if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
                      e.preventDefault();
                      moveModelByOffset(m.uid, e.key === "ArrowUp" ? -1 : 1);
                    }}
                  >
                    <div className="pv-model-row">
                      <span
                        className="pv-drag-handle"
                        draggable
                        title={tr("拖拽调整顺序；聚焦行内按 Alt+↑/↓ 移动")}
                        aria-label={tr("拖拽调整模型顺序")}
                        onDragStart={(e) => {
                          setDragUid(m.uid);
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", String(idx));
                        }}
                      >
                        ⠿
                      </span>
                      <input
                        className="pv-input pv-mono"
                        data-pv-model-id="1"
                        value={m.id}
                        placeholder={tr("模型 ID")}
                        aria-label={tr("模型 ID")}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(e) => updateModel(m.uid, { id: e.target.value })}
                      />
                      <input
                        className="pv-input"
                        value={m.name}
                        placeholder={tr("留空显示模型 ID")}
                        aria-label={tr("显示名称（可选）")}
                        autoComplete="off"
                        onChange={(e) => updateModel(m.uid, { name: e.target.value })}
                      />
                      <button
                        type="button"
                        className="pv-icon-btn"
                        title={tr("移除模型")}
                        aria-label={tr("移除模型 {name}", { name: m.id || String(idx + 1) })}
                        onClick={() => setModels((prev) => prev.filter((x) => x.uid !== m.uid))}
                      >
                        <TrashIcon />
                      </button>
                    </div>
                    <div className="pv-model-meta-row">
                      <label className="pv-meta-label">
                        {tr("上下文")}
                        <input
                          type="number"
                          min={1}
                          step={1}
                          className={`pv-input pv-num-input ${ctxInvalid ? "invalid" : ""}`}
                          value={m.contextWindowText}
                          placeholder={tr("默认")}
                          aria-invalid={ctxInvalid || undefined}
                          aria-label={tr("上下文窗口 tokens（{id}）", { id: m.id || String(idx + 1) })}
                          onChange={(e) => updateModel(m.uid, { contextWindowText: e.target.value })}
                        />
                      </label>
                      <label className="pv-meta-label">
                        {tr("输出")}
                        <input
                          type="number"
                          min={1}
                          step={1}
                          className={`pv-input pv-num-input ${maxInvalid ? "invalid" : ""}`}
                          value={m.maxTokensText}
                          placeholder={tr("默认")}
                          aria-invalid={maxInvalid || undefined}
                          aria-label={tr("最大输出 tokens（{id}）", { id: m.id || String(idx + 1) })}
                          onChange={(e) => updateModel(m.uid, { maxTokensText: e.target.value })}
                        />
                      </label>
                      <label className="pv-check pv-meta-check">
                        <input
                          type="checkbox"
                          checked={Boolean(m.reasoning)}
                          onChange={(e) => updateModel(m.uid, { reasoning: e.target.checked })}
                        />
                        thinking
                      </label>
                      {m.input?.includes("image") && <span className="mg-tag">image</span>}
                    </div>
                  </div>
                );
              })}
            </div>
            {models.length === 0 && (
              <div className="pv-models-empty">
                {tr("暂无模型。点击「拉取模型」挑选要添加的模型，或手动添加。")}
              </div>
            )}
            <div className="pv-model-actions">
              <button type="button" className="set-mini-btn" onClick={addEmptyModel}>
                <PlusIcon />
                {tr("添加模型")}
              </button>
              <span className="pv-hint">{tr("{n} 个模型", { n: models.length })}</span>
              {addedNotice !== null && (
                <span className="pv-success">{tr("已添加 {n} 个模型到列表", { n: addedNotice })}</span>
              )}
            </div>
          </div>
          {modelLoading && <div className="pv-hint">{tr("正在读取已保存的模型…")}</div>}
        </div>
      )}

      {mode === "builtin" && (
        <div className="pv-field">
          <div className="pv-label-row">
            <span className="pv-label">{tr("模型目录")}</span>
            <button
              type="button"
              className="set-mini-btn"
              disabled={fetched.phase === "loading"}
              onClick={() => void handleFetchModels()}
            >
              {fetched.phase === "loading" ? tr("拉取中…") : tr("测试连接并拉取模型")}
            </button>
          </div>
          {fetched.phase === "success" && (
            <>
              <div className="pv-success">
                {fetched.source === "remote"
                  ? tr("远程拉取成功：{n} 个模型（共 {all} 个可用）", { n: fetched.models.length, all: selectedBuiltin?.modelCount ?? fetched.models.length })
                  : tr("已返回内置模型目录：{n} 个模型", { n: fetched.models.length })}
                {fetched.warning ? ` ${fetched.warning}` : ""}
              </div>
              {fetched.models.length > 0 && (
                <div className="pv-model-chips">
                  {fetched.models.slice(0, 16).map((m) => (
                    <span className="mg-tag" key={m.id}>{m.name || m.id}</span>
                  ))}
                  {fetched.models.length > 16 && (
                    <span className="pv-hint">{tr("等共 {n} 个", { n: fetched.models.length })}</span>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      <div className="pv-foot">
        <button type="button" className="btn primary" disabled={saving || deleting || modelLoading} onClick={() => void handleSave()}>
          {saving ? tr("保存中…") : tr("保存供应商")}
        </button>
        {onCancel && (
          <button type="button" className="btn" disabled={saving || deleting} onClick={onCancel}>
            {tr("取消")}
          </button>
        )}
        <span className="pv-spacer" />
        {allowDelete && editing && !editingBuiltin && (
          <button
            type="button"
            className="btn danger"
            disabled={saving || deleting}
            onClick={() => void handleDelete()}
          >
            {deleting ? tr("删除中…") : tr("删除供应商")}
          </button>
        )}
        {info?.configured && (
          <span className="pv-hint">{tr("保存后重启 RPC host 或新会话生效")}</span>
        )}
      </div>
    </div>
  );
}

export function ProviderEditorModal(props: ProviderEditorProps & { title?: string }) {
  const tr = useT();
  const dirtyRef = useRef(false);
  const handleDirtyChange = useCallback((d: boolean) => {
    dirtyRef.current = d;
  }, []);
  const requestCloseRef = useRef<() => void>(() => {});

  const requestClose = useCallback(async () => {
    if (dirtyRef.current) {
      const ok = await askConfirm(tr("当前表单有未保存的修改，确定关闭并丢弃吗？"), { danger: true });
      if (!ok) return;
      dirtyRef.current = false;
    }
    props.onCancel?.();
  }, [props, tr]);
  requestCloseRef.current = () => { void requestClose(); };

  useEffect(() => {
    // 用捕获阶段监听：SettingsDialog 在冒泡阶段也会监听 Escape 并关闭整个设置，
    // 确认框打开时（有待处理的 askConfirm）直接放行以免两个弹窗同时处理。
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      if (document.querySelector(".app-confirm-backdrop")) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      requestCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  return createPortal(
    <div
      className="pv-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) void requestClose();
      }}
    >
      <div className="pv-dialog" role="dialog" aria-modal="true" aria-label={props.title || tr("供应商配置")}>
        <ProviderEditor
          {...props}
          onDirtyChange={handleDirtyChange}
        />
      </div>
    </div>,
    document.body,
  );
}
