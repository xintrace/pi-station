export interface SessionSummary {
  id: string;
  file: string;
  cwd: string | null;
  name: string;
  title: string;
  model: string | null;
  thinkingLevel?: string | null;
  messageCount: number;
  mtime: number;
  running?: boolean;
  archived?: boolean;
  contextTokens?: number | null;
  contextWindow?: number | null;
  /** 草稿新会话选择的目标分支（空表示保持当前分支） */
  branch?: string;
}

export interface RawEntry {
  id?: string;
  type: string;
  timestamp?: string;
  message?: RawMessage;
}

export interface RawBlock {
  type: string;
  text?: string;
  thinking?: string;
  name?: string;
  id?: string;
  arguments?: Record<string, unknown>;
}

export interface RawMessage {
  command?: string;
  output?: string;
  exitCode?: number;
  role?: string;
  content?: string | RawBlock[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

export type ToolStatus = "ok" | "run" | "err";

export interface ToolPart {
  kind: "tool";
  name: string;
  arg: string;
  status: ToolStatus;
  statusText: string;
  open?: boolean;
  body?: string;
}

export interface TextPart {
  kind: "text";
  text: string;
}

export interface UserMessage {
  kind: "user";
  text: string;
  entryId?: string;
}

export interface AssistantMessage {
  kind: "assistant";
  parts: (TextPart | ToolPart)[];
}

export type Message = UserMessage | AssistantMessage; 

export interface SessionDetail extends SessionSummary {
  entries: RawEntry[];
}
