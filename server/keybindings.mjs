export const DEFAULT_INTERRUPT_KEYS = ["escape"];

/** 解析 pi 的 keybindings.json：支持 app.interrupt 或旧字段 interrupt（字符串或数组）；非法 JSON 回退默认 */
export function parseKeybindingsInterrupt(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [...DEFAULT_INTERRUPT_KEYS];
  try {
    const obj = JSON.parse(raw.replace(/^﻿/, ""));
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [...DEFAULT_INTERRUPT_KEYS];
    const value = Object.prototype.hasOwnProperty.call(obj, "app.interrupt") ? obj["app.interrupt"] : obj.interrupt;
    if (value === undefined) return [...DEFAULT_INTERRUPT_KEYS];
    const list = Array.isArray(value) ? value : [value];
    const valid = list.filter((k) => typeof k === "string" && k.trim().length > 0);
    return valid.length === list.length ? valid : [...DEFAULT_INTERRUPT_KEYS];
  } catch {
    return [...DEFAULT_INTERRUPT_KEYS];
  }
}
