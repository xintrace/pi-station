import { useCallback, useSyncExternalStore } from "react";
import { EN } from "./i18n-en";
import { STATION_KEYS } from "./stationPrefs";

export type Lang = "zh" | "en";

const STORAGE_KEY = STATION_KEYS.lang;

function detectLang(): Lang {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "zh" || saved === "en") return saved;
  } catch {
    // ignore
  }
  const nav = typeof navigator !== "undefined" ? navigator.language : "zh";
  return nav.toLowerCase().startsWith("en") ? "en" : "zh";
}

let currentLang: Lang = detectLang();
const listeners = new Set<() => void>();

function applyDocumentLang(lang: Lang) {
  if (typeof document !== "undefined") {
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  }
}

applyDocumentLang(currentLang);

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

export function setLang(lang: Lang) {
  if (lang === currentLang) return;
  currentLang = lang;
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    // ignore
  }
  applyDocumentLang(lang);
  listeners.forEach((fn) => fn());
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
