export type ThemePreference = "auto" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_OPTIONS: readonly { id: ThemePreference; label: string }[] = [
  { id: "auto", label: "跟随系统" },
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
];

export const THEME_CHANGE_EVENT = "pi-station:theme-changed";
export const FONT_SIZE_MIN = 12;
export const FONT_SIZE_MAX = 20;
export const FONT_SIZE_DEFAULT = 14;
export const CHAT_WIDTH_MIN = 720;
export const CHAT_WIDTH_MAX = 1440;
export const CHAT_WIDTH_DEFAULT = 1040;

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "auto" || value === "light" || value === "dark";
}

export function readThemePreference(value: unknown): ThemePreference {
  return isThemePreference(value) ? value : "auto";
}

export function resolveTheme(pref: ThemePreference, prefersDark = false): ResolvedTheme {
  if (pref === "dark" || pref === "light") return pref;
  return prefersDark ? "dark" : "light";
}

/** 界面偏好：全部保存在当前浏览器 localStorage，不修改 pi 配置。 */
export interface StationPrefsPatch {
  sbWidth?: number;
  defaultCwd?: string;
  savedDirs?: string[];
  codeWrap?: boolean;
  autoCollapse?: boolean;
  theme?: ThemePreference;
  fontSize?: number;
  chatWidth?: number;
}

export const STATION_KEYS = {
  sbWidth: "pi-station:sb-width",
  sbCollapsed: "pi-station:sb-collapsed",
  codeWrap: "pi-station:code-wrap",
  autoCollapse: "pi-station:auto-collapse",
  defaultCwd: "pi-station:default-cwd",
  savedDirs: "pi-station:saved-dirs",
  collapsedProjects: "pi-station:collapsed-projects",
  projectOrder: "pi-station:project-order",
  panelWidth: "pi-station:panel-width",
  lang: "pi-station:lang",
  queueMode: "pi-station:queue-mode",
  railLocked: "pi-station:rail-locked",
  inputDrafts: "pi-station:input-drafts",
  parkedDraftPrefix: "pi-station:parked-draft:",
  newSessionDefaults: "pi-station:new-session-defaults",
  theme: "pi-station:theme",
  fontSize: "pi-station:font-size",
  chatWidth: "pi-station:chat-width",
} as const;

const MAX_DRAFT_KEYS = 50;
const MAX_DRAFT_CHARS = 20000;

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === "string")
  );
}

/** 裁剪草稿映射：丢弃超长草稿，最多保留最后 maxKeys 个非空键（纯函数便于测试） */
export function pruneDraftMap(
  input: Record<string, string>,
  maxKeys = MAX_DRAFT_KEYS,
  maxChars = MAX_DRAFT_CHARS,
): Record<string, string> {
  const entries = Object.entries(input).filter(
    ([k, v]) => k && typeof v === "string" && v.trim() && v.length <= maxChars,
  );
  return Object.fromEntries(entries.slice(-maxKeys));
}

export function loadInputDrafts(): Record<string, string> {
  const raw = readJsonPref<Record<string, string>>(STATION_KEYS.inputDrafts, {}, isStringRecord);
  return pruneDraftMap(raw);
}

export function saveInputDrafts(map: Record<string, string>): void {
  const pruned = pruneDraftMap(map);
  writePref(STATION_KEYS.inputDrafts, Object.keys(pruned).length > 0 ? JSON.stringify(pruned) : null);
}

export function readParkedDraft(cwd: string): string {
  const raw = readPref(STATION_KEYS.parkedDraftPrefix + cwd);
  return raw && raw.length <= MAX_DRAFT_CHARS ? raw : "";
}

export function writeParkedDraft(cwd: string, text: string): void {
  writePref(
    STATION_KEYS.parkedDraftPrefix + cwd,
    text.trim() && text.length <= MAX_DRAFT_CHARS ? text : null,
  );
}

/** 运行中发送消息的排队方式：steer=下一轮前插入；followUp=等本轮结束后执行 */
export type QueueMode = "steer" | "followUp";

export const SB_MIN_WIDTH = 180;
export const SB_MAX_WIDTH = 560;
export const SB_DEFAULT_WIDTH = 224;

export function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writePref(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // 本地存储不可用（隐私模式等）时忽略
  }
}

export function readJsonPref<T>(key: string, fallback: T, validate: (value: unknown) => value is T): T {
  const raw = readPref(key);
  if (!raw) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    return validate(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function clampSidebarWidth(value: number): number {
  const n = Number.isFinite(value) ? value : SB_DEFAULT_WIDTH;
  return Math.min(SB_MAX_WIDTH, Math.max(SB_MIN_WIDTH, Math.round(n)));
}

export function loadSidebarWidth(): number {
  const raw = readPref(STATION_KEYS.sbWidth);
  if (raw === null) return SB_DEFAULT_WIDTH;
  const n = Number(raw);
  return Number.isFinite(n) && n >= SB_MIN_WIDTH && n <= SB_MAX_WIDTH ? n : SB_DEFAULT_WIDTH;
}

export function loadSidebarCollapsed(): boolean {
  return readPref(STATION_KEYS.sbCollapsed) === "1";
}

export function loadCodeWrap(): boolean {
  return readPref(STATION_KEYS.codeWrap) === "1";
}

/** 是否自动折叠思考过程与 bash 工具卡（运行中与已结束的对话都折叠） */
export function loadAutoCollapse(): boolean {
  return readPref(STATION_KEYS.autoCollapse) === "1";
}

export function clampFontSize(value: number): number {
  if (!Number.isFinite(value)) return FONT_SIZE_DEFAULT;
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(value)));
}

export function clampChatWidth(value: number): number {
  if (!Number.isFinite(value)) return CHAT_WIDTH_DEFAULT;
  return Math.min(CHAT_WIDTH_MAX, Math.max(CHAT_WIDTH_MIN, Math.round(value)));
}

export function loadThemePref(): ThemePreference {
  return readThemePreference(readPref(STATION_KEYS.theme));
}

export function loadFontSize(): number {
  const raw = readPref(STATION_KEYS.fontSize);
  return raw === null ? FONT_SIZE_DEFAULT : clampFontSize(Number(raw));
}

export function loadChatWidth(): number {
  const raw = readPref(STATION_KEYS.chatWidth);
  return raw === null ? CHAT_WIDTH_DEFAULT : clampChatWidth(Number(raw));
}

export function loadQueueMode(): QueueMode {
  return readPref(STATION_KEYS.queueMode) === "followUp" ? "followUp" : "steer";
}

export function loadRailLocked(): boolean {
  return readPref(STATION_KEYS.railLocked) === "1";
}

export function saveRailLocked(locked: boolean): void {
  writePref(STATION_KEYS.railLocked, locked ? "1" : "0");
}

export function saveQueueMode(mode: QueueMode): void {
  writePref(STATION_KEYS.queueMode, mode);
}

export function loadDefaultCwd(): string {
  return readPref(STATION_KEYS.defaultCwd) ?? "";
}

export function loadSavedDirs(): string[] {
  return readJsonPref(
    STATION_KEYS.savedDirs,
    [],
    (v): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string"),
  );
}

export function normalizeSavedDirs(list: string[]): string[] {
  return Array.from(new Set(list.map((d) => d.trim()).filter(Boolean)));
}

/** 上一次新会话由 pi 校准得到的真实默认模型/思考强度（按 cwd 记录） */
export interface NewSessionDefaults {
  cwd: string;
  model: string;
  thinkingLevel: string;
}

function isNewSessionDefaults(value: unknown): value is NewSessionDefaults {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Partial<NewSessionDefaults>;
  return typeof v.cwd === "string" && typeof v.model === "string" && typeof v.thinkingLevel === "string";
}

/** 读取同目录上次校准的新会话默认值，用于新会话打开时的即时显示（后台会用真实状态覆盖） */
export function loadNewSessionDefaults(cwd: string): NewSessionDefaults | null {
  if (!cwd) return null;
  const v = readJsonPref<NewSessionDefaults | null>(
    STATION_KEYS.newSessionDefaults,
    null,
    (x): x is NewSessionDefaults | null => x === null || isNewSessionDefaults(x),
  );
  if (!v || v.cwd !== cwd || !v.model) return null;
  return v;
}

export function saveNewSessionDefaults(v: NewSessionDefaults): void {
  if (!v.cwd || !v.model) return;
  writePref(STATION_KEYS.newSessionDefaults, JSON.stringify(v));
}
