import { memo, useEffect, useMemo, useRef, useState } from "react";
import hljs from "highlight.js/lib/common";
import { fsFile, gitDiff } from "../api";
import { ArrowDownIcon, ArrowUpIcon, CloseIcon, DiffIcon, EyeIcon, FileIcon } from "./Icons";
import { Markdown } from "../markdown";
import { useT } from "../i18n";

function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(path);
}

const EXT_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  css: "css",
  scss: "scss",
  less: "less",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  vue: "xml",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  py: "python",
  pyw: "python",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  cs: "csharp",
  php: "php",
  rb: "ruby",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "bash",
  ps1: "powershell",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  ini: "ini",
  conf: "ini",
  env: "ini",
  sql: "sql",
  lua: "lua",
  r: "r",
  dart: "dart",
  scala: "scala",
  graphql: "graphql",
  gql: "graphql",
  proto: "protobuf",
  diff: "diff",
  patch: "diff",
};

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function detectLanguage(path: string): string | undefined {
  const base = (path.split("/").pop() ?? "").toLowerCase();
  let lang: string | undefined;
  if (base === "dockerfile") lang = "dockerfile";
  else if (base === "makefile") lang = "makefile";
  else if (base.startsWith(".env")) lang = "ini";
  else {
    const dot = base.lastIndexOf(".");
    if (dot >= 0) lang = EXT_LANG[base.slice(dot + 1)];
  }
  return lang && hljs.getLanguage(lang) ? lang : undefined;
}

/** 将 highlight.js 的 HTML 拆成逐行片段，并保持每行内跨行的 token 样式完整 */
function highlightToLines(code: string, path: string): string[] {
  const rawLines = code.split("\n");
  const lang = detectLanguage(path);
  if (!lang) return rawLines.map(escapeHtml);
  let html: string;
  try {
    html = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
  } catch {
    return rawLines.map(escapeHtml);
  }
  const doc = new DOMParser().parseFromString(`<pre>${html}</pre>`, "text/html");
  const lines: string[] = [""];
  const walk = (node: Node, cls: string) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const parts = (node.textContent ?? "").split("\n");
      for (let i = 0; i < parts.length; i += 1) {
        if (i > 0) lines.push("");
        const part = parts[i];
        if (!part) continue;
        const esc = escapeHtml(part);
        lines[lines.length - 1] += cls ? `<span class="${cls}">${esc}</span>` : esc;
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const next = cls ? `${cls} ${el.className}` : el.className;
    for (const child of Array.from(node.childNodes)) walk(child, next);
  };
  const pre = doc.body.firstElementChild;
  if (pre) {
    for (const child of Array.from(pre.childNodes)) walk(child, "");
  }
  while (lines.length < rawLines.length) lines.push("");
  if (lines.length > rawLines.length) lines.length = rawLines.length;
  return lines;
}

interface DiffRow {
  kind: "add" | "del" | "ctx" | "hunk" | "meta";
  oldNo?: number;
  newNo?: number;
  sign: string;
  text: string;
}

/** 把 unified diff 拆成带新旧行号的结构化行，跳过文件头等噪声 */
function parseUnifiedDiff(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const line of diff.split("\n")) {
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ")
    ) continue;
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (m) {
      oldNo = Number(m[1]);
      newNo = Number(m[2]);
      rows.push({ kind: "hunk", sign: "", text: line });
      continue;
    }
    if (line.startsWith("\\")) {
      rows.push({ kind: "meta", sign: "", text: line });
      continue;
    }
    if (line.startsWith("+")) {
      rows.push({ kind: "add", newNo, sign: "+", text: line.slice(1) });
      newNo += 1;
    } else if (line.startsWith("-")) {
      rows.push({ kind: "del", oldNo, sign: "-", text: line.slice(1) });
      oldNo += 1;
    } else if (line.startsWith(" ")) {
      rows.push({ kind: "ctx", oldNo, newNo, sign: " ", text: line.slice(1) });
      oldNo += 1;
      newNo += 1;
    } else if (line.trim() !== "") {
      rows.push({ kind: "meta", sign: "", text: line });
    }
  }
  return rows;
}

/** 文件内查找：单次最多收集的匹配数，避免超大文件卡顿 */
const FIND_MAX_MATCHES = 1000;
const FIND_HL_ALL = "piweb-file-find";
const FIND_HL_CURRENT = "piweb-file-find-current";

interface HighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

/** 单行高亮代码：html 由 highlightToLines 逐字符 escapeHtml 后生成，用 DOMParser 解析挂载避免直接写 innerHTML */
const CodeLine = memo(function CodeLine({ html }: { html: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
    const nodes = Array.from(doc.body.childNodes).map((n) => document.importNode(n, true));
    el.replaceChildren(...nodes);
  }, [html]);
  return <span ref={ref} className="file-line-code" />;
});

/** 取 CSS Custom Highlight API（不支持的浏览器返回 null，降级为仅定位） */
function highlightRegistry(): HighlightRegistry | null {
  // SAFETY: CSS.highlights 是较新的标准 API，TS lib 尚未收录，运行时按 presence 判断
  const css = (globalThis as unknown as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  return css?.highlights ?? null;
}

function createHighlight(ranges: Range[]): unknown | null {
  // SAFETY: Highlight 构造器是较新的标准 API，TS lib 尚未收录，运行时先判断再使用
  const Ctor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!Ctor) return null;
  try {
    return new Ctor(...ranges);
  } catch {
    return null;
  }
}

/** 在给定根节点的文本节点里找出所有匹配区间（不区分大小写） */
function collectTextRanges(root: HTMLElement, needle: string): Range[] {
  const lowerNeedle = needle.toLowerCase();
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node && ranges.length < FIND_MAX_MATCHES) {
    const value = node.nodeValue ?? "";
    const lower = value.toLowerCase();
    let from = 0;
    while (ranges.length < FIND_MAX_MATCHES) {
      const idx = lower.indexOf(lowerNeedle, from);
      if (idx < 0) break;
      const range = document.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + lowerNeedle.length);
      ranges.push(range);
      from = idx + lowerNeedle.length;
    }
    node = walker.nextNode();
  }
  return ranges;
}

export function FileViewer({
  cwd,
  path,
  locate,
}: {
  cwd: string;
  path: string;
  /** 来自 file:// 链接 #Lx-Ly 的行定位请求：切到源码视图并高亮/滚动到目标行 */
  locate?: { line: number; endLine?: number; tick: number } | null;
}) {
  const tr = useT();
  const [text, setText] = useState<string | null>(null);
  const [binary, setBinary] = useState(false);
  const [diff, setDiff] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<"content" | "preview" | "diff">(() =>
    isMarkdownPath(path) ? "preview" : "content",
  );
  const isMarkdown = isMarkdownPath(path);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  /** Markdown 预览模式的匹配区间（用 CSS Custom Highlight 高亮） */
  const [previewMatches, setPreviewMatches] = useState<Range[]>([]);
  const findInputRef = useRef<HTMLInputElement>(null);

  // 切换文件时重置视图：Markdown 默认渲染预览，其它文件默认源码；同时关闭查找
  useEffect(() => {
    setMode(isMarkdownPath(path) ? "preview" : "content");
    setFindOpen(false);
    setFindQuery("");
    setFindIndex(0);
    setPreviewMatches([]);
  }, [path]);

  const focusStart = locate?.line ?? null;
  const focusEnd = locate?.line ? (locate.endLine ?? locate.line) : null;

  // file:// 链接带行号时强制源码视图（Markdown 预览无法按行定位）
  useEffect(() => {
    if (locate?.line) setMode("content");
  }, [locate?.tick, locate?.line]);

  // ⌘F / Ctrl+F：在文件查看器内查找（接管后侧栏会话搜索会让位）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== "f") return;
      e.preventDefault();
      setFindOpen(true);
      const el = findInputRef.current;
      if (el) {
        el.focus();
        el.select();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // 查找框展开后自动聚焦并全选
  useEffect(() => {
    if (!findOpen) return;
    const el = findInputRef.current;
    el?.focus();
    el?.select();
  }, [findOpen]);

  const contentLines = useMemo(
    () => (text === null ? null : highlightToLines(text, path)),
    [text, path],
  );
  const diffRows = useMemo(
    () => (diff === null ? null : parseUnifiedDiff(diff)),
    [diff],
  );
  const diffStats = useMemo(() => {
    if (!diffRows) return null;
    let add = 0;
    let del = 0;
    for (const r of diffRows) {
      if (r.kind === "add") add += 1;
      else if (r.kind === "del") del += 1;
    }
    return { add, del };
  }, [diffRows]);

  useEffect(() => {
    let alive = true;
    setText(null);
    setBinary(false);
    setDiff(null);
    fsFile(cwd, path)
      .then((f) => {
        if (!alive) return;
        if (f.binary) { setBinary(true); return; }
        setText(f.content ?? "");
      })
      .catch((e: unknown) => { if (alive) setText(tr("无法读取：{error}", { error: String(e) })); });
    return () => { alive = false; };
  }, [cwd, path]);

  useEffect(() => {
    if (mode !== "diff") return;
    let alive = true;
    setDiff(null);
    gitDiff(cwd, path)
      .then((d) => { if (alive) setDiff(d); })
      .catch(() => { if (alive) setDiff(""); });
    return () => { alive = false; };
  }, [cwd, path, mode]);

  const findNeedle = findQuery.trim();
  const findLower = findNeedle.toLowerCase();

  // 源码模式：基于原始文本逐行匹配（每个出现位置算一条，导航到所在行）
  const contentMatches = useMemo(() => {
    if (!findOpen || !findLower || mode !== "content" || text === null || binary) return [];
    const out: number[] = [];
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const lower = lines[i].toLowerCase();
      let from = 0;
      while (out.length < FIND_MAX_MATCHES) {
        const idx = lower.indexOf(findLower, from);
        if (idx < 0) break;
        out.push(i + 1);
        from = idx + findLower.length;
      }
      if (out.length >= FIND_MAX_MATCHES) break;
    }
    return out;
  }, [findOpen, findLower, mode, text, binary]);

  // Diff 模式：基于 diff 行文本匹配（记录行索引）
  const diffMatches = useMemo(() => {
    if (!findOpen || !findLower || mode !== "diff" || diffRows === null) return [];
    const out: number[] = [];
    for (let i = 0; i < diffRows.length; i += 1) {
      const lower = diffRows[i].text.toLowerCase();
      let from = 0;
      while (out.length < FIND_MAX_MATCHES) {
        const idx = lower.indexOf(findLower, from);
        if (idx < 0) break;
        out.push(i);
        from = idx + findLower.length;
      }
      if (out.length >= FIND_MAX_MATCHES) break;
    }
    return out;
  }, [findOpen, findLower, mode, diffRows]);

  // Markdown 预览模式：在渲染后的文本节点里收集匹配区间
  useEffect(() => {
    if (mode !== "preview" || !findOpen || !findLower || text === null || binary) {
      setPreviewMatches([]);
      return;
    }
    const root = bodyRef.current;
    setPreviewMatches(root ? collectTextRanges(root, findLower) : []);
  }, [mode, findOpen, findLower, text, binary]);

  // 预览模式：用 CSS Custom Highlight API 高亮全部匹配
  useEffect(() => {
    const registry = highlightRegistry();
    if (!registry) return;
    if (mode !== "preview" || !findOpen || previewMatches.length === 0) {
      registry.delete(FIND_HL_ALL);
      return;
    }
    const hl = createHighlight(previewMatches);
    if (hl) registry.set(FIND_HL_ALL, hl);
    return () => {
      registry.delete(FIND_HL_ALL);
    };
  }, [mode, findOpen, previewMatches]);

  // 卸载时清理高亮
  useEffect(() => {
    const registry = highlightRegistry();
    return () => {
      registry?.delete(FIND_HL_ALL);
      registry?.delete(FIND_HL_CURRENT);
    };
  }, []);

  const total = mode === "preview" ? previewMatches.length : mode === "diff" ? diffMatches.length : contentMatches.length;

  // 搜索词/文件/视图变化时回到第一个匹配
  useEffect(() => {
    setFindIndex(0);
  }, [findLower, mode, path, text, diff]);

  const currentMatch = total > 0 ? Math.min(findIndex, total - 1) : 0;
  const currentLine = mode === "content" && total > 0 ? contentMatches[currentMatch] : null;
  const currentDiffRow = mode === "diff" && total > 0 ? diffMatches[currentMatch] : null;
  const findLineSet = useMemo(() => new Set(contentMatches), [contentMatches]);
  const findDiffSet = useMemo(() => new Set(diffMatches), [diffMatches]);

  // 滚动到当前匹配
  useEffect(() => {
    if (!findOpen || total === 0) return;
    const root = bodyRef.current;
    if (!root) return;
    if (mode === "content" && currentLine != null) {
      root.querySelector(`.file-line[data-line="${currentLine}"]`)?.scrollIntoView({ block: "center" });
    } else if (mode === "diff" && currentDiffRow != null) {
      const rows = root.querySelectorAll(".diff-row");
      (rows[currentDiffRow] as HTMLElement | undefined)?.scrollIntoView({ block: "center" });
    } else if (mode === "preview") {
      const range = previewMatches[currentMatch];
      range?.startContainer.parentElement?.scrollIntoView({ block: "center" });
    }
  }, [findOpen, mode, total, currentMatch, currentLine, currentDiffRow, previewMatches, text, diff]);

  // 预览模式：高亮当前匹配
  useEffect(() => {
    const registry = highlightRegistry();
    if (!registry) return;
    if (mode !== "preview" || !findOpen) {
      registry.delete(FIND_HL_CURRENT);
      return;
    }
    const range = previewMatches[currentMatch];
    if (!range) {
      registry.delete(FIND_HL_CURRENT);
      return;
    }
    const hl = createHighlight([range]);
    if (hl) registry.set(FIND_HL_CURRENT, hl);
  }, [mode, findOpen, previewMatches, currentMatch]);

  // 滚动到 file:// 链接指向的行（内容加载完成或重复点击同一行时触发）
  useEffect(() => {
    if (focusStart === null || mode !== "content" || contentLines === null) return;
    const root = bodyRef.current;
    if (!root) return;
    const raf = requestAnimationFrame(() => {
      root.querySelector(`.file-line[data-line="${focusStart}"]`)?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(raf);
  }, [locate?.tick, focusStart, mode, contentLines]);

  function stepFind(delta: number) {
    if (total === 0) return;
    setFindIndex((i) => (Math.min(i, total - 1) + delta + total) % total);
  }

  function closeFind() {
    setFindOpen(false);
    setFindQuery("");
    setFindIndex(0);
    setPreviewMatches([]);
  }

  return (
    <div className="viewer">
      <div className="viewer-head">
        <span className="viewer-path" title={path}>
          <FileIcon size={12} />
          {path}
        </span>
        {isMarkdown && (
          <button type="button" className={`viewer-tab with-icon ${mode === "preview" ? "active" : ""}`} onClick={() => setMode("preview")}>
            <EyeIcon size={12} />
            {tr("预览")}
          </button>
        )}
        <button type="button" className={`viewer-tab with-icon ${mode === "content" ? "active" : ""}`} onClick={() => setMode("content")}>
          <FileIcon size={12} />
          {tr("内容")}
        </button>
        <button type="button" className={`viewer-tab with-icon ${mode === "diff" ? "active" : ""}`} onClick={() => setMode("diff")}>
          <DiffIcon size={12} />
          Diff
        </button>
        {mode === "diff" && diffStats && (diffStats.add > 0 || diffStats.del > 0) && (
          <span className="diff-stats">
            <span className="add">+{diffStats.add}</span>
            <span className="del">-{diffStats.del}</span>
          </span>
        )}
      </div>
      {findOpen && (
        <div className="viewer-find">
          <input
            ref={findInputRef}
            className="viewer-find-input"
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                stepFind(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeFind();
              }
            }}
            placeholder={tr("在文件中查找…")}
            aria-label={tr("在文件中查找")}
            spellCheck={false}
          />
          <span className="viewer-find-count">
            {findNeedle ? (total > 0 ? `${currentMatch + 1} / ${total}` : tr("无匹配")) : ""}
          </span>
          <button
            type="button"
            className="viewer-find-btn"
            disabled={total === 0}
            onClick={() => stepFind(-1)}
            aria-label={tr("上一个匹配")}
            title={tr("上一个匹配（Shift+Enter）")}
          >
            <ArrowUpIcon size={12} />
          </button>
          <button
            type="button"
            className="viewer-find-btn"
            disabled={total === 0}
            onClick={() => stepFind(1)}
            aria-label={tr("下一个匹配")}
            title={tr("下一个匹配（Enter）")}
          >
            <ArrowDownIcon size={12} />
          </button>
          <button
            type="button"
            className="viewer-find-btn"
            onClick={closeFind}
            aria-label={tr("关闭查找")}
            title={tr("关闭查找（Esc）")}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      )}
      <div ref={bodyRef} className={`viewer-body ${mode === "preview" ? "viewer-markdown" : ""}`}>
        {mode === "preview" &&
          (binary ? (
            <div className="empty">{tr("二进制文件，未预览")}</div>
          ) : text === null ? (
            <div className="empty">{tr("加载中…")}</div>
          ) : (
            <Markdown text={text} />
          ))}
        {mode === "content" &&
          (binary ? (
            <div className="empty">{tr("二进制文件，未预览")}</div>
          ) : text === null ? (
            <div className="empty">{tr("加载中…")}</div>
          ) : (
            contentLines?.map((line, i) => (
              <div
                key={i}
                className={`file-line ${findLineSet.has(i + 1) ? "find-hit" : ""} ${currentLine === i + 1 ? "find-current" : ""} ${focusStart !== null && i + 1 >= focusStart && i + 1 <= (focusEnd ?? focusStart) ? "file-focus" : ""}`}
                data-line={i + 1}
              >
                <span className="n">{i + 1}</span>
                <CodeLine html={line} />
              </div>
            ))
          ))}
        {mode === "diff" &&
          (diff === null ? (
            <div className="empty">{tr("加载中…")}</div>
          ) : diff.trim() === "" ? (
            <div className="empty">{tr("该文件无差异")}</div>
          ) : (
            diffRows?.map((row, i) => {
              const cls = `${findDiffSet.has(i) ? "find-hit" : ""} ${currentDiffRow === i ? "find-current" : ""}`;
              if (row.kind === "hunk") {
                return <div key={i} className={`diff-row hunk ${cls}`}>{row.text}</div>;
              }
              if (row.kind === "meta") {
                return <div key={i} className={`diff-row meta ${cls}`}>{row.text}</div>;
              }
              return (
                <div key={i} className={`diff-row ${row.kind} ${cls}`}>
                  <span className="diff-ln old">{row.oldNo ?? ""}</span>
                  <span className="diff-ln new">{row.newNo ?? ""}</span>
                  <span className="diff-sign">{row.sign}</span>
                  <span className="diff-code">{row.text || " "}</span>
                </div>
              );
            })
          ))}
      </div>
    </div>
  );
}
