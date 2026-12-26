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
  /** 扩展正在等待用户回答确认/选择/输入 */
  needsInput?: boolean;
  archived?: boolean;
  contextTokens?: number | null;
  contextWindow?: number | null;
  /** 当前分支累计模型用量（token 与费用，服务端从 JSONL 聚合） */
  usageTotals?: UsageTotals;
  /** 草稿新会话选择的目标分支（空表示保持当前分支） */
  branch?: string;
  /** 本会话中通过 edit / write 工具编辑修改过的文件（相对 cwd 或绝对路径） */
  editedFiles?: string[];
}

export interface RawEntry {
  id?: string;
  parentId?: string | null;
  type: string;
  timestamp?: string;
  message?: RawMessage;
  summary?: string;
  tokensBefore?: number;
  firstKeptEntryId?: string;
  fromId?: string;
  content?: string | RawBlock[];
  display?: boolean;
  customType?: string;
  targetId?: string;
  replacement?: unknown;
  label?: string;
}

export interface RawBlock {
  type: string;
  text?: string;
  thinking?: string;
  name?: string;
  id?: string;
  arguments?: Record<string, unknown>;
  /** 图片块的读取地址（由服务端生成，不携带 base64） */
  src?: string;
  mimeType?: string;
}

export interface RawUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  cost?: { total?: number };
}

/** 当前分支累计模型用量 */
export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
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
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  usage?: RawUsage;
  /** 本次模型请求的总耗时（毫秒，含首 token 延迟） */
  durationMs?: number;
  /** 首 token 延迟（毫秒，服务端实时采集） */
  ttftMs?: number;
  /** 首个输出 token 到响应结束的解码耗时（毫秒，服务端实时采集） */
  decodeMs?: number;
}

export type ToolStatus = "ok" | "run" | "err";

export interface ToolPart {
  kind: "tool";
  /** toolCallId：用于实时事件（tool_execution_update）与持久化工具卡对应 */
  id?: string;
  name: string;
  arg: string;
  status: ToolStatus;
  statusText: string;
  open?: boolean;
  body?: string;
  images?: string[];
  /** edit 工具的替换内容，用于渲染 diff */
  edit?: { path: string; edits: { oldText: string; newText: string }[] };
  /** write 工具写入的完整内容，用于预览 */
  write?: { path: string; content: string };
}

export interface TextPart {
  kind: "text";
  text: string;
}

export interface ThinkingPart {
  kind: "thinking";
  text: string;
  /** 当前思考仍在流式输出中（用于默认展开，结束后收起） */
  streaming?: boolean;
}

export interface UserMessage {
  kind: "user";
  text: string;
  images?: string[];
  entryId?: string;
  /** 稳定渲染 key（乐观消息用本地 id，历史消息用 entry id） */
  key?: string;
  /** 本地乐观消息：sending 表示请求尚未被 pi 接受，sent 表示已接受等待落盘 */
  pending?: "sending" | "sent";
  timestamp?: string;
}

export interface AssistantMessage {
  kind: "assistant";
  key?: string;
  entryId?: string;
  parts: (TextPart | ToolPart | ThinkingPart)[];
  timestamp?: string;
  usage?: RawUsage;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  durationMs?: number;
  ttftMs?: number;
  decodeMs?: number;
}

/** 会话里的分隔事件：上下文压缩、分支摘要、上下文编辑等 */
export interface DividerMessage {
  kind: "divider";
  key?: string;
  entryId?: string;
  label: string;
  detail?: string;
  tone?: "info" | "warn";
}

export type Message = UserMessage | AssistantMessage | DividerMessage;

export interface SessionBranch {
  leafId: string;
  name: string;
  active: boolean;
  entries: RawEntry[];
}

export interface SessionDetail extends SessionSummary {
  entries: RawEntry[];
  branches?: SessionBranch[];
  /** 目标条目 id -> pi 的 label 文本（由 pi 的 /label 写入） */
  labels?: Record<string, string>;
}

export interface RemoteUserInfo {
  name: string;
  email: string;
  principal: string;
  organization: string;
  organizationName: string;
}

export interface RemoteSharedUser {
  uid: string;
  name: string;
}

export interface RemoteLoginState {
  active: boolean;
  method: "browser" | "device" | null;
  userCode: string | null;
  verificationUri: string | null;
  verificationUriComplete: string | null;
  authUrl: string | null;
  error: string | null;
}

export interface RemoteSnapshot {
  gateway: string;
  signedIn: boolean;
  user: RemoteUserInfo | null;
  principalId: string | null;
  sharedUsers: RemoteSharedUser[];
  remote: {
    on: boolean;
    status: "off" | "connecting" | "online" | "offline";
    problem: string | null;
    origin: string | null;
    shellUrl: string | null;
    serverId: string;
  };
  login: RemoteLoginState;
}

export interface RemoteDeviceItem {
  server: string;
  name: string;
  organization: string;
  organizationName: string;
  status: "online" | "offline" | "unknown";
  shared: boolean;
}

export interface RemoteOrgMember {
  uid: string;
  name: string;
  email: string;
}

export interface WatchInfoPayload {
  missing: boolean;
  title: string;
  model: string | null;
  expiresAt: number;
  running: boolean;
  entries: RawEntry[];
}

export interface WatchLinkItem {
  id: string;
  sessionFile: string;
  createdAt: number;
  expiresAt: number;
  viewers: number;
}
