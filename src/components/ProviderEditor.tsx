import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  deleteProviderConfig,
  fetchProviderModels,
  fetchProviderRemoteModels,
  saveProviderConfig,
  type ProviderModelDetail,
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

/** 模型列表中的一行：用结构化字段编辑，而不是整段文本 */
interface EditableModel {
  uid: number;
  id: string;
  name: string;
}

let modelUidSeq = 0;

function toEditableModels(models: { id: string; name?: string }[]): EditableModel[] {
  return models.map((m) => ({
    uid: ++modelUidSeq,
    id: m.id,
    name: m.name && m.name !== m.id ? m.name : "",
  }));
}

interface FetchState {
  loading: boolean;
  error: string | null;
  models: ProviderModelDetail[];
  source: "remote" | "catalog" | null;
  endpoint?: string;
  warning?: string;
}

const EMPTY_FETCH: FetchState = { loading: false, error: null, models: [], source: null };

export interface ProviderEditorProps {
  /** 编辑既有供应商；省略表示新建 */
  initial?: ProviderSummary | null;
  /** 新建内置供应商时默认选中的供应商 ID（用于引导页常用快捷选择） */
  initialBuiltinId?: string;
  defaultMode?: "builtin" | "custom";
  providersData: ProvidersResponse | null;
  /** 是否展示“删除供应商”（仅自定义且已存在时有效） */
  allowDelete?: boolean;
  onSaved: (id: string, result: { fetched: number; warning?: string }) => void | Promise<void>;
  onDeleted?: (id: string) => void | Promise<void>;
  onCancel?: () => void;
  onError?: (e: unknown) => void;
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
    initial && initial.api && initial.api !== initial.defaultApi ? initial.api : "",
  );
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [models, setModels] = useState<EditableModel[]>([]);
  const [modelLoading, setModelLoading] = useState(false);
  const [fetched, setFetched] = useState<FetchState>(EMPTY_FETCH);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedBuiltin = builtinList.find((p) => p.id === builtinId) ?? null;
  const current = mode === "builtin"
    ? selectedBuiltin
    : (initial && !editingBuiltin ? initial : null);

  // 编辑既有供应商时补齐详情（API Key 是否已配置、已存储模型）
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
    setError(null);
  }, [mode, selectedBuiltin, initial]);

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
    if (mode === "builtin") {
      return {
        id: builtinId,
        baseUrl: baseUrl.trim() || undefined,
        api: api || undefined,
        apiKey: apiKey.trim() || undefined,
      };
    }
    return {
      baseUrl: baseUrl.trim(),
      api,
      apiKey: apiKey.trim() || undefined,
    };
  }

  async function handleFetchModels() {
    setFetched({ ...EMPTY_FETCH, loading: true });
    setError(null);
    try {
      const res = await fetchProviderRemoteModels(buildFetchPayload());
      setFetched({
        loading: false,
        error: null,
        models: res.models,
        source: res.source,
        endpoint: res.endpoint,
        warning: res.warning,
      });
      if (mode === "custom") setModels(toEditableModels(res.models));
    } catch (e) {
      const msg = errMsg(e);
      setFetched({ loading: false, error: msg, models: [], source: null });
      setError(msg);
      onError?.(e);
    }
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
        if (fetched.warning) {
          // 仅用于提示，不影响保存
        }
      } else {
        if (customName.trim()) payload.name = customName.trim();
        payload.baseUrl = baseUrl.trim();
        payload.api = api;
        if (clearKey) payload.apiKey = "";
        else if (key) payload.apiKey = key;
        else if (editing) payload.keepApiKey = true;
        const clean: Array<{ id: string; name?: string }> = [];
        const seen = new Set<string>();
        for (const m of models) {
          const id = m.id.trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const name = m.name.trim();
          clean.push(name ? { id, name } : { id });
        }
        if (clean.length > 0) payload.models = clean;
        else if (editing) payload.models = [];
        else payload.autoFetch = true;
      }
      const res = await saveProviderConfig(payload);
      await onSaved(res.id, {
        fetched: fetched.models.length,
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

  const builtinInfo = mode === "builtin" ? current : null;
  const customInfo = mode === "custom" && initial ? initial : null;
  const info = builtinInfo ?? customInfo;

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
            onClick={() => setMode("custom")}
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
          {selectedBuiltin && (
            <div className="pv-meta">
              <span className="mg-tag">{selectedBuiltin.id}</span>
              {selectedBuiltin.defaultApi && <span className="mg-tag">{selectedBuiltin.defaultApi}</span>}
              <span className="mg-tag">{tr("{n} 个模型", { n: selectedBuiltin.modelCount })}</span>
              {hasStoredKey && <span className="mg-pill ok">{tr("API Key 已配置")}</span>}
              {envFound.length > 0 && (
                <span className="mg-pill ok" title={envFound.join(", ")}>
                  {tr("环境变量 {name}", { name: envFound[0] ?? "" })}
                </span>
              )}
              {envKeys.length > 0 && (
                <span className="pv-hint" title={envKeys.join(", ")}>
                  {envKeys.join(", ")}
                </span>
              )}
            </div>
          )}
          {selectedBuiltin && !selectedBuiltin.hasCatalog && (
            <div className="pv-hint">{tr("无内置模型目录，可保存后拉取模型。")}</div>
          )}
          <div className="pv-field">
            <label className="pv-label" htmlFor="pv-key">{tr("API Key")}</label>
            <input
              id="pv-key"
              className="pv-input"
              type="password"
              autoComplete="off"
              value={apiKey}
              disabled={clearKey}
              placeholder={hasStoredKey ? tr("已配置，留空保持不变") : tr("粘贴 API Key，留空则使用环境变量")}
              onChange={(e) => setApiKey(e.target.value)}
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
            <input
              id="pv-key"
              className="pv-input"
              type="password"
              autoComplete="off"
              value={apiKey}
              disabled={clearKey}
              placeholder={
                hasStoredKey
                  ? tr("已配置，留空保持不变")
                  : tr("也可填 $ENV_NAME 引用环境变量")
              }
              onChange={(e) => setApiKey(e.target.value)}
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
                {tr("清除已保存的 API Key")}
              </label>
            )}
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
              disabled={fetched.loading}
              onClick={() => void handleFetchModels()}
            >
              {fetched.loading ? tr("拉取中…") : tr("自动拉取模型")}
            </button>
          </div>
          <div className="pv-models">
            {models.length > 0 && (
              <div className="pv-model-row pv-model-head" aria-hidden="true">
                <span className="pv-model-col-label">{tr("模型 ID")}</span>
                <span className="pv-model-col-label">{tr("显示名称（可选）")}</span>
                <span />
              </div>
            )}
            <div className="pv-model-list">
              {models.map((m, idx) => (
                <div className="pv-model-row" key={m.uid}>
                  <input
                    className="pv-input"
                    value={m.id}
                    placeholder={tr("模型 ID")}
                    aria-label={tr("模型 ID")}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) =>
                      setModels((prev) =>
                        prev.map((x) => (x.uid === m.uid ? { ...x, id: e.target.value } : x)),
                      )
                    }
                  />
                  <input
                    className="pv-input"
                    value={m.name}
                    placeholder={tr("留空显示模型 ID")}
                    aria-label={tr("显示名称（可选）")}
                    autoComplete="off"
                    onChange={(e) =>
                      setModels((prev) =>
                        prev.map((x) => (x.uid === m.uid ? { ...x, name: e.target.value } : x)),
                      )
                    }
                  />
                  <button
                    type="button"
                    className="pv-icon-btn"
                    title={tr("移除模型")}
                    aria-label={tr("移除模型 {name}", { name: m.id || String(idx + 1) })}
                    onClick={() =>
                      setModels((prev) => prev.filter((x) => x.uid !== m.uid))
                    }
                  >
                    <TrashIcon />
                  </button>
                </div>
              ))}
            </div>
            {models.length === 0 && (
              <div className="pv-models-empty">{tr("暂无模型")}</div>
            )}
            <div className="pv-model-actions">
              <button
                type="button"
                className="set-mini-btn"
                onClick={() =>
                  setModels((prev) => [
                    ...prev,
                    { uid: ++modelUidSeq, id: "", name: "" },
                  ])
                }
              >
                <PlusIcon />
                {tr("添加模型")}
              </button>
              <span className="pv-hint">{tr("{n} 个模型", { n: models.length })}</span>
            </div>
          </div>
          {modelLoading && <div className="pv-hint">{tr("正在读取已保存的模型…")}</div>}
          {fetched.source && (
            <div className="pv-success">
              {fetched.source === "remote"
                ? tr("已从远程拉取 {n} 个模型{endpoint}", {
                  n: fetched.models.length,
                  endpoint: fetched.endpoint ? `（${fetched.endpoint}）` : "",
                })
                : tr("已从 pi 内置模型目录获取 {n} 个模型", { n: fetched.models.length })}
            </div>
          )}
        </div>
      )}

      {mode === "builtin" && (
        <div className="pv-field">
          <div className="pv-label-row">
            <span className="pv-label">{tr("模型目录")}</span>
            <button
              type="button"
              className="set-mini-btn"
              disabled={fetched.loading}
              onClick={() => void handleFetchModels()}
            >
              {fetched.loading ? tr("拉取中…") : tr("测试连接并拉取模型")}
            </button>
          </div>
          {fetched.source && (
            <div className="pv-success">
              {fetched.source === "remote"
                ? tr("远程拉取成功：{n} 个模型（共 {all} 个可用）", { n: fetched.models.length, all: selectedBuiltin?.modelCount ?? fetched.models.length })
                : tr("已返回内置模型目录：{n} 个模型", { n: fetched.models.length })}
              {fetched.warning ? ` ${fetched.warning}` : ""}
            </div>
          )}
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
        </div>
      )}

      <div className="pv-foot">
        <button type="button" className="btn primary" disabled={saving || deleting} onClick={() => void handleSave()}>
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
  return createPortal(
    <div className="pv-backdrop" role="presentation">
      <button
        type="button"
        className="pv-backdrop-hit"
        aria-label={tr("关闭")}
        onClick={() => props.onCancel?.()}
      />
      <div className="pv-dialog" role="dialog" aria-modal="true" aria-label={props.title || tr("供应商配置")}>
        <ProviderEditor {...props} />
      </div>
    </div>,
    document.body,
  );
}
