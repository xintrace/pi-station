import { useCallback, useSyncExternalStore } from "react";
import { EN } from "./i18n-en";
import { STATION_KEYS } from "./stationPrefs";

export type Lang = "zh" | "en";
export type LangPreference = "system" | Lang;

const STORAGE_KEY = STATION_KEYS.lang;

function browserLang(): Lang {
  const nav = typeof navigator !== "undefined" ? navigator.language : "zh";
  return nav.toLowerCase().startsWith("en") ? "en" : "zh";
}

function resolvePrefLang(pref: LangPreference): Lang {
  return pref === "system" ? browserLang() : pref;
}

export function readLangPreference(): LangPreference {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "zh" || saved === "en" || saved === "system") return saved;
  } catch {
    // ignore
  }
  // 未显式选择过时视为跟随系统（保持与原有自动检测一致）
  return "system";
}

function readStoredPref(): LangPreference {
  return readLangPreference();
}

let currentPref: LangPreference = readStoredPref();
let currentLang: Lang = resolvePrefLang(currentPref);
const listeners = new Set<() => void>();

function applyDocumentLang(lang: Lang) {
  if (typeof document !== "undefined") {
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  }
}

applyDocumentLang(currentLang);

if (typeof window !== "undefined") {
  const syncSystemLang = () => {
    if (currentPref !== "system") return;
    const next = resolvePrefLang("system");
    if (next !== currentLang) {
      currentLang = next;
      applyDocumentLang(next);
      listeners.forEach((fn) => fn());
    }
  };
  window.addEventListener("languagechange", syncSystemLang);
}

/** 服务端返回的中文错误文案翻译（支持动态后缀） */
export function translateServerError(msg: string): string {
  if (currentLang !== "en") return msg;
  const exact = EN[msg];
  if (exact !== undefined) return exact;
  const rules: [RegExp, string][] = [
    [/^JSON 解析失败：(.*)$/s, "JSON parse failed: $1"],
    [/^项目级配置不能包含 (.*)（该设置只能写入用户级 settings.json）$/, "Project config cannot contain $1 (this setting is user-level only)"],
    [/^备份文件无法解析：(.*)$/s, "Cannot parse backup file: $1"],
    [/^备份内容无法写入当前作用域：(.*)$/s, "Backup content cannot be written to current scope: $1"],
  ];
  for (const [re, rep] of rules) {
    if (re.test(msg)) return msg.replace(re, rep);
  }
  return msg;
}

export function getLang(): Lang {
  return currentLang;
}

export function setLangPreference(pref: LangPreference) {
  const nextLang = resolvePrefLang(pref);
  const changed = pref !== currentPref || nextLang !== currentLang;
  currentPref = pref;
  currentLang = nextLang;
  try {
    localStorage.setItem(STORAGE_KEY, pref);
  } catch {
    // ignore
  }
  applyDocumentLang(nextLang);
  if (changed) listeners.forEach((fn) => fn());
}

export function getLangPreference(): LangPreference {
  return currentPref;
}

export function setLang(lang: Lang) {
  setLangPreference(lang);
}

export function useLangPreference(): LangPreference {
  return useSyncExternalStore(subscribe, getLangPreference, getLangPreference);
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useLang(): Lang {
  return useSyncExternalStore(subscribe, getLang, getLang);
}

/** 翻译：以中文原文为 key，英文查 EN 字典；支持 {name} 占位符 */
export function translate(lang: Lang, zh: string, vars?: Record<string, string | number | null | undefined>): string {
  let out = zh;
  if (lang === "en") {
    const hit = EN[zh];
    if (hit !== undefined) out = hit;
  }
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      out = out.replaceAll(`{${k}}`, String(v));
    }
  }
  return out;
}

export function t(zh: string, vars?: Record<string, string | number | null | undefined>): string {
  return translate(currentLang, zh, vars);
}

export function useT() {
  const lang = useLang();
  return useCallback(
    (zh: string, vars?: Record<string, string | number | null | undefined>) => translate(lang, zh, vars),
    [lang],
  );
}
