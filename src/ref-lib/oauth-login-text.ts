import type { MessageKey, Translate } from "../i18n-types";

/**
 * The English text pi's built-in sign-ins show (prompts, choices, notices,
 * progress, link labels) and the message each reads as in Pi Web. pi has no
 * translations of its own: text matched here is shown in the user's locale,
 * anything else (an extension provider's, or a line pi reworded) as pi sent it.
 * `{name}` stands for a part pi fills in; it matches any text and is passed to
 * the message under the same name. `lib/oauth-login-text.test.mjs` checks each
 * line is still in pi's source.
 */
export const OAUTH_LOGIN_TEXT: readonly { pi: string; key: MessageKey }[] = [
  // Choices of a sign-in method
  { pi: "Select {provider} login method:", key: "选择 {provider} 的登录方式：" },
  { pi: "Sign in to {provider}:", key: "登录 {provider}：" },
  { pi: "Browser login (default)", key: "浏览器登录（默认）" },
  { pi: "Copy code login (headless)", key: "复制代码登录（无浏览器环境）" },
  { pi: "Device code login (headless)", key: "设备码登录（无浏览器环境）" },
  { pi: "Sign in with browser (recommended)", key: "用浏览器登录（推荐）" },
  { pi: "Sign in with device code (when signing in from another device)", key: "用设备码登录（在另一台设备上登录时）" },
  // What to paste
  { pi: "Complete login in your browser, or paste the authorization code / redirect URL here:", key: "请在浏览器中登录。如果登录后这里没有反应，把授权码或地址栏里的网址复制到下面。" },
  { pi: "Complete sign-in in your browser, or paste the authorization code / redirect URL here:", key: "请在浏览器中登录。如果登录后这里没有反应，把授权码或地址栏里的网址复制到下面。" },
  { pi: "Complete login in your browser, or paste the final redirect URL here:", key: "请在浏览器中登录。如果登录后这里没有反应，把地址栏里的网址复制到下面。" },
  { pi: "Paste the code Anthropic shows after you sign in:", key: "粘贴登录后 Anthropic 显示的代码：" },
  { pi: "Continue with Google in your browser. If the browser is on another machine, paste the final URL from its address bar here:", key: "请在浏览器中登录 Google。如果浏览器在另一台电脑上，登录后把地址栏里的网址复制到下面。" },
  { pi: "Continue in your browser. If the browser is on another machine, paste the final address from its address bar here:", key: "请在浏览器中登录。如果浏览器在另一台电脑上，登录后把地址栏里的网址复制到下面。" },
  { pi: "Paste the authorization code", key: "粘贴授权码" },
  { pi: "GitHub Enterprise URL/domain (blank for github.com)", key: "GitHub Enterprise 地址或域名（github.com 留空）" },
  // Notices
  { pi: "Requests on the Google AI Ultra plan follow Google's Unpaid Services terms: Google may log and review prompts and responses.", key: "注意：使用 Google AI Ultra 时，Google 可能会记录并查看你的对话内容。" },
  { pi: "Unpaid Services terms", key: "查看条款" },
  // Progress
  { pi: "Listening for {provider} OAuth callback on {url}", key: "正在 {url} 等待 OAuth 回调" },
  { pi: "Listening for OAuth callback on {url}", key: "正在 {url} 等待 OAuth 回调" },
  { pi: "Exchanging authorization code for tokens...", key: "正在用授权码换取令牌…" },
  { pi: "Exchanging authorization code for an API key...", key: "正在用授权码换取 API key…" },
  { pi: "Finishing sign-in...", key: "正在完成登录…" },
  { pi: "Enabling models...", key: "正在启用模型…" },
  { pi: "Enabling Meta Model API access...", key: "正在开通 Meta Model API 访问…" },
];

const PARAM = /\{(\w+)\}/g;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** One line of `OAUTH_LOGIN_TEXT` as a whole-text pattern, with the names of its parts in order. */
function linePattern(pi: string): { pattern: RegExp; names: string[] } {
  const names: string[] = [];
  let source = "";
  let last = 0;
  for (const match of pi.matchAll(PARAM)) {
    source += escapeRegExp(pi.slice(last, match.index)) + "(.+?)";
    names.push(match[1]);
    last = match.index + match[0].length;
  }
  source += escapeRegExp(pi.slice(last));
  return { pattern: new RegExp(`^${source}$`, "s"), names };
}

const LINES = OAUTH_LOGIN_TEXT.map((line) => ({ ...line, ...linePattern(line.pi) }));

/** A line pi's sign-in sent, in the user's locale when Pi Web knows it, else as sent. */
export function localizeOAuthText(text: string, t: Translate): string {
  for (const line of LINES) {
    const match = line.pattern.exec(text);
    if (!match) continue;
    const params = Object.fromEntries(line.names.map((name, index) => [name, match[index + 1]]));
    return t(line.key, params);
  }
  return text;
}
