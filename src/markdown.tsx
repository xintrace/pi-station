import { memo, useEffect, useMemo, useRef } from "react";
import { Marked, Tokenizer } from "marked";
import DOMPurify from "dompurify";
import { copyToClipboard } from "./clipboard";
import { formatFileLinkTarget, parseFileLinkHref } from "./fileLinks";
import { useT } from "./i18n";
import { splitMarkdownBlocks } from "./markdownBlocks";

// highlight.js 体积较大，按需加载（首次遇到代码块时才下载）
let hljsPromise: Promise<typeof import("highlight.js/lib/common")> | null = null;
function loadHljs() {
  hljsPromise ??= import("highlight.js/lib/common");
  return hljsPromise;
}

const md = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    // 外部链接新窗口打开，且不把 opener 交出去；file:// 本地文件链接交给应用内文件查看器
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const raw = href ?? "";
      const file = parseFileLinkHref(raw);
      if (file) {
        const attrs = [
          'href="#"',
          'class="file-link"',
          `data-file-path="${escapeAttr(file.path)}"`,
          file.line ? `data-file-line="${file.line}"` : "",
          file.endLine ? `data-file-end-line="${file.endLine}"` : "",
          `title="${escapeAttr(title || formatFileLinkTarget(file))}"`,
        ].filter(Boolean);
        return `<a ${attrs.join(" ")}>${text}</a>`;
      }
      const rawHref = /^(https?:|mailto:|#)/i.test(raw) ? raw : "#";
      const safe = escapeAttr(rawHref);
      return `<a href="${safe}"${title ? ` title="${escapeAttr(title)}"` : ""} target="_blank" rel="noreferrer noopener">${text}</a>`;
    },
  },
});

// GFM 裸链接默认只回退 ASCII 标点，会把紧跟的中文括号/句号/汉字或反引号吞进 URL，
// 导致端口或路径损坏（点击后导航失败甚至 about:blank#blocked）。截断到首个非 ASCII 或反引号前，
// 剩余字符仍留在源码里由 lexer 继续解析为普通文本或行内代码。
md.use({
  tokenizer: {
    url(src: string) {
      const token = Tokenizer.prototype.url.call(this, src);
      if (!token || token.type !== "link" || !token.autolink) return token;
      const match = /[^\x00-\x7F`]/.exec(token.raw);
      if (!match) return token;
      const clean = token.raw.slice(0, match.index);
      return {
        ...token,
        raw: clean,
        text: clean,
        href: clean,
        tokens: [{ type: "text", raw: clean, text: clean }],
      };
    },
  },
});

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 把文本渲染为安全 HTML（截断流式时未闭合的代码块会自动补全由 marked 处理） */
export function renderMarkdown(text: string): string {
  const raw = md.parse(text, { async: false }) as string;
  return DOMPurify.sanitize(raw, { ADD_ATTR: ["target"] });
}

/**
 * 单个顶层块：memo 后已完成块在后续 token 到达时不再重新 parse / DOM 替换 / 高亮。
 * span.md-seg 使用 display: contents，不产生额外布局盒子，因此布局与整段渲染一致。
 */
const MarkdownSegment = memo(function MarkdownSegment({ text }: { text: string }) {
  const tr = useT();
  const html = useMemo(() => renderMarkdown(text), [text]);
  const ref = useRef<HTMLSpanElement>(null);
  // 用 DOMParser 解析已经 DOMPurify 清洗的 HTML 并挂载节点，避免直接写 innerHTML
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let cancelled = false;
    const doc = new DOMParser().parseFromString(html, "text/html");
    const nodes = Array.from(doc.body.childNodes).map((n) => document.importNode(n, true));
    el.replaceChildren(...nodes);
    // 代码块：包一层带语言标签与复制按钮的 header，并对已知语言做语法高亮
    const blocks: { code: HTMLElement; lang: string }[] = [];
    el.querySelectorAll("pre").forEach((pre) => {
      const code = pre.querySelector("code");
      if (!code || pre.parentElement?.classList.contains("code-block")) return;
      const langMatch = /(?:^|\s)language-([\w+#.-]+)/.exec(code.className);
      const lang = langMatch?.[1] ?? "";
      const wrap = document.createElement("div");
      wrap.className = "code-block";
      const head = document.createElement("div");
      head.className = "code-head";
      const label = document.createElement("span");
      label.className = "code-lang";
      label.textContent = lang || "text";
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "code-copy";
      copy.textContent = tr("复制");
      head.append(label, copy);
      pre.parentNode?.insertBefore(wrap, pre);
      wrap.append(head, pre);
      if (lang) blocks.push({ code, lang });
    });
    if (blocks.length > 0) {
      void loadHljs()
        .then((mod) => {
          if (cancelled) return;
          const hljs = mod.default;
          for (const { code, lang } of blocks) {
            const source = code.textContent ?? "";
            if (source.length === 0 || source.length >= 60000) continue;
            if (!hljs.getLanguage(lang)) continue;
            try {
              hljs.highlightElement(code);
            } catch {
              // 高亮失败不影响文本展示
            }
          }
        })
        .catch(() => {
          // 代码高亮模块加载失败时保持未高亮文本
        });
    }
    return () => {
      cancelled = true;
    };
  }, [html, tr]);

  return <span className="md-seg" ref={ref} />;
});

export type OpenFileHandler = (path: string, line?: number, endLine?: number) => void;

/** 渲染 Markdown：按顶层块切分并 memo，流式更新只重算最后一个块 */
export const Markdown = memo(function Markdown({ text, onOpenFile }: { text: string; onOpenFile?: OpenFileHandler }) {
  const tr = useT();
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text]);

  function onCopyClick(e: React.MouseEvent<HTMLDivElement>) {
    const fileLink = (e.target as HTMLElement).closest?.("a.file-link") as HTMLAnchorElement | null;
    if (fileLink) {
      // 本地文件链接不打开新标签页；没有打开能力时（如只读围观页）保持无操作
      e.preventDefault();
      const path = fileLink.dataset.filePath;
      if (!path || !onOpenFile) return;
      const line = Number(fileLink.dataset.fileLine) || undefined;
      const endLine = Number(fileLink.dataset.fileEndLine) || undefined;
      onOpenFile(path, line, endLine);
      return;
    }
    const btn = (e.target as HTMLElement).closest?.(".code-copy") as HTMLButtonElement | null;
    if (!btn) return;
    const code = btn.closest(".code-block")?.querySelector("pre code");
    const source = code?.textContent ?? "";
    if (!source) return;
    void copyToClipboard(source).then((ok) => {
      if (!ok) return;
      btn.textContent = tr("已复制");
      btn.classList.add("copied");
      window.setTimeout(() => {
        btn.textContent = tr("复制");
        btn.classList.remove("copied");
      }, 1500);
    });
  }

  return (
    <div className="md" onClick={onCopyClick}>
      {blocks.map((block, i) => (
        <MarkdownSegment key={i} text={block} />
      ))}
    </div>
  );
});
