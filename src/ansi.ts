// 轻量 SGR ANSI 解析器：将扩展 setStatus 等输出的颜色序列转成带样式区间的纯文本片段
export interface AnsiSpan {
  text: string;
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
}

const ANSI_SEQ_RE = /\x1b\[([0-9;]*)m|\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// 基础 16 色用 CSS 变量，浅/深主题各自适配对比度
const basicVar = (index: number) => `var(--ansi-${index})`;

function color256(index: number): string {
  if (index < 16) return basicVar(index);
  if (index < 232) {
    const i = index - 16;
    const cube = [0, 95, 135, 175, 215, 255];
    const r = cube[Math.floor(i / 36)];
    const g = cube[Math.floor((i % 36) / 6)];
    const b = cube[i % 6];
    return `rgb(${r}, ${g}, ${b})`;
  }
  const v = 8 + (index - 232) * 10;
  return `rgb(${v}, ${v}, ${v})`;
}

function applySgr(state: AnsiSpan, params: string): AnsiSpan {
  const codes = (params || "0").split(";").map((s) => (s === "" ? 0 : Number(s)));
  let next = { ...state };
  for (let i = 0; i < codes.length; i += 1) {
    const c = codes[i];
    if (c === 0) next = { text: "" };
    else if (c === 1) next.bold = true;
    else if (c === 2) next.dim = true;
    else if (c === 3) next.italic = true;
    else if (c === 4) next.underline = true;
    else if (c === 7) next.inverse = true;
    else if (c === 21 || c === 22) { next.bold = false; next.dim = false; }
    else if (c === 23) next.italic = false;
    else if (c === 24) next.underline = false;
    else if (c === 27) next.inverse = false;
    else if (c >= 30 && c <= 37) next.fg = basicVar(c - 30);
    else if (c === 39) next.fg = undefined;
    else if (c >= 40 && c <= 47) next.bg = basicVar(c - 40);
    else if (c === 49) next.bg = undefined;
    else if (c >= 90 && c <= 97) next.fg = basicVar(c - 90 + 8);
    else if (c >= 100 && c <= 107) next.bg = basicVar(c - 100 + 8);
    else if (c === 38 || c === 48) {
      const target = c === 38 ? "fg" : "bg";
      const mode = codes[i + 1];
      if (mode === 5 && Number.isFinite(codes[i + 2])) {
        next = { ...next, [target]: color256(Math.max(0, Math.min(255, codes[i + 2]))) };
        i += 2;
      } else if (mode === 2 && codes.length > i + 4) {
        const [r, g, b] = [codes[i + 2], codes[i + 3], codes[i + 4]].map((n) => Math.max(0, Math.min(255, n || 0)));
        next = { ...next, [target]: `rgb(${r}, ${g}, ${b})` };
        i += 4;
      }
    }
  }
  return next;
}

function sameStyle(a: AnsiSpan, b: AnsiSpan): boolean {
  return a.fg === b.fg && a.bg === b.bg && a.bold === b.bold && a.dim === b.dim &&
    a.italic === b.italic && a.underline === b.underline && a.inverse === b.inverse;
}

function cleanPlain(s: string): string {
  // 去掉除换行外的控制字符；裸 ESC 后的孤儿 SGR 片段（如缺少 ESC 字节时的 [39m）也清理掉
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/^\[\d+(?:;\d+)*m/gm, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

export function parseAnsi(input: string): AnsiSpan[] {
  const text = String(input ?? "");
  const spans: AnsiSpan[] = [];
  let state: AnsiSpan = { text: "" };
  let last = 0;
  ANSI_SEQ_RE.lastIndex = 0;
  const push = (chunk: string) => {
    const clean = cleanPlain(chunk);
    if (!clean) return;
    const lastSpan = spans.at(-1);
    if (lastSpan && sameStyle(lastSpan, state)) lastSpan.text += clean;
    else spans.push({ ...state, text: clean });
  };
  for (const m of text.matchAll(ANSI_SEQ_RE)) {
    push(text.slice(last, m.index));
    last = (m.index ?? 0) + m[0].length;
    if (m[1] !== undefined) state = applySgr(state, m[1]);
  }
  push(text.slice(last));
  return spans;
}

export function stripAnsiText(input: string): string {
  return String(input ?? "")
    .replace(ANSI_SEQ_RE, "")
    .replace(/\[\d+(?:;\d+)*m/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

/** setStatus 纯文本标签：去 ANSI 后合并每行空白（供 command 按钮文案与 title） */
export function plainAnsiLabel(input: string): string {
  return stripAnsiText(input)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\t/g, " ").replace(/ +/g, " ").trim())
    .join("\n")
    .trim();
}

/** setStatus 的 key 形如 `command:/mode toggle` 时返回 slash 命令，否则返回 null */
export function extensionStatusCommand(key: string): string | null {
  const prefix = "command:";
  if (!key.startsWith(prefix)) return null;
  const cmd = key.slice(prefix.length).trim();
  return cmd.length > 1 && cmd.startsWith("/") ? cmd : null;
}
