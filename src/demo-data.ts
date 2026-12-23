export type SessionState = "running" | "waiting" | "done" | "idle";

export interface Session {
  id: string;
  title: string;
  branch: string;
  repo: string;
  state: SessionState;
}

export const SESSIONS: Session[] = [
  { id: "s1", title: "重写登录中间件", branch: "main", repo: "acme/console", state: "running" },
  { id: "s2", title: "排查 token 过期", branch: "fix/token-refresh", repo: "acme/console", state: "waiting" },
  { id: "s3", title: "重构路由缓存", branch: "refactor/router-cache", repo: "acme/console", state: "done" },
  { id: "s4", title: "更新 API 文档", branch: "main", repo: "acme/docs", state: "idle" },
  { id: "s5", title: "清理 CI 缓存策略", branch: "chore/ci-cache", repo: "acme/infra", state: "idle" },
];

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

export interface ConfirmPart {
  kind: "confirm";
  extension: string;
  command: string;
  state: "pending" | "allowed" | "denied";
}

export type AssistantPart = TextPart | ToolPart | ConfirmPart;

export interface UserMessage {
  kind: "user";
  text: string;
}

export interface AssistantMessage {
  kind: "assistant";
  parts: AssistantPart[];
}

export type Message = UserMessage | AssistantMessage;

const EDIT_BODY = [
  "@@ -24,7 +24,10 @@",
  "  const token = extractToken(req);",
  "- if (!token) { throw new UnauthorizedError(); }",
  "+ if (!token) {",
  '+   return res.status(401).json({ error: "unauthorized" });',
  "+ }",
  "  const payload = verifySession(token);",
  "- req.user = payload;",
  "+ if (!payload) {",
  '+   return res.status(401).json({ error: "session_expired" });',
  "+ }",
  "+ req.user = payload;",
].join("\n");

const TEST_BODY = [
  "PASS test/auth.test.ts",
  "✓ rejects missing token (3 ms)",
  "✓ rejects expired token (5 ms)",
  "✓ refreshes valid session (2 ms)",
  "Tests: 38 passed, 38 total",
].join("\n");

export const DEMO_MESSAGES: Message[] = [
  { kind: "user", text: "检查一下当前未关闭的 PR，然后跑测试看看有没有回归。" },
  {
    kind: "assistant",
    parts: [
      { kind: "text", text: "好的，我先看仓库状态和最近的改动。" },
      {
        kind: "tool",
        name: "bash",
        arg: "git status --short",
        status: "ok",
        statusText: "✓ 完成",
        open: true,
        body: "M src/auth/middleware.ts\nM src/auth/session.ts\nM test/auth.test.ts",
      },
      {
        kind: "text",
        text: "问题在 verifySession：过期时直接抛错，中间件没捕获，请求变成 500。我改成返回 null，由调用方统一处理。",
      },
      {
        kind: "tool",
        name: "edit",
        arg: "src/auth/middleware.ts",
        status: "ok",
        statusText: "✓ +12 −4",
        body: EDIT_BODY,
      },
      {
        kind: "tool",
        name: "bash",
        arg: "npm test",
        status: "ok",
        statusText: "✓ 38 passed",
        body: TEST_BODY,
      },
    ],
  },
  {
    kind: "assistant",
    parts: [
      {
        kind: "tool",
        name: "bash",
        arg: "npm run lint -- --fix",
        status: "run",
        statusText: "运行中",
        open: true,
        body: "…",
      },
      {
        kind: "confirm",
        extension: "pi-clean",
        command: "rm -rf .next/cache",
        state: "pending",
      },
    ],
  },
];
