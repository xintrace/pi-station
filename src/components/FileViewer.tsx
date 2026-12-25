import { useEffect, useMemo, useState } from "react";
import hljs from "highlight.js/lib/common";
import { fsFile, gitDiff } from "../api";
import { DiffIcon, EyeIcon, FileIcon } from "./Icons";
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

export function FileViewer({ cwd, path }: { cwd: string; path: string }) {
  const tr = useT();
  const [text, setText] = useState<string | null>(null);
  const [binary, setBinary] = useState(false);
  const [diff, setDiff] = useState<string | null>(null);
  const [mode, setMode] = useState<"content" | "preview" | "diff">(() =>
    isMarkdownPath(path) ? "preview" : "content",
  );
  const isMarkdown = isMarkdownPath(path);

  // 切换文件时重置视图：Markdown 默认渲染预览，其它文件默认源码
  useEffect(() => {
    setMode(isMarkdownPath(path) ? "preview" : "content");
  }, [path]);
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
      <div className={`viewer-body ${mode === "preview" ? "viewer-markdown" : ""}`}>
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
              <div key={i} className="file-line">
                <span className="n">{i + 1}</span>
                <span className="file-line-code" dangerouslySetInnerHTML={{ __html: line }} />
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
              if (row.kind === "hunk") {
                return <div key={i} className="diff-row hunk">{row.text}</div>;
              }
              if (row.kind === "meta") {
                return <div key={i} className="diff-row meta">{row.text}</div>;
              }
              return (
                <div key={i} className={`diff-row ${row.kind}`}>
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
