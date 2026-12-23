import { useState } from "react";
import { ChatThread } from "./components/ChatThread";
import { Composer } from "./components/Composer";
import { ContextPanel } from "./components/ContextPanel";
import { Sidebar } from "./components/Sidebar";
import { DEMO_MESSAGES, SESSIONS, type Message, type Session } from "./demo-data";

export function App() {
  const [activeId, setActiveId] = useState<string | null>(SESSIONS[0]!.id);
  const [sessionTitle, setSessionTitle] = useState(SESSIONS[0]!.title);
  const [branch, setBranch] = useState(SESSIONS[0]!.branch);
  const [panelOpen, setPanelOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>(DEMO_MESSAGES);

  function selectSession(session: Session) {
    setActiveId(session.id);
    setSessionTitle(session.title);
    setBranch(session.branch);
  }

  function newSession() {
    setActiveId(null);
    setSessionTitle("新会话");
    setBranch("main");
  }

  function decide(messageIndex: number, partIndex: number, allow: boolean) {
    setMessages((prev) =>
      prev.map((m, i) => {
        if (i !== messageIndex || m.kind !== "assistant") return m;
        return {
          ...m,
          parts: m.parts.map((p, j) =>
            j === partIndex && p.kind === "confirm"
              ? { ...p, state: allow ? ("allowed" as const) : ("denied" as const) }
              : p,
          ),
        };
      }),
    );
  }

  function send(text: string) {
    setMessages((prev) => [
      ...prev,
      { kind: "user", text },
      {
        kind: "assistant",
        parts: [{ kind: "text", text: "收到。我先扫描当前仓库里的未提交改动和未关闭的 PR，再根据结果继续处理。" }],
      },
    ]);
  }

  return (
    <div className="app">
      <Sidebar sessions={SESSIONS} activeId={activeId} onSelect={selectSession} onNew={newSession} />

      <main className="main">
        <header className="head">
          <div className="head-inner">
            <span className="title">{sessionTitle}</span>
            <span className="branch">{branch}</span>
            <span className="spacer" />
            <button
              className={`link ${panelOpen ? "on" : ""}`}
              aria-expanded={panelOpen}
              onClick={() => setPanelOpen((v) => !v)}
            >
              上下文
            </button>
          </div>
        </header>

        <ChatThread messages={messages} onDecide={decide} />
        <Composer onSend={send} />
      </main>

      <ContextPanel open={panelOpen} />
    </div>
  );
}
