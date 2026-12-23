import { useState } from "react";
import type { AssistantMessage, ConfirmPart, Message, ToolPart } from "../demo-data";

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

function ConfirmRow({
  confirm,
  onDecide,
}: {
  confirm: ConfirmPart;
  onDecide: (allow: boolean) => void;
}) {
  if (confirm.state !== "pending") {
    return (
      <div className="confirm settled">
        <span className="msg">
          {confirm.state === "allowed" ? "已允许：" : "已拒绝："}
          <code>{confirm.command}</code>
        </span>
      </div>
    );
  }

  return (
    <div className="confirm">
      <span className="msg">
        扩展 <code>{confirm.extension}</code> 请求执行 <code>{confirm.command}</code>，是否允许？
      </span>
      <button className="btn" onClick={() => onDecide(false)}>
        拒绝
      </button>
      <button className="btn primary" onClick={() => onDecide(true)}>
        允许
      </button>
    </div>
  );
}

function AssistantBlock({
  message,
  index,
  onDecide,
}: {
  message: AssistantMessage;
  index: number;
  onDecide: (messageIndex: number, partIndex: number, allow: boolean) => void;
}) {
  return (
    <div className="assistant">
      {message.parts.map((part, partIndex) => {
        if (part.kind === "text") {
          return <p key={partIndex}>{part.text}</p>;
        }
        if (part.kind === "tool") {
          return <ToolRow key={partIndex} tool={part} />;
        }
        return (
          <ConfirmRow
            key={partIndex}
            confirm={part}
            onDecide={(allow) => onDecide(index, partIndex, allow)}
          />
        );
      })}
    </div>
  );
}

interface ChatThreadProps {
  messages: Message[];
  onDecide: (messageIndex: number, partIndex: number, allow: boolean) => void;
}

export function ChatThread({ messages, onDecide }: ChatThreadProps) {
  return (
    <div className="scroll">
      <div className="stream">
        {messages.map((m, index) =>
          m.kind === "user" ? (
            <UserMessage key={index} text={m.text} />
          ) : (
            <AssistantBlock key={index} message={m} index={index} onDecide={onDecide} />
          ),
        )}
      </div>
    </div>
  );
}
