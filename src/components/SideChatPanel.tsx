import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { CloseIcon, PlusIcon } from "./Icons";
import { SideChat } from "./SideChat";

interface ChatItem {
  id: string;
  title: string;
}

interface PanelState {
  chats: ChatItem[];
  activeId: string;
}

interface SideChatPanelProps {
  cwd: string | null;
  /** 当前主会话的会话文件（.jsonl）；每个侧聊都以它为基准 fork 出独立临时分支 */
  sessionFile?: string | null;
  /** 当前是否显示在右侧面板（切到其它页签时保持挂载，运行中的回答不中断） */
  active: boolean;
}

let chatSeq = 0;
function nextChatId() {
  chatSeq += 1;
  return `side-chat-${Date.now()}-${chatSeq}`;
}

/**
 * 多侧聊容器：右侧面板「聊天」页签内可同时开启多个基于当前会话的临时分支。
 * 每个 SideChat 独立维护自己的 host / 消息 / 运行状态，切换标签不中断运行。
 */
export function SideChatPanel({ cwd, sessionFile = null, active }: SideChatPanelProps) {
  const tr = useT();
  const seqRef = useRef(1);
  const [state, setState] = useState<PanelState>(() => {
    const first: ChatItem = { id: nextChatId(), title: tr("侧聊 {n}", { n: 1 }) };
    return { chats: [first], activeId: first.id };
  });
  const { chats, activeId } = state;

  const contextKey = `${cwd ?? ""}\u0000${sessionFile ?? ""}`;
  const prevContextRef = useRef(contextKey);
  // 切换主会话时关闭并丢弃旧侧聊列表（旧 SideChat 卸载时会关闭各自临时分支 host）
  useEffect(() => {
    if (prevContextRef.current === contextKey) return;
    prevContextRef.current = contextKey;
    seqRef.current = 1;
    const fresh: ChatItem = { id: nextChatId(), title: tr("侧聊 {n}", { n: 1 }) };
    setState({ chats: [fresh], activeId: fresh.id });
  }, [contextKey, tr]);

  function addChat() {
    seqRef.current += 1;
    const chat: ChatItem = { id: nextChatId(), title: tr("侧聊 {n}", { n: seqRef.current }) };
    setState((prev) => ({ chats: [...prev.chats, chat], activeId: chat.id }));
  }

  function selectChat(id: string) {
    setState((prev) => (prev.activeId === id ? prev : { ...prev, activeId: id }));
  }

  function closeChat(id: string) {
    const prev = state;
    const idx = prev.chats.findIndex((c) => c.id === id);
    const rest = prev.chats.filter((c) => c.id !== id);
    if (rest.length === 0) {
      seqRef.current = 1;
      const fresh: ChatItem = { id: nextChatId(), title: tr("侧聊 {n}", { n: 1 }) };
      setState({ chats: [fresh], activeId: fresh.id });
      return;
    }
    const nextChat = rest[Math.min(idx, rest.length - 1)] ?? rest[0]!;
    const nextActive = prev.activeId === id ? nextChat.id : prev.activeId;
    setState({ chats: rest, activeId: nextActive });
  }

  function setChatTitle(id: string, title: string) {
    setState((prev) => {
      if (!prev.chats.some((c) => c.id === id && c.title !== title)) return prev;
      return { ...prev, chats: prev.chats.map((c) => (c.id === id ? { ...c, title } : c)) };
    });
  }

  return (
    <div className={`pane side-chat-panel ${active ? "active" : ""}`} role="region" aria-label={tr("侧边聊天")}>
      <div className="side-chat-tabs" role="tablist" aria-label={tr("侧边聊天")}>
        {chats.map((chat) => {
          const selected = chat.id === activeId;
          return (
            <div key={chat.id} className={`side-chat-tab ${selected ? "active" : ""}`}>
              <button
                type="button"
                role="tab"
                aria-selected={selected}
                className="side-chat-tab-title"
                title={chat.title}
                onClick={() => selectChat(chat.id)}
              >
                {chat.title}
              </button>
              <button
                type="button"
                className="side-chat-tab-close"
                aria-label={tr("关闭侧边聊天")}
                title={tr("关闭侧边聊天")}
                onClick={() => closeChat(chat.id)}
              >
                <CloseIcon size={12} />
              </button>
            </div>
          );
        })}
        <button
          type="button"
          className="side-chat-add"
          aria-label={tr("新建侧边聊天")}
          title={tr("新建侧边聊天")}
          onClick={addChat}
        >
          <PlusIcon size={12} />
        </button>
      </div>
      {chats.map((chat) => (
        <SideChat
          key={chat.id}
          cwd={cwd}
          sessionFile={sessionFile}
          active={active && chat.id === activeId}
          onTitle={(title) => setChatTitle(chat.id, title)}
        />
      ))}
    </div>
  );
}
