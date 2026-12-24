import { useEffect, useMemo, useRef, useState } from "react";
import { Marked } from "marked";
import DOMPurify from "dompurify";
import type { Message, ToolPart } from "../types";

const md = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    // 外部链接新窗口打开，且不把 opener 交出去
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const safe = /^(https?:|mailto:|#)/i.test(href ?? "") ? href : "#";
      return `<a href="${safe}"${title ? ` title="${title}"` : ""} target="_blank" rel="noreferrer noopener">${text}</a>`;
    },
  },
});

/** 把助手文本渲染为安全 HTML（截断流式时未闭合的代码块会自动补全由 marked 处理） */
export function renderMarkdown(text: string): string {
  const raw = md.parse(text, { async: false }) as string;
  return DOMPurify.sanitize(raw, { ADD_ATTR: ["target"] });
}

function Markdown({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
}

function UserMessage({
  text,
  entryId,
  onFork,
}: {
  text: string;
  entryId?: string;
  onFork?: (entryId: string) => void;
}) {
  return (
    <div className="user-row">
      {entryId && onFork && (
        <button
          className="user-fork-btn"
          title="从此消息分叉到新会话，原文放回输入框可修改重发"
          onClick={() => onFork(entryId)}
        >
          编辑重发
        </button>
      )}
      <div className="user-msg">{text}</div>
    </div>
  );
}

function ToolRow({ tool }: { tool: ToolPart }) {
  const [open, setOpen] = useState(Boolean(tool.open));
  // 工具身份变了（切会话/重新加载出不同命令）时跟随默认展开状态；同一工具的内容更新保持用户当前的展开状态
  const identity = `${tool.name}\u0000${tool.arg}`;
  useEffect(() => {
    setOpen(Boolean(tool.open));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity]);
  useEffect(() => {
    if (tool.open) setOpen(true);
  }, [tool.open]);

  return (
    <div className={`tool ${open ? "open" : ""}`}>
      <button
        type="button"
        className="tool-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="arrow">▸</span>
        <span className="name">{tool.name}</span>
        <span className="arg">{tool.arg}</span>
        <span className={`st ${tool.status}`}>
          {tool.status === "run" && <span className="spinner" />}
          {tool.statusText}
        </span>
      </button>
      {tool.body && <div className="tool-body">{tool.body}</div>}
    </div>
  );
}

interface ChatThreadProps {
  messages: Message[];
  onFork?: (entryId: string) => void;
}

export function ChatThread({ messages, onFork }: ChatThreadProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  return (
    <div
      className="scroll"
      ref={scrollRef}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}
    >
      <div className="stream">
        {messages.map((m, index) => {
          if (m.kind === "user") {
            return <UserMessage key={index} text={m.text} entryId={m.entryId} onFork={onFork} />;
          }
          return (
            <div key={index} className="assistant">
              {m.parts.map((part, partIndex) => {
                if (part.kind === "text") {
                  return <Markdown key={partIndex} text={part.text} />;
                }
                return <ToolRow key={partIndex} tool={part} />;
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
