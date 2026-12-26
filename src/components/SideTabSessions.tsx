import { useT } from "../i18n";
import { SideChat } from "./SideChat";

/** 主会话窗口里的一个临时对话标签 */
export interface SideTabItem {
  id: string;
  title: string;
  running: boolean;
}

interface SideTabSessionsProps {
  cwd: string | null;
  /** 当前主会话的会话文件（.jsonl）；每个临时对话都以它为基准 fork 出独立临时分支 */
  sessionFile?: string | null;
  /** 临时对话标签列表（由 App 管理） */
  tabs: SideTabItem[];
  /** 当前激活的临时对话标签 id；null 表示正在看主会话 */
  activeId: string | null;
  /** 递增时把输入焦点移到当前激活的临时对话（新建/切换标签后） */
  focusSignal?: number;
  onTitle: (id: string, title: string) => void;
  onBusy: (id: string, busy: boolean) => void;
}

/**
 * 主会话窗口内的临时对话标签容器。
 * 与主会话共用同一个聊天区域：每个标签独立维护自己的 host / 消息 / 运行状态，
 * 切回主会话或切到其它标签时保持挂载，运行中的回答不中断。
 */
export function SideTabSessions({
  cwd,
  sessionFile = null,
  tabs,
  activeId,
  focusSignal = 0,
  onTitle,
  onBusy,
}: SideTabSessionsProps) {
  const tr = useT();
  if (tabs.length === 0) return null;
  return (
    <div className={`side-tab-sessions ${activeId ? "active" : ""}`} role="region" aria-label={tr("临时对话")}>
      {tabs.map((tab) => (
        <SideChat
          key={tab.id}
          cwd={cwd}
          sessionFile={sessionFile}
          active={activeId === tab.id}
          focusSignal={activeId === tab.id ? focusSignal : 0}
          onTitle={(title) => onTitle(tab.id, title)}
          onBusy={(busy) => onBusy(tab.id, busy)}
        />
      ))}
    </div>
  );
}
