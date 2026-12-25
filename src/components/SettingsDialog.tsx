import { useCallback, useEffect, useRef, useState, type CSSProperties, type ComponentType, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  fetchConfigBackup,
  fetchConfigSettings,
  fetchManageOverview,
  restartRpcHost,
  restoreConfigBackup,
  saveConfigSettings,
  trustProject,
  type ConfigFileState,
  type ConfigScope,
  type ConfigSettingsResponse,
  type ManageOverview,
} from "../api";
import {
  ActivityIcon,
  AlertIcon,
  ArrowRightIcon,
  BulbIcon,
  ChatIcon,
  CheckIcon,
  CloseIcon,
  LayoutIcon,
  SettingsIcon,
  SparkleIcon,
  TerminalIcon,
  WrenchIcon,
  type IconProps,
} from "./Icons";
import { ManagePanels, type ManageTabKey } from "./ManagePanels";
import { SettingSelect, type SettingOption } from "./SettingSelect";
import { useLang, useT, setLang, translate, getLang, translateServerError } from "../i18n";
import type { StationPrefsPatch } from "../stationPrefs";

/** 非组件函数里使用的翻译（语言切换时组件会重渲染，渲染期调用可拿到最新语言） */
function g(zh: string, vars?: Record<string, string | number | null | undefined>): string {
  return translate(getLang(), zh, vars);
}

export type { StationPrefsPatch };

export interface ActiveSessionInfo {
  cwd: string;
  file: string;
  name: string;
}

interface SettingsDialogProps {
  cwd: string | null;
  activeSession: ActiveSessionInfo | null;
  knownCwds: string[];
  defaultCwd: string;
  savedDirs: string[];
  sessionRunning: boolean;
  /** 侧栏展开时的宽度，用于把弹窗对齐到会话内容列而非整个视口 */
  sidebarOffset?: number;
  codeWrap: boolean;
  onApplyStation: (patch: StationPrefsPatch) => void;
  onClose: () => void;
}

type ConfigTab = "session" | "tools";
type Tab = ConfigTab | "station" | ManageTabKey;

const MANAGE_TAB_KEYS: string[] = ["models", "agents", "mcp", "skills", "plugins"];
function isManageTabKey(tab: Tab): tab is ManageTabKey {
  return MANAGE_TAB_KEYS.includes(tab);
}
type FieldKind = "text" | "select" | "tri" | "number" | "model" | "tools";

interface FieldDef {
  path: string;
  label: string;
  kind: FieldKind;
  options?: SettingOption[];
  placeholder?: string;
  hint: string;
  wide?: boolean;
  /** tri 开关在 pi 中的内置默认值（未显式配置时展示用） */
  defaultValue?: boolean;
  /** 仅允许写入用户级 settings.json（如 httpProxy） */
  userOnly?: boolean;
}

interface ConfigPage {
  fields: FieldDef[];
  advancedIntro?: string;
  advancedFields?: FieldDef[];
}

const PI_DEFAULT_TOOLS = ["read", "bash", "edit", "write"];
const TOOL_DEFS = [
  { name: "read", desc: "读取文件" },
  { name: "bash", desc: "执行 shell 命令" },
  { name: "edit", desc: "编辑文件" },
  { name: "write", desc: "写入文件" },
  { name: "grep", desc: "搜索内容" },
  { name: "find", desc: "查找文件" },
  { name: "ls", desc: "列目录" },
  { name: "powershell", desc: "Windows shell" },
  { name: "codemode", desc: "脚本批量调用工具" },
  { name: "tool_search", desc: "发现并加载延迟工具" },
];
const TOOL_NAME_SET = new Set(TOOL_DEFS.map((t) => t.name));

const UNSET_OPTION: SettingOption = {
  value: "",
  label: "继承默认",
  sub: "未设置时沿用上级配置或 pi 默认值",
};

const THINKING_OPTIONS: SettingOption[] = [
  UNSET_OPTION,
  { value: "off", label: "关闭（off）", sub: "不进行思考，响应最快" },
  { value: "minimal", label: "最低（minimal）", sub: "最低限度思考预算" },
  { value: "low", label: "低（low）", sub: "较低思考预算" },
  { value: "medium", label: "中（medium）", sub: "均衡档位，pi 默认" },
  { value: "high", label: "高（high）", sub: "更充分的思考" },
  { value: "xhigh", label: "很高（xhigh）", sub: "部分模型支持" },
  { value: "max", label: "最高（max）", sub: "部分模型支持" },
];

const TRANSPORT_OPTIONS: SettingOption[] = [
  UNSET_OPTION,
  { value: "auto", label: "auto", sub: "自动选择传输协议（pi 默认）" },
  { value: "sse", label: "sse", sub: "Server-Sent Events，兼容性最好，部分网关流式中断时可尝试" },
  { value: "websocket", label: "websocket", sub: "WebSocket 长连接" },
  { value: "websocket-cached", label: "websocket-cached", sub: "WebSocket 长连接（启用缓存优化）" },
];

const NETWORK_FIELDS: FieldDef[] = [
  {
    path: "httpProxy",
    label: "HTTP 代理",
    kind: "text",
    wide: true,
    userOnly: true,
    placeholder: "例如 http://127.0.0.1:7890",
    hint: "模型请求使用的 HTTP 代理。安全策略限制只能写入用户级 settings.json，修改后需重启 RPC host 生效。",
  },
  {
    path: "transport",
    label: "传输协议",
    kind: "select",
    options: TRANSPORT_OPTIONS,
    hint: "模型 API 的传输协议，默认 auto。遇到流式响应频繁中断的中转网关时，可尝试切换为 sse。",
  },
  {
    path: "httpIdleTimeoutMs",
    label: "HTTP 空闲超时",
    kind: "text",
    placeholder: "毫秒数，或 disabled 表示不超时",
    hint: "HTTP 请求空闲超时时间（毫秒），填 disabled 禁用超时。适合长思考或响应较慢的网关。",
  },
];

const CODEMODE_OPTIONS: SettingOption[] = [
  UNSET_OPTION,
  { value: "on", label: "on", sub: "保留普通工具调用，codemode 工具可用" },
  { value: "only", label: "only", sub: "工具只能通过 codemode 脚本调用" },
];

// 默认模型字段合并进「模型」页面上方
const MODEL_DEFAULT_FIELDS: FieldDef[] = [
  {
    path: "defaultModel",
    label: "默认模型",
    kind: "model",
    wide: true,
    hint: "新会话启动时使用的模型；选择后同时写入 defaultProvider 与 defaultModel，当前打开的会话不会改变。",
  },
  {
    path: "defaultThinkingLevel",
    label: "默认思考强度",
    kind: "select",
    options: THINKING_OPTIONS,
    hint: "新会话默认的思考/推理强度；仅当所选模型支持对应档位时生效，否则由 pi 自动降级。",
  },
];

const CONFIG_PAGES: Record<ConfigTab, ConfigPage> = {
  session: {
    fields: [
      {
        path: "compaction.enabled",
        label: "自动压缩上下文",
        kind: "tri",
        defaultValue: true,
        hint: "上下文接近模型窗口上限时，自动把较早对话总结成摘要，避免超出上下文。",
      },
      {
        path: "retry.enabled",
        label: "临时失败自动重试",
        kind: "tri",
        defaultValue: true,
        hint: "请求遇到限流、网络抖动等临时错误时自动重试。",
      },
    ],
    advancedIntro: "高级：压缩与重试阈值（一般保持默认）",
    advancedFields: [
      {
        path: "compaction.reserveTokens",
        label: "触发压缩预留 tokens",
        kind: "number",
        placeholder: "16384",
        hint: "可用上下文低于该 token 数时开始自动压缩（pi 默认 16384）。",
      },
      {
        path: "compaction.keepRecentTokens",
        label: "压缩后保留 tokens",
        kind: "number",
        placeholder: "20000",
        hint: "压缩时保留最近多少 token 的对话不被总结（pi 默认 20000）。",
      },
      {
        path: "retry.maxRetries",
        label: "最大重试次数",
        kind: "number",
        placeholder: "3",
        hint: "一次请求最多自动重试几次（pi 默认 3）。",
      },
    ],
  },
  tools: {
    fields: [
      {
        path: "defaultTools",
        label: "默认启用的工具",
        kind: "tools",
        wide: true,
        hint: "点击切换工具；按 pi 的 +name / -name 规则在继承集合上增删，未勾选的工具不会开放给模型。",
      },
      {
        path: "enableSkillCommands",
        label: "技能斜杠命令",
        kind: "tri",
        defaultValue: true,
        hint: "开启后技能可以注册为 /skill:name 斜杠命令，在输入框直接调用。",
      },
      {
        path: "codemode.mode",
        label: "代码模式",
        kind: "select",
        options: CODEMODE_OPTIONS,
        hint: "允许模型写 JavaScript 批量调用工具。on：保留普通工具调用；only：普通工具调用隐藏，只能经脚本调用。",
      },
    ],
    advancedIntro: "高级：图片发送处理",
    advancedFields: [
      {
        path: "images.autoResize",
        label: "发送前自动缩放图片",
        kind: "tri",
        defaultValue: true,
        hint: "把图片缩放到最长边不超过 2000px 再发给模型，减少 token 消耗（默认开启）。",
      },
      {
        path: "images.blockImages",
        label: "禁止向模型发送图片",
        kind: "tri",
        defaultValue: false,
        hint: "开启后图片不会发送给模型。",
      },
    ],
  },
};

// 左侧菜单按使用优先级排序：核心配置（模型/会话/工具）在前，能力扩展（子代理/MCP/技能/插件）居中，界面与通知偏好在后；无分组小标签/分割线
// 快捷键一览（展示用，实际绑定见 App / Composer / Sidebar）
const SHORTCUTS: [string, string][] = [
  ["⌘ B", "展开 / 收起侧边栏"],
  ["⌘ K", "命令面板"],
  ["⌘ ,", "打开设置"],
  ["⌘ F", "搜索会话"],
  ["Enter", "发送消息"],
  ["Shift Enter", "换行"],
  ["Esc", "中止运行 / 关闭浮层"],
  ["!", "执行 shell 命令（输入框开头）"],
  ["@", "引用项目文件"],
  ["/", "斜杠命令"],
];

interface NavItem {
  key: Tab;
  label: string;
  icon: ComponentType<IconProps>;
}

const NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: "模型与扩展",
    items: [
      { key: "models", label: "模型", icon: SparkleIcon },
      { key: "agents", label: "子代理", icon: ActivityIcon },
      { key: "mcp", label: "MCP", icon: TerminalIcon },
      { key: "skills", label: "技能", icon: BulbIcon },
      { key: "plugins", label: "插件", icon: WrenchIcon },
    ],
  },
  {
    label: "偏好设置",
    items: [
      { key: "station", label: "界面", icon: LayoutIcon },
      { key: "session", label: "会话", icon: ChatIcon },
      { key: "tools", label: "工具", icon: WrenchIcon },
    ],
  },
];

const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);
const TAB_BY_KEY = new Map<Tab, NavItem>(NAV_ITEMS.map((item) => [item.key, item]));

// 搜索可索引的全部 settings 字段（含高级折叠与模型页网络设置）
const SEARCHABLE_FIELDS: { tab: Tab; field: FieldDef; advancedKey?: string }[] = [];
for (const [tab, page] of Object.entries(CONFIG_PAGES) as [ConfigTab, ConfigPage][]) {
  for (const field of page.fields) SEARCHABLE_FIELDS.push({ tab, field });
  for (const field of page.advancedFields ?? []) SEARCHABLE_FIELDS.push({ tab, field, advancedKey: tab });
}
for (const field of NETWORK_FIELDS) SEARCHABLE_FIELDS.push({ tab: "models", field, advancedKey: "network" });

// 界面页非 settings.json 字段的搜索关键词映射
const STATION_SEARCH_ITEMS: { label: string; keywords: string }[] = [
  { label: "界面语言", keywords: "语言 language lang 英文 中文" },
  { label: "代码块自动换行", keywords: "代码 换行 wrap code" },
  { label: "默认新会话目录", keywords: "目录 默认 cwd default dir" },
  { label: "常用目录", keywords: "常用 目录 saved dirs 收藏" },
  { label: "键盘快捷键", keywords: "快捷键 shortcut key 热键" },
];

function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function cloneJsonObject(obj: Record<string, unknown>): Record<string, unknown> {
  try {
    return JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
  } catch {
    return { ...obj };
  }
}

type FieldValue = string | number | boolean | null | FieldValue[] | { [key: string]: FieldValue };

function getPath(obj: Record<string, unknown>, path: string): FieldValue | undefined {
  let cur: unknown = obj;
  for (const seg of path.split(".")) {
    if (!isObj(cur) || !Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur as FieldValue;
}

function hasPath(obj: Record<string, unknown>, path: string): boolean {
  let cur: unknown = obj;
  for (const seg of path.split(".")) {
    if (!isObj(cur) || !Object.prototype.hasOwnProperty.call(cur, seg)) return false;
    cur = cur[seg];
  }
  return true;
}

function setPath(obj: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  const segs = path.split(".");
  const root: Record<string, unknown> = { ...obj };
  const trail: { parent: Record<string, unknown>; key: string; node: Record<string, unknown> }[] = [];
  let cur = root;
  for (let i = 0; i < segs.length - 1; i += 1) {
    const seg = segs[i]!;
    const existing = cur[seg];
    const next: Record<string, unknown> = isObj(existing) ? { ...existing } : {};
    cur[seg] = next;
    trail.push({ parent: cur, key: seg, node: next });
    cur = next;
  }
  const last = segs[segs.length - 1]!;
  if (value === undefined) delete cur[last];
  else cur[last] = value;
  for (let i = trail.length - 1; i >= 0; i -= 1) {
    const item = trail[i]!;
    if (Object.keys(item.node).length === 0) delete item.parent[item.key];
  }
  return root;
}

function modelCombo(settings: Record<string, unknown>): { provider: string; model: string } {
  const provider = typeof settings.defaultProvider === "string" ? settings.defaultProvider : "";
  const model = typeof settings.defaultModel === "string" ? settings.defaultModel : "";
  return { provider, model };
}

function resolveToolList(list: unknown, base: string[]): string[] {
  if (!Array.isArray(list)) return base.slice();
  const entries = list.filter(
    (x): x is string => typeof x === "string" && x.trim() !== "",
  );
  const plain = entries.filter((e) => !e.startsWith("+") && !e.startsWith("-"));
  const set = new Set<string>(plain.length > 0 ? plain : base);
  for (const entry of entries) {
    if (entry.startsWith("+") && entry.length > 1) set.add(entry.slice(1));
    else if (entry.startsWith("-") && entry.length > 1) set.delete(entry.slice(1));
  }
  return [...set];
}

function isOverrideToolList(list: unknown): boolean {
  return Array.isArray(list) && list.some(
    (e) => typeof e === "string" && e !== "" && !e.startsWith("+") && !e.startsWith("-"),
  );
}

function sameToolSet(a: Iterable<string>, b: Iterable<string>): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const name of sa) if (!sb.has(name)) return false;
  return true;
}

function orderedTools(names: Set<string>): string[] {
  const known = TOOL_DEFS.map((t) => t.name).filter((name) => names.has(name));
  const extras = [...names].filter((name) => !TOOL_NAME_SET.has(name)).sort();
  return [...known, ...extras];
}

// 只表达「值来自哪一层」，值本身已经在控件中展示；未显式设置时返回空，保持标签区干净
function sourceLabel(
  field: FieldDef,
  data: ConfigSettingsResponse | null,
  draft: Record<string, unknown>,
  scope: ConfigScope,
): string {
  if (!data || field.kind === "tools") return "";
  const ownScope = scope === "project" ? g("项目级") : g("用户级");
  if (field.kind === "model") {
    const current = modelCombo(draft);
    if (current.model || current.provider) return ownScope;
    if (scope === "project") {
      const user = modelCombo(data.user.settings);
      if (user.model || user.provider) return g("继承用户级");
    }
    return "";
  }
  if (hasPath(draft, field.path)) return ownScope;
  if (scope === "project" && hasPath(data.user.settings, field.path)) return g("继承用户级");
  return "";
}

function fieldInputValue(field: FieldDef, value: unknown): string {
  if (field.kind === "number") return typeof value === "number" ? String(value) : "";
  return typeof value === "string" ? value : "";
}

const MODEL_UNSET_OPTION: SettingOption = {
  value: "",
  label: "自动选择",
  sub: "不写入 defaultProvider / defaultModel，由 pi 自动选择可用模型",
};

interface ChangeRow {
  path: string;
  label: string;
  before: string;
  after: string;
}

interface SavePayload {
  scope: ConfigScope;
  cwd: string | null;
  settings: Record<string, unknown>;
  baseMtime: number | null;
}

const FIELD_BY_PATH = new Map<string, FieldDef>();
for (const field of MODEL_DEFAULT_FIELDS) FIELD_BY_PATH.set(field.path, field);
for (const page of Object.values(CONFIG_PAGES)) {
  for (const field of page.fields) FIELD_BY_PATH.set(field.path, field);
  for (const field of page.advancedFields ?? []) FIELD_BY_PATH.set(field.path, field);
}
for (const field of NETWORK_FIELDS) FIELD_BY_PATH.set(field.path, field);
const EXTRA_FIELD_LABELS: Record<string, string> = {
  defaultProvider: "默认 Provider（defaultProvider）",
  defaultModel: "默认模型（defaultModel）",
  "compaction.enabled": "自动压缩上下文",
  "compaction.reserveTokens": "触发压缩预留 tokens",
  "compaction.keepRecentTokens": "压缩后保留 tokens",
  "retry.enabled": "临时失败自动重试",
  "retry.maxRetries": "最大重试次数",
};
for (const [path, label] of Object.entries(EXTRA_FIELD_LABELS)) {
  if (!FIELD_BY_PATH.has(path)) {
    const isNumber = path.startsWith("retry.") || path.startsWith("compaction.");
    FIELD_BY_PATH.set(path, {
      path,
      label,
      kind: isNumber ? "number" : "text",
      hint: "",
    });
  }
}

function flattenSettings(
  obj: Record<string, unknown>,
  prefix = "",
  out = new Map<string, unknown>(),
): Map<string, unknown> {
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isObj(value) && Object.keys(value).length > 0) flattenSettings(value, path, out);
    else out.set(path, value);
  }
  return out;
}

function formatChangeValue(path: string, value: unknown): string {
  if (value === undefined) return g("未设置");
  if (typeof value === "boolean") return value ? g("开") : g("关");
  if (Array.isArray(value)) return value.length > 0 ? value.join(" ") : "[]";
  if (value === null) return "null";
  if (typeof value === "object") return JSON.stringify(value);
  const field = FIELD_BY_PATH.get(path);
  if (field) {
    if (field.kind === "tri") return value ? g("开") : g("关");
    const opt = field.options?.find((o) => o.value === String(value));
    if (opt) return g(opt.label);
  }
  const str = String(value);
  return str.length > 46 ? `${str.slice(0, 45)}…` : str || '""';
}

function computeChanges(before: Record<string, unknown>, after: Record<string, unknown>): ChangeRow[] {
  const a = flattenSettings(before);
  const b = flattenSettings(after);
  const paths = Array.from(new Set([...a.keys(), ...b.keys()])).sort();
  const rows: ChangeRow[] = [];
  for (const path of paths) {
    const av = a.get(path);
    const bv = b.get(path);
    const beforeText = formatChangeValue(path, av);
    const afterText = formatChangeValue(path, bv);
    if (beforeText === afterText) continue;
    const field = FIELD_BY_PATH.get(path);
    rows.push({ path, label: g(field?.label ?? path), before: beforeText, after: afterText });
  }
  return rows;
}

function isFieldModified(
  field: FieldDef,
  draft: Record<string, unknown>,
  base: Record<string, unknown>,
): boolean {
  if (field.kind === "model") {
    const a = modelCombo(draft);
    const b = modelCombo(base);
    return a.provider !== b.provider || a.model !== b.model;
  }
  return JSON.stringify(getPath(draft, field.path) ?? null) !==
    JSON.stringify(getPath(base, field.path) ?? null);
}

function hasExplicitField(field: FieldDef, draft: Record<string, unknown>): boolean {
  if (field.kind === "model") {
    const combo = modelCombo(draft);
    return Boolean(combo.provider || combo.model);
  }
  return hasPath(draft, field.path);
}

export function SettingsDialog({
  cwd,
  activeSession,
  knownCwds,
  defaultCwd,
  savedDirs,
  sessionRunning,
  sidebarOffset = 0,
  codeWrap,
  onApplyStation,
  onClose,
}: SettingsDialogProps) {
  const tr = useT();
  const lang = useLang();
  const [tab, setTab] = useState<Tab>("models");
  const [navQuery, setNavQuery] = useState("");
  const [scope, setScope] = useState<ConfigScope>("user");
  const [data, setData] = useState<ConfigSettingsResponse | null>(null);
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [restartInfo, setRestartInfo] = useState<{ scope: ConfigScope; cwd: string | null } | null>(null);
  const [restartPhase, setRestartPhase] = useState<"idle" | "arming" | "restarting" | "done">("idle");
  const [restartMsg, setRestartMsg] = useState("");
  const baseRef = useRef<Record<string, unknown>>({});
  const [restoreCandidate, setRestoreCandidate] = useState<{
    scope: ConfigScope;
    cwd: string | null;
    backupMtime: number | null;
    changes: ChangeRow[];
  } | null>(null);

  const [newDir, setNewDir] = useState("");
  const [stationMsg, setStationMsg] = useState<string | null>(null);
  const [trustingProject, setTrustingProject] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState<Record<string, boolean>>({});
  const [highlight, setHighlight] = useState<{ path: string; tick: number } | null>(null);

  const [manageData, setManageData] = useState<ManageOverview | null>(null);
  const [manageLoading, setManageLoading] = useState(false);
  const [restartAllBusy, setRestartAllBusy] = useState(false);
  const manageCwdRef = useRef<string | null>(null);

  const currentFile: ConfigFileState | null =
    scope === "project" ? (data?.project ?? null) : (data?.user ?? null);
  const isManageTab = isManageTabKey(tab);
  const isModelLibTab = tab === "models";
  const isConfigTab = !isManageTab && tab !== "station";

  const manageNotify = useCallback((msg: string) => {
    setStatus(msg);
    setError(null);
  }, []);

  const manageReportError = useCallback((e: unknown) => {
    setError(e instanceof Error ? e.message : String(e));
    setStatus(null);
  }, []);

  const reloadManage = useCallback(async (): Promise<ManageOverview | null> => {
    try {
      const res = await fetchManageOverview(cwd);
      setManageData(res);
      // 关闭/启用模型会改变默认模型候选，同步刷新候选列表（不改动未保存的草稿）
      void fetchConfigSettings(cwd)
        .then((cfg) => {
          setData((prev) => (prev ? { ...prev, models: cfg.models, modelsSource: cfg.modelsSource } : prev));
        })
        .catch(() => {});
      setError(null);
      return res;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    }
  }, [cwd]);

  useEffect(() => {
    if (!isManageTabKey(tab)) return;
    if (manageData && manageCwdRef.current === cwd) return;
    manageCwdRef.current = cwd;
    let alive = true;
    setManageLoading(true);
    fetchManageOverview(cwd)
      .then((res) => {
        if (alive) setManageData(res);
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive) setManageLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [tab, cwd, manageData]);

  async function restartAllHosts() {
    if (!window.confirm(tr("重启全部 RPC host？正在运行的会话输出会被中断（草稿会话会被跳过）。"))) return;
    setRestartAllBusy(true);
    setStatus(null);
    setError(null);
    try {
      const res = await restartRpcHost(null);
      setStatus(tr("已重启 {n} 个 RPC host（跳过 {skipped} 个草稿会话）", { n: res.restarted, skipped: res.skipped }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRestartAllBusy(false);
    }
  }

  function markChanged() {
    setDirty(true);
    setStatus(null);
    setError(null);
    setRestoreCandidate(null);
  }

  function applyLoaded(res: ConfigSettingsResponse, targetScope: ConfigScope) {
    const actualScope: ConfigScope = targetScope === "project" && !res.project ? "user" : targetScope;
    setScope(actualScope);
    const file = actualScope === "project" ? res.project : res.user;
    const base = file?.settings ?? {};
    const cloned = cloneJsonObject(base);
    baseRef.current = cloneJsonObject(base);
    setDraft(cloned);
    setDirty(false);
    setStatus(null);
    setRestoreCandidate(null);
    setRestartInfo(null);
    setRestartPhase("idle");
    setRestartMsg("");
  }

  async function loadConfig(targetScope: ConfigScope = scope) {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchConfigSettings(cwd);
      setData(res);
      applyLoaded(res, targetScope);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadConfig("user");
    // 打开对话框或切换项目目录时重新读取；scope 由用户操作驱动，不在此处作为依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd]);

  function requestClose() {
    if (dirty && !window.confirm(tr("有未保存的修改，确定关闭设置？"))) return;
    onClose();
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        requestClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  function changeScope(next: ConfigScope) {
    if (next === scope) return;
    if (next === "project" && !data?.project) return;
    if (dirty && !window.confirm(tr("当前作用域有未保存的修改，切换会丢弃这些修改，确定继续？"))) return;
    const nextFile = next === "project" ? data?.project : data?.user;
    const base = nextFile?.settings ?? {};
    const cloned = cloneJsonObject(base);
    baseRef.current = cloneJsonObject(base);
    setScope(next);
    setDraft(cloned);
    setDirty(false);
    setError(null);
    setStatus(null);
    setRestoreCandidate(null);
    setRestartInfo(null);
    setRestartPhase("idle");
    setRestartMsg("");
  }

  function switchTab(next: Tab) {
    if (next === tab) return;
    setError(null);
    setStatus(null);
    if (next === "station") setStationMsg(null);
    setTab(next);
  }

  // 计算字段当前生效值：当前作用域草稿 → 用户级（项目作用域继承时）→ pi 内置默认
  function effectiveFieldValue(field: FieldDef): unknown {
    if (hasPath(draft, field.path)) return getPath(draft, field.path);
    if (scope === "project" && data && hasPath(data.user.settings, field.path)) {
      return getPath(data.user.settings, field.path);
    }
    return field.kind === "tri" ? (field.defaultValue ?? false) : undefined;
  }

  function updateField(field: FieldDef, input: string) {
    let value: unknown;
    if (field.kind === "number") {
      if (input.trim() === "") value = undefined;
      else {
        const n = Number(input);
        if (!Number.isFinite(n)) return;
        value = n;
      }
    } else if (field.path === "httpIdleTimeoutMs") {
      const raw = input.trim();
      if (raw === "") value = undefined;
      else if (raw === "disabled") value = "disabled";
      else {
        const n = Number(raw);
        value = Number.isFinite(n) ? n : raw;
      }
    } else {
      value = input === "" ? undefined : input;
    }
    setDraft((prev) => setPath(prev, field.path, value));
    markChanged();
  }

  function toggleTriField(field: FieldDef) {
    if (field.userOnly && scope === "project") return;
    const next = !effectiveFieldValue(field);
    setDraft((prev) => setPath(prev, field.path, next));
    markChanged();
  }

  function toggleAdvanced(key: string) {
    setAdvancedOpen((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function jumpToField(targetTab: Tab, fieldPath: string, advKey?: string) {
    setTab(targetTab);
    setNavQuery("");
    setError(null);
    if (advKey) setAdvancedOpen((prev) => ({ ...prev, [advKey]: true }));
    setHighlight({ path: fieldPath, tick: Date.now() });
  }

  useEffect(() => {
    if (!highlight) return;
    const selector = `.set-body [data-field-path="${CSS.escape(highlight.path)}"]`;
    document.querySelector(selector)?.scrollIntoView({ block: "center", behavior: "smooth" });
    const timer = window.setTimeout(() => setHighlight(null), 2400);
    return () => window.clearTimeout(timer);
  }, [highlight]);

  function updateModel(value: string) {
    let provider = "";
    let model = "";
    if (value) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (
          Array.isArray(parsed) &&
          typeof parsed[0] === "string" &&
          typeof parsed[1] === "string"
        ) {
          provider = parsed[0];
          model = parsed[1];
        }
      } catch {
        return;
      }
    }
    setDraft((prev) => {
      let next = setPath(prev, "defaultModel", model || undefined);
      next = setPath(next, "defaultProvider", provider || undefined);
      return next;
    });
    markChanged();
  }

  function inheritedTools(): string[] {
    if (scope !== "project") return PI_DEFAULT_TOOLS.slice();
    return resolveToolList(data?.user.settings.defaultTools, PI_DEFAULT_TOOLS);
  }

  function toggleTool(name: string) {
    const inherited = inheritedTools();
    const currentList = draft.defaultTools;
    const selected = new Set(resolveToolList(currentList, inherited));
    if (selected.has(name)) selected.delete(name);
    else selected.add(name);

    let nextValue: string[] | undefined;
    if (isOverrideToolList(currentList)) {
      nextValue = sameToolSet(selected, inherited) ? undefined : orderedTools(selected);
    } else {
      const added = orderedTools(selected).filter((n) => !inherited.includes(n));
      const removed = orderedTools(new Set(inherited)).filter((n) => !selected.has(n));
      const delta = [...added.map((n) => `+${n}`), ...removed.map((n) => `-${n}`)];
      nextValue = delta.length > 0 ? delta : undefined;
    }
    setDraft((prev) => setPath(prev, "defaultTools", nextValue));
    markChanged();
  }

  function resetField(field: FieldDef) {
    if (field.kind === "model") {
      setDraft((prev) => {
        let next = setPath(prev, "defaultModel", undefined);
        next = setPath(next, "defaultProvider", undefined);
        return next;
      });
    } else {
      setDraft((prev) => setPath(prev, field.path, undefined));
    }
    markChanged();
  }

  function prepareSave() {
    setError(null);
    setStatus(null);
    if (scope === "project" && !data?.project) {
      setError(tr("当前没有可用的项目目录"));
      return;
    }
    if (!currentFile) {
      setError(tr("配置尚未加载完成"));
      return;
    }
    setRestoreCandidate(null);
    void commitSave({
      scope,
      cwd,
      settings: draft,
      baseMtime: currentFile.mtime,
    });
  }

  function applySavedFile(saved: {
    scope: ConfigScope;
    file: ConfigFileState;
    hosts?: ConfigSettingsResponse["hosts"];
  }, message: string) {
    setData((prev) => {
      if (!prev) return prev;
      const next = saved.scope === "project"
        ? { ...prev, project: saved.file }
        : { ...prev, user: saved.file };
      return saved.hosts ? { ...next, hosts: saved.hosts } : next;
    });
    const nextDraft = cloneJsonObject(saved.file.settings);
    baseRef.current = cloneJsonObject(saved.file.settings);
    setDraft(nextDraft);
    setDirty(false);
    setRestoreCandidate(null);
    setStatus(message);
    setRestartInfo({ scope: saved.scope, cwd: saved.scope === "project" ? cwd : null });
    setRestartPhase("idle");
    setRestartMsg("");
  }

  async function commitSave(pending: SavePayload) {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const saved = await saveConfigSettings({
        scope: pending.scope,
        cwd: pending.cwd,
        settings: pending.settings,
        baseMtime: pending.baseMtime,
      });
      const hadExisting = Boolean(currentFile?.exists);
      applySavedFile(
        saved,
        tr("已保存到 {path}{suffix}", {
          path: saved.file.path,
          suffix: hadExisting ? tr("（原文件已备份为 .bak）") : "",
        }),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  async function beginRestoreBackup() {
    if (!currentFile) return;
    setError(null);
    setStatus(null);
    try {
      const { backup } = await fetchConfigBackup(scope, cwd);
      if (!backup.exists) {
        setError(tr("还没有可恢复的备份文件（保存一次后会自动生成 settings.json.bak）"));
        return;
      }
      if (backup.error) {
        setError(tr("备份文件无法解析：{error}", { error: backup.error }));
        return;
      }
      setRestoreCandidate({
        scope,
        cwd,
        backupMtime: backup.mtime,
        changes: computeChanges(currentFile.settings, backup.settings),
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function confirmRestoreBackup() {
    if (!restoreCandidate || !currentFile || saving) return;
    setSaving(true);
    setError(null);
    try {
      const restored = await restoreConfigBackup({
        scope: restoreCandidate.scope,
        cwd: restoreCandidate.cwd,
        baseMtime: currentFile.mtime,
      });
      applySavedFile(restored, tr("已从 .bak 恢复上次配置（恢复前的文件已轮换到 .bak）"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  function restartTargetHosts() {
    if (!restartInfo) return [];
    const hosts = (data?.hosts ?? []).filter((h) => !String(h.key).startsWith("new:"));
    if (restartInfo.scope === "user") return hosts;
    return hosts.filter((h) => restartInfo.cwd && h.cwd === restartInfo.cwd);
  }

  function restartNeedsConfirm() {
    if (!restartInfo) return false;
    const affected = restartTargetHosts();
    if (affected.some((h) => h.running)) return true;
    return (
      restartInfo.scope === "project" &&
      Boolean(activeSession && activeSession.cwd === restartInfo.cwd && sessionRunning)
    );
  }

  async function handleRestart() {
    if (!restartInfo) return;
    if (restartPhase === "idle" && restartNeedsConfirm()) {
      setRestartPhase("arming");
      return;
    }
      const targetScope = restartInfo.scope;
      const targetCwd = restartInfo.cwd;
      const noHostMsg = targetScope === "user"
        ? tr("当前没有需要重启的 RPC host")
        : tr("当前项目没有需要重启的 RPC host");
      setRestartPhase("restarting");
      setError(null);
      setRestartMsg("");
      try {
        const res = await restartRpcHost(targetScope === "user" ? null : targetCwd);
        setRestartPhase("done");
        const parts: string[] = [
          res.restarted > 0 ? tr("已重启 {n} 个 RPC host", { n: res.restarted }) : noHostMsg,
        ];
      if (res.skipped > 0) parts.push(tr("{n} 个新会话草稿不受影响，新会话会读取新配置", { n: res.skipped }));
      setRestartMsg(parts.join(tr("；")));
    } catch (e) {
      setRestartPhase("idle");
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  // 界面偏好全部即时写入 localStorage（onApplyStation 内部已做持久化），无需二次确认
  function resetStation() {
    onApplyStation({ defaultCwd: "", codeWrap: false });
    setStationMsg(tr("已恢复默认界面设置（常用目录已保留）"));
  }

  function addStationDir() {
    const dir = newDir.trim();
    if (!dir) return;
    const next = savedDirs.includes(dir) ? savedDirs : [...savedDirs, dir];
    onApplyStation({ savedDirs: next });
    setNewDir("");
    setStationMsg(null);
  }

  async function handleTrustProject() {
    const targetCwd = cwd ?? data?.cwd ?? activeSession?.cwd;
    if (!targetCwd || trustingProject) return;
    setTrustingProject(true);
    setError(null);
    setStatus(null);
    try {
      await trustProject(targetCwd);
      // 只刷新 trust / hosts 等数据，不重置用户正在编辑的 draft
      const res = await fetchConfigSettings(cwd);
      setData(res);
      setStatus(tr("已信任该项目；重启 RPC host 后项目配置才会被 pi 加载。"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setTrustingProject(false);
    }
  }

  function renderScopeRow(extraActions?: ReactNode) {
    return (
      <div className="set-scope-row">
        <fieldset className="set-seg" aria-label={tr("配置作用域")}>
          <button
            type="button"
            className={scope === "user" ? "on" : ""}
            title={data?.user.path ? tr("用户级配置：{path}", { path: data.user.path }) : undefined}
            onClick={() => changeScope("user")}
          >
            {tr("用户级")}
          </button>
          <button
            type="button"
            className={scope === "project" ? "on" : ""}
            disabled={!data?.project}
            title={data?.project?.path ?? (data?.project ? tr("编辑当前项目的 .pi/settings.json") : tr("先打开一个会话以编辑项目配置"))}
            onClick={() => changeScope("project")}
          >
            {tr("当前项目")}
          </button>
        </fieldset>
        <span className="set-head-spacer" />
        {extraActions}
        {(isConfigTab || isModelLibTab) && currentFile?.exists && (
          <button
            type="button"
            className="set-mini-btn"
            disabled={loading || saving || !currentFile.backup?.exists}
            title={
              currentFile.backup?.exists
                ? tr("用上次 .bak 备份（{time}）覆盖当前文件", {
                    time: currentFile.backup.mtime ? new Date(currentFile.backup.mtime).toLocaleString() : tr("时间未知"),
                  })
                : tr("还没有备份文件；保存一次后会自动生成 settings.json.bak")
            }
            onClick={() => void beginRestoreBackup()}
          >
            {tr("恢复备份")}
          </button>
        )}
      </div>
    );
  }

  function renderTrustBanner() {
    if (scope !== "project" || !data || data.trust === true) return null;
    return (
      <div className="set-banner warn set-trust-banner">
        <span className="set-trust-text">
          {data.trust === false
            ? tr("该项目在 trust.json 中被拒绝信任，pi 不会加载项目 .pi 配置。")
            : tr("该项目尚未记录信任决定；RPC 模式的 pi 不会弹出信任提示，项目配置默认不会加载。")}
          {tr("点击右侧按钮授权（保存到 trust.json），重启 RPC host 后项目配置生效。")}
        </span>
        <button
          type="button"
          className="set-mini-btn"
          disabled={trustingProject || !(cwd ?? data.cwd)}
          onClick={() => void handleTrustProject()}
        >
          {trustingProject ? tr("授权中…") : tr("信任此项目")}
        </button>
      </div>
    );
  }

  function renderModelSelect() {
    const current = modelCombo(draft);
    const currentValue = current.model ? JSON.stringify([current.provider, current.model]) : "";
    const options = new Map<string, SettingOption>();
    const off = new Set(manageData?.models.disabledModels ?? []);
    for (const m of data?.models ?? []) {
      if (off.has(`${m.provider}/${m.id}`)) continue;
      const value = JSON.stringify([m.provider, m.id]);
      const displayName = m.name && m.name !== m.id ? m.name : m.id;
      options.set(value, {
        value,
        label: displayName,
        sub: m.provider ? `${m.provider} / ${m.id}` : m.id,
        group: m.provider || tr("其他"),
      });
    }
    if (current.model && !options.has(currentValue)) {
      options.set(currentValue, {
        value: currentValue,
        label: current.model,
        sub: current.provider ? tr("当前 provider：{provider}", { provider: current.provider }) : tr("当前值不在候选列表中"),
        group: current.provider || tr("当前值"),
      });
    }
    return (
      <SettingSelect
        value={currentValue}
        options={[MODEL_UNSET_OPTION, ...options.values()]}
        onChange={updateModel}
        ariaLabel="默认模型"
        leading={<SparkleIcon />}
        searchable
      />
    );
  }

  function renderToolChips() {
    const inherited = inheritedTools();
    const selected = new Set(resolveToolList(draft.defaultTools, inherited));
    const extras = new Set<string>();
    for (const name of [...inherited, ...selected]) {
      if (!TOOL_NAME_SET.has(name)) extras.add(name);
    }
    const allTools = [
      ...TOOL_DEFS,
      ...[...extras].sort().map((name) => ({ name, desc: tr("来自当前配置") })),
    ];
    return (
      <fieldset className="set-tools" aria-label={tr("默认启用的工具")}>
        {allTools.map((tool) => {
          const on = selected.has(tool.name);
          return (
            <button
              key={tool.name}
              type="button"
              className={`set-tool-chip ${on ? "on" : ""}`}
              aria-pressed={on}
              title={tr(tool.desc)}
              onClick={() => toggleTool(tool.name)}
            >
              <span className="set-tool-dot" />
              {tool.name}
            </button>
          );
        })}
      </fieldset>
    );
  }

  function renderField(field: FieldDef) {
    const value = getPath(draft, field.path);
    const disabled = Boolean(field.userOnly && scope === "project");
    const src = disabled ? tr("仅用户级可配置") : sourceLabel(field, data, draft, scope);
    const wide = Boolean(field.wide) || field.kind === "tools" || field.kind === "model";
    const modified = isFieldModified(field, draft, baseRef.current);
    const explicit = hasExplicitField(field, draft);
    let hint = tr(field.hint);
    if (field.kind === "model") {
      hint += ` ${data?.modelsSource === "rpc"
        ? tr("候选来自当前运行中的 pi 会话（get_available_models 已校准）。")
        : tr("候选来自 models.json 与 pi 模型缓存；打开会话后会校准。")}`;
    }
    let leading: ReactNode;
    if (field.path === "defaultThinkingLevel") leading = <BulbIcon />;
    else if (field.path === "defaultModel") leading = <SparkleIcon />;

    let control: ReactNode;
    if (field.kind === "model") {
      control = renderModelSelect();
    } else if (field.kind === "tools") {
      control = renderToolChips();
    } else if (field.kind === "tri") {
      const on = Boolean(effectiveFieldValue(field));
      control = (
        <div className="set-switch-row">
          <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-label={tr(field.label)}
            className={`set-switch ${on ? "on" : ""}`}
            disabled={disabled}
            onClick={() => toggleTriField(field)}
          >
            <span className="set-switch-knob" />
          </button>
          <span className="set-switch-text">{on ? tr("开") : tr("关")}</span>
        </div>
      );
    } else if (field.kind === "select") {
      control = (
        <SettingSelect
          value={fieldInputValue(field, value)}
          options={field.options ?? [UNSET_OPTION]}
          onChange={(next) => updateField(field, next)}
          ariaLabel={field.label}
          leading={leading}
        />
      );
    } else {
      control = (
        <input
          value={fieldInputValue(field, value)}
          placeholder={field.placeholder ? tr(field.placeholder) : ""}
          inputMode={field.kind === "number" ? "numeric" : undefined}
          aria-label={tr(field.label)}
          disabled={disabled}
          onChange={(e) => updateField(field, e.target.value)}
        />
      );
    }

    return (
      <div
        key={field.path}
        data-field-path={field.path}
        className={`set-field ${wide ? "wide" : ""} ${field.kind === "tools" ? "free" : ""} ${highlight?.path === field.path ? "flash" : ""}`}
      >
        <div className="set-field-head">
          <span className="set-field-label">
            {modified && <span className="set-field-dot" title={tr("已修改")} />}
            {tr(field.label)}
          </span>
          <HintDot text={hint} />
          {src && (
            <span className="set-field-src" title={src}>
              {src}
            </span>
          )}
          {explicit && !disabled && (
            <button
              type="button"
              className="set-field-reset"
              title={tr("清除此项的显式配置，恢复继承 / 默认")}
              onClick={() => resetField(field)}
            >
              {scope === "project" ? tr("恢复继承") : tr("恢复默认")}
            </button>
          )}
        </div>
        <div className="set-field-control">
          {control}
        </div>
      </div>
    );
  }

  function renderCollapseHeader(_key: string, label: string, open: boolean, onToggle: () => void) {
    return (
      <button
        type="button"
        className="set-advanced-toggle"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className={`set-advanced-caret ${open ? "open" : ""}`} aria-hidden="true">▸</span>
        <span>{tr(label)}</span>
      </button>
    );
  }

  function renderAdvancedSection(key: string, intro: string | undefined, fields: FieldDef[] | undefined) {
    if (!fields || fields.length === 0) return null;
    const open = Boolean(advancedOpen[key]);
    return (
      <div className="set-advanced">
        {renderCollapseHeader(key, intro ?? "高级设置", open, () => toggleAdvanced(key))}
        {open && <div className="set-fields set-advanced-body">{fields.map(renderField)}</div>}
      </div>
    );
  }

  function renderFieldTab(page: ConfigPage, tabKey: ConfigTab) {
    return (
      <>
        {renderScopeRow()}
        {renderTrustBanner()}
        {currentFile?.error && (
          <div className="set-banner warn">
            {tr("原文件解析失败：{error}。可从 .bak 恢复备份，或直接保存覆盖原文件（原文件会备份为 .bak）。", { error: translateServerError(currentFile.error) })}
          </div>
        )}
        <div className="set-fields">{page.fields.map(renderField)}</div>
        {renderAdvancedSection(tabKey, page.advancedIntro, page.advancedFields)}
      </>
    );
  }

  function renderStationTab() {
    const shortcutsOpen = Boolean(advancedOpen.shortcuts);
    return (
      <>
        <div className="set-fields">
          <div className="set-field">
            <div className="set-field-head">
              <span className="set-field-label">{tr("界面语言")}</span>
              <HintDot text={tr("选择 Pi Station 界面的显示语言，保存在当前浏览器 localStorage。")} />
            </div>
            <div className="set-field-control">
              <SettingSelect
                value={lang}
                options={[
                  { value: "zh", label: "简体中文" },
                  { value: "en", label: "English" },
                ]}
                onChange={(v) => setLang(v === "en" ? "en" : "zh")}
                ariaLabel={tr("界面语言")}
              />
            </div>
          </div>
          <div className="set-field">
            <div className="set-field-head">
              <span className="set-field-label">{tr("代码块自动换行")}</span>
              <HintDot text={tr("关闭时代码块保持单行并横向滚动；该偏好只保存在当前浏览器。")} />
            </div>
            <div className="set-field-control">
              <SettingSelect
                value={codeWrap ? "wrap" : "nowrap"}
                options={[
                  { value: "wrap", label: tr("自动换行") },
                  { value: "nowrap", label: tr("横向滚动") },
                ]}
                onChange={(v) => {
                  onApplyStation({ codeWrap: v === "wrap" });
                  setStationMsg(null);
                }}
                ariaLabel={tr("代码块自动换行")}
              />
            </div>
          </div>
          <div className="set-field">
            <div className="set-field-head">
              <span className="set-field-label">{tr("默认新会话目录")}</span>
              <HintDot text={`${tr("打开界面时没有选中任何会话，新建会话会优先使用这个目录。")} ${tr("侧栏宽度可拖拽边缘调整、双击分隔线复位。")}`} />
            </div>
            <div className="set-field-control">
              <input
                list="set-known-cwds"
                value={defaultCwd}
                placeholder={tr("例如 /Users/you/code/project")}
                aria-label={tr("默认新会话目录")}
                onChange={(e) => {
                  onApplyStation({ defaultCwd: e.target.value });
                  setStationMsg(null);
                }}
              />
              <datalist id="set-known-cwds">
                {knownCwds.map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
              {defaultCwd && (
                <button
                  type="button"
                  className="set-mini-btn"
                  onClick={() => {
                    onApplyStation({ defaultCwd: "" });
                    setStationMsg(null);
                  }}
                >
                  {tr("清空")}
                </button>
              )}
            </div>
          </div>
          <div className="set-field wide free">
            <div className="set-field-head">
              <span className="set-field-label">{tr("常用目录")}</span>
              <HintDot text={tr("{n} 个，可在新建会话的目录选择器中使用", { n: savedDirs.length })} />
            </div>
            <div className="set-field-control">
              <input
                value={newDir}
                placeholder={tr("添加常用目录路径")}
                aria-label={tr("添加常用目录")}
                onChange={(e) => setNewDir(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addStationDir();
                  }
                }}
              />
              <button
                type="button"
                className="set-mini-btn"
                disabled={!newDir.trim()}
                onClick={addStationDir}
              >
                {tr("添加")}
              </button>
            </div>
            <div className="set-dir-list">
              {savedDirs.length === 0 ? (
                <div className="set-empty">{tr("暂无常用目录")}</div>
              ) : (
                savedDirs.map((dir) => (
                  <div className="set-dir-item" key={dir}>
                    <span className="set-dir-path" title={dir}>
                      {dir}
                    </span>
                    <button
                      type="button"
                      className="set-mini-btn"
                      onClick={() => {
                        onApplyStation({ savedDirs: savedDirs.filter((d) => d !== dir) });
                        setStationMsg(null);
                      }}
                    >
                      {tr("移除")}
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
        <div className="set-advanced">
          {renderCollapseHeader("shortcuts", "键盘快捷键（界面任意位置可用）", shortcutsOpen, () => toggleAdvanced("shortcuts"))}
          {shortcutsOpen && (
            <div className="set-kbd-list set-advanced-body">
              {SHORTCUTS.map(([keys, desc]) => (
                <div className="set-kbd-row" key={keys}>
                  <span className="set-kbd-keys">
                    {keys.split(" ").map((k) => (
                      <kbd key={k}>{k}</kbd>
                    ))}
                  </span>
                  <span className="set-kbd-desc">{tr(desc)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="set-station-actions">
          <button type="button" className="btn" onClick={resetStation}>
            {tr("恢复默认界面设置")}
          </button>
          {stationMsg && <span className="set-status-inline">{stationMsg}</span>}
        </div>
      </>
    );
  }

  function renderDiffRows(rows: ChangeRow[]) {
    if (rows.length === 0) {
      return <div className="set-diff-empty">{tr("字段值没有变化（与当前文件一致）。")}</div>;
    }
    return (
      <div className="set-diff-list">
        {rows.map((row) => (
          <div key={row.path} className="set-diff-row" title={row.path}>
            <span className="set-diff-label">{row.label}</span>
            <span className="set-diff-before">{row.before}</span>
            <ArrowRightIcon size={12} className="set-diff-arrow" />
            <span className="set-diff-after">{row.after}</span>
          </div>
        ))}
      </div>
    );
  }

  function renderRestorePanel() {
    if (!restoreCandidate) return null;
    const time = restoreCandidate.backupMtime
      ? new Date(restoreCandidate.backupMtime).toLocaleString()
      : tr("时间未知");
    return (
      <div className="set-panel">
        <div className="set-panel-head">
          <span className="set-panel-title">
            {tr("恢复 .bak 备份（{time}）将覆盖当前配置 · {n} 项变化", { time, n: restoreCandidate.changes.length })}
          </span>
          <span className="set-panel-actions">
            <button type="button" className="set-mini-btn" onClick={() => setRestoreCandidate(null)}>
              {tr("取消")}
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={saving}
              onClick={() => void confirmRestoreBackup()}
            >
              {saving ? tr("恢复中…") : tr("确认恢复")}
            </button>
          </span>
        </div>
        {renderDiffRows(restoreCandidate.changes)}
      </div>
    );
  }

  function renderRestart() {
    if (!restartInfo) return null;
    if (restartPhase === "done") {
      return (
        <div className="set-restart">
          <span className="set-restart-text">{restartMsg || tr("已重启 RPC host")}</span>
        </div>
      );
    }
    const affected = restartTargetHosts();
    const projectActive =
      restartInfo.scope === "project" &&
      Boolean(activeSession && activeSession.cwd === restartInfo.cwd);
    const count = Math.max(affected.length, projectActive ? 1 : 0);
    if (count === 0) {
      return (
        <div className="set-restart">
          <span className="set-restart-text">
            {restartInfo.scope === "user"
              ? tr("用户级配置已写入；当前没有运行中的 RPC host，新会话 / 新进程会自动读取新配置。")
              : tr("项目级配置已写入；当前没有运行中的 RPC host，新会话会自动读取新配置。")}
          </span>
        </div>
      );
    }
    return (
      <div className="set-restart">
        <span className="set-restart-text">
          {tr("{scope}；还有 {count} 个 RPC host 在使用旧配置，重启后生效。", {
            scope: restartInfo.scope === "user" ? tr("用户级配置对所有项目生效") : tr("项目级配置仅影响当前项目"),
            count,
          })}
        </span>
        <button
          type="button"
          className="btn"
          disabled={restartPhase === "restarting"}
          onClick={() => void handleRestart()}
        >
          {restartPhase === "restarting" && tr("重启中…")}
          {restartPhase === "arming" && tr("再次点击确认重启（会中断当前输出）")}
          {restartPhase !== "restarting" && restartPhase !== "arming" &&
            (restartInfo.scope === "user" ? tr("重启全部 RPC host") : tr("重启当前项目 RPC"))}
        </button>
      </div>
    );
  }

  let body: ReactNode;
  if (tab === "station") body = renderStationTab();
  else if (isModelLibTab) {
    if ((loading && !data) || (manageLoading && !manageData)) {
      body = <div className="set-empty">{tr("加载中…")}</div>;
    } else if (!data || !manageData) {
      body = <div className="set-empty">{tr("配置加载失败")}</div>;
    } else {
      body = (
        <div className="mg-model-lib-page">
          {renderScopeRow()}
          {renderTrustBanner()}
          {currentFile?.error && (
            <div className="set-banner warn">
              {tr("settings.json 解析失败：{error}", { error: currentFile.error })}
            </div>
          )}
          <div className="set-fields mg-default-model-fields">
            {MODEL_DEFAULT_FIELDS.map(renderField)}
          </div>
          <div className="mg-lib-section">
            <div className="set-group-title">{tr("供应商与模型")}</div>
            <ManagePanels
              tab="models"
              cwd={cwd}
              data={manageData}
              onNotify={manageNotify}
              onError={manageReportError}
              onReload={reloadManage}
            />
          </div>
          {renderAdvancedSection("network", "高级：网络与连接", NETWORK_FIELDS)}
        </div>
      );
    }
  } else if (isManageTabKey(tab)) {
    if (manageLoading && !manageData) {
      body = <div className="set-empty">{tr("正在读取模型、子代理、MCP、技能与插件…")}</div>;
    } else if (manageData === null) {
      body = <div className="set-empty">{tr("加载失败")}</div>;
    } else {
      body = (
        <ManagePanels
          tab={tab}
          cwd={cwd}
          data={manageData}
          onNotify={manageNotify}
          onError={manageReportError}
          onReload={reloadManage}
        />
      );
    }
  } else if (loading && !data) body = <div className="set-empty">{tr("加载中…")}</div>;
  else if (data) body = renderFieldTab(CONFIG_PAGES[tab], tab);
  else body = <div className="set-empty">{tr("配置加载失败")}</div>;

  return (
    <div
      className="set-backdrop"
      style={{ "--set-sidebar": `${sidebarOffset}px` } as CSSProperties}
    >
      <button
        type="button"
        className="set-backdrop-hit"
        aria-label={tr("关闭设置")}
        onClick={requestClose}
      />
      <div className="set-dialog" role="dialog" aria-modal="true" aria-label={tr("设置")}>
        <div className="set-head">
          <span className="set-title">
            <SettingsIcon size={14} />
            {tr("设置")}
          </span>
          {dirty && <span className="set-dirty">{tr("未保存")}</span>}
          <span className="set-head-spacer" />
          <button
            type="button"
            className="icon-btn"
            onClick={requestClose}
            aria-label={tr("关闭设置")}
            title={tr("关闭 (Esc)")}
          >
            <CloseIcon />
          </button>
        </div>

        <div className="set-layout">
          <nav className="set-nav" aria-label={tr("设置导航")}>
            <input
              className="set-nav-search"
              value={navQuery}
              onChange={(e) => setNavQuery(e.target.value)}
              placeholder={tr("搜索设置…")}
              aria-label={tr("搜索设置")}
            />
            {(() => {
              const q = navQuery.trim().toLowerCase();
              const renderNavButton = (item: NavItem) => {
                const ItemIcon = item.icon;
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={`set-nav-item ${tab === item.key ? "on" : ""}`}
                    aria-current={tab === item.key ? "page" : undefined}
                    onClick={() => switchTab(item.key)}
                  >
                    <ItemIcon size={14} />
                    {tr(item.label)}
                  </button>
                );
              };
              if (!q) {
                return NAV_GROUPS.map((group) => (
                  <div className="set-nav-group" key={group.label}>
                    <div className="set-nav-group-label">{tr(group.label)}</div>
                    {group.items.map(renderNavButton)}
                  </div>
                ));
              }

              const hitTabs = NAV_ITEMS.filter((item) =>
                `${tr(item.label)} ${item.label} ${item.key}`.toLowerCase().includes(q),
              );
              const hitFields = SEARCHABLE_FIELDS.filter(({ field }) =>
                `${tr(field.label)} ${field.label} ${tr(field.hint)} ${field.hint} ${field.path}`
                  .toLowerCase()
                  .includes(q),
              );
              const hitStation = STATION_SEARCH_ITEMS.filter((it) =>
                `${tr(it.label)} ${it.keywords}`.toLowerCase().includes(q),
              );
              const empty = hitTabs.length === 0 && hitFields.length === 0 && hitStation.length === 0;

              return (
                <>
                  {hitTabs.map(renderNavButton)}
                  {(hitFields.length > 0 || hitStation.length > 0) && (
                    <div className="set-nav-group">
                      <div className="set-nav-group-label">{tr("匹配字段")}</div>
                      {hitFields.map(({ tab: fieldTab, field, advancedKey }) => (
                        <button
                          key={`${fieldTab}:${field.path}`}
                          type="button"
                          className="set-nav-item set-nav-field-item"
                          onClick={() => jumpToField(fieldTab, field.path, advancedKey)}
                        >
                          <span className="set-nav-field-label">{tr(field.label)}</span>
                          <span className="set-nav-field-tab">{tr(TAB_BY_KEY.get(fieldTab)?.label ?? fieldTab)}</span>
                        </button>
                      ))}
                      {hitStation.map((it) => (
                        <button
                          key={it.label}
                          type="button"
                          className="set-nav-item set-nav-field-item"
                          onClick={() => {
                            setTab("station");
                            setNavQuery("");
                          }}
                        >
                          <span className="set-nav-field-label">{tr(it.label)}</span>
                          <span className="set-nav-field-tab">{tr("界面")}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {empty && <div className="set-nav-empty">{tr("无匹配设置项")}</div>}
                </>
              );
            })()}
          </nav>
          <div className="set-main">
            <div className="set-body">{body}</div>

            {(isConfigTab || isModelLibTab) && renderRestorePanel()}
            {(isConfigTab || isModelLibTab) && !restoreCandidate && renderRestart()}

            <div className="set-feedback">
          {error && (
            <div className="set-error" role="alert">
              <AlertIcon size={14} />
              <span>{error}</span>
              {isConfigTab && error.includes("重新加载") && (
                <button
                  type="button"
                  className="set-mini-btn"
                  onClick={() => {
                    if (dirty && !window.confirm(tr("重新加载会丢弃未保存的修改，继续？"))) return;
                    void loadConfig(scope);
                  }}
                >
                  {tr("重新加载")}
                </button>
              )}
            </div>
          )}
          {status && !error && <div className="set-status" role="status"><CheckIcon size={14} />{status}</div>}
        </div>

        <div className="set-foot">
          {isManageTab && !isModelLibTab && (
            <>
              <button
                type="button"
                className="btn"
                disabled={restartAllBusy}
                onClick={() => void restartAllHosts()}
                title={tr("保存模型 / MCP / 技能 / 插件后让运行中的 RPC host 读取新配置")}
              >
                {restartAllBusy ? tr("重启中…") : tr("重启 RPC 服务")}
              </button>
              <span className="set-foot-spacer" />
              <button type="button" className="btn" onClick={requestClose}>
                {tr("关闭")}
              </button>
            </>
          )}
          {tab === "station" && (
            <>
              <span className="set-foot-spacer" />
              <button type="button" className="btn" onClick={requestClose}>
                {tr("关闭")}
              </button>
            </>
          )}
          {(isConfigTab || isModelLibTab) && (
            <>
              {isModelLibTab && (
                <button
                  type="button"
                  className="btn"
                  disabled={restartAllBusy}
                  onClick={() => void restartAllHosts()}
                  title={tr("让运行中的 RPC host 读取新的模型与供应商配置")}
                >
                  {restartAllBusy ? tr("重启中…") : tr("重启 RPC 服务")}
                </button>
              )}
              <span className="set-foot-spacer" />
              <button type="button" className="btn" onClick={requestClose}>
                {tr("取消")}
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={
                  loading ||
                  saving ||
                  !data ||
                  !dirty ||
                  Boolean(restoreCandidate) ||
                  (scope === "project" && !data.project)
                }
                onClick={prepareSave}
              >
                {saving ? tr("保存中…") : tr("保存")}
              </button>
            </>
          )}
        </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// 悬停 / 点击 / 聚焦立即显示的说明气泡；portal 到 body 避免被弹窗滚动容器裁切，替代原生 title
function HintDot({ text }: { text: string }) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number } | null>(null);
  const isOpen = pos !== null;

  function show() {
    if (!text) return;
    const el = btnRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const estHeight = Math.min(240, Math.ceil(text.length / 26) * 18 + 18);
    const above = rect.top > estHeight + 20;
    const maxWidth = 320;
    const left = Math.min(Math.max(12, rect.left - 12), window.innerWidth - maxWidth - 12);
    setPos(
      above
        ? { left, bottom: window.innerHeight - rect.top + 8 }
        : { left, top: rect.bottom + 8 },
    );
  }

  useEffect(() => {
    if (!isOpen) return;
    const hide = () => setPos(null);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, [isOpen]);

  if (!text) return null;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="set-hint-dot"
        aria-label={text}
        onMouseEnter={show}
        onMouseLeave={() => setPos(null)}
        onFocus={show}
        onBlur={() => setPos(null)}
        onClick={(e) => {
          e.stopPropagation();
          show();
        }}
      >
        ?
      </button>
      {pos &&
        createPortal(
          <div
            className="set-hint-pop"
            role="tooltip"
            style={{ left: pos.left, ...(pos.top !== undefined ? { top: pos.top } : { bottom: pos.bottom }) }}
          >
            {text}
          </div>,
          document.body,
        )}
    </>
  );
}

