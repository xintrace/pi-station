import { useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  chooseDirectory,
  deleteManageAgent,
  deleteManageSkill,
  fetchConfigSettings,
  fetchManageFile,
  installManagePackage,
  installManageSkills,
  saveConfigSettings,
  saveManageAgent,
  saveManageExtension,
  saveManageMcp,
  testMcpServer,
  saveManageSkill,
  scanManageSkills,
  type ConfigFileState,
  type ConfigScope,
  type ConfigSettingsResponse,
  type ManageAgentInfo,
  type ManageExtensionInfo,
  type ManageOverview,
  type ManagePackageInfo,
  type ManageSkillInfo,
  type ManageSkillInstallSource,
  type ManageSkillScanResult,
  type McpTestResult,
  type ManageSubagentExtensionInfo,
} from "../api";
import { ChevronLeftIcon, DownloadIcon, FolderIcon, PlusIcon, TrashIcon } from "./Icons";
import { Markdown } from "../markdown";
import { SettingSelect } from "./SettingSelect";
import { ConfigDetailNavigationContext, type ConfigDetailNavigation } from "./SettingsUi";
import { useT } from "../i18n";
import { askConfirm } from "./ConfirmHost";
import { buildAgentToolCatalog, toggleToolInList, unavailableAgentTools } from "../agentToolConfig";

export type ManageTabKey = "models" | "agents" | "mcp" | "skills" | "plugins";

interface PanelProps {
  cwd: string | null;
  data: ManageOverview;
  onNotify: (msg: string) => void;
  onError: (e: unknown) => void;
  onReload: () => Promise<ManageOverview | null>;
  onDirtyChange?: (tab: ManageTabKey, dirty: boolean) => void;
}

/** 将子面板本地未保存状态上报给设置弹窗；卸载时自动复位为 false */
function useDirtyReport(tab: ManageTabKey, dirty: boolean, onDirtyChange: PanelProps["onDirtyChange"]) {
  const cbRef = useRef(onDirtyChange);
  cbRef.current = onDirtyChange;
  useEffect(() => {
    cbRef.current?.(tab, dirty);
    return () => cbRef.current?.(tab, false);
  }, [tab, dirty]);
}

/** 与服务端 mcpConfigFingerprint 一致的稳定序列化：配置改动后可识别旧测试结果是否过期 */
function stableConfigStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableConfigStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableConfigStringify(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null) ?? "null";
}

export interface ManagePanelsProps extends PanelProps {
  tab: ManageTabKey;
}

/** 窄屏「列表 / 详情」单栏导航；不在设置上下文里时返回 null（保持桌面布局） */
function useManagePane(): ConfigDetailNavigation | null {
  return useContext(ConfigDetailNavigationContext);
}

function ManagePage({ solo, pane, children }: { solo?: boolean; pane: ConfigDetailNavigation | null; children: ReactNode }) {
  return (
    <div
      className={`mg-page${solo ? " mg-page-solo" : ""}`}
      data-pane={pane ? (pane.detailOpen ? "detail" : "list") : undefined}
    >
      {children}
    </div>
  );
}

function ManageDetail({ pane, children }: { pane: ConfigDetailNavigation | null; children: ReactNode }) {
  const tr = useT();
  return (
    <div className="mg-detail">
      {pane?.detailOpen && (
        <button type="button" className="mg-detail-back" onClick={pane.closeDetail}>
          <ChevronLeftIcon size={14} />
          <span>{tr("返回")}</span>
        </button>
      )}
      {children}
    </div>
  );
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

// 规范化包来源：裸 npm 包名（含 @scope/name 与 @version）自动补 npm:，github.com/... 自动补 git:
function normalizePackageSource(input: string): string {
  const s = input.trim();
  if (!s) return s;
  if (/^(npm:|git:|file:|https?:\/\/)/i.test(s)) return s;
  if (s.startsWith("/") || s.startsWith("~") || s.startsWith("./") || s.startsWith("../")) return s;
  if (/^(github\.com|gitlab\.com|bitbucket\.org)\//i.test(s)) return `git:${s}`;
  if (/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[^\s]+)?$/i.test(s)) return `npm:${s}`;
  return s;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function cloneJson(obj: Record<string, unknown>): Record<string, unknown> {
  try {
    return JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;  } catch {
    return { ...obj };
  }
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

function splitCsv(value: string): string[] {
  return value
    .split(",")
    .map((x) => x.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

function hasFrontmatterKey(content: string, key: string): boolean {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!m) return false;
  return new RegExp(`^${key}:`, "m").test(m[1] ?? "");
}

function parseFrontmatterList(content: string, key: string): string[] {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!m) return [];
  const lines = (m[1] ?? "").split(/\r?\n/);
  const values: string[] = [];
  const keyRe = new RegExp(`^${key}:\\s*(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const km = keyRe.exec(lines[i] ?? "");
    if (!km) continue;
    const inline = (km[1] ?? "").trim();
    if (inline && inline !== "[]") {
      values.push(...splitCsv(inline.replace(/^\[|\]$/g, "")));
    }
    for (let j = i + 1; j < lines.length; j++) {
      const sub = lines[j] ?? "";
      if (/^\s*-\s+/.test(sub)) {
        const v = sub.replace(/^\s*-\s+/, "").trim().replace(/^["']|["']$/g, "");
        if (v) values.push(v);
      } else {
        break;
      }
    }
    break;
  }
  return [...new Set(values.filter(Boolean))];
}

function setFrontmatterList(content: string, key: string, values: string[] | null): string {
  const m = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(content);
  if (!m) return content;
  const open = m[1] ?? "";
  const close = m[3] ?? "";
  const rest = content.slice(m[0].length);
  const lines = (m[2] ?? "").split(/\r?\n/);
  const nextLines: string[] = [];
  let found = false;
  const keyRe = new RegExp(`^${key}:`);
  const serialize = () => (values && values.length > 0 ? `${key}: ${values.join(", ")}` : `${key}: []`);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (keyRe.test(line)) {
      found = true;
      while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1] ?? "")) i++;
      if (values !== null) nextLines.push(serialize());
      continue;
    }
    nextLines.push(line);
  }
  if (!found && values !== null) nextLines.push(serialize());
  const fm = nextLines.join("\n").replace(/\n+$/, "");
  return `${open}${fm}${close}${rest}`;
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

function ExtensionPicker({
  items,
  selected,
  disabled,
  onToggle,
}: {
  items: ManageSubagentExtensionInfo[];
  selected: string[];
  disabled?: boolean;
  onToggle: (path: string) => void;
}) {
  const tr = useT();
  if (items.length === 0) {
    return (
      <div className="mg-muted">
        {tr("未发现可用扩展；可从「插件」页安装包，或在 ~/.pi/agent/extensions、项目 .pi/extensions 放置扩展。")}
      </div>
    );
  }
  return (
    <div className="mg-ext-list">
      {items.map((ext) => {
        const on = selected.includes(ext.path);
        const badge =
          ext.source === "package"
            ? ext.package ?? tr("包")
            : ext.scope === "project"
              ? tr("项目本地")
              : tr("用户本地");
        return (
          <label
            key={ext.path}
            className={`mg-ext-item ${on ? "on" : ""} ${disabled ? "disabled" : ""}`}
            title={ext.path}
          >
            <input
              type="checkbox"
              checked={on}
              disabled={disabled}
              onChange={() => onToggle(ext.path)}
            />
            <span className="mg-ext-name">{ext.name}</span>
            <span className="mg-tag">{badge}</span>
          </label>
        );
      })}
    </div>
  );
}

function entrySource(entry: unknown): string {
  if (typeof entry === "string") return entry;
  return isRecord(entry) && typeof entry.source === "string" ? entry.source : "";
}

function sameEntry(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ===== 子代理 =====

const AGENT_DEFAULTS_KEY = "__defaults__";

function AgentsPanel({ cwd, data, onNotify, onError, onReload, onDirtyChange }: PanelProps) {
  const tr = useT();
  const pane = useManagePane();
  const agents = data.agents;
  const first = agents[0] ?? null;
  const [filter, setFilter] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(first?.key ?? AGENT_DEFAULTS_KEY);
  const [draft, setDraft] = useState(first?.content ?? "");
  const [dirty, setDirty] = useState(false);
  const [creating, setCreating] = useState<{ scope: ConfigScope } | null>(null);
  const [busy, setBusy] = useState(false);
  const [cfg, setCfg] = useState<ConfigSettingsResponse | null>(null);
  const [defaultScope, setDefaultScope] = useState<ConfigScope>("user");
  const [defaultExts, setDefaultExts] = useState<string[]>([]);
  const [defaultDirty, setDefaultDirty] = useState(false);
  useDirtyReport("agents", dirty || defaultDirty, onDirtyChange);
  const [defaultBusy, setDefaultBusy] = useState(false);
  const [customEmpty, setCustomEmpty] = useState(false);
  const availableExts = data.subagentExtensions ?? [];
  const selectedExts = parseFrontmatterList(draft, "subagentOnlyExtensions");
  const hasExtField = hasFrontmatterKey(draft, "subagentOnlyExtensions");
  const toolsInDraft = parseFrontmatterList(draft, "tools");
  const hasToolsField = hasFrontmatterKey(draft, "tools");
  const readScopeDefaults = (fs: ConfigFileState | null | undefined): string[] | undefined => {
    if (!fs) return undefined;
    const sub = isRecord(fs.settings.subagents) ? fs.settings.subagents : null;
    const raw = sub?.defaultSubagentOnlyExtensions;
    if (raw === undefined) return undefined;
    return Array.isArray(raw)
      ? raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
  };
  const projectDefaults = readScopeDefaults(cfg?.project);
  const inheritedDefaults = projectDefaults !== undefined ? projectDefaults : (readScopeDefaults(cfg?.user) ?? []);
  // 子代理扩展默认不使用：只有显式配置了继承的默认扩展时才算继承
  const extMode: "inherit" | "none" | "custom" = !hasExtField
    ? inheritedDefaults.length > 0
      ? "inherit"
      : "none"
    : selectedExts.length > 0 || customEmpty
      ? "custom"
      : "none";
  const effectiveExts = extMode === "inherit" ? inheritedDefaults : extMode === "custom" ? selectedExts : [];
  const toolCatalog = buildAgentToolCatalog(availableExts, effectiveExts);
  const unavailableTools = unavailableAgentTools(toolsInDraft, toolCatalog);
  const requiredTools = [...new Set(toolCatalog.extension.map((x) => x.tool))];
  const missingTools = requiredTools.filter((t) => !toolsInDraft.includes(t));
  const extLabel = (path: string) =>
    availableExts.find((e) => e.path === path)?.name ?? path.split(/[\\/]/).pop() ?? path;

  const loadCfg = useCallback(async () => {
    try {
      setCfg(await fetchConfigSettings(cwd));
    } catch (e) {
      onError(e);
    }
  }, [cwd, onError]);

  useEffect(() => {
    void loadCfg();
  }, [loadCfg]);

  useEffect(() => {
    if (!cwd && defaultScope === "project") setDefaultScope("user");
  }, [cwd, defaultScope]);

  useEffect(() => {
    if (!cfg) return;
    const fs = defaultScope === "project" ? cfg.project : cfg.user;
    const sub = fs && isRecord(fs.settings.subagents) ? fs.settings.subagents : null;
    const raw = sub?.defaultSubagentOnlyExtensions;
    setDefaultExts(
      Array.isArray(raw)
        ? raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : [],
    );
    setDefaultDirty(false);
  }, [cfg, defaultScope]);

  const isDefaults = !creating && selectedKey === AGENT_DEFAULTS_KEY;
  const selected = agents.find((a) => a.key === selectedKey) ?? null;
  const q = filter.trim().toLowerCase();
  const shown = q
    ? agents.filter((a) => (a.name + " " + a.description + " " + (a.package ?? "")).toLowerCase().includes(q))
    : agents;

  function pick(a: ManageAgentInfo) {
    setCreating(null);
    setSelectedKey(a.key);
    setDraft(a.content);
    setCustomEmpty(false);
    setDirty(false);
    pane?.openDetail();
  }

  function pickDefaults() {
    setCreating(null);
    setSelectedKey(AGENT_DEFAULTS_KEY);
    setDraft("");
    setCustomEmpty(false);
    setDirty(false);
  }

  function startCreate() {
    setSelectedKey(null);
    setCreating({ scope: "user" });
    setDraft(AGENT_TEMPLATE);
    setCustomEmpty(false);
    setDirty(true);
    pane?.openDetail();
  }

  function cancelCreate() {
    setCreating(null);
    pickDefaults();
    pane?.closeDetail();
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
    if (!(await askConfirm(tr("删除子代理「{name}」？原文件会备份为 {file}.bak。", { name: selected.name, file: selected.file }), { danger: true }))) return;
    setBusy(true);
    try {
      await deleteManageAgent({ scope, cwd, file: selected.file });
      onNotify(tr("已删除子代理「{name}」", { name: selected.name }));
      const fresh = await onReload();
      const next = fresh?.agents[0] ?? null;
      if (next) pick(next);
      else {
        pickDefaults();
        pane?.closeDetail();
      }
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  }

  function setExtMode(mode: "inherit" | "none" | "custom") {
    if (readOnly) return;
    if (mode === "inherit") {
      setDraft(setFrontmatterList(draft, "subagentOnlyExtensions", null));
      setCustomEmpty(false);
    } else if (mode === "none") {
      setDraft(setFrontmatterList(draft, "subagentOnlyExtensions", []));
      setCustomEmpty(false);
    } else if (!hasExtField) {
      setDraft(setFrontmatterList(draft, "subagentOnlyExtensions", inheritedDefaults));
      setCustomEmpty(inheritedDefaults.length === 0);
    } else {
      setCustomEmpty(selectedExts.length === 0);
    }
    setDirty(true);
  }

  const readOnly = !creating && !isDefaults && (!selected || !selected.editable);

  const draftExtEditor = (
    <div className="mg-field-block mg-ext-section">
      <div className="mg-ext-head">
        <span className="mg-block-label">{tr("子代理扩展")}</span>
        <div className="set-seg" role="group" aria-label={tr("子代理扩展模式")}>
          <button
            type="button"
            className={extMode === "inherit" ? "on" : ""}
            disabled={busy || readOnly || inheritedDefaults.length === 0}
            title={inheritedDefaults.length === 0 ? tr("当前没有配置全局默认扩展") : undefined}
            onClick={() => setExtMode("inherit")}
          >
            {tr("继承默认")}
          </button>
          <button
            type="button"
            className={extMode === "none" ? "on" : ""}
            disabled={busy || readOnly}
            onClick={() => setExtMode("none")}
          >
            {tr("不使用")}
          </button>
          <button
            type="button"
            className={extMode === "custom" ? "on" : ""}
            disabled={busy || readOnly}
            onClick={() => setExtMode("custom")}
          >
            {tr("自定义")}
          </button>
        </div>
        <span className="mg-spacer" />
        <span className="mg-muted">subagentOnlyExtensions</span>
      </div>
      {extMode === "inherit" ? (
        <>
          <span className="mg-muted">
            {tr("继承全局默认（{n} 个）", { n: inheritedDefaults.length })}
          </span>
          {inheritedDefaults.length > 0 && (
            <div className="mg-ext-list mg-ext-readonly">
              {inheritedDefaults.map((path) => (
                <label key={path} className="mg-ext-item on disabled" title={path}>
                  <input type="checkbox" checked disabled readOnly />
                  <span className="mg-ext-name">{extLabel(path)}</span>
                </label>
              ))}
            </div>
          )}
        </>
      ) : extMode === "custom" ? (
        <ExtensionPicker
          items={availableExts}
          selected={selectedExts}
          disabled={busy || readOnly}
          onToggle={toggleDraftExt}
        />
      ) : (
        <span className="mg-muted">
          {tr("不使用子代理专用扩展。")}
        </span>
      )}
      {requiredTools.length > 0 && (
        <div className="mg-ext-tools">
          <span className="mg-muted">
            {tr("所选扩展需要 tools：{tools}", { tools: requiredTools.join(", ") })}
          </span>
          {missingTools.length > 0 ? (
            readOnly ? (
              <span className="mg-tag">{tr("缺少：{tools}", { tools: missingTools.join(", ") })}</span>
            ) : (
              <button
                type="button"
                className="set-mini-btn"
                disabled={busy}
                onClick={addRequiredTools}
              >
                {tr("添加缺失工具")}
              </button>
            )
          ) : (
            <span className="mg-tag">{tr("tools 已包含")}</span>
          )}
        </div>
      )}
    </div>
  );

  function toggleDraftExt(path: string) {
    const next = selectedExts.includes(path)
      ? selectedExts.filter((x) => x !== path)
      : [...selectedExts, path];
    setDraft(setFrontmatterList(draft, "subagentOnlyExtensions", next));
    setCustomEmpty(false);
    setDirty(true);
  }

  function addRequiredTools() {
    if (readOnly || missingTools.length === 0) return;
    setDraft(setFrontmatterList(draft, "tools", [...toolsInDraft, ...missingTools]));
    setDirty(true);
  }

  function toggleDraftTool(tool: string) {
    if (readOnly) return;
    setDraft(setFrontmatterList(draft, "tools", toggleToolInList(toolsInDraft, tool)));
    setDirty(true);
  }

  function removeUnavailableTools() {
    if (readOnly || unavailableTools.length === 0) return;
    const keep = toolsInDraft.filter((t) => !unavailableTools.includes(t));
    setDraft(setFrontmatterList(draft, "tools", keep));
    setDirty(true);
  }

  function clearToolsField() {
    if (readOnly) return;
    setDraft(setFrontmatterList(draft, "tools", null));
    setDirty(true);
  }

  const draftToolsEditor = (
    <div className="mg-field-block">
      <div className="mg-block-head">
        <span className="mg-block-label">{tr("子代理工具")}</span>
        <span className="mg-muted">tools</span>
        <span className="mg-spacer" />
        {!readOnly && hasToolsField && (
          <button
            type="button"
            className="set-field-reset"
            disabled={busy}
            title={tr("删除 tools 字段，使用默认工具集")}
            onClick={clearToolsField}
          >
            {tr("继承默认工具集")}
          </button>
        )}
      </div>
      {!hasToolsField && (
        <div className="mg-muted">
          {tr("未声明 tools，将继承默认工具集；勾选下面的工具会写入严格白名单。")}
        </div>
      )}
      <fieldset className="set-tools mg-agent-tools" aria-label={tr("子代理工具")}>
        {toolCatalog.builtin.map((tool) => {
          const on = toolsInDraft.includes(tool);
          return (
            <button
              key={tool}
              type="button"
              className={`set-tool-chip ${on ? "on" : ""}`}
              aria-pressed={on}
              disabled={busy || readOnly}
              onClick={() => toggleDraftTool(tool)}
            >
              <span className="set-tool-dot" />
              {tool}
            </button>
          );
        })}
        {toolCatalog.extension.map(({ name, tool }) => {
          const on = toolsInDraft.includes(tool);
          return (
            <button
              key={`ext-${tool}`}
              type="button"
              className={`set-tool-chip ${on ? "on" : ""}`}
              aria-pressed={on}
              title={tr("来自扩展 {name}", { name })}
              disabled={busy || readOnly}
              onClick={() => toggleDraftTool(tool)}
            >
              <span className="set-tool-dot" />
              {tool}
            </button>
          );
        })}
        {unavailableTools.map((tool) => (
          <button
            key={`unavailable-${tool}`}
            type="button"
            className="set-tool-chip on mg-tool-chip-bad"
            aria-pressed={true}
            title={tr("该工具在当前环境中不可用，点击移除")}
            disabled={busy || readOnly}
            onClick={() => toggleDraftTool(tool)}
          >
            <span className="set-tool-dot" />
            {tool}
          </button>
        ))}
      </fieldset>
      {unavailableTools.length > 0 && (
        <div className="mg-ext-tools mg-tool-unavailable">
          <span className="mg-muted">
            {tr("不可用工具：{tools}", { tools: unavailableTools.join(", ") })}
          </span>
          {!readOnly && (
            <button type="button" className="set-mini-btn danger" disabled={busy} onClick={removeUnavailableTools}>
              {tr("移除不可用工具")}
            </button>
          )}
        </div>
      )}
      {unavailableTools.length > 0 && (
        <div className="mg-muted">
          {tr("这些工具未由内置工具或已启用扩展提供；保留会导致子代理启动失败。")}
        </div>
      )}
      <div className="mg-muted">
        {tr("tools 为严格白名单；扩展所需工具需同时列出。")}
      </div>
    </div>
  );

  function toggleDefaultExt(path: string) {
    setDefaultExts((prev) =>
      prev.includes(path) ? prev.filter((x) => x !== path) : [...prev, path],
    );
    setDefaultDirty(true);
  }

  async function saveDefaults() {
    if (!cfg) return;
    if (defaultScope === "project" && !cwd) {
      onError(new Error(tr("当前没有项目目录，无法写入项目级配置")));
      return;
    }
    const fs = defaultScope === "project" ? cfg.project : cfg.user;
    if (!fs) return;
    setDefaultBusy(true);
    try {
      const next = cloneJson(fs.settings);
      const sub = isRecord(next.subagents) ? cloneJson(next.subagents) : {};
      if (defaultExts.length > 0) sub.defaultSubagentOnlyExtensions = defaultExts;
      else delete sub.defaultSubagentOnlyExtensions;
      if (Object.keys(sub).length > 0) next.subagents = sub;
      else delete next.subagents;
      await saveConfigSettings({ scope: defaultScope, cwd, settings: next, baseMtime: fs.mtime });
      await loadCfg();
      setDefaultDirty(false);
      onNotify(tr("已保存默认子代理扩展，重启 RPC host 或新会话后生效"));
    } catch (e) {
      onError(e);
    } finally {
      setDefaultBusy(false);
    }
  }

  const groups: { key: string; label: string; items: ManageAgentInfo[] }[] = [
    { key: "user", label: tr("用户级"), items: shown.filter((a) => a.source === "user") },
    { key: "project", label: tr("项目级"), items: shown.filter((a) => a.source === "project") },
    { key: "package", label: tr("包内置"), items: shown.filter((a) => a.source === "package") },
  ];

  return (
    <ManagePage solo pane={pane}>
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
            {!q && (
              <button
                type="button"
                className={`mg-list-item ${isDefaults ? "on" : ""}`}
                title={tr("未单独声明 subagentOnlyExtensions 的子代理会继承这里的扩展")}
                onClick={() => {
                  pickDefaults();
                  pane?.openDetail();
                }}
              >
                <span className="mg-list-item-name">
                  <span className="mg-item-title">{tr("全局默认")}</span>
                </span>
              </button>
            )}
            {groups.map((group) =>
              group.items.length > 0 ? (
                <div key={group.key}>
                  <div className="mg-list-group">{group.label}</div>
                  {group.items.map((a) => (
                    <button
                      key={a.key}
                      type="button"
                      className={`mg-list-item ${!creating && a.key === selectedKey ? "on" : ""}`}
                      title={a.description || tr("（无描述）")}
                      onClick={() => pick(a)}
                    >
                      <span className="mg-list-item-name">
                        <span className="mg-item-title">{a.name}</span>
                      </span>
                      <span className="mg-list-item-desc">{a.description || tr("（无描述）")}</span>
                    </button>
                  ))}
                </div>
              ) : null,
            )}
            {shown.length === 0 && <div className="mg-empty">{tr("没有匹配的子代理")}</div>}
          </div>
          <button type="button" className="mg-side-add" onClick={startCreate}>
            <PlusIcon size={14} />
            {tr("新建子代理")}
          </button>
        </div>
        <ManageDetail pane={pane}>
          {creating ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{tr("新建子代理")}</span>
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
                <span className="mg-spacer" />
                <button type="button" className="set-mini-btn" disabled={busy} onClick={cancelCreate}>
                  {tr("取消")}
                </button>
                <button type="button" className="btn primary" disabled={busy} onClick={() => void save()}>
                  {busy ? tr("保存中…") : tr("保存")}
                </button>
              </div>
              <div className="mg-detail-path">{tr("frontmatter 必填 name 与 description")}</div>
              {draftToolsEditor}
              {draftExtEditor}
              <div className="mg-field-block">
                <div className="mg-block-head">
                  <span className="mg-block-label">{tr("指令与配置")}</span>
                  <span className="mg-muted">{tr("frontmatter + Markdown")}</span>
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
              </div>
            </>
          ) : isDefaults ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{tr("全局默认子代理扩展")}</span>
                {defaultDirty && <span className="set-dirty">{tr("未保存")}</span>}
                <span className="mg-spacer" />
                <button
                  type="button"
                  className="btn primary"
                  disabled={defaultBusy || !defaultDirty || (defaultScope === "project" && !cwd)}
                  onClick={() => void saveDefaults()}
                >
                  {defaultBusy ? tr("保存中…") : tr("保存")}
                </button>
              </div>
              <div className="mg-detail-path">subagents.defaultSubagentOnlyExtensions</div>
              <div className="mg-field-block">
                <div className="mg-block-head">
                  <span className="mg-block-label">{tr("保存位置")}</span>
                  <div className="set-seg" role="group" aria-label={tr("默认扩展作用域")}>
                    <button
                      type="button"
                      className={defaultScope === "user" ? "on" : ""}
                      onClick={() => setDefaultScope("user")}
                    >
                      {tr("用户级")}
                    </button>
                    <button
                      type="button"
                      className={defaultScope === "project" ? "on" : ""}
                      disabled={!cwd}
                      onClick={() => setDefaultScope("project")}
                    >
                      {tr("项目级")}
                    </button>
                  </div>
                  <span className="mg-spacer" />
                  <span className="mg-muted">
                    {defaultScope === "project" ? tr("项目级") : tr("用户级")}
                  </span>
                </div>
                <div className="mg-block-head">
                  <span className="mg-block-label">{tr("默认扩展")}</span>
                  <span className="mg-muted">{tr("{n} 个", { n: defaultExts.length })}</span>
                </div>
                <ExtensionPicker
                  items={availableExts}
                  selected={defaultExts}
                  disabled={defaultBusy}
                  onToggle={toggleDefaultExt}
                />
                <div className="mg-muted">
                  {tr("默认不使用子代理扩展；在此选择的扩展只对未单独配置扩展的子代理生效。")}
                </div>
              </div>
            </>
          ) : selected ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{selected.name}</span>
                <span className="mg-tag">{detailSourceText(selected.source, tr, selected.package)}</span>
                {selected.model && <span className="mg-tag">model: {selected.model}</span>}
                <span className="mg-spacer" />
                {!readOnly && dirty && <span className="set-dirty">{tr("未保存")}</span>}
                {!readOnly && (
                  <>
                    <button
                      type="button"
                      className="set-mini-btn danger"
                      disabled={busy}
                      onClick={() => void remove()}
                    >
                      <TrashIcon size={14} />
                      {tr("删除")}
                    </button>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={busy || !dirty}
                      onClick={() => void save()}
                    >
                      {busy ? tr("保存中…") : tr("保存")}
                    </button>
                  </>
                )}
              </div>
              <div className="mg-detail-path">{selected.path}</div>
              {draftToolsEditor}
              {draftExtEditor}
              <div className="mg-field-block">
                <div className="mg-block-head">
                  <span className="mg-block-label">{tr("指令与配置")}</span>
                  <span className="mg-muted">{tr("frontmatter + Markdown")}</span>
                </div>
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
              </div>
              {readOnly && (
                <div className="mg-muted">{tr("包内置，只读。")}</div>
              )}
            </>
          ) : (
            <div className="mg-empty">{tr("从左侧选择一个子代理查看或编辑。")}</div>
          )}
        </ManageDetail>
      </div>
    </ManagePage>
  );
}

// ===== MCP =====

interface McpTestEntry {
  loading?: boolean;
  result?: McpTestResult;
}

function McpTestBox({
  entry,
  stale,
  tr,
  onRetest,
}: {
  entry?: McpTestEntry;
  stale: boolean;
  tr: (s: string, vars?: Record<string, string | number>) => string;
  onRetest: () => void;
}) {
  if (!entry && !stale) return null;
  const r = entry?.result;
  return (
    <div className={`mcp-test-box ${r ? (r.ok ? "ok" : "err") : ""}`}>
      {entry?.loading && <div className="mcp-test-line">{tr("正在测试连接…")}</div>}
      {!entry?.loading && r && (
        <>
          <div className="mcp-test-line">
            <span className={r.ok ? "mcp-test-ok" : "mcp-test-err"}>
              {r.ok ? tr("连接成功") : tr("连接失败")}
            </span>
            {r.ok && <span className="mg-muted">{tr("{n} 个工具 · {ms}ms", { n: r.toolCount, ms: r.latencyMs })}</span>}
            {stale && <span className="mg-pill warn">{tr("结果已过期（配置已修改）")}</span>}
          </div>
          {!r.ok && r.error && <div className="mcp-test-error">{r.error}</div>}
          {r.state === "needs-auth" && (
            <div className="mg-muted">{tr("该服务器需要 OAuth 授权，可先保存配置后在终端执行 pi mcp login 登录，再回来重试。")}</div>
          )}
          {r.tools.length > 0 && (
            <div className="mcp-test-tools" title={r.tools.join("\n")}>
              {r.tools.slice(0, 16).map((t) => <code key={t}>{t}</code>)}
              {r.tools.length > 16 && <span className="mg-muted">+{r.tools.length - 16}</span>}
            </div>
          )}
        </>
      )}
      {stale && !entry?.loading && (
        <div className="mg-actions">
          <button type="button" className="set-mini-btn" onClick={onRetest}>{tr("重新测试")}</button>
        </div>
      )}
    </div>
  );
}

function McpPanel({ cwd, data, onNotify, onError, onReload, onDirtyChange }: PanelProps) {
  const tr = useT();
  const pane = useManagePane();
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
  const [tests, setTests] = useState<Record<string, McpTestEntry>>({});
  const [draftTestKey, setDraftTestKey] = useState<string>("");

  const effectiveScope: ConfigScope = scope === "project" && project ? "project" : "user";
  const cur = effectiveScope === "project" && project ? project : data.mcp.user;
  const jsonBaseText = cur.raw || JSON.stringify({ mcpServers: {} }, null, 2) + "\n";
  useDirtyReport("mcp", mode === "json" && jsonDraft !== jsonBaseText, onDirtyChange);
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

  async function runMcpTest(key: string, cfg: Record<string, unknown>) {
    setTests((prev) => ({ ...prev, [key]: { loading: true, result: prev[key]?.result } }));
    try {
      const result = await testMcpServer(cfg, cwd);
      setTests((prev) => ({ ...prev, [key]: { loading: false, result } }));
    } catch (e) {
      setTests((prev) => ({
        ...prev,
        [key]: {
          loading: false,
          result: {
            ok: false, state: "error", tools: [], toolCount: 0, latencyMs: 0,
            error: errMsg(e), fingerprint: stableConfigStringify(cfg), testedAt: Date.now(),
          },
        },
      }));
    }
  }

  function computeNewDraftFingerprint(): string {
    const cfg: Record<string, unknown> = newType === "stdio"
      ? { command: newCommand.trim(), ...(newArgs.trim() ? { args: newArgs.trim().split(/\s+/) } : {}) }
      : { url: newUrl.trim() };
    return stableConfigStringify(cfg);
  }

  function newServerDraftConfig(): Record<string, unknown> | null {
    const cfg: Record<string, unknown> = {};
    if (newType === "stdio") {
      if (!newCommand.trim()) { onError(new Error(tr("请填写 command"))); return null; }
      cfg.command = newCommand.trim();
      if (newArgs.trim()) cfg.args = newArgs.trim().split(/\s+/);
    } else {
      if (!newUrl.trim()) { onError(new Error(tr("请填写 url"))); return null; }
      cfg.url = newUrl.trim();
    }
    if (newDesc.trim()) cfg.description = newDesc.trim();
    return cfg;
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

  async function removeServer(name: string) {
    if (!(await askConfirm(tr("从 {scope} mcp.json 中移除服务器「{name}」？", {
      scope: effectiveScope === "project" ? tr("项目级") : tr("用户级"),
      name,
    }), { danger: true }))) return;
    const remaining = Object.keys(cur.mcpServers).filter((n) => n !== name);
    setSelectedName(remaining[0] ?? null);
    if (remaining.length === 0) pane?.closeDetail();
    const base = cloneJson(cur.settings);
    const map = isRecord(base.mcpServers) ? { ...base.mcpServers } : {};
    delete map[name];
    base.mcpServers = map;
    void persist(base, tr("已移除服务器「{name}」", { name }));
  }

  function startEditJson() {
    setJsonDraft(cur.raw || JSON.stringify({ mcpServers: {} }, null, 2) + "\n");
    setMode("json");
    pane?.openDetail();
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
    <ManagePage pane={pane}>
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
            <button
              type="button"
              className="set-mini-btn"
              onClick={() => {
                setMode("add");
                pane?.openDetail();
              }}
              disabled={busy}
            >
              <PlusIcon size={14} />
              {tr("添加服务器")}
            </button>
            <button type="button" className="set-mini-btn" onClick={startEditJson} disabled={busy}>
              {tr("编辑 JSON")}
            </button>
          </>
        )}
      </div>
      <div className="mg-banners">
        {cur.error && (
          <div className="set-banner warn">
            {tr("mcp.json 解析失败：{error}。可以点「编辑 JSON」修复后保存。", { error: cur.error })}
          </div>
        )}
      </div>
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
                    pane?.openDetail();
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
        <ManageDetail pane={pane}>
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
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    setMode("view");
                    pane?.closeDetail();
                  }}
                >
                  {tr("取消")}
                </button>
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
                  placeholder={tr("可选描述")}
                  onChange={(e) => setNewDesc(e.target.value)}
                />
              </div>
              <div className="mg-actions">
                <button type="button" className="btn primary" disabled={busy} onClick={addServer}>
                  {tr("添加")}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={tests[draftTestKey]?.loading || busy}
                  onClick={() => {
                    const cfg = newServerDraftConfig();
                    if (!cfg) return;
                    const key = "draft";
                    setDraftTestKey(key);
                    void runMcpTest(key, cfg);
                  }}
                >
                  {tr("测试连接（不保存）")}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    setMode("view");
                    pane?.closeDetail();
                  }}
                >
                  {tr("取消")}
                </button>
              </div>
              <McpTestBox
                entry={tests[draftTestKey]}
                stale={Boolean(
                  tests[draftTestKey]?.result?.fingerprint &&
                  computeNewDraftFingerprint() !== tests[draftTestKey]?.result?.fingerprint,
                )}
                tr={tr}
                onRetest={() => {
                  const cfg = newServerDraftConfig();
                  if (!cfg) return;
                  const key = "draft";
                  setDraftTestKey(key);
                  void runMcpTest(key, cfg);
                }}
              />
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
                    <button
                      type="button"
                      className="btn"
                      disabled={busy || Boolean(tests[`${effectiveScope}:${name}`]?.loading)}
                      onClick={() => void runMcpTest(`${effectiveScope}:${name}`, cfg as Record<string, unknown>)}
                    >
                      {tests[`${effectiveScope}:${name}`]?.loading ? tr("测试中…") : tr("测试连接")}
                    </button>
                    <button type="button" className="btn" disabled={busy} onClick={() => void removeServer(name)}>
                      <TrashIcon size={14} />
                      {tr("移除")}
                    </button>
                    <span className="mg-muted">{tr("测试不修改文件；保存修改后需重启 RPC host 或 /reload 生效。")}</span>
                  </div>
                  {(() => {
                    const tKey = `${effectiveScope}:${name}`;
                    const tEntry = tests[tKey];
                    const stale = Boolean(
                      tEntry?.result?.fingerprint &&
                      stableConfigStringify(cfg) !== tEntry.result.fingerprint,
                    );
                    return (
                      <McpTestBox
                        entry={tEntry}
                        stale={stale}
                        tr={tr}
                        onRetest={() => void runMcpTest(tKey, cfg as Record<string, unknown>)}
                      />
                    );
                  })()}
                </>
              );
            })()
          ) : (
            <div className="mg-empty">{tr("从左侧选择一个 MCP 服务器查看详情，或点击「添加服务器」。")}</div>
          )}
        </ManageDetail>
      </div>
    </ManagePage>
  );
}

// ===== 技能 =====

interface SkillInstallState {
  source: ManageSkillInstallSource;
  target: string;
  scope: ConfigScope;
  scan: ManageSkillScanResult | null;
  selected: string[];
  overwrite: boolean;
  conflicts: string[];
  scanning: boolean;
  picking: boolean;
  busy: boolean;
  error: string | null;
}

function SkillsPanel({ cwd, data, onNotify, onError, onReload, onDirtyChange }: PanelProps) {
  const tr = useT();
  const pane = useManagePane();
  const skills = data.skills;
  const first = skills[0] ?? null;
  const [filter, setFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState<"all" | "user" | "agents" | "project" | "package">("all");
  const [selectedPath, setSelectedPath] = useState<string | null>(first?.path ?? null);
  const [content, setContent] = useState("");
  const [contentMtime, setContentMtime] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [dirty, setDirty] = useState(false);
  useDirtyReport("skills", dirty, onDirtyChange);
  const [loadingContent, setLoadingContent] = useState(Boolean(first));
  const [viewMode, setViewMode] = useState<"preview" | "raw">("preview");
  const [creating, setCreating] = useState<{ scope: ConfigScope } | null>(null);
  const [installing, setInstalling] = useState<SkillInstallState | null>(null);
  const [busy, setBusy] = useState(false);
  const reqRef = useRef(0);
  const installReqRef = useRef(0);

  const selected = skills.find((s) => s.path === selectedPath) ?? null;
  const q = filter.trim().toLowerCase();
  const shown = skills.filter((s) => {
    if (sourceFilter !== "all" && s.source !== sourceFilter) return false;
    if (!q) return true;
    return (s.name + " " + s.description + " " + (s.package ?? "")).toLowerCase().includes(q);
  });

  async function pick(s: ManageSkillInfo, open = true) {
    installReqRef.current += 1;
    setInstalling(null);
    setCreating(null);
    setSelectedPath(s.path);
    if (open) pane?.openDetail();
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
    if (first) void pick(first, false);
    // 仅在面板首次挂载时自动加载第一项
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function startCreate() {
    reqRef.current += 1;
    installReqRef.current += 1;
    setInstalling(null);
    setSelectedPath(null);
    setCreating({ scope: "user" });
    setDraft(SKILL_TEMPLATE);
    setDirty(true);
    setLoadingContent(false);
    pane?.openDetail();
  }

  function cancelCreate() {
    setCreating(null);
    setViewMode("preview");
    pane?.closeDetail();
    if (selected) void pick(selected, false);
    else if (first) void pick(first, false);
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
    if (!(await askConfirm(tr("删除技能「{name}」？整个技能目录及附带文件都会删除（SKILL.md 会备份为 .bak）。", { name: selected.name }), { danger: true }))) return;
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

  function startInstall() {
    reqRef.current += 1;
    installReqRef.current += 1;
    setCreating(null);
    pane?.openDetail();
    setInstalling({
      source: "github",
      target: "",
      scope: "user",
      scan: null,
      selected: [],
      overwrite: false,
      conflicts: [],
      scanning: false,
      picking: false,
      busy: false,
      error: null,
    });
  }

  function cancelInstall() {
    installReqRef.current += 1;
    setInstalling(null);
    pane?.closeDetail();
    if (selected) void pick(selected, false);
    else if (first) void pick(first, false);
  }

  function switchInstallSource(source: ManageSkillInstallSource) {
    installReqRef.current += 1;
    setInstalling((s) =>
      s
        ? { ...s, source, target: "", scan: null, selected: [], overwrite: false, conflicts: [], scanning: false, picking: false, error: null }
        : s,
    );
  }

  async function scanInstall(state: SkillInstallState) {
    const target = state.target.trim();
    if (!target) {
      const message = state.source === "github" ? tr("请输入 GitHub 仓库地址") : tr("请输入本地技能目录路径");
      setInstalling((s) => (s ? { ...s, error: message } : s));
      return;
    }
    const ticket = ++installReqRef.current;
    setInstalling((s) =>
      s ? { ...s, scanning: true, error: null, scan: null, selected: [], overwrite: false, conflicts: [] } : s,
    );
    try {
      const res = await scanManageSkills({ source: state.source, target, cwd });
      if (installReqRef.current !== ticket) return;
      const valid = res.skills.filter((s) => s.valid);
      const selected = valid.length === 1 ? [valid[0].relative] : [];
      setInstalling((s) => (s ? { ...s, scanning: false, scan: res, selected, conflicts: [] } : s));
    } catch (e) {
      if (installReqRef.current !== ticket) return;
      setInstalling((s) =>
        s ? { ...s, scanning: false, scan: null, selected: [], conflicts: [], error: errMsg(e) } : s,
      );
    }
  }

  async function browseInstall() {
    if (!installing) return;
    const base = installing;
    const ticket = ++installReqRef.current;
    setInstalling((s) => (s ? { ...s, picking: true, error: null } : s));
    try {
      const res = await chooseDirectory(tr("选择技能目录"));
      if (installReqRef.current !== ticket) return;
      if (res.cancelled || !res.path) {
        setInstalling((s) => (s ? { ...s, picking: false } : s));
        return;
      }
      const next: SkillInstallState = {
        ...base,
        target: res.path,
        scan: null,
        selected: [],
        overwrite: false,
        conflicts: [],
        scanning: false,
        picking: false,
        busy: false,
        error: null,
      };
      setInstalling((s) => (s ? next : s));
      await scanInstall(next);
    } catch (e) {
      if (installReqRef.current !== ticket) return;
      setInstalling((s) => (s ? { ...s, picking: false, error: errMsg(e) } : s));
    }
  }

  async function installSelected() {
    if (!installing) return;
    const state = installing;
    const scan = state.scan;
    if (!scan) return;
    const selectedItems = scan.skills.filter((s) => s.valid && state.selected.includes(s.relative));
    if (selectedItems.length === 0) return;
    setInstalling((s) => (s ? { ...s, busy: true, error: null } : s));
    try {
      const res = await installManageSkills({
        source: state.source,
        target: state.target.trim(),
        token: scan.token,
        scope: state.scope,
        cwd,
        select: selectedItems.map((s) => s.relative),
        overwrite: state.overwrite,
      });
      onNotify(tr("已安装技能：{names}，/reload 或新会话后生效", { names: res.installed.map((i) => i.name).join("、") }));
      const fresh = await onReload();
      installReqRef.current += 1;
      setInstalling(null);
      const firstInstalled = res.installed[0];
      if (firstInstalled) {
        const hit = fresh?.skills.find((s) => s.source === state.scope && s.name === firstInstalled.name) ?? null;
        if (hit) await pick(hit);
      }
    } catch (e) {
      const conflicts = Array.isArray((e as { conflicts?: unknown })?.conflicts)
        ? ((e as { conflicts: unknown[] }).conflicts.map(String))
        : [];
      setInstalling((s) => (s ? { ...s, busy: false, conflicts, error: errMsg(e) } : s));
    }
  }

  const installSelectedItems = installing?.scan
    ? installing.scan.skills.filter((s) => s.valid && installing.selected.includes(s.relative))
    : [];
  const installExistingNames = new Set(
    installing ? skills.filter((s) => s.source === installing.scope).map((s) => s.name) : [],
  );
  const installConflicts = [
    ...new Set([
      ...installSelectedItems.filter((s) => installExistingNames.has(s.name)).map((s) => s.name),
      ...(installing?.conflicts ?? []),
    ]),
  ];
  const installValidCount = installing?.scan ? installing.scan.skills.filter((s) => s.valid).length : 0;
  const installAllSelected = installValidCount > 0 && installSelectedItems.length === installValidCount;
  const installDirLabel = installing
    ? installing.scope === "project"
      ? cwd
        ? `${cwd}/.pi/skills`
        : ""
      : `${data.agentDir}/skills`
    : "";
  const canInstall =
    Boolean(installing) &&
    !installing!.busy &&
    !installing!.scanning &&
    !installing!.picking &&
    installSelectedItems.length > 0 &&
    (installConflicts.length === 0 || installing!.overwrite);

  const canEdit = creating !== null || Boolean(selected && selected.editable);

  return (
    <ManagePage pane={pane}>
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
        <button type="button" className="set-mini-btn" onClick={startInstall}>
          <DownloadIcon size={14} />
          {tr("安装技能")}
        </button>
        <button type="button" className="set-mini-btn" onClick={startCreate}>
          <PlusIcon size={14} />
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
                className={`mg-list-item ${!creating && !installing && s.path === selectedPath ? "on" : ""}`}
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
        <ManageDetail pane={pane}>
          {installing ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{tr("安装技能")}</span>
                <div className="set-seg" role="group" aria-label={tr("技能来源")}>
                  <button
                    type="button"
                    className={installing.source === "github" ? "on" : ""}
                    disabled={installing.busy}
                    onClick={() => switchInstallSource("github")}
                  >
                    {tr("GitHub")}
                  </button>
                  <button
                    type="button"
                    className={installing.source === "local" ? "on" : ""}
                    disabled={installing.busy}
                    onClick={() => switchInstallSource("local")}
                  >
                    {tr("本地路径")}
                  </button>
                </div>
                <span className="mg-spacer" />
                <button
                  type="button"
                  className="set-mini-btn"
                  disabled={installing.busy || installing.scanning || installing.picking}
                  onClick={cancelInstall}
                >
                  {tr("取消")}
                </button>
              </div>
              <div className="mg-install-row">
                <span className="mg-install-label">{tr("安装到")}</span>
                <div className="set-seg" role="group" aria-label={tr("保存位置")}>
                  <button
                    type="button"
                    className={installing.scope === "user" ? "on" : ""}
                    disabled={installing.busy}
                    onClick={() => setInstalling((s) => (s ? { ...s, scope: "user", overwrite: false, conflicts: [] } : s))}
                  >
                    {tr("用户级")}
                  </button>
                  <button
                    type="button"
                    className={installing.scope === "project" ? "on" : ""}
                    disabled={!cwd || installing.busy}
                    onClick={() => setInstalling((s) => (s ? { ...s, scope: "project", overwrite: false, conflicts: [] } : s))}
                  >
                    {tr("项目级")}
                  </button>
                </div>
                <span className="mg-detail-path">{installDirLabel}</span>
              </div>
              <div className="mg-install-source">
                <input
                  className="mg-install-input"
                  value={installing.target}
                  spellCheck={false}
                  disabled={installing.busy || installing.scanning || installing.picking}
                  placeholder={
                    installing.source === "github"
                      ? tr("https://github.com/owner/repo 或 owner/repo")
                      : tr("技能目录或 SKILL.md 的本地路径")
                  }
                  aria-label={installing.source === "github" ? tr("GitHub 仓库地址") : tr("本地路径")}
                  onChange={(e) => {
                    const value = e.target.value;
                    installReqRef.current += 1;
                    setInstalling((s) =>
                      s
                        ? {
                            ...s,
                            target: value,
                            scan: null,
                            selected: [],
                            overwrite: false,
                            conflicts: [],
                            scanning: false,
                            error: null,
                          }
                        : s,
                    );
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !installing.scanning && !installing.picking && !installing.busy) {
                      e.preventDefault();
                      void scanInstall(installing);
                    }
                  }}
                />
                {installing.source === "local" && (
                  <button
                    type="button"
                    className="set-mini-btn"
                    disabled={installing.busy || installing.scanning || installing.picking}
                    onClick={() => void browseInstall()}
                  >
                    <FolderIcon size={14} />
                    {installing.picking ? tr("选择中…") : tr("浏览…")}
                  </button>
                )}
                <button
                  type="button"
                  className="set-mini-btn"
                  disabled={installing.busy || installing.scanning || installing.picking || !installing.target.trim()}
                  onClick={() => void scanInstall(installing)}
                >
                  {installing.scanning ? tr("读取中…") : tr("读取技能列表")}
                </button>
              </div>
              <div className="mg-muted">
                {installing.source === "github"
                  ? tr("支持仓库地址、/tree/分支/子目录 链接或 owner/repo，仅支持 github.com；读取后会克隆到临时目录。")
                  : tr("支持包含 SKILL.md 的目录、包含多个技能的上层目录，或直接选择 SKILL.md 文件。")}
              </div>
              {installing.error && <div className="set-banner error mg-install-error">{installing.error}</div>}
              {installing.scan && (
                <>
                  <div className="mg-detail-head">
                    <span className="mg-detail-title">
                      {tr("找到 {n} 个技能", { n: installing.scan.skills.length })}
                    </span>
                    <span className="mg-detail-path">{installing.scan.label}</span>
                    <span className="mg-spacer" />
                    {installValidCount > 1 && (
                      <button
                        type="button"
                        className="set-mini-btn"
                        disabled={installing.busy}
                        onClick={() =>
                          setInstalling((s) => {
                            if (!s || !s.scan) return s;
                            const valid = s.scan.skills.filter((x) => x.valid).map((x) => x.relative);
                            return { ...s, selected: installAllSelected ? [] : valid, overwrite: false, conflicts: [] };
                          })
                        }
                      >
                        {installAllSelected ? tr("清空") : tr("全选")}
                      </button>
                    )}
                  </div>
                  <div className="mg-install-list">
                    {installing.scan.skills.length === 0 && (
                      <div className="mg-empty">{tr("未找到包含 SKILL.md 的技能")}</div>
                    )}
                    {installing.scan.skills.map((s) => {
                      const checked = installing.selected.includes(s.relative);
                      const existing = installExistingNames.has(s.name);
                      return (
                        <label
                          key={s.relative}
                          className={`mg-install-item ${checked ? "on" : ""} ${s.valid ? "" : "disabled"}`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!s.valid || installing.busy}
                            onChange={(e) => {
                              const on = e.target.checked;
                              setInstalling((cur) => {
                                if (!cur) return cur;
                                const selected = on
                                  ? [...cur.selected, s.relative]
                                  : cur.selected.filter((r) => r !== s.relative);
                                return { ...cur, selected, overwrite: false, conflicts: [] };
                              });
                            }}
                          />
                          <span className="mg-install-item-main">
                            <span className="mg-list-item-name">
                              <span className="mg-item-title">{s.name}</span>
                              {existing && <span className="mg-pill warn">{tr("已存在")}</span>}
                              {!s.valid && <span className="mg-pill bad">{tr("不可安装")}</span>}
                            </span>
                            <span className="mg-list-item-desc">{s.valid ? s.description : s.error}</span>
                            {s.relative !== "." && s.relative !== s.name && (
                              <span className="mg-detail-path">{s.relative}</span>
                            )}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </>
              )}
              {installConflicts.length > 0 && (
                <label className="mg-install-check">
                  <input
                    type="checkbox"
                    checked={installing.overwrite}
                    disabled={installing.busy}
                    onChange={(e) => {
                      const on = e.target.checked;
                      setInstalling((s) => (s ? { ...s, overwrite: on } : s));
                    }}
                  />
                  <span>{tr("覆盖已存在的同名技能：{names}", { names: installConflicts.join("、") })}</span>
                </label>
              )}
              <div className="mg-detail-head">
                <span className="mg-spacer" />
                <button type="button" className="btn primary" disabled={!canInstall} onClick={() => void installSelected()}>
                  {installing.busy ? tr("安装中…") : tr("安装所选技能")}
                </button>
              </div>
            </>
          ) : creating ? (
            <>
              <div className="mg-detail-head">
                <span className="mg-detail-title">{tr("新建技能")}</span>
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
                <span className="mg-spacer" />
                <button type="button" className="set-mini-btn" disabled={busy} onClick={cancelCreate}>
                  {tr("取消")}
                </button>
                <button type="button" className="btn primary" disabled={busy} onClick={() => void save()}>
                  {busy ? tr("保存中…") : tr("保存")}
                </button>
              </div>
              <div className="mg-muted">
                {tr("name 用小写字母、数字和连字符；description 用于模型路由。")}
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
                {canEdit && (
                  <>
                    <button type="button" className="set-mini-btn danger" disabled={busy} onClick={() => void remove()}>
                      <TrashIcon size={14} />
                      {tr("删除")}
                    </button>
                    <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => void save()}>
                      {busy ? tr("保存中…") : tr("保存")}
                    </button>
                  </>
                )}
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
              {canEdit ? (
                dirty ? <span className="set-dirty">{tr("未保存")}</span> : null
              ) : (
                <span className="mg-muted">{tr("只读技能；可复制到用户级再编辑。")}</span>
              )}
            </>
          ) : (
            <div className="mg-empty">{tr("从左侧选择一个技能查看内容，或点击「新建技能」。")}</div>
          )}
        </ManageDetail>
      </div>
    </ManagePage>
  );
}

// ===== 插件 =====

type PluginSelection =
  | { kind: "package"; scope: ConfigScope; source: string }
  | { kind: "extension"; name: string }
  | { kind: "add" }
  | null;

function PluginsPanel({ cwd, data, onNotify, onError, onReload, onDirtyChange }: PanelProps) {
  const tr = useT();
  const pane = useManagePane();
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
  useDirtyReport("plugins", extDirty, onDirtyChange);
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
    if (!(await askConfirm(tr("移除包「{name}」（{source}）？只会从 settings.json 的 packages 中移除，不会删除已安装文件。", {
      name: info.name,
      source: info.source,
    }), { danger: true }))) return;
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
    const rawSrc = newSource.trim();
    if (!rawSrc) return;
    const src = normalizePackageSource(rawSrc);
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
      const saved = await saveConfigSettings({ scope: addScope, cwd, settings: next, baseMtime: fs.mtime });
      setNewSource("");
      // 写入 settings.json 后立即调用 pi install 安装依赖；失败时配置保留，pi 下次启动会重试
      let installError: unknown = null;
      try {
        await installManagePackage({ scope: addScope, cwd, source: src });
      } catch (e) {
        installError = e;
      }
      // 本地路径不存在时回滚刚写入的无效条目，避免 pi 启动时反复报错
      let rolledBack = false;
      if (installError && /本地路径不存在|Path does not exist/.test(errMsg(installError))) {
        try {
          await saveConfigSettings({ scope: addScope, cwd, settings: fs.settings, baseMtime: saved.file.mtime });
          rolledBack = true;
          setNewSource(rawSrc);
        } catch (rollbackError) {
          console.warn("回滚包配置失败", rollbackError);
        }
      }
      await onReload();
      await loadCfg();
      if (rolledBack) {
        setSelection(null);
        onError(installError);
      } else if (installError) {
        setSelection({ kind: "package", scope: addScope, source: src });
        onError(
          new Error(
            tr("包已写入 settings.json，但立即安装失败：{error}。重启 RPC host 或新会话时 pi 会重试安装。", {
              error: errMsg(installError),
            }),
          ),
        );
      } else {
        setSelection({ kind: "package", scope: addScope, source: src });
        onNotify(tr("已安装包「{source}」，重启 RPC host 或新会话后加载", { source: src }));
      }
    } catch (e) {
      onError(e);
    } finally {
      setBusy(null);
    }
  }

  function selectExtension(ext: ManageExtensionInfo) {
    setSelection({ kind: "extension", name: ext.name });
    pane?.openDetail();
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
        onClick={() => {
          setSelection({ kind: "package", scope, source: p.source });
          pane?.openDetail();
        }}
      >
        <span className="mg-list-item-name">
          <span className="mg-item-title">{p.pkgName || p.name}</span>
          {p.version && <span className="mg-tag">{p.version}</span>}
          <span className="mg-tag">{p.kind}</span>
          {!p.exists && p.kind === "npm" && <span className="mg-pill warn">{tr("待安装")}</span>}
          {!p.exists && p.kind !== "git" && p.kind !== "npm" && (
            <span className="mg-pill bad">{tr("目录不存在")}</span>
          )}
        </span>
        <span className="mg-list-item-desc">{p.source}</span>
      </button>
    );
  }

  return (
    <ManagePage pane={pane}>
      <div className="mg-toolbar">
        <span className="mg-muted">
          {tr("{n} 个包", { n: totalPkgs })} · {tr("{n} 个扩展", { n: data.plugins.extensions.length })}
        </span>
        <span className="mg-spacer" />
        <button
          type="button"
          className="set-mini-btn"
          onClick={() => {
            setSelection({ kind: "add" });
            pane?.openDetail();
          }}
        >
          <PlusIcon size={14} />
          {tr("添加包")}
        </button>
      </div>
      <div className="mg-banners">
        {cwd && data.trust !== true && (
          <div className="set-banner warn">
            {tr("项目尚未信任，项目级配置可能不会加载（可在 pi 内信任）。")}
          </div>
        )}
        {(cfg?.user.error || settingsError) && (
          <div className="set-banner warn">
            {tr("settings.json 解析失败：{error}", { error: settingsError })}
          </div>
        )}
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
        <ManageDetail pane={pane}>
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
                <button
                  type="button"
                  className="btn"
                  disabled={busy === "add"}
                  onClick={() => {
                    setSelection(null);
                    pane?.closeDetail();
                  }}
                >
                  {tr("取消")}
                </button>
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
                        {tr("原文件备份为 {name}.bak。", { name: selectedExt.name })}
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
                <span
                  className={`mg-pill ${
                    selectedPkg.exists
                      ? "ok"
                      : selectedPkg.kind === "git" || selectedPkg.kind === "npm"
                        ? "warn"
                        : "bad"
                  }`}
                >
                  {selectedPkg.exists
                    ? tr("已安装")
                    : selectedPkg.kind === "git"
                      ? tr("由 pi 管理")
                      : selectedPkg.kind === "npm"
                        ? tr("待安装")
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
                  <TrashIcon size={14} />
                  {tr("移除")}
                </button>
                <span className="mg-muted">
                  {tr("仅从 settings.json 移除，不删除已安装文件。")}
                </span>
              </div>
            </>
          ) : (
            <div className="mg-empty">{tr("从左侧选择一个包或扩展查看详情，或点击「添加包」。")}</div>
          )}
        </ManageDetail>
      </div>
    </ManagePage>
  );
}

// ===== 统一入口 =====

export function ManagePanels({ tab, ...common }: ManagePanelsProps) {
  if (tab === "agents") return <AgentsPanel {...common} />;
  if (tab === "mcp") return <McpPanel {...common} />;
  if (tab === "skills") return <SkillsPanel {...common} />;
  return <PluginsPanel {...common} />;
}
