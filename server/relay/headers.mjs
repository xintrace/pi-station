// 构造转发到 piweb 本机 loopback 的请求头。
// 参考 earendil-works/pi 的 remote-mark.ts 与 remote-forward.ts（MIT License, Copyright (c) 2026 Earendil Inc.）。

const DROPPED = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "expect",
  "host",
  "cookie",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "x-radius-shell-origin",
]);

export const RELAY_SECRET_HEADER = "x-piweb-relay-secret";
export const RELAY_PRINCIPAL_HEADER = "x-piweb-relay-principal";
export const RELAY_SUBJECT_HEADER = "x-piweb-relay-subject";

const RELAY_HEADER_PREFIX = "x-piweb-relay-";

/** 隧道到本机只放行我们自己的 piweb_watch 围观会话 cookie（严格格式校验），Radius 网关 cookie 等一律丢弃。 */
function extractAllowedCookie(cookieHeader) {
  if (!cookieHeader) return null;
  for (const part of String(cookieHeader).split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() !== "piweb_watch") continue;
    const val = part.slice(eq + 1).trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(val)) return `piweb_watch=${val}`;
  }
  return null;
}

function isOriginString(value) {
  try {
    const u = new URL(value);
    return (u.protocol === "https:" || u.protocol === "http:") && u.origin === value;
  } catch {
    return false;
  }
}

/**
 * 把 relay 渠道里的原始浏览器 headers 转换为发给 127.0.0.1:port 的请求头。
 * - Host 固定为 loopback；Origin 重写为 loopback origin（使 piweb 现有的 Origin/Host 同源校验自然通过，
 *   同时不会把公网 Origin 直接信任给本机接口）；
 * - 浏览器自带的 cookie / hop-by-hop / 伪造标记头一律剥掉，打上本机随机 secret 标记。
 * 返回键值对数组 [[name, value], ...]（HTTP 传给 node:http 时由调用方 .flat()；WS 传给 ws 的 joined() 直接用键值对）。
 */
export function buildLoopbackHeaders(headHeaders, { port, publicOrigin, secret, principalKind, subject, websocket = false }) {
  const headers = [];
  for (const pair of Array.isArray(headHeaders) ? headHeaders : []) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const raw = String(pair[0] ?? "");
    const value = String(pair[1] ?? "");
    const name = raw.toLowerCase();
    if (name === "host" || name === "origin") continue;
    if (name === "cookie") {
      const allowed = extractAllowedCookie(value);
      if (allowed) headers.push(["cookie", allowed]);
      continue;
    }
    if (DROPPED.has(name) || name.startsWith("x-forwarded-") || name.startsWith(RELAY_HEADER_PREFIX)) continue;
    if (websocket && name.startsWith("sec-websocket-")) continue;
    headers.push([name, value]);
  }
  headers.unshift(["host", `127.0.0.1:${port}`]);
  headers.push(["origin", `http://127.0.0.1:${port}`]);
  headers.push([RELAY_SECRET_HEADER, secret]);
  headers.push([RELAY_PRINCIPAL_HEADER, principalKind]);
  if (subject) headers.push([RELAY_SUBJECT_HEADER, subject]);
  if (isOriginString(publicOrigin)) {
    let parsed = null;
    try { parsed = new URL(publicOrigin); } catch { parsed = null; }
    if (parsed) {
      headers.push(["x-forwarded-host", parsed.host]);
      headers.push(["x-forwarded-proto", parsed.protocol.slice(0, -1)]);
    }
  }
  return headers;
}

/** 判断本机请求是否带有合法的 relay 内部标记，返回标记的身份（非 relay 请求返回 null）。 */
export function relayMarkFromHeaders(reqHeaders, secret) {
  const presented = String(reqHeaders[RELAY_SECRET_HEADER] ?? "");
  if (!presented || presented !== secret) return null;
  const kind = String(reqHeaders[RELAY_PRINCIPAL_HEADER] ?? "");
  const subject = reqHeaders[RELAY_SUBJECT_HEADER] ? String(reqHeaders[RELAY_SUBJECT_HEADER]) : null;
  if (kind === "owner") return { kind: "owner", subject: null };
  if ((kind === "user" || kind === "guest") && subject) return { kind, subject };
  return null;
}
