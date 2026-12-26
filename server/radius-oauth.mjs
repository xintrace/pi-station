// Radius 网关 OAuth（client_id: pi-gateway, scope: "gateway offline_access"）。
// 参数与流程对齐 @earendil-works/pi-ai 的 dist/auth/oauth/radius.js（MIT License, Copyright (c) 2026 Earendil Inc.），
// 用原生 fetch + node:http 实现，避免给 piweb 引入整个 pi-ai 依赖。

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";

export const DEFAULT_RADIUS_GATEWAY = "https://radius.pi.dev";
export const OAUTH_CLIENT_ID = "pi-gateway";
export const OAUTH_SCOPE = "gateway offline_access";
export const CALLBACK_HOST = "127.0.0.1";
export const CALLBACK_PORT = 1456;
export const CALLBACK_PATH = "/oauth/callback";

const TOKEN_EXPIRY_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const BROWSER_FLOW_TIMEOUT_MS = 5 * 60_000;
const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

export function normalizeGateway(raw) {
  const u = new URL(String(raw || DEFAULT_RADIUS_GATEWAY));
  if (u.protocol !== "https:" && !(u.protocol === "http:" && u.hostname === "127.0.0.1")) {
    throw new Error("Radius gateway 必须是 https 地址");
  }
  return u.origin;
}

export function trustedHttpUrl(value) {
  if (typeof value !== "string" || !value) return undefined;
  try {
    const u = new URL(value);
    if (u.protocol === "https:") return u.href;
    if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) return u.href;
  } catch {}
  return undefined;
}

export function generatePKCE() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function withTimeout(signal, ms) {
  if (signal) return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  return AbortSignal.timeout(ms);
}

async function oauthError(response, fetchPrefix) {
  let body = {};
  try { body = await response.json(); } catch {}
  const err = new Error(
    body.error_description
      ? `${fetchPrefix}：${body.error_description}`
      : body.error
        ? `${fetchPrefix}：${body.error}`
        : `${fetchPrefix}（HTTP ${response.status}）`,
  );
  err.code = typeof body.error === "string" ? body.error : undefined;
  err.status = response.status;
  return err;
}

async function requestToken(gateway, params, signal, fetchImpl) {
  const combined = await withTimeout(signal, REQUEST_TIMEOUT_MS);
  const response = await fetchImpl(new URL("/v1/oauth/token", gateway), {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: params instanceof URLSearchParams ? params : new URLSearchParams(params),
    signal: combined,
  });
  if (!response.ok) throw await oauthError(response, "Radius 令牌请求失败");
  const data = await response.json();
  if (!data.access_token || typeof data.access_token !== "string") {
    throw new Error("Radius 令牌响应缺少 access_token");
  }
  const expiresIn = Number(data.expires_in);
  return {
    type: "oauth",
    access: data.access_token,
    refresh: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
    expires: Date.now() + (Number.isFinite(expiresIn) ? expiresIn : 3600) * 1000 - TOKEN_EXPIRY_SKEW_MS,
    scope: typeof data.scope === "string" ? data.scope : OAUTH_SCOPE,
    gateway,
  };
}

export async function loadOAuthDiscovery(gateway, signal, fetchImpl = fetch) {
  const response = await fetchImpl(new URL("/v1/oauth", gateway), {
    headers: { accept: "application/json" },
    signal: await withTimeout(signal, REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`读取 Radius OAuth 配置失败（HTTP ${response.status}）`);
  const data = await response.json();
  const authorizationEndpoint = trustedHttpUrl(data.authorizationEndpoint);
  if (!authorizationEndpoint) throw new Error("Radius OAuth discovery 缺少有效的 authorizationEndpoint");
  return { authorizationEndpoint };
}

export async function refreshCredential(gateway, credential, signal, fetchImpl = fetch) {
  const next = await requestToken(
    gateway,
    { grant_type: "refresh_token", client_id: OAUTH_CLIENT_ID, refresh_token: credential.refresh },
    signal,
    fetchImpl,
  );
  return { ...next, refresh: next.refresh || credential.refresh, gateway: credential.gateway || gateway };
}

function htmlResponse(res, status, title, text) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title></head>` +
      `<body style="font:14px/1.6 system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:80vh;margin:0;background:#fafafa;color:#1f2328">` +
      `<div style="text-align:center;padding:32px;background:#fff;border:1px solid #e8e8ea;border-radius:12px"><h3 style="margin:0 0 8px">${title}</h3><p style="margin:0;color:#545a64">${text}</p></div></body></html>`,
  );
}

function listenOn(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve(server.address().port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, CALLBACK_HOST);
  });
}

/** 浏览器 OAuth（PKCE S256 + 本机回环回调）；onAuthUrl 回调拿到授权地址（用于自动拉起浏览器或展示复制链接）。 */
export async function loginWithBrowser({ gateway, product, signal, fetchImpl = fetch, onAuthUrl, timeoutMs = BROWSER_FLOW_TIMEOUT_MS }) {
  const { authorizationEndpoint } = await loadOAuthDiscovery(gateway, signal, fetchImpl);
  const { verifier, challenge } = generatePKCE();
  const state = randomUUID();

  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let redirectUri = "";
    const inner = new AbortController();
    const onOuterAbort = () => inner.abort();
    signal?.addEventListener("abort", onOuterAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      inner.abort();
    }, timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onOuterAbort);
      server.closeAllConnections?.();
      server.close();
    };
    const succeed = (cred) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(cred);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const server = createServer((req, res) => {
      let url;
      try { url = new URL(req.url || "/", `http://${CALLBACK_HOST}`); } catch {
        res.writeHead(400).end();
        return;
      }
      if (url.pathname !== CALLBACK_PATH) {
        res.writeHead(204).end();
        return;
      }
      if (url.searchParams.get("state") !== state) {
        htmlResponse(res, 400, "state 校验失败", "请回到 Pi Web 重新发起登录。");
        return;
      }
      const errParam = url.searchParams.get("error");
      if (errParam) {
        htmlResponse(res, 400, "授权被拒绝", errParam);
        fail(new Error(`Radius 授权被拒绝：${url.searchParams.get("error_description") || errParam}`));
        return;
      }
      const code = url.searchParams.get("code");
      if (!code) {
        htmlResponse(res, 400, "缺少授权码", "请回到 Pi Web 重新发起登录。");
        return;
      }
      void (async () => {
        try {
          const cred = await requestToken(
            gateway,
            {
              grant_type: "authorization_code",
              client_id: OAUTH_CLIENT_ID,
              redirect_uri: redirectUri,
              code,
              code_verifier: verifier,
            },
            inner.signal,
            fetchImpl,
          );
          htmlResponse(res, 200, "Pi Web 登录成功", "可以关闭此窗口，回到 Pi Web 继续操作。");
          succeed(cred);
        } catch (err) {
          htmlResponse(res, 502, "登录失败", "换取令牌失败，请回到 Pi Web 重试。");
          fail(err);
        }
      })();
    });

    inner.signal.addEventListener("abort", () => {
      fail(new Error(timedOut ? "浏览器登录超时（5 分钟未完成），请重试" : "登录已取消"));
    }, { once: true });

    void (async () => {
      try {
        try {
          await listenOn(server, CALLBACK_PORT);
        } catch {
          await listenOn(server, 0);
        }
        if (inner.signal.aborted) return;
        redirectUri = `http://${CALLBACK_HOST}:${server.address().port}${CALLBACK_PATH}`;
        const authorizeUrl = new URL(authorizationEndpoint);
        authorizeUrl.search = new URLSearchParams({
          response_type: "code",
          client_id: OAUTH_CLIENT_ID,
          redirect_uri: redirectUri,
          scope: OAUTH_SCOPE,
          code_challenge: challenge,
          code_challenge_method: "S256",
          handoff: "url",
          state,
          ...(product ? { product } : {}),
        }).toString();
        onAuthUrl?.(authorizeUrl.href);
      } catch (err) {
        fail(err);
      }
    })();
  });
}

/** 设备码 OAuth：onDeviceCode 拿到 user_code / verification_uri 后由调用方展示或拉起浏览器。 */
export async function loginWithDeviceCode({ gateway, product, signal, fetchImpl = fetch, onDeviceCode, sleepFn }) {
  const combined = await withTimeout(signal, REQUEST_TIMEOUT_MS);
  const response = await fetchImpl(new URL("/v1/oauth/device", gateway), {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: OAUTH_CLIENT_ID,
      scope: OAUTH_SCOPE,
      ...(product ? { product } : {}),
    }),
    signal: combined,
  });
  if (!response.ok) throw await oauthError(response, "Radius 设备授权请求失败");
  const data = await response.json();
  if (!data.device_code || !data.user_code || !data.verification_uri || !data.expires_in) {
    throw new Error("Radius 设备授权响应缺少必要字段");
  }
  const verificationUri = trustedHttpUrl(data.verification_uri);
  const verificationUriComplete = trustedHttpUrl(data.verification_uri_complete);
  if (!verificationUri) throw new Error("Radius 返回的 verification_uri 不合法");

  onDeviceCode?.({
    userCode: String(data.user_code),
    verificationUri,
    verificationUriComplete,
    expiresIn: Number(data.expires_in),
  });

  let intervalSec = Math.max(2, Number(data.interval) || 5);
  const deadline = Date.now() + Number(data.expires_in) * 1000;
  for (;;) {
    if (signal?.aborted) throw new Error("登录已取消");
    if (Date.now() >= deadline) throw new Error("设备码已过期，请重新发起登录");
    if (sleepFn) await sleepFn(intervalSec * 1000, signal);
    else await sleepAbortable(intervalSec * 1000, signal);
    try {
      const cred = await requestToken(
        gateway,
        {
          grant_type: DEVICE_GRANT_TYPE,
          client_id: OAUTH_CLIENT_ID,
          device_code: String(data.device_code),
        },
        signal,
        fetchImpl,
      );
      return { ...cred, refresh: cred.refresh || undefined };
    } catch (err) {
      if (signal?.aborted) throw new Error("登录已取消");
      if (err.code === "authorization_pending") continue;
      if (err.code === "slow_down") {
        intervalSec += 5;
        continue;
      }
      throw err;
    }
  }
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("登录已取消"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("登录已取消"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
