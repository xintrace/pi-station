// 与 pi 的 keybindings.json `app.interrupt` 对齐的中断键匹配（参考 pi-web interrupt-key.ts，独立可测试）
export const DEFAULT_INTERRUPT_KEYS: readonly string[] = ["escape"];

export interface InterruptKeyPress {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}

interface ParsedKey {
  key: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  super: boolean;
}

const NAMED_KEYS: Record<string, string> = {
  escape: "Escape", esc: "Escape", enter: "Enter", return: "Enter", tab: "Tab", space: " ",
  backspace: "Backspace", delete: "Delete", insert: "Insert", clear: "Clear", home: "Home", end: "End",
  pageUp: "PageUp", down: "ArrowDown", up: "ArrowUp", left: "ArrowLeft", right: "ArrowRight",
  pageDown: "PageDown",
};
const MODIFIERS = ["ctrl", "shift", "alt", "super"] as const;

export function parseKeyId(id: string): ParsedKey | null {
  const parsed: ParsedKey = { key: "", ctrl: false, shift: false, alt: false, super: false };
  let rest = id;
  for (;;) {
    const modifier = MODIFIERS.find((name) => rest.startsWith(`${name}+`));
    if (!modifier) break;
    if (parsed[modifier]) return null;
    parsed[modifier] = true;
    rest = rest.slice(modifier.length + 1);
  }
  const key = Object.hasOwn(NAMED_KEYS, rest) ? NAMED_KEYS[rest]
    : /^f(?:[1-9]|1[0-2])$/.test(rest) ? rest.toUpperCase()
      : /^[a-z0-9`\-=[\]\\;',./!@#$%^&*()_+|~{}:<>?]$/.test(rest) ? rest
        : null;
  return key === null ? null : { ...parsed, key };
}

function matches(binding: ParsedKey, press: InterruptKeyPress): boolean {
  const { key } = binding;
  // 无修饰键的普通字符会输入/编辑文本，不当作中断键
  if (!binding.ctrl && !binding.alt && !binding.super && !/^(?:Escape|F\d+)$/.test(key)) return false;
  if (binding.ctrl !== Boolean(press.ctrlKey) || binding.alt !== Boolean(press.altKey) || binding.super !== Boolean(press.metaKey)) return false;
  const symbol = key.length === 1 && !/[a-z0-9 ]/.test(key);
  if (!symbol && binding.shift !== Boolean(press.shiftKey)) return false;
  if ((press.key.length === 1 ? press.key.toLowerCase() : press.key) === key) return true;
  // macOS Option 组合可能产生其它字符（如 ≈），用物理键位匹配（不与 Ctrl 同时按，避开 Windows AltGr）
  return binding.alt && !binding.ctrl && /^[a-z]$/.test(key) && press.code === `Key${key.toUpperCase()}`;
}

export function matchesInterruptKeys(ids: readonly string[], press: InterruptKeyPress, hasSelection = false): boolean {
  const parsed = ids.map(parseKeyId).filter((k): k is ParsedKey => k !== null);
  if (!parsed.some((binding) => matches(binding, press))) return false;
  // Ctrl/Cmd+C 在有选中文本时是复制，不中断
  const copies = (press.ctrlKey || press.metaKey) && !press.altKey && press.key.toLowerCase() === "c";
  return !(copies && hasSelection);
}

let activeInterruptKeys: readonly string[] = DEFAULT_INTERRUPT_KEYS;

export function setInterruptKeys(ids: readonly string[]): void {
  activeInterruptKeys = ids.filter((x): x is string => typeof x === "string");
}

export function getInterruptKeys(): readonly string[] {
  return activeInterruptKeys;
}

export function isInterruptKey(press: InterruptKeyPress, hasSelection = false): boolean {
  return matchesInterruptKeys(activeInterruptKeys, press, hasSelection);
}

export function hasDocumentSelection(): boolean {
  if (typeof document === "undefined") return false;
  const field = document.activeElement;
  if (typeof HTMLTextAreaElement !== "undefined" && field instanceof HTMLTextAreaElement) {
    return field.selectionStart !== field.selectionEnd;
  }
  return document.getSelection()?.isCollapsed === false;
}
