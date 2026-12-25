/** 界面偏好：全部保存在当前浏览器 localStorage，不修改 pi 配置。 */
export interface StationPrefsPatch {
  sbWidth?: number;
  defaultCwd?: string;
  savedDirs?: string[];
  codeWrap?: boolean;
}

export const STATION_KEYS = {
  sbWidth: "pi-station:sb-width",
  sbCollapsed: "pi-station:sb-collapsed",
  codeWrap: "pi-station:code-wrap",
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
