import { useCallback, useEffect, useRef, useState, type CSSProperties, type ComponentType, type ReactNode } from "react";
import {
  fetchConfigBackup,
  fetchConfigSettings,
  fetchManageOverview,
  restartRpcHost,
  restoreConfigBackup,
  saveConfigSettings,
  type ConfigFileState,
  type ConfigScope,
  type ConfigSettingsResponse,
  type ManageOverview,
} from "../api";
import {
  ActivityIcon,
  AlertIcon,
  ArrowRightIcon,
  BellIcon,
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
  sbWidth: number;
  defaultCwd: string;
  savedDirs: string[];
  sessionRunning: boolean;
  /** 侧栏展开时的宽度，用于把弹窗对齐到会话内容列而非整个视口 */
  sidebarOffset?: number;
  codeWrap: boolean;
  onApplyStation: (patch: StationPrefsPatch) => void;
  onClose: () => void;
}

type ConfigTab = "session" | "tools" | "notices";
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
}

interface ConfigPage {
  intro: string;
  fields: FieldDef[];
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

const QUEUE_MODE_OPTIONS: SettingOption[] = [
  UNSET_OPTION,
  { value: "one-at-a-time", label: "逐条（one-at-a-time）", sub: "上一条送达后再处理下一条" },
  { value: "all", label: "全部（all）", sub: "本轮排队消息一次性全部送达" },
];

const TRI_OPTIONS: SettingOption[] = [
  UNSET_OPTION,
  { value: "true", label: "开启", sub: "显式开启该功能" },
  { value: "false", label: "关闭", sub: "显式关闭该功能" },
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
    intro: "运行中插话、排队消息、上下文压缩与临时失败重试的策略。一般保持默认即可。",
    fields: [
      {
        path: "steeringMode",
        label: "运行中插话（Steer）",
        kind: "select",
        options: QUEUE_MODE_OPTIONS,
        hint: "模型运行中发送消息会进入 Steer 队列，在工具调用之间送达：逐条或一次性全部送达。",
      },
      {
        path: "followUpMode",
        label: "结束后排队（Follow-up）",
        kind: "select",
        options: QUEUE_MODE_OPTIONS,
        hint: "等当前这一轮完全结束后再处理的排队消息，同样支持逐条或全部送达。",
      },
      {
        path: "compaction.enabled",
        label: "自动压缩上下文",
        kind: "tri",
        hint: "上下文接近模型窗口上限时，自动把较早对话总结成摘要，避免超出上下文。",
      },
      {
        path: "retry.enabled",
        label: "临时失败自动重试",
        kind: "tri",
        hint: "请求遇到限流、网络抖动等临时错误时自动重试。",
      },
      {
        path: "compaction.reserveTokens",
        label: "触发压缩预留 tokens",
        kind: "number",
        placeholder: "默认 16384",
        hint: "可用上下文低于该 token 数时开始自动压缩（默认 16384）。",
      },
      {
        path: "compaction.keepRecentTokens",
        label: "压缩后保留 tokens",
        kind: "number",
        placeholder: "默认 20000",
        hint: "压缩时保留最近多少 token 的对话不被总结（默认 20000）。",
      },
      {
        path: "retry.maxRetries",
        label: "最大重试次数",
        kind: "number",
        placeholder: "默认 3",
        hint: "一次请求最多自动重试几次（默认 3）。",
      },
    ],
  },
  tools: {
    intro: "新会话默认开放哪些工具，以及技能命令、codemode 与图片发送的处理方式。",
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
        hint: "开启后技能可以注册为 /skill:name 斜杠命令，在输入框直接调用。",
      },
      {
        path: "codemode.mode",
        label: "代码模式（codemode）",
        kind: "select",
        options: CODEMODE_OPTIONS,
        hint: "允许模型写 JavaScript 批量调用工具。on：保留普通工具调用；only：普通工具调用隐藏，只能经脚本调用。",
      },
      {
        path: "images.autoResize",
        label: "发送前自动缩放图片",
        kind: "tri",
        hint: "把图片缩放到最长边不超过 2000px 再发给模型，减少 token 消耗（默认开启）。",
      },
      {
        path: "images.blockImages",
        label: "禁止向模型发送图片",
        kind: "tri",
        hint: "开启后图片不会发送给模型。",
      },
    ],
  },
  notices: {
    intro: "pi 在会话中给出的缓存、费用与推理提示；关掉之后界面会更安静。",
    fields: [
      {
        path: "notices.cacheMisses",
        label: "缓存未命中提示",
        kind: "tri",
        hint: "响应重新计费了较大部分 prompt 缓存时提示，例如切换模型或长时间空闲后。",
      },
      {
        path: "notices.cacheWarming",
        label: "缓存预热费用提示",
        kind: "tri",
        hint: "pi 在后台预热 prompt 缓存时，显示产生的费用提示。",
      },
      {
        path: "notices.compactionCosts",
        label: "压缩费用提示",
        kind: "tri",
        hint: "上下文压缩或分支摘要调用模型产生费用时提示。",
      },
      {
        path: "notices.reasoningDrops",
        label: "推理内容丢弃提示",
        kind: "tri",
        hint: "供应商丢弃了推理内容（例如推理签名失效或前缀不匹配）时提示。",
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
  ["⌘ Enter", "发送消息"],
  ["Esc", "中止运行 / 关闭浮层"],
  ["!", "执行 shell 命令（输入框开头）"],
  ["@", "引用项目文件"],
  ["/", "斜杠命令"],
];

const NAV_ITEMS: { key: Tab; label: string; icon: ComponentType<IconProps> }[] = [
  { key: "models", label: "模型", icon: SparkleIcon },
  { key: "session", label: "会话", icon: ChatIcon },
  { key: "tools", label: "工具", icon: WrenchIcon },
  { key: "agents", label: "子代理", icon: ActivityIcon },
  { key: "mcp", label: "MCP", icon: TerminalIcon },
  { key: "skills", label: "技能", icon: BulbIcon },
  { key: "plugins", label: "插件", icon: WrenchIcon },
  { key: "station", label: "界面", icon: LayoutIcon },
  { key: "notices", label: "通知", icon: BellIcon },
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

function truncate(text: string, max = 40): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function modelCombo(settings: Record<string, unknown>): { provider: string; model: string } {
  const provider = typeof settings.defaultProvider === "string" ? settings.defaultProvider : "";
  const model = typeof settings.defaultModel === "string" ? settings.defaultModel : "";
  return { provider, model };
}

function formatModel(provider: string, model: string): string {
  if (!model) return "";
  return provider ? `${provider} / ${model}` : model;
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

// 以当前作用域的草稿覆盖后，计算实际生效的工具集合（用于字段右侧的即时提示）
function currentTools(
  data: ConfigSettingsResponse | null,
  draft: Record<string, unknown>,
  scope: ConfigScope,
): string[] {
  if (scope === "project") {
    const userBase = resolveToolList(data?.user.settings.defaultTools, PI_DEFAULT_TOOLS);
    return resolveToolList(draft.defaultTools, userBase);
  }
  return resolveToolList(draft.defaultTools, PI_DEFAULT_TOOLS);
}

function sourceValueLabel(field: FieldDef, value: unknown): string {
  if (field.kind === "tri") {
    if (value === true) return g("开");
    if (value === false) return g("关");
    return g("未设置");
  }
  const raw = typeof value === "string" ? value : String(value ?? "");
  const hit = field.options?.find((o) => o.value === raw);
  return hit ? g(hit.label) : raw || g("空");
}

function sourceLabel(
  field: FieldDef,
  data: ConfigSettingsResponse | null,
  draft: Record<string, unknown>,
  scope: ConfigScope,
): string {
  if (!data) return "";
  const ownScope = scope === "project" ? g("项目级") : g("用户级");
  if (field.kind === "tools") {
    const tools = currentTools(data, draft, scope);
    return tools.length > 0
      ? g("生效 · {n} 项：{list}", { n: tools.length, list: truncate(tools.join(" "), 44) })
      : g("生效 · 不启用内置工具");
  }
  if (field.kind === "model") {
    const current = modelCombo(draft);
    if (current.model || current.provider) {
      return `${ownScope} · ${truncate(formatModel(current.provider, current.model), 38)}`;
    }
    if (scope === "project") {
      const user = modelCombo(data.user.settings);
      if (user.model || user.provider) {
        return `${g("继承用户级")} · ${truncate(formatModel(user.provider, user.model), 34)}`;
      }
    }
    return g("使用自动选择");
  }
  if (hasPath(draft, field.path)) {
    const label = sourceValueLabel(field, getPath(draft, field.path));
    return `${ownScope} · ${truncate(label, 40)}`;
  }
  if (scope === "project" && hasPath(data.user.settings, field.path)) {
    const label = sourceValueLabel(field, getPath(data.user.settings, field.path));
    return `${g("继承用户级")} · ${truncate(label, 34)}`;
  }
  return g("使用默认");
}

function fieldInputValue(field: FieldDef, value: unknown): string {
  if (field.kind === "number") return typeof value === "number" ? String(value) : "";
  return typeof value === "string" ? value : "";
}

function triSelectValue(value: unknown): string {
  if (value === true) return "true";
  if (value === false) return "false";
  return "";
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

const FIELD_BY_PATH = new Map<string, FieldDef>();
for (const field of MODEL_DEFAULT_FIELDS) FIELD_BY_PATH.set(field.path, field);
for (const page of Object.values(CONFIG_PAGES)) {
  for (const field of page.fields) FIELD_BY_PATH.set(field.path, field);
}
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
  sbWidth,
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
  const [pendingSave, setPendingSave] = useState<{
    scope: ConfigScope;
    cwd: string | null;
    settings: Record<string, unknown>;
    baseMtime: number | null;
    changes: ChangeRow[];
  } | null>(null);
  const [restoreCandidate, setRestoreCandidate] = useState<{
    scope: ConfigScope;
    cwd: string | null;
    backupMtime: number | null;
    changes: ChangeRow[];
  } | null>(null);

  const [stationWidth, setStationWidth] = useState(sbWidth);
  const [stationCodeWrap, setStationCodeWrap] = useState(codeWrap);
  const [stationDefaultCwd, setStationDefaultCwd] = useState(defaultCwd);
  const [stationSavedDirs, setStationSavedDirs] = useState<string[]>(savedDirs);
  const [newDir, setNewDir] = useState("");
  const [stationMsg, setStationMsg] = useState<string | null>(null);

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
    setPendingSave(null);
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
    setPendingSave(null);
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
    setPendingSave(null);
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

  function updateField(field: FieldDef, input: string) {
    let value: unknown;
    if (field.kind === "tri") {
      value = input === "" ? undefined : input === "true";
    } else if (field.kind === "number") {
      if (input.trim() === "") value = undefined;
      else {
        const n = Number(input);
        if (!Number.isFinite(n)) return;
        value = n;
      }
    } else {
      value = input === "" ? undefined : input;
    }
    setDraft((prev) => setPath(prev, field.path, value));
    markChanged();
  }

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
    const nextSettings = draft;
    if (scope === "project" && !data?.project) {
      setError(tr("当前没有可用的项目目录"));
      return;
    }
    if (!currentFile) {
      setError(tr("配置尚未加载完成"));
      return;
    }
    const changes = computeChanges(currentFile.settings, nextSettings);
    setPendingSave({
      scope,
      cwd,
      settings: nextSettings,
      baseMtime: currentFile.mtime,
      changes,
    });
    setRestoreCandidate(null);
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
    setPendingSave(null);
    setRestoreCandidate(null);
    setStatus(message);
    setRestartInfo({ scope: saved.scope, cwd: saved.scope === "project" ? cwd : null });
    setRestartPhase("idle");
    setRestartMsg("");
  }

  async function commitSave(pending: NonNullable<typeof pendingSave>) {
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
      setPendingSave(null);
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

  function applyStation() {
    const dirs = Array.from(new Set(stationSavedDirs.map((s) => s.trim()).filter(Boolean)));
    onApplyStation({
      sbWidth: Math.min(560, Math.max(180, Math.round(Number(stationWidth) || 224))),
      defaultCwd: stationDefaultCwd.trim(),
      savedDirs: dirs,
      codeWrap: stationCodeWrap,
    });
    setStationMsg(tr("已应用界面偏好"));
  }

  function resetStation() {
    setStationWidth(224);
    setStationDefaultCwd("");
    setStationCodeWrap(false);
    setStationMsg(null);
  }

  function addStationDir() {
    const dir = newDir.trim();
    if (!dir) return;
    setStationSavedDirs((prev) => (prev.includes(dir) ? prev : [...prev, dir]));
    setNewDir("");
    setStationMsg(null);
  }

  function renderScopeRow() {
    return (
      <div className="set-scope-row">
        <fieldset className="set-seg" aria-label={tr("配置作用域")}>
          <button
            type="button"
            className={scope === "user" ? "on" : ""}
            onClick={() => changeScope("user")}
          >
            {tr("用户级")}
          </button>
          <button
            type="button"
            className={scope === "project" ? "on" : ""}
            disabled={!data?.project}
            title={data?.project ? tr("编辑当前项目的 .pi/settings.json") : tr("先打开一个会话以编辑项目配置")}
            onClick={() => changeScope("project")}
          >
            {tr("当前项目")}
          </button>
        </fieldset>
        <span className="set-path" title={currentFile?.path ?? ""}>
          {currentFile?.path ?? ""}
        </span>
        {currentFile && (
          <span className={`set-file-tag ${currentFile.exists ? "" : "new"}`}>
            {currentFile.exists ? tr("已存在") : tr("保存后创建")}
          </span>
        )}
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
      <div className="set-banner warn">
        {data.trust === false
          ? tr("该项目在 trust.json 中被拒绝信任，pi 不会加载项目 .pi 配置。")
          : tr("该项目尚未记录信任决定；RPC 模式的 pi 不会弹出信任提示，项目配置默认不会加载。")}
        {tr("保存仍会写入 .pi/settings.json，授权后生效。")}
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
    const src = sourceLabel(field, data, draft, scope);
    const wide = Boolean(field.wide) || field.kind === "tools" || field.kind === "model";
    const modified = isFieldModified(field, draft, baseRef.current);
    const explicit = hasExplicitField(field, draft);
    const rawTools = draft.defaultTools;
    const toolsPreview =
      Array.isArray(rawTools) && rawTools.length > 0
        ? rawTools.join(" ")
        : tr("未写入（继承上级或 pi 默认）");
    let leading: ReactNode;
    if (field.path === "defaultThinkingLevel") leading = <BulbIcon />;
    else if (field.path === "defaultModel") leading = <SparkleIcon />;

    let control: ReactNode;
    if (field.kind === "model") {
      control = renderModelSelect();
    } else if (field.kind === "tools") {
      control = renderToolChips();
    } else if (field.kind === "select" || field.kind === "tri") {
      control = (
        <SettingSelect
          value={field.kind === "tri" ? triSelectValue(value) : fieldInputValue(field, value)}
          options={field.kind === "tri" ? TRI_OPTIONS : (field.options ?? [UNSET_OPTION])}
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
          onChange={(e) => updateField(field, e.target.value)}
        />
      );
    }

    return (
      <div key={field.path} className={`set-field ${wide ? "wide" : ""} ${field.kind === "tools" ? "free" : ""}`}>
        <div className="set-field-head">
          <span className="set-field-label">
            {modified && <span className="set-field-dot" title={tr("已修改")} />}
            {tr(field.label)}
          </span>
          <span className="set-field-actions">
            <span className="set-field-src" title={src}>
              {src}
            </span>
            {explicit && (
              <button
                type="button"
                className="set-field-reset"
                title={tr("清除此项的显式配置，恢复继承 / 默认")}
                onClick={() => resetField(field)}
              >
                {tr("清除")}
              </button>
            )}
          </span>
        </div>
        <div className="set-field-control">
          {control}
        </div>
        {field.kind === "tools" && (
          <div className="set-tools-preview">{tr("settings.json：{preview}", { preview: toolsPreview })}</div>
        )}
        <div className="set-field-hint">
          {tr(field.hint)}
          {field.kind === "model" && (
            <span className="set-field-source-note">
              {" "}
              {data?.modelsSource === "rpc"
                ? tr("候选来自当前运行中的 pi 会话（get_available_models 已校准）。")
                : tr("候选来自 models.json 与 pi 模型缓存；打开会话后会校准。")}
            </span>
          )}
        </div>
      </div>
    );
  }

  function renderFieldTab(page: ConfigPage) {
    return (
      <>
        {renderScopeRow()}
        {renderTrustBanner()}
        {currentFile?.error && (
          <div className="set-banner warn">
            {tr("原文件解析失败：{error}。可从 .bak 恢复备份，或直接保存覆盖原文件（原文件会备份为 .bak）。", { error: translateServerError(currentFile.error) })}
          </div>
        )}
        <div className="set-page-intro">{tr(page.intro)}</div>
        <div className="set-fields">{page.fields.map(renderField)}</div>
        <div className="set-note">
          {tr("这里编辑的是 pi 的 settings.json，作用于 pi CLI / RPC 进程；当前运行的 RPC host 需重启后才会读取新值。")}
        </div>
      </>
    );
  }

  function renderStationTab() {
    return (
      <>
        <div className="set-page-intro">
          {tr("这些偏好只影响 Pi Station 界面，保存在当前浏览器 localStorage，不会修改 pi 配置。")}
        </div>
        <div className="set-fields">
          <div className="set-field">
            <div className="set-field-head">
              <span className="set-field-label">{tr("界面语言")}</span>
              <span className="set-field-src">{tr("即时生效")}</span>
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
            <div className="set-field-hint">
              {tr("选择 Pi Station 界面的显示语言，保存在当前浏览器 localStorage。")}
            </div>
          </div>
          <div className="set-field">
            <div className="set-field-head">
              <span className="set-field-label">{tr("代码块自动换行")}</span>
              <span className="set-field-src">{tr("即时生效")}</span>
            </div>
            <div className="set-field-control">
              <SettingSelect
                value={stationCodeWrap ? "wrap" : "nowrap"}
                options={[
                  { value: "wrap", label: tr("自动换行") },
                  { value: "nowrap", label: tr("横向滚动") },
                ]}
                onChange={(v) => {
                  setStationCodeWrap(v === "wrap");
                  setStationMsg(null);
                }}
                ariaLabel={tr("代码块自动换行")}
              />
            </div>
            <div className="set-field-hint">
              {tr("关闭时代码块保持单行并横向滚动；该偏好只保存在当前浏览器。")}
            </div>
          </div>
          <div className="set-field">
            <div className="set-field-head">
              <span className="set-field-label">{tr("侧栏宽度")}</span>
              <span className="set-field-src">{tr("{width}px（180–560）", { width: stationWidth })}</span>
            </div>
            <div className="set-field-control set-range-wrap">
              <input
                type="range"
                min={180}
                max={560}
                value={stationWidth}
                aria-label={tr("侧栏宽度")}
                onChange={(e) => {
                  setStationWidth(Number(e.target.value));
                  setStationMsg(null);
                }}
              />
              <button type="button" className="set-mini-btn" onClick={() => setStationWidth(224)}>
                {tr("复位 {width}", { width: 224 })}
              </button>
            </div>
            <div className="set-field-hint">{tr("拖拽左侧栏边缘可随时调整，双击分隔线恢复 {width}px。", { width: 224 })}</div>
          </div>
          <div className="set-field">
            <div className="set-field-head">
              <span className="set-field-label">{tr("默认新会话目录")}</span>
              <span className="set-field-src">{tr("仅在没有当前会话时生效")}</span>
            </div>
            <div className="set-field-control">
              <input
                list="set-known-cwds"
                value={stationDefaultCwd}
                placeholder={tr("例如 /Users/you/code/project")}
                aria-label={tr("默认新会话目录")}
                onChange={(e) => {
                  setStationDefaultCwd(e.target.value);
                  setStationMsg(null);
                }}
              />
              <datalist id="set-known-cwds">
                {knownCwds.map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
              {stationDefaultCwd && (
                <button
                  type="button"
                  className="set-mini-btn"
                  onClick={() => {
                    setStationDefaultCwd("");
                    setStationMsg(null);
                  }}
                >
                  {tr("清空")}
                </button>
              )}
            </div>
            <div className="set-field-hint">{tr("打开界面时没有选中任何会话，新建会话会优先使用这个目录。")}</div>
          </div>
          <div className="set-field wide free">
            <div className="set-field-head">
              <span className="set-field-label">{tr("常用目录")}</span>
              <span className="set-field-src">{tr("{n} 个，可在新建会话的目录选择器中使用", { n: stationSavedDirs.length })}</span>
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
              {stationSavedDirs.length === 0 ? (
                <div className="set-empty">{tr("暂无常用目录")}</div>
              ) : (
                stationSavedDirs.map((dir) => (
                  <div className="set-dir-item" key={dir}>
                    <span className="set-dir-path" title={dir}>
                      {dir}
                    </span>
                    <button
                      type="button"
                      className="set-mini-btn"
                      onClick={() => {
                        setStationSavedDirs((prev) => prev.filter((d) => d !== dir));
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
        <div className="set-field wide free">
          <div className="set-field-head">
            <span className="set-field-label">{tr("快捷键")}</span>
            <span className="set-field-src">{tr("界面任意位置可用")}</span>
          </div>
          <div className="set-kbd-list">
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
        </div>
        <div className="set-station-actions">
          <button type="button" className="btn" onClick={resetStation}>
            {tr("恢复默认值")}
          </button>
          <button type="button" className="btn primary" onClick={applyStation}>
            {tr("应用")}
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

  function renderPendingSave() {
    if (!pendingSave) return null;
    const scopeText = pendingSave.scope === "project" ? tr("当前项目") : tr("用户级");
    return (
      <div className="set-panel">
        <div className="set-panel-head">
          <span className="set-panel-title">
            {tr("保存前确认 · {scope} settings.json · {n} 项变更", { scope: scopeText, n: pendingSave.changes.length })}
          </span>
          <button type="button" className="set-mini-btn" onClick={() => setPendingSave(null)}>
            {tr("继续修改")}
          </button>
        </div>
        {renderDiffRows(pendingSave.changes)}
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
          <div className="set-page-intro">
            {tr("新会话默认模型与自定义 provider 模型统一管理；当前打开的会话仍可在输入框下方随时切换模型。")}
          </div>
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
            <div className="set-group-title">{tr("供应商（models.json）")}</div>
            <ManagePanels
              tab="models"
              cwd={cwd}
              data={manageData}
              onNotify={manageNotify}
              onError={manageReportError}
              onReload={reloadManage}
            />
          </div>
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
  else if (data) body = renderFieldTab(CONFIG_PAGES[tab]);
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
            {NAV_ITEMS.filter((item) => {
              const q = navQuery.trim().toLowerCase();
              if (!q) return true;
              return `${tr(item.label)} ${item.key}`.toLowerCase().includes(q);
            }).map((item) => {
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
            })}
            {navQuery.trim() &&
              !NAV_ITEMS.some((item) => `${tr(item.label)} ${item.key}`.toLowerCase().includes(navQuery.trim().toLowerCase())) && (
                <div className="set-nav-empty">{tr("无匹配设置项")}</div>
              )}
          </nav>
          <div className="set-main">
            <div className="set-body">{body}</div>

            {(isConfigTab || isModelLibTab) && renderPendingSave()}
            {(isConfigTab || isModelLibTab) && renderRestorePanel()}
            {(isConfigTab || isModelLibTab) && !pendingSave && !restoreCandidate && renderRestart()}

            <div className="set-feedback">
          {error && <div className="set-error" role="alert"><AlertIcon size={14} />{error}</div>}
          {status && !error && <div className="set-status" role="status"><CheckIcon size={14} />{status}</div>}
        </div>

        <div className="set-foot">
          {isManageTab && !isModelLibTab && (
            <>
              <button
                type="button"
                className="btn"
                disabled={manageLoading}
                onClick={() => {
                  void reloadManage().then((res) => {
                    if (res) manageNotify(tr("已重新加载管理资源"));
                  });
                }}
              >
                {manageLoading ? tr("加载中…") : tr("刷新")}
              </button>
              <button
                type="button"
                className="btn"
                disabled={restartAllBusy}
                onClick={() => void restartAllHosts()}
                title={tr("保存模型 / MCP / 技能 / 插件后让运行中的 RPC host 读取新配置")}
              >
                {restartAllBusy ? tr("重启中…") : tr("重启全部 RPC host")}
              </button>
              <span className="set-foot-spacer" />
              <button type="button" className="btn" onClick={requestClose}>
                {tr("关闭")}
              </button>
            </>
          )}
          {!isConfigTab && !isManageTab && (
            <>
              <span className="set-foot-spacer" />
              <button type="button" className="btn" onClick={requestClose}>
                {tr("关闭")}
              </button>
            </>
          )}
          {(isConfigTab || isModelLibTab) && (
            <>
              {isModelLibTab ? (
                <button
                  type="button"
                  className="btn"
                  disabled={manageLoading || loading}
                  onClick={() => {
                    void reloadManage().then((res) => {
                      if (res) manageNotify(tr("已重新加载管理资源"));
                    });
                  }}
                >
                  {manageLoading ? tr("加载中…") : tr("刷新")}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn"
                  disabled={loading || saving}
                  onClick={() => {
                    if (dirty && !window.confirm(tr("重新加载会丢弃未保存的修改，继续？"))) return;
                    void loadConfig(scope);
                  }}
                >
                  {tr("重新加载")}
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
                onClick={() => {
                  if (pendingSave) void commitSave(pendingSave);
                  else prepareSave();
                }}
              >
                {saving && tr("保存中…")}
                {!saving && pendingSave && tr("确认保存")}
                {!saving && !pendingSave && tr("保存")}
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
