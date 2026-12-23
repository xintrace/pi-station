import { useEffect, useRef, useState } from "react";
import type { Message, ToolPart } from "../types";

function UserMessage({ text }: { text: string }) {
  return (
    <div className="user-row">
      <div className="user-msg">{text}</div>
    </div>
  );
}

function ToolRow({ tool }: { tool: ToolPart }) {
  const [open, setOpen] = useState(Boolean(tool.open));

  return (
    <div className={`tool ${open ? "open" : ""}`}>
      <button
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
}

export function ChatThread({ messages }: ChatThreadProps) {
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
            return <UserMessage key={index} text={m.text} />;
          }
          return (
            <div key={index} className="assistant">
              {m.parts.map((part, partIndex) => {
                if (part.kind === "text") {
                  return <p key={partIndex}>{part.text}</p>;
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
