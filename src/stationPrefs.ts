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
} as const;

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
