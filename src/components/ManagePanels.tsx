import { useCallback, useEffect, useRef, useState } from "react";
import {
  deleteManageAgent,
  deleteManageSkill,
  fetchConfigSettings,
  fetchManageFile,
  saveConfigSettings,
  saveManageAgent,
  saveManageExtension,
  saveManageMcp,
  saveManageModels,
  saveManageSkill,
  setManageModelDisabled,
  setManyModelsDisabled,
  notifyModelsDisabledChanged,
  type ConfigFileState,
  type ConfigScope,
  type ConfigSettingsResponse,
  type ManageAgentInfo,
  type ManageExtensionInfo,
  type ManageOverview,
  type ManagePackageInfo,
  type ManageSkillInfo,
} from "../api";
import { PlusIcon, TrashIcon } from "./Icons";
import { Markdown } from "../markdown";
import { SettingSelect } from "./SettingSelect";
import { useT } from "../i18n";

export type ManageTabKey = "models" | "agents" | "mcp" | "skills" | "plugins";

interface PanelProps {
  cwd: string | null;
  data: ManageOverview;
  onNotify: (msg: string) => void;
  onError: (e: unknown) => void;
  onReload: () => Promise<ManageOverview | null>;
}

export interface ManagePanelsProps extends PanelProps {
  tab: ManageTabKey;
}

const EXPOSURE_OPTIONS: { value: string; label: string }[] = [
  { value: "codemode", label: "codemode（脚本调用）" },
  { value: "deferred", label: "deferred（搜索后加载）" },
  { value: "direct", label: "direct（直接声明给模型）" },
  { value: "hidden", label: "hidden（隐藏）" },
];

const AGENT_TEMPLATE = `---
name: my-agent
description: Describe when this subagent should be used
tools: read, grep, find, ls
---

Write the subagent instructions here.
`;

const SKILL_TEMPLATE = `---
name: my-skill
description: Describe what this skill does and when to use it
---

# My Skill

Instructions for the model.
`;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function cloneJson(obj: Record<string, unknown>): Record<string, unknown> {
  try {
    return JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
  } catch {
    return { ...obj };
  }
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function frontmatterName(content: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!m) return "";
  const nm = /^name:\s*(.+)$/m.exec(m[1] ?? "");
  if (!nm) return "";
  let v = nm[1]!.trim();
  if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
  return v;
}

function sourceText(
  source: string,
  tr: (zh: string, vars?: Record<string, string | number | null | undefined>) => string,
): string {
  switch (source) {
    case "user":
      return tr("用户级");
    case "project":
      return tr("项目级");
    case "agents":
      return tr("标准目录");
    case "package":
      return tr("包");
    default:
      return source;
  }
}

function detailSourceText(
  source: string,
  tr: (zh: string, vars?: Record<string, string | number | null | undefined>) => string,
  pkg?: string | null,
): string {
  if (source === "package" && pkg) return tr("包 · {name}", { name: pkg });
  return sourceText(source, tr);
}

function entrySource(entry: unknown): string {
  if (typeof entry === "string") return entry;
  return isRecord(entry) && typeof entry.source === "string" ? entry.source : "";
}

function sameEntry(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ===== 模型 =====

function ModelsPanel({ data, onNotify, onError, onReload }: PanelProps) {
  const tr = useT();
  const m = data.models;
  const providers = m.providers;
  const [selectedId, setSelectedId] = useState<string | null>(providers[0]?.id ?? null);
  const [editing, setEditing] = useState(false);
  const [raw, setRaw] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const active = providers.find((p) => p.id === selectedId) ?? providers[0] ?? null;
  const customProviders = providers.filter((p) => !p.builtin);
  const builtinProviders = providers.filter((p) => p.builtin);

  function startEdit() {
    setRaw(m.raw || JSON.stringify({ providers: {} }, null, 2) + "\n");
    setEditing(true);
  }

  async function toggleModel(providerId: string, modelId: string, disabled: boolean) {
    const key = `${providerId}/${modelId}`;
    setBusyKey(key);
    try {
      await setManageModelDisabled(providerId, modelId, disabled);
      notifyModelsDisabledChanged();
      onNotify(
        disabled
          ? tr("已关闭模型 {model}", { model: key })
          : tr("已启用模型 {model}", { model: key }),
      );
      await onReload();
    } catch (e) {
      onError(e);
    } finally {
      setBusyKey(null);
    }
  }

  function bulkToggleProvider(disable: boolean) {
    if (!active) return;
    return bulkToggleRaw(active.models.map((m) => `${active.id}/${m.id}`), disable, active.id);
  }

  function bulkToggleAll(disable: boolean) {
    const allKeys: string[] = [];
    for (const p of providers) for (const m of p.models) allKeys.push(`${p.id}/${m.id}`);
    return bulkToggleRaw(allKeys, disable, tr("全部模型"));
  }

  async function bulkToggleRaw(keys: string[], disable: boolean, scopeName: string) {
    if (keys.length === 0) return;
    if (disable && keys.length > 3 && !window.confirm(
      tr("确认关闭「{name}」下的 {n} 个模型？关闭后模型选择器将不再显示它们。", { name: scopeName, n: keys.length }),
    )) return;
    setBulkBusy(true);
    try {
      await setManyModelsDisabled(keys, disable);
      notifyModelsDisabledChanged();
      onNotify(
        disable
          ? tr("已关闭「{name}」下的 {n} 个模型", { name: scopeName, n: keys.length })
          : tr("已开启「{name}」下的 {n} 个模型", { name: scopeName, n: keys.length }),
      );
      await onReload();
    } catch (e) {
      onError(e);
    } finally {
      setBulkBusy(false);
    }
  }

  function renderProviderItem(p: typeof providers[number]) {
    const disabledCount = p.models.filter((x) => x.disabled).length;
    return (
      <button
        key={p.id}
        type="button"
        className={`mg-list-item ${active?.id === p.id && !editing ? "on" : ""}`}
        onClick={() => {
          setSelectedId(p.id);
          setEditing(false);
        }}
      >
        <span className="mg-list-item-name">
          <span className="mg-item-title">{p.id}</span>
          {p.builtin && <span className="mg-tag">{tr("内置")}</span>}
        </span>
        <span className="mg-list-item-desc">
          {p.baseUrl || p.api || tr("未设置 baseUrl")}
          <br />
          <span className="mg-nowrap">{tr("{n} 个模型", { n: p.modelCount })}</span>
          {disabledCount > 0 && (
            <>
              {" · "}
              <span className="mg-nowrap">{tr("{d} 个已关闭", { d: disabledCount })}</span>
            </>
          )}
        </span>
      </button>
    );
  }

  async function save() {
    try {
      JSON.parse(raw);
    } catch (e) {
      onError(new Error(tr("JSON 解析失败：{error}", { error: errMsg(e) })));
      return;
    }
    setSaving(true);
    try {
      await saveManageModels(raw, m.mtime);
      setEditing(false);
      onNotify(tr("models.json 已保存，重启 RPC host 或新会话后生效"));
      await onReload();
    } catch (e) {
      onError(e);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mg-page">
      <div className="set-page-intro">
        {tr("自定义 provider 来自用户级 models.json；内置 provider 来自 pi 的模型目录缓存 models-store.json（只读，共 {n} 个模型）。关闭的模型不会出现在模型选择器和默认模型候选中。", { n: m.storeCount })}
      </div>
      <div className="mg-toolbar">
        <span className="mg-path" title={m.path}>{m.path}</span>
        {!m.exists && <span className="set-file-tag new">{tr("未创建")}</span>}
        <span className="mg-spacer" />
        {!editing && (
          <>
            <button
              type="button"
              className="set-mini-btn"
              disabled={bulkBusy || providers.every((p) => p.models.every((m) => !m.disabled))}
              onClick={() => void bulkToggleAll(false)}
            >
              {tr("全部开启")}
            </button>
            <button
              type="button"
              className="set-mini-btn"
              disabled={bulkBusy || providers.every((p) => p.models.every((m) => m.disabled))}
              onClick={() => void bulkToggleAll(true)}
            >
              {tr("全部关闭")}
            </button>
            <button type="button" className="set-mini-btn" onClick={startEdit}>
              {tr("编辑 JSON")}
            </button>
          </>
        )}
      </div>
      {m.error && (
        <div className="set-banner warn">
          {tr("models.json 解析失败：{error}。可以点「编辑 JSON」修复后保存。", { error: m.error })}
        </div>
      )}
      <div className="mg-split">
        <div className="mg-side">
          <div className="mg-side-list">
            {customProviders.length > 0 && (
              <div className="mg-list-group">{tr("自定义（models.json）")}</div>
            )}
            {customProviders.map(renderProviderItem)}
            {builtinProviders.length > 0 && (
              <div className="mg-list-group">{tr("内置（pi 模型目录）")}</div>
            )}
            {builtinProviders.map(renderProviderItem)}
            {providers.length === 0 && <div className="mg-empty">{tr("models.json 中没有配置 provider。")}</div>}
          </div>
        </div>
        <div className="mg-detail">
          {editing ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{tr("编辑 models.json")}</span>
              </div>
              <textarea
                className="mg-json"
                value={raw}
                spellCheck={false}
                aria-label={tr("models.json 内容")}
                onChange={(e) => setRaw(e.target.value)}
              />
              <div className="mg-actions">
                <button type="button" className="btn primary" disabled={saving} onClick={() => void save()}>
                  {saving ? tr("保存中…") : tr("保存 JSON")}
                </button>
                <button type="button" className="btn" disabled={saving} onClick={() => setEditing(false)}>
                  {tr("取消")}
                </button>
                <span className="mg-muted">
                  {tr("保存前会校验 providers 与每个模型的 id；原文件会备份为 models.json.bak。")}
                </span>
              </div>
            </>
          ) : active ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{active.id}</span>
                {active.builtin && <span className="mg-tag">{tr("内置")}</span>}
                {active.api && <span className="mg-tag">{active.api}</span>}
                <span className="mg-tag">{tr("{n} 个模型", { n: active.modelCount })}</span>
                {active.compatKeys.length > 0 && (
                  <span className="mg-tag" title={active.compatKeys.join(", ")}>
                    {tr("compat {n} 项", { n: active.compatKeys.length })}
                  </span>
                )}
                <span className="mg-spacer" />
                {!active.builtin && (
                  <span className={`mg-pill ${active.hasApiKey ? "ok" : "warn"}`}>
                    {active.hasApiKey ? tr("API Key 已配置") : tr("未配置 API Key")}
                  </span>
                )}
                <button
                  type="button"
                  className="set-mini-btn"
                  disabled={bulkBusy || active.models.every((m) => !m.disabled)}
                  onClick={() => void bulkToggleProvider(false)}
                >
                  {tr("全部开启")}
                </button>
                <button
                  type="button"
                  className="set-mini-btn"
                  disabled={bulkBusy || active.models.every((m) => m.disabled)}
                  onClick={() => void bulkToggleProvider(true)}
                >
                  {tr("全部关闭")}
                </button>
              </div>
              {active.baseUrl && <div className="mg-detail-path">{active.baseUrl}</div>}
              {active.builtin && (
                <div className="mg-muted">
                  {tr("内置模型来自 pi 的模型目录缓存（models-store.json），只读；可单独关闭不需要的模型。")}
                </div>
              )}
              <div className="mg-model-list">
                {[...active.models]
                  .sort((a, b) => Number(a.disabled) - Number(b.disabled))
                  .map((model) => {
                  const key = `${active.id}/${model.id}`;
                  const busy = bulkBusy || busyKey === key;
                  return (
                    <div className={`mg-model-row ${model.disabled ? "off" : ""}`} key={model.id}>
                      <div className="mg-model-main">
                        <div className="mg-model-title-line">
                          <span className="mg-model-name">{model.name || model.id}</span>
                          {model.disabled && <span className="mg-tag">{tr("已关闭")}</span>}
                          <span className="mg-model-id">{model.id}</span>
                        </div>
                        <div className="mg-model-tags">
                          {model.contextWindow !== null && (
                            <span className="mg-tag">{tr("上下文 {n}", { n: formatTokens(model.contextWindow) })}</span>
                          )}
                          {model.maxTokens !== null && (
                            <span className="mg-tag">{tr("输出 {n}", { n: formatTokens(model.maxTokens) })}</span>
                          )}
                          {model.reasoning === true && <span className="mg-tag">thinking</span>}
                          {model.input.includes("image") && <span className="mg-tag">image</span>}
                          {model.cost && (model.cost.input !== null || model.cost.output !== null) && (
                            <span className="mg-tag">
                              ${model.cost.input ?? "–"} / ${model.cost.output ?? "–"} /M
                            </span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`set-switch mg-model-switch ${model.disabled ? "" : "on"}`}
                        role="switch"
                        aria-checked={!model.disabled}
                        aria-label={model.disabled
                          ? tr("启用模型 {model}", { model: key })
                          : tr("关闭模型 {model}", { model: key })}
                        title={model.disabled
                          ? tr("启用模型 {model}", { model: key })
                          : tr("关闭模型 {model}", { model: key })}
                        disabled={busy}
                        onClick={() => void toggleModel(active.id, model.id, !model.disabled)}
                      >
                        <span className="set-switch-knob" />
                      </button>
                    </div>
                  );
                })}
                {active.models.length === 0 && <div className="mg-empty">{tr("该 provider 尚未配置模型")}</div>}
                <div className="mg-model-hint">{tr("开关开启表示模型可用；关闭后仅从 Pi Station 的模型选择器与默认模型候选中隐藏，不修改 models.json。")}</div>
              </div>
            </>
          ) : (
            <div className="mg-empty">{tr("从左侧选择一个 provider，或点击「编辑 JSON」添加。")}</div>
          )}
        </div>
      </div>
    </div>
  );
}

// ===== 子代理 =====

function AgentsPanel({ cwd, data, onNotify, onError, onReload }: PanelProps) {
  const tr = useT();
  const agents = data.agents;
  const first = agents[0] ?? null;
  const [filter, setFilter] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(first?.key ?? null);
  const [draft, setDraft] = useState(first?.content ?? "");
  const [dirty, setDirty] = useState(false);
  const [creating, setCreating] = useState<{ scope: ConfigScope } | null>(null);
  const [busy, setBusy] = useState(false);

  const selected = agents.find((a) => a.key === selectedKey) ?? null;
  const q = filter.trim().toLowerCase();
  const shown = q
    ? agents.filter((a) => (a.name + " " + a.description + " " + (a.package ?? "")).toLowerCase().includes(q))
    : agents;

  function pick(a: ManageAgentInfo) {
    setCreating(null);
    setSelectedKey(a.key);
    setDraft(a.content);
    setDirty(false);
  }

  function startCreate() {
    setSelectedKey(null);
    setCreating({ scope: "user" });
    setDraft(AGENT_TEMPLATE);
    setDirty(true);
  }

  function cancelCreate() {
    setCreating(null);
    if (selected) pick(selected);
    else if (first) pick(first);
  }

  async function save() {
    if (!creating && (!selected || !selected.editable)) return;
    const scope: ConfigScope = creating
      ? creating.scope
      : selected!.source === "project"
        ? "project"
        : "user";
    if (scope === "project" && !cwd) {
      onError(new Error(tr("当前没有项目目录，无法写入项目级子代理")));
      return;
    }
    const name = frontmatterName(draft);
    if (!name) {
      onError(new Error(tr("frontmatter 缺少 name 字段")));
      return;
    }
    setBusy(true);
    try {
      const res = await saveManageAgent({
        scope,
        cwd,
        file: creating ? `${name}.md` : selected!.file,
        content: draft,
        baseMtime: creating ? null : selected!.mtime,
      });
      const savedFile = typeof res.file === "string" ? res.file : "";
      const fresh = await onReload();
      const hit = fresh?.agents.find((a) => a.source === scope && a.file === savedFile) ?? null;
      if (hit) pick(hit);
      onNotify(tr("子代理「{name}」已保存，重启 RPC host 或新会话后生效", { name }));
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!selected || !selected.editable) return;
    const scope: ConfigScope = selected.source === "project" ? "project" : "user";
    if (!window.confirm(tr("删除子代理「{name}」？原文件会备份为 {file}.bak。", { name: selected.name, file: selected.file }))) return;
    setBusy(true);
    try {
      await deleteManageAgent({ scope, cwd, file: selected.file });
      onNotify(tr("已删除子代理「{name}」", { name: selected.name }));
      const fresh = await onReload();
      const next = fresh?.agents[0] ?? null;
      if (next) pick(next);
      else {
        setSelectedKey(null);
        setDraft("");
        setDirty(false);
      }
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  }

  const readOnly = !creating && (!selected || !selected.editable);

  return (
    <div className="mg-page">
      <div className="set-page-intro">
        {tr("子代理来自 ~/.pi/agent/agents、当前项目的 .pi/agents 以及已安装包内置的 agents/。用户级与项目级可直接编辑。")}
      </div>
      <div className="mg-toolbar">
        <span className="mg-muted">{tr("共 {n} 个", { n: agents.length })}</span>
        <span className="mg-spacer" />
        <button type="button" className="set-mini-btn" onClick={startCreate}>
          <PlusIcon size={13} />
          {tr("新建子代理")}
        </button>
      </div>
      <div className="mg-split">
        <div className="mg-side">
          <input
            className="mg-search"
            value={filter}
            placeholder={tr("筛选子代理…")}
            aria-label={tr("筛选子代理")}
            onChange={(e) => setFilter(e.target.value)}
          />
          <div className="mg-side-list">
            {shown.length === 0 && <div className="mg-empty">{tr("没有匹配的子代理")}</div>}
            {shown.map((a) => (
              <button
                key={a.key}
                type="button"
                className={`mg-list-item ${!creating && a.key === selectedKey ? "on" : ""}`}
                onClick={() => pick(a)}
              >
                <span className="mg-list-item-name">
                  <span className="mg-item-title">{a.name}</span>
                  <span className="mg-tag">{sourceText(a.source, tr)}</span>
                </span>
                <span className="mg-list-item-desc">{a.description || tr("（无描述）")}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="mg-detail">
          {creating ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{tr("新建子代理")}</span>
                <span className="mg-spacer" />
                <div className="set-seg" role="group" aria-label={tr("保存位置")}>
                  <button
                    type="button"
                    className={creating.scope === "user" ? "on" : ""}
                    onClick={() => setCreating({ scope: "user" })}
                  >
                    {tr("用户级")}
                  </button>
                  <button
                    type="button"
                    className={creating.scope === "project" ? "on" : ""}
                    disabled={!cwd}
                    onClick={() => setCreating({ scope: "project" })}
                  >
                    {tr("项目级")}
                  </button>
                </div>
              </div>
              <textarea
                className="mg-json"
                value={draft}
                spellCheck={false}
                aria-label={tr("子代理 Markdown 内容")}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setDirty(true);
                }}
              />
              <div className="mg-actions">
                <button type="button" className="btn primary" disabled={busy} onClick={() => void save()}>
                  {busy ? tr("保存中…") : tr("保存")}
                </button>
                <button type="button" className="btn" disabled={busy} onClick={cancelCreate}>
                  {tr("取消")}
                </button>
                <span className="mg-muted">{tr("frontmatter 必填 name 与 description；文件名默认取 name.md。")}</span>
              </div>
            </>
          ) : selected ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{selected.name}</span>
                <span className="mg-tag">{detailSourceText(selected.source, tr, selected.package)}</span>
                {selected.model && <span className="mg-tag">model: {selected.model}</span>}
                {selected.tools && <span className="mg-tag">tools: {selected.tools}</span>}
              </div>
              <div className="mg-detail-path">{selected.path}</div>
              <textarea
                className="mg-json"
                value={draft}
                spellCheck={false}
                readOnly={readOnly}
                aria-label={tr("子代理 Markdown 内容")}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setDirty(true);
                }}
              />
              <div className="mg-actions">
                {!readOnly ? (
                  <>
                    <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => void save()}>
                      {busy ? tr("保存中…") : tr("保存")}
                    </button>
                    <button type="button" className="btn" disabled={busy} onClick={() => void remove()}>
                      <TrashIcon size={13} />
                      {tr("删除")}
                    </button>
                    {dirty && <span className="set-dirty">{tr("未保存")}</span>}
                  </>
                ) : (
                  <span className="mg-muted">{tr("包内置子代理为只读；请到对应包源码中修改。")}</span>
                )}
              </div>
            </>
          ) : (
            <div className="mg-empty">{tr("从左侧选择一个子代理查看或编辑，或点击 + 新建。")}</div>
          )}
        </div>
      </div>
    </div>
  );
}

// ===== MCP =====

function McpPanel({ cwd, data, onNotify, onError, onReload }: PanelProps) {
  const tr = useT();
  const project = data.mcp.project;
  const [scope, setScope] = useState<ConfigScope>("user");
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<"view" | "json" | "add">("view");
  const [jsonDraft, setJsonDraft] = useState("");
  const [newName, setNewName] = useState("");
  const [newType, setNewType] = useState<"stdio" | "http">("stdio");
  const [newCommand, setNewCommand] = useState("");
  const [newUrl, setNewUrl] = useState("");
  const [newArgs, setNewArgs] = useState("");
  const [newDesc, setNewDesc] = useState("");

  const effectiveScope: ConfigScope = scope === "project" && project ? "project" : "user";
  const cur = effectiveScope === "project" && project ? project : data.mcp.user;
  const servers = Object.entries(cur.mcpServers);
  const [selectedName, setSelectedName] = useState<string | null>(servers[0]?.[0] ?? null);

  const q = filter.trim().toLowerCase();
  const shownServers = q
    ? servers.filter(([name, cfg]) => {
        const text = [name, cfg.command, cfg.url, cfg.description].filter((x) => typeof x === "string").join(" ");
        return text.toLowerCase().includes(q);
      })
    : servers;
  const selectedCfg = selectedName && cur.mcpServers[selectedName] ? cur.mcpServers[selectedName] : null;

  function switchScope(next: ConfigScope) {
    if (next === "project" && !project) return;
    setScope(next);
    setMode("view");
    setFilter("");
    const target = next === "project" && project ? project : data.mcp.user;
    setSelectedName(Object.keys(target.mcpServers)[0] ?? null);
  }

  function persist(next: Record<string, unknown>, msg: string) {
    setBusy(true);
    return saveManageMcp({ scope: effectiveScope, cwd, settings: next, baseMtime: cur.mtime })
      .then(async () => {
        setMode("view");
        onNotify(msg);
        await onReload();
      })
      .catch((e) => onError(e))
      .finally(() => setBusy(false));
  }

  function setServerEnabled(name: string, enabled: boolean) {
    const base = cloneJson(cur.settings);
    const map = isRecord(base.mcpServers) ? { ...base.mcpServers } : {};
    const cfg = isRecord(map[name]) ? { ...map[name] } : {};
    if (enabled) delete cfg.enabled;
    else cfg.enabled = false;
    map[name] = cfg;
    base.mcpServers = map;
    void persist(
      base,
      enabled
        ? tr("已启用服务器「{name}」，重启 RPC host 或 /reload 后生效", { name })
        : tr("已停用服务器「{name}」，重启 RPC host 或 /reload 后生效", { name }),
    );
  }

  function setServerExposure(name: string, exposure: string) {
    const base = cloneJson(cur.settings);
    const map = isRecord(base.mcpServers) ? { ...base.mcpServers } : {};
    const cfg = isRecord(map[name]) ? { ...map[name] } : {};
    cfg.exposure = exposure;
    map[name] = cfg;
    base.mcpServers = map;
    void persist(base, tr("已更新服务器「{name}」的工具暴露方式", { name }));
  }

  function removeServer(name: string) {
    if (!window.confirm(tr("从 {scope} mcp.json 中移除服务器「{name}」？", {
      scope: effectiveScope === "project" ? tr("项目级") : tr("用户级"),
      name,
    }))) return;
    const remaining = Object.keys(cur.mcpServers).filter((n) => n !== name);
    setSelectedName(remaining[0] ?? null);
    const base = cloneJson(cur.settings);
    const map = isRecord(base.mcpServers) ? { ...base.mcpServers } : {};
    delete map[name];
    base.mcpServers = map;
    void persist(base, tr("已移除服务器「{name}」", { name }));
  }

  function startEditJson() {
    setJsonDraft(cur.raw || JSON.stringify({ mcpServers: {} }, null, 2) + "\n");
    setMode("json");
  }

  async function saveJson() {
    try {
      JSON.parse(jsonDraft);
    } catch (e) {
      onError(new Error(tr("JSON 解析失败：{error}", { error: errMsg(e) })));
      return;
    }
    setBusy(true);
    try {
      await saveManageMcp({ scope: effectiveScope, cwd, raw: jsonDraft, baseMtime: cur.mtime });
      setMode("view");
      onNotify(tr("mcp.json 已保存，重启 RPC host 或 /reload 后生效"));
      await onReload();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  }

  function addServer() {
    const name = newName.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      onError(new Error(tr("服务器名只能包含字母、数字、_ 和 -")));
      return;
    }
    if (cur.mcpServers[name]) {
      onError(new Error(tr("已存在同名服务器「{name}」", { name })));
      return;
    }
    const cfg: Record<string, unknown> = {};
    if (newType === "stdio") {
      const command = newCommand.trim();
      if (!command) {
        onError(new Error(tr("请填写 command")));
        return;
      }
      cfg.command = command;
      const args = newArgs.trim() ? newArgs.trim().split(/\s+/) : [];
      if (args.length > 0) cfg.args = args;
    } else {
      const url = newUrl.trim();
      if (!url) {
        onError(new Error(tr("请填写 url")));
        return;
      }
      cfg.url = url;
    }
    if (newDesc.trim()) cfg.description = newDesc.trim();
    const base = cloneJson(cur.settings);
    const map = isRecord(base.mcpServers) ? { ...base.mcpServers } : {};
    map[name] = cfg;
    base.mcpServers = map;
    setBusy(true);
    void saveManageMcp({ scope: effectiveScope, cwd, settings: base, baseMtime: cur.mtime })
      .then(async () => {
        setNewName("");
        setNewCommand("");
        setNewUrl("");
        setNewArgs("");
        setNewDesc("");
        setSelectedName(name);
        setMode("view");
        onNotify(tr("已添加 MCP 服务器「{name}」，重启 RPC host 或 /reload 后生效", { name }));
        await onReload();
      })
      .catch((e) => onError(e))
      .finally(() => setBusy(false));
  }

  return (
    <div className="mg-page">
      <div className="set-page-intro">
        {tr("MCP 服务器来自用户级 ~/.pi/agent/mcp.json 与当前项目的 .pi/mcp.json；项目条目可覆盖同名用户级条目。")}
      </div>
      <div className="mg-toolbar">
        <div className="set-seg" role="group" aria-label={tr("配置作用域")}>
          <button type="button" className={effectiveScope === "user" ? "on" : ""} onClick={() => switchScope("user")}>
            {tr("用户级")}
          </button>
          <button
            type="button"
            className={effectiveScope === "project" ? "on" : ""}
            disabled={!cwd || !project}
            onClick={() => switchScope("project")}
          >
            {tr("项目级")}
          </button>
        </div>
        <span className="mg-path" title={cur.path}>{cur.path}</span>
        {!cur.exists && <span className="set-file-tag new">{tr("未创建")}</span>}
        <span className="mg-spacer" />
        {mode === "view" && (
          <>
            <button type="button" className="set-mini-btn" onClick={() => setMode("add")} disabled={busy}>
              <PlusIcon size={13} />
              {tr("添加服务器")}
            </button>
            <button type="button" className="set-mini-btn" onClick={startEditJson} disabled={busy}>
              {tr("编辑 JSON")}
            </button>
          </>
        )}
      </div>
      {cur.error && (
        <div className="set-banner warn">
          {tr("mcp.json 解析失败：{error}。可以点「编辑 JSON」修复后保存。", { error: cur.error })}
        </div>
      )}
      <div className="mg-split">
        <div className="mg-side">
          <input
            className="mg-search"
            value={filter}
            placeholder={tr("筛选服务器…")}
            aria-label={tr("筛选服务器")}
            onChange={(e) => setFilter(e.target.value)}
          />
          <div className="mg-side-list">
            {shownServers.length === 0 && (
              <div className="mg-empty">
                {servers.length === 0 ? tr("该作用域尚未配置 MCP 服务器。") : tr("没有匹配的服务器")}
              </div>
            )}
            {shownServers.map(([name, cfg]) => {
              const enabled = cfg.enabled !== false;
              const isHttp = typeof cfg.url === "string";
              const detail = isHttp
                ? typeof cfg.url === "string" ? cfg.url : ""
                : [typeof cfg.command === "string" ? cfg.command : "", ...(Array.isArray(cfg.args) ? cfg.args.filter((x): x is string => typeof x === "string") : [])].join(" ");
              return (
                <button
                  key={name}
                  type="button"
                  className={`mg-list-item ${mode === "view" && name === selectedName ? "on" : ""}`}
                  onClick={() => {
                    setSelectedName(name);
                    setMode("view");
                  }}
                >
                  <span className="mg-list-item-name">
                    <span className="mg-item-title">{name}</span>
                    <span className="mg-tag">{isHttp ? "http" : "stdio"}</span>
                    {!enabled && <span className="mg-pill warn">{tr("已停用")}</span>}
                  </span>
                  <span className="mg-list-item-desc">{detail || tr("（无描述）")}</span>
                </button>
              );
            })}
          </div>
        </div>
        <div className="mg-detail">
          {mode === "json" ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{tr("编辑 mcp.json")}</span>
              </div>
              <textarea
                className="mg-json"
                value={jsonDraft}
                spellCheck={false}
                aria-label={tr("mcp.json 内容")}
                onChange={(e) => setJsonDraft(e.target.value)}
              />
              <div className="mg-actions">
                <button type="button" className="btn primary" disabled={busy} onClick={() => void saveJson()}>
                  {busy ? tr("保存中…") : tr("保存 JSON")}
                </button>
                <button type="button" className="btn" disabled={busy} onClick={() => setMode("view")}>
                  {tr("取消")}
                </button>
                <span className="mg-muted">{tr("可编辑环境变量、headers、OAuth 等高级字段；原文件会备份为 mcp.json.bak。")}</span>
              </div>
            </>
          ) : mode === "add" ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{tr("添加服务器")}</span>
              </div>
              <div className="mg-form">
                <label htmlFor="mg-mcp-name">{tr("名称")}</label>
                <input
                  id="mg-mcp-name"
                  value={newName}
                  placeholder={tr("例如 filesystem")}
                  onChange={(e) => setNewName(e.target.value)}
                />
                <label>{tr("传输方式")}</label>
                <div className="set-seg" role="group" aria-label={tr("传输方式")}>
                  <button type="button" className={newType === "stdio" ? "on" : ""} onClick={() => setNewType("stdio")}>
                    stdio
                  </button>
                  <button type="button" className={newType === "http" ? "on" : ""} onClick={() => setNewType("http")}>
                    http
                  </button>
                </div>
                {newType === "stdio" ? (
                  <>
                    <label htmlFor="mg-mcp-cmd">{tr("命令")}</label>
                    <input
                      id="mg-mcp-cmd"
                      value={newCommand}
                      placeholder={tr("例如 npx")}
                      onChange={(e) => setNewCommand(e.target.value)}
                    />
                    <label htmlFor="mg-mcp-args">{tr("参数")}</label>
                    <input
                      id="mg-mcp-args"
                      value={newArgs}
                      placeholder={tr("空格分隔，例如 -y @modelcontextprotocol/server-filesystem .")}
                      onChange={(e) => setNewArgs(e.target.value)}
                    />
                  </>
                ) : (
                  <>
                    <label htmlFor="mg-mcp-url">URL</label>
                    <input
                      id="mg-mcp-url"
                      value={newUrl}
                      placeholder="https://example.com/mcp"
                      onChange={(e) => setNewUrl(e.target.value)}
                    />
                  </>
                )}
                <label htmlFor="mg-mcp-desc">{tr("描述")}</label>
                <input
                  id="mg-mcp-desc"
                  value={newDesc}
                  placeholder={tr("可选，帮助模型了解该服务器提供什么")}
                  onChange={(e) => setNewDesc(e.target.value)}
                />
              </div>
              <div className="mg-actions">
                <button type="button" className="btn primary" disabled={busy} onClick={addServer}>
                  {tr("添加")}
                </button>
                <button type="button" className="btn" disabled={busy} onClick={() => setMode("view")}>
                  {tr("取消")}
                </button>
                <span className="mg-muted">{tr("环境变量、headers、OAuth 等高级字段可通过「编辑 JSON」配置。")}</span>
              </div>
            </>
          ) : selectedCfg ? (
            (() => {
              const cfg = selectedCfg;
              const name = selectedName!;
              const enabled = cfg.enabled !== false;
              const isHttp = typeof cfg.url === "string";
              const exposure = typeof cfg.exposure === "string" && cfg.exposure ? cfg.exposure : "codemode";
              const cmd = typeof cfg.command === "string" ? cfg.command : "";
              const args = Array.isArray(cfg.args) ? cfg.args.filter((x): x is string => typeof x === "string") : [];
              const url = typeof cfg.url === "string" ? cfg.url : "";
              const desc = typeof cfg.description === "string" ? cfg.description : "";
              return (
                <>
                  <div className="mg-detail-head">
                    <span className="mg-detail-title">{name}</span>
                    <span className="mg-tag">{isHttp ? "http" : "stdio"}</span>
                    <span className={`mg-pill ${enabled ? "ok" : "warn"}`}>{enabled ? tr("已启用") : tr("已停用")}</span>
                    <span className="mg-spacer" />
                    <label className="mg-toggle-row">
                      <span className="mg-muted">{tr("启用")}</span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={enabled}
                        aria-label={tr("启用 {name}", { name })}
                        className={`set-switch ${enabled ? "on" : ""}`}
                        disabled={busy}
                        onClick={() => setServerEnabled(name, !enabled)}
                      >
                        <span className="set-switch-knob" />
                      </button>
                    </label>
                  </div>
                  <div className="mg-detail-path">{isHttp ? url : [cmd, ...args].join(" ")}</div>
                  {desc && <div className="mg-muted">{desc}</div>}
                  <div className="mg-field-row">
                    <span className="mg-field-label">{tr("工具暴露")}</span>
                    <div className="mg-select-wrap">
                      <SettingSelect
                        value={exposure}
                        options={
                          EXPOSURE_OPTIONS.some((o) => o.value === exposure)
                            ? EXPOSURE_OPTIONS
                            : [...EXPOSURE_OPTIONS, { value: exposure, label: exposure }]
                        }
                        onChange={(v) => setServerExposure(name, v)}
                        ariaLabel={tr("{name} 的工具暴露方式", { name })}
                        disabled={busy}
                      />
                    </div>
                  </div>
                  <div className="mg-actions">
                    <button type="button" className="btn" disabled={busy} onClick={() => removeServer(name)}>
                      <TrashIcon size={13} />
                      {tr("移除")}
                    </button>
                    <span className="mg-muted">{tr("修改后需重启 RPC host 或 /reload 生效。")}</span>
                  </div>
                </>
              );
            })()
          ) : (
            <div className="mg-empty">{tr("从左侧选择一个 MCP 服务器查看详情，或点击「添加服务器」。")}</div>
          )}
        </div>
      </div>
    </div>
  );
}

// ===== 技能 =====

function SkillsPanel({ cwd, data, onNotify, onError, onReload }: PanelProps) {
  const tr = useT();
  const skills = data.skills;
  const first = skills[0] ?? null;
  const [filter, setFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState<"all" | "user" | "agents" | "project" | "package">("all");
  const [selectedPath, setSelectedPath] = useState<string | null>(first?.path ?? null);
  const [content, setContent] = useState("");
  const [contentMtime, setContentMtime] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [dirty, setDirty] = useState(false);
  const [loadingContent, setLoadingContent] = useState(Boolean(first));
  const [viewMode, setViewMode] = useState<"preview" | "raw">("preview");
  const [creating, setCreating] = useState<{ scope: ConfigScope } | null>(null);
  const [busy, setBusy] = useState(false);
  const reqRef = useRef(0);

  const selected = skills.find((s) => s.path === selectedPath) ?? null;
  const q = filter.trim().toLowerCase();
  const shown = skills.filter((s) => {
    if (sourceFilter !== "all" && s.source !== sourceFilter) return false;
    if (!q) return true;
    return (s.name + " " + s.description + " " + (s.package ?? "")).toLowerCase().includes(q);
  });

  async function pick(s: ManageSkillInfo) {
    setCreating(null);
    setSelectedPath(s.path);
    setViewMode("preview");
    setDraft("");
    setDirty(false);
    setContent("");
    setContentMtime(null);
    const ticket = ++reqRef.current;
    setLoadingContent(true);
    try {
      const f = await fetchManageFile(s.path, cwd);
      if (reqRef.current !== ticket) return;
      setContent(f.content);
      setDraft(f.content);
      setContentMtime(f.mtime);
    } catch (e) {
      onError(e);
    } finally {
      if (reqRef.current === ticket) setLoadingContent(false);
    }
  }

  useEffect(() => {
    if (first) void pick(first);
    // 仅在面板首次挂载时自动加载第一项
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function startCreate() {
    reqRef.current += 1;
    setSelectedPath(null);
    setCreating({ scope: "user" });
    setDraft(SKILL_TEMPLATE);
    setDirty(true);
    setLoadingContent(false);
  }

  function cancelCreate() {
    setCreating(null);
    setViewMode("preview");
    if (selected) void pick(selected);
    else if (first) void pick(first);
    else {
      setSelectedPath(null);
      setContent("");
      setDraft("");
      setDirty(false);
    }
  }

  async function save() {
    if (!creating && (!selected || !selected.editable)) return;
    const scope: ConfigScope | null = creating
      ? creating.scope
      : selected && selected.editable
        ? selected.source === "user" ? "user" : "project"
        : null;
    if (!scope) return;
    if (scope === "project" && !cwd) {
      onError(new Error(tr("当前没有项目目录，无法写入项目级技能")));
      return;
    }
    const name = creating ? frontmatterName(draft) : selected!.name;
    if (!name) {
      onError(new Error(tr("frontmatter 缺少 name 字段")));
      return;
    }
    setBusy(true);
    try {
      await saveManageSkill({
        scope,
        cwd,
        name,
        content: draft,
        baseMtime: creating ? null : contentMtime,
      });
      onNotify(tr("技能「{name}」已保存，/reload 或新会话后生效", { name }));
      const fresh = await onReload();
      const hit = fresh?.skills.find((s) => s.source === scope && s.name === name) ?? null;
      setCreating(null);
      if (hit) await pick(hit);
      else setSelectedPath(null);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!selected || !selected.editable) return;
    const scope: ConfigScope = selected.source === "user" ? "user" : "project";
    if (!window.confirm(tr("删除技能「{name}」？整个技能目录及附带文件都会删除（SKILL.md 会备份为 .bak）。", { name: selected.name }))) return;
    setBusy(true);
    try {
      await deleteManageSkill({ scope, cwd, name: selected.name });
      onNotify(tr("已删除技能「{name}」", { name: selected.name }));
      const fresh = await onReload();
      const next = fresh?.skills[0] ?? null;
      if (next) await pick(next);
      else {
        setSelectedPath(null);
        setContent("");
        setDraft("");
        setDirty(false);
      }
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  }

  const canEdit = creating !== null || Boolean(selected && selected.editable);

  return (
    <div className="mg-page">
      <div className="set-page-intro">
        {tr("技能来自用户/项目技能目录与已安装包内置的 skills/。可编辑用户级 ~/.pi/agent/skills 与项目级 <cwd>/.pi/skills 中的技能。")}
      </div>
      <div className="mg-toolbar">
        <div className="set-seg" role="group" aria-label={tr("来源筛选")}>
          {(["all", "user", "agents", "project", "package"] as const).map((key) => (
            <button
              key={key}
              type="button"
              className={sourceFilter === key ? "on" : ""}
              onClick={() => setSourceFilter(key)}
            >
              {key === "all"
                ? tr("全部")
                : key === "user"
                  ? tr("用户级")
                  : key === "agents"
                    ? tr("标准目录")
                    : key === "project"
                      ? tr("项目级")
                      : tr("包")}
            </button>
          ))}
        </div>
        <span className="mg-muted">{tr("共 {n} 个", { n: skills.length })}</span>
        <span className="mg-spacer" />
        <button type="button" className="set-mini-btn" onClick={startCreate}>
          <PlusIcon size={13} />
          {tr("新建技能")}
        </button>
      </div>
      <div className="mg-split">
        <div className="mg-side">
          <input
            className="mg-search"
            value={filter}
            placeholder={tr("筛选技能…")}
            aria-label={tr("筛选技能")}
            onChange={(e) => setFilter(e.target.value)}
          />
          <div className="mg-side-list">
            {shown.length === 0 && <div className="mg-empty">{tr("没有匹配的技能")}</div>}
            {shown.map((s) => (
              <button
                key={s.path}
                type="button"
                className={`mg-list-item ${!creating && s.path === selectedPath ? "on" : ""}`}
                onClick={() => void pick(s)}
              >
                <span className="mg-list-item-name">
                  <span className="mg-item-title">{s.name}</span>
                  <span className="mg-tag">{sourceText(s.source, tr)}</span>
                </span>
                <span className="mg-list-item-desc">{s.description || tr("（无描述）")}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="mg-detail">
          {creating ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{tr("新建技能")}</span>
                <span className="mg-spacer" />
                <div className="set-seg" role="group" aria-label={tr("保存位置")}>
                  <button
                    type="button"
                    className={creating.scope === "user" ? "on" : ""}
                    onClick={() => setCreating({ scope: "user" })}
                  >
                    {tr("用户级")}
                  </button>
                  <button
                    type="button"
                    className={creating.scope === "project" ? "on" : ""}
                    disabled={!cwd}
                    onClick={() => setCreating({ scope: "project" })}
                  >
                    {tr("项目级")}
                  </button>
                </div>
              </div>
              <textarea
                className="mg-json"
                value={draft}
                spellCheck={false}
                aria-label={tr("SKILL.md 内容")}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setDirty(true);
                }}
              />
              <div className="mg-actions">
                <button type="button" className="btn primary" disabled={busy} onClick={() => void save()}>
                  {busy ? tr("保存中…") : tr("保存")}
                </button>
                <button type="button" className="btn" disabled={busy} onClick={cancelCreate}>
                  {tr("取消")}
                </button>
                <span className="mg-muted">
                  {tr("frontmatter 的 name 需为小写字母、数字和连字符，且作为技能目录名；description 用于模型路由。")}
                </span>
              </div>
            </>
          ) : selected ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{selected.name}</span>
                <span className="mg-tag">{detailSourceText(selected.source, tr, selected.package)}</span>
                {selected.disableModelInvocation && <span className="mg-tag">{tr("仅手动 /skill 调用")}</span>}
                <span className="mg-spacer" />
                <div className="set-seg" role="group" aria-label={tr("内容视图")}>
                  <button
                    type="button"
                    className={viewMode === "preview" ? "on" : ""}
                    onClick={() => setViewMode("preview")}
                  >
                    {tr("预览")}
                  </button>
                  <button
                    type="button"
                    className={viewMode === "raw" ? "on" : ""}
                    onClick={() => setViewMode("raw")}
                  >
                    {canEdit ? tr("编辑") : tr("源码")}
                  </button>
                </div>
              </div>
              <div className="mg-detail-path">{selected.path}</div>
              {loadingContent ? (
                <div className="mg-empty">{tr("正在读取 SKILL.md…")}</div>
              ) : viewMode === "preview" ? (
                <div className="mg-md">
                  {(draft || content).trim() ? (
                    <Markdown text={draft || content} />
                  ) : (
                    <div className="mg-empty">{tr("（空文件）")}</div>
                  )}
                </div>
              ) : canEdit ? (
                <textarea
                  className="mg-json"
                  value={draft}
                  spellCheck={false}
                  aria-label={tr("SKILL.md 内容")}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    setDirty(true);
                  }}
                />
              ) : (
                <pre className="mg-pre">{content || tr("（空文件）")}</pre>
              )}
              <div className="mg-actions">
                {canEdit ? (
                  <>
                    <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => void save()}>
                      {busy ? tr("保存中…") : tr("保存")}
                    </button>
                    {!creating && (
                      <button type="button" className="btn" disabled={busy} onClick={() => void remove()}>
                        <TrashIcon size={13} />
                        {tr("删除")}
                      </button>
                    )}
                    {dirty && <span className="set-dirty">{tr("未保存")}</span>}
                  </>
                ) : (
                  <span className="mg-muted">{tr("该技能为只读（来自标准目录或包内置）；可复制内容后在用户级新建。")}</span>
                )}
              </div>
            </>
          ) : (
            <div className="mg-empty">{tr("从左侧选择一个技能查看内容，或点击「新建技能」。")}</div>
          )}
        </div>
      </div>
    </div>
  );
}

// ===== 插件 =====

type PluginSelection =
  | { kind: "package"; scope: ConfigScope; source: string }
  | { kind: "extension"; name: string }
  | { kind: "add" }
  | null;

function PluginsPanel({ cwd, data, onNotify, onError, onReload }: PanelProps) {
  const tr = useT();
  const firstPkg = data.plugins.user.packages[0] ?? null;
  const [cfg, setCfg] = useState<ConfigSettingsResponse | null>(null);
  const [cfgLoading, setCfgLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [selection, setSelection] = useState<PluginSelection>(
    firstPkg ? { kind: "package", scope: "user", source: firstPkg.source } : null,
  );
  const [addScope, setAddScope] = useState<ConfigScope>("user");
  const [newSource, setNewSource] = useState("");
  const [extDraft, setExtDraft] = useState("");
  const [extMtime, setExtMtime] = useState<number | null>(null);
  const [extDirty, setExtDirty] = useState(false);
  const [extLoading, setExtLoading] = useState(false);
  const [extBusy, setExtBusy] = useState(false);
  const extReqRef = useRef(0);

  const loadCfg = useCallback(async () => {
    setCfgLoading(true);
    try {
      setCfg(await fetchConfigSettings(cwd));
    } catch (e) {
      onError(e);
    } finally {
      setCfgLoading(false);
    }
  }, [cwd, onError]);

  useEffect(() => {
    void loadCfg();
    // 管理操作后 reload 会让 mtime 变化，借此重新读取 settings.json
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadCfg, data.plugins.user.mtime, data.plugins.project?.mtime]);

  function fileFor(scope: ConfigScope): ConfigFileState | null {
    if (!cfg) return null;
    return scope === "project" ? cfg.project : cfg.user;
  }

  const pkgState =
    selection?.kind === "package"
      ? selection.scope === "project"
        ? data.plugins.project
        : data.plugins.user
      : null;
  const selectedPkg =
    selection?.kind === "package"
      ? pkgState?.packages.find((p) => p.source === selection.source) ?? null
      : null;
  const selectedExt =
    selection?.kind === "extension"
      ? data.plugins.extensions.find((e) => e.name === selection.name) ?? null
      : null;

  async function removePackage(scope: ConfigScope, info: ManagePackageInfo) {
    const fs = fileFor(scope);
    if (!fs) return;
    if (!window.confirm(tr("移除包「{name}」（{source}）？只会从 settings.json 的 packages 中移除，不会删除已安装文件。", {
      name: info.name,
      source: info.source,
    }))) return;
    setBusy(`remove:${scope}:${info.source}`);
    try {
      const next = cloneJson(fs.settings);
      const arr = (Array.isArray(next.packages) ? (next.packages as unknown[]) : []).filter(
        (e) => !sameEntry(e, info.raw),
      );
      if (arr.length > 0) next.packages = arr;
      else delete next.packages;
      await saveConfigSettings({ scope, cwd, settings: next, baseMtime: fs.mtime });
      onNotify(tr("已移除包「{name}」，重启 RPC host 或新会话后生效", { name: info.name }));
      const fresh = await onReload();
      await loadCfg();
      const remain = scope === "project"
        ? fresh?.plugins.project?.packages[0] ?? null
        : fresh?.plugins.user.packages[0] ?? null;
      if (remain) setSelection({ kind: "package", scope, source: remain.source });
      else if (fresh?.plugins.user.packages[0]) {
        setSelection({ kind: "package", scope: "user", source: fresh.plugins.user.packages[0].source });
      } else setSelection(null);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(null);
    }
  }

  async function addPackage() {
    const src = newSource.trim();
    if (!src) return;
    if (addScope === "project" && !cwd) {
      onError(new Error(tr("当前没有项目目录，无法写入项目级配置")));
      return;
    }
    const fs = fileFor(addScope);
    if (!fs) return;
    const existing = Array.isArray(fs.settings.packages) ? (fs.settings.packages as unknown[]) : [];
    if (existing.some((e) => entrySource(e) === src)) {
      onError(new Error(tr("settings.json 中已存在该包：{source}", { source: src })));
      return;
    }
    setBusy("add");
    try {
      const next = cloneJson(fs.settings);
      next.packages = [...existing, src];
      await saveConfigSettings({ scope: addScope, cwd, settings: next, baseMtime: fs.mtime });
      setNewSource("");
      onNotify(tr("已添加包「{source}」，重启 RPC host 或新会话后由 pi 安装并加载", { source: src }));
      await onReload();
      await loadCfg();
      setSelection({ kind: "package", scope: addScope, source: src });
    } catch (e) {
      onError(e);
    } finally {
      setBusy(null);
    }
  }

  function selectExtension(ext: ManageExtensionInfo) {
    setSelection({ kind: "extension", name: ext.name });
    setExtDraft("");
    setExtMtime(null);
    setExtDirty(false);
    setExtLoading(true);
    const ticket = ++extReqRef.current;
    fetchManageFile(ext.path, cwd)
      .then((f) => {
        if (extReqRef.current !== ticket) return;
        setExtDraft(f.content);
        setExtMtime(f.mtime);
      })
      .catch((e) => {
        if (extReqRef.current === ticket) onError(e);
      })
      .finally(() => {
        if (extReqRef.current === ticket) setExtLoading(false);
      });
  }

  async function saveExtension(ext: ManageExtensionInfo) {
    if (extMtime === null) return;
    setExtBusy(true);
    try {
      await saveManageExtension({ file: ext.name, content: extDraft, baseMtime: extMtime });
      const f = await fetchManageFile(ext.path, cwd);
      setExtDraft(f.content);
      setExtMtime(f.mtime);
      setExtDirty(false);
      onNotify(tr("扩展「{name}」已保存，重启 RPC host 或 /reload 后生效", { name: ext.name }));
      await onReload();
    } catch (e) {
      onError(e);
    } finally {
      setExtBusy(false);
    }
  }

  const q = filter.trim().toLowerCase();
  const match = (text: string) => !q || text.toLowerCase().includes(q);
  const userPkgs = data.plugins.user.packages.filter((p) => match(`${p.name} ${p.pkgName} ${p.source}`));
  const projectPkgs = (data.plugins.project?.packages ?? []).filter((p) => match(`${p.name} ${p.pkgName} ${p.source}`));
  const exts = data.plugins.extensions.filter((e) => match(e.name));
  const totalPkgs = data.plugins.user.packages.length + (data.plugins.project?.packages.length ?? 0);
  const settingsError = cfg?.user.error ?? cfg?.project?.error ?? null;

  function pkgItem(scope: ConfigScope, p: ManagePackageInfo, idx: number) {
    const on = selection?.kind === "package" && selection.scope === scope && selection.source === p.source;
    return (
      <button
        key={`${scope}-${p.source}-${idx}`}
        type="button"
        className={`mg-list-item ${on ? "on" : ""}`}
        onClick={() => setSelection({ kind: "package", scope, source: p.source })}
      >
        <span className="mg-list-item-name">
          <span className="mg-item-title">{p.pkgName || p.name}</span>
          {p.version && <span className="mg-tag">{p.version}</span>}
          <span className="mg-tag">{p.kind}</span>
          {!p.exists && p.kind !== "git" && <span className="mg-pill bad">{tr("目录不存在")}</span>}
        </span>
        <span className="mg-list-item-desc">{p.source}</span>
      </button>
    );
  }

  return (
    <div className="mg-page">
      <div className="set-page-intro">
        {tr("插件由 settings.json 的 packages（npm / git / 本地包）与 ~/.pi/agent/extensions 下的本地扩展组成。修改后需重启 RPC host、/reload 或新会话生效。")}
      </div>
      {cwd && data.trust !== true && (
        <div className="set-banner warn">
          {tr("当前项目尚未在 pi 中信任：项目级 packages / mcp.json / 技能可能不会被 pi 加载（可在 pi 内信任该项目）。")}
        </div>
      )}
      {(cfg?.user.error || settingsError) && (
        <div className="set-banner warn">
          {tr("settings.json 解析失败：{error}", { error: settingsError })}
        </div>
      )}
      <div className="mg-toolbar">
        <span className="mg-muted">
          {tr("{n} 个包", { n: totalPkgs })} · {tr("{n} 个扩展", { n: data.plugins.extensions.length })}
        </span>
        <span className="mg-spacer" />
        <button type="button" className="set-mini-btn" onClick={() => setSelection({ kind: "add" })}>
          <PlusIcon size={13} />
          {tr("添加包")}
        </button>
      </div>
      <div className="mg-split">
        <div className="mg-side">
          <input
            className="mg-search"
            value={filter}
            placeholder={tr("筛选包与扩展…")}
            aria-label={tr("筛选包与扩展")}
            onChange={(e) => setFilter(e.target.value)}
          />
          <div className="mg-side-list">
            {q && userPkgs.length === 0 && projectPkgs.length === 0 && exts.length === 0 && (
              <div className="mg-empty">{tr("没有匹配的包或扩展")}</div>
            )}
            {(!q || userPkgs.length > 0) && (
              <>
                <div className="mg-list-group">{tr("用户级包")}</div>
                {userPkgs.length === 0 ? (
                  <div className="mg-empty">{tr("尚未声明任何包。")}</div>
                ) : (
                  userPkgs.map((p, idx) => pkgItem("user", p, idx))
                )}
              </>
            )}
            {cwd && (!q || projectPkgs.length > 0) && (
              <>
                <div className="mg-list-group">{tr("项目级包")}</div>
                {projectPkgs.length === 0 ? (
                  <div className="mg-empty">{tr("尚未声明任何包。")}</div>
                ) : (
                  projectPkgs.map((p, idx) => pkgItem("project", p, idx))
                )}
              </>
            )}
            {(!q || exts.length > 0) && (
              <>
                <div className="mg-list-group">{tr("本地扩展")}</div>
                {exts.length === 0 ? (
                  <div className="mg-empty">{tr("~/.pi/agent/extensions 下没有扩展文件。")}</div>
                ) : (
                  exts.map((ext) => (
                    <button
                      key={ext.name}
                      type="button"
                      className={`mg-list-item ${selection?.kind === "extension" && selection.name === ext.name ? "on" : ""}`}
                      onClick={() => selectExtension(ext)}
                    >
                      <span className="mg-list-item-name">
                        <span className="mg-item-title">{ext.name}</span>
                        <span className="mg-tag">{formatBytes(ext.size)}</span>
                      </span>
                      <span className="mg-list-item-desc">{new Date(ext.mtime).toLocaleString()}</span>
                    </button>
                  ))
                )}
              </>
            )}
          </div>
        </div>
        <div className="mg-detail">
          {selection?.kind === "add" ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{tr("添加包")}</span>
              </div>
              <div className="mg-form">
                <label htmlFor="mg-pkg-source">{tr("包来源")}</label>
                <input
                  id="mg-pkg-source"
                  value={newSource}
                  placeholder={tr("npm:pi-xxx、git:github.com/... 或本地路径")}
                  onChange={(e) => setNewSource(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void addPackage();
                    }
                  }}
                />
                <label>{tr("写入位置")}</label>
                <div className="set-seg" role="group" aria-label={tr("写入位置")}>
                  <button type="button" className={addScope === "user" ? "on" : ""} onClick={() => setAddScope("user")}>
                    {tr("用户级")}
                  </button>
                  <button
                    type="button"
                    className={addScope === "project" ? "on" : ""}
                    disabled={!cwd}
                    onClick={() => setAddScope("project")}
                  >
                    {tr("项目级")}
                  </button>
                </div>
              </div>
              <div className="mg-actions">
                <button
                  type="button"
                  className="btn primary"
                  disabled={!newSource.trim() || busy === "add" || cfgLoading}
                  onClick={() => void addPackage()}
                >
                  {busy === "add" ? tr("添加中…") : tr("添加")}
                </button>
                <button type="button" className="btn" disabled={busy === "add"} onClick={() => setSelection(null)}>
                  {tr("取消")}
                </button>
                <span className="mg-muted">{tr("添加后由 pi 负责安装依赖，重启后生效。")}</span>
              </div>
            </>
          ) : selection?.kind === "extension" ? (
            selectedExt ? (
              <>
                <div className="mg-detail-head">
                  <span className="mg-detail-title">{selectedExt.name}</span>
                  <span className="mg-tag">{formatBytes(selectedExt.size)}</span>
                  <span className="mg-tag">{new Date(selectedExt.mtime).toLocaleString()}</span>
                </div>
                <div className="mg-detail-path">{selectedExt.path}</div>
                {extLoading ? (
                  <div className="mg-empty">{tr("正在读取扩展内容…")}</div>
                ) : (
                  <>
                    <textarea
                      className="mg-json"
                      value={extDraft}
                      spellCheck={false}
                      aria-label={tr("扩展内容")}
                      onChange={(e) => {
                        setExtDraft(e.target.value);
                        setExtDirty(true);
                      }}
                    />
                    <div className="mg-actions">
                      <button
                        type="button"
                        className="btn primary"
                        disabled={extBusy || !extDirty || extMtime === null}
                        onClick={() => void saveExtension(selectedExt)}
                      >
                        {extBusy ? tr("保存中…") : tr("保存")}
                      </button>
                      {extDirty && <span className="set-dirty">{tr("未保存")}</span>}
                      <span className="mg-muted">
                        {tr("原文件会备份为 {name}.bak；不在此处新建或删除扩展。", { name: selectedExt.name })}
                      </span>
                    </div>
                  </>
                )}
              </>
            ) : (
              <div className="mg-empty">{tr("扩展不存在，可能已被移除。")}</div>
            )
          ) : selection?.kind === "package" && selectedPkg ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{selectedPkg.pkgName || selectedPkg.name}</span>
                {selectedPkg.version && <span className="mg-tag">{selectedPkg.version}</span>}
                <span className="mg-tag">{selectedPkg.kind}</span>
                <span className="mg-spacer" />
                <span className={`mg-pill ${selectedPkg.exists ? "ok" : selectedPkg.kind === "git" ? "warn" : "bad"}`}>
                  {selectedPkg.exists
                    ? tr("已安装")
                    : selectedPkg.kind === "git"
                      ? tr("由 pi 管理")
                      : tr("目录不存在")}
                </span>
              </div>
              <div className="mg-detail-path">{selectedPkg.source}</div>
              {selectedPkg.installPath && (
                <div className="mg-detail-path">{selectedPkg.installPath}</div>
              )}
              <div className="mg-kv">
                <span className="mg-kv-label">{tr("作用域")}</span>
                <span className="mg-kv-value">
                  {selection.scope === "project" ? tr("项目级包") : tr("用户级包")}
                </span>
                <span className="mg-kv-label">{tr("资源")}</span>
                <span className="mg-kv-value">
                  {selectedPkg.resources && (selectedPkg.resources.extensions !== null || selectedPkg.resources.skills !== null)
                    ? tr("扩展 {e} / 技能 {s}", {
                        e: selectedPkg.resources.extensions ?? "–",
                        s: selectedPkg.resources.skills ?? "–",
                      })
                    : tr("由包清单决定")}
                </span>
                {selectedPkg.flags && (
                  <>
                    <span className="mg-kv-label">{tr("资源过滤")}</span>
                    <span className="mg-kv-value mg-mono">{JSON.stringify(selectedPkg.flags)}</span>
                  </>
                )}
              </div>
              <div className="mg-actions">
                <button
                  type="button"
                  className="btn"
                  disabled={!cfg || cfgLoading || busy === `remove:${selection.scope}:${selectedPkg.source}`}
                  onClick={() => {
                    if (selection?.kind === "package") void removePackage(selection.scope, selectedPkg);
                  }}
                >
                  <TrashIcon size={13} />
                  {tr("移除")}
                </button>
                <span className="mg-muted">
                  {tr("只会从 settings.json 的 packages 中移除，不会删除已安装文件；重启 RPC host 或新会话后生效。")}
                </span>
              </div>
            </>
          ) : (
            <div className="mg-empty">{tr("从左侧选择一个包或扩展查看详情，或点击「添加包」。")}</div>
          )}
        </div>
      </div>
    </div>
  );
}

// ===== 统一入口 =====

export function ManagePanels({ tab, ...common }: ManagePanelsProps) {
  if (tab === "models") return <ModelsPanel {...common} />;
  if (tab === "agents") return <AgentsPanel {...common} />;
  if (tab === "mcp") return <McpPanel {...common} />;
  if (tab === "skills") return <SkillsPanel {...common} />;
  return <PluginsPanel {...common} />;
}
