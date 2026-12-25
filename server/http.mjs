import { createHash } from "node:crypto";
import { basename } from "node:path";
import { gzip as gzipCallback } from "node:zlib";
import { promisify } from "node:util";

const gzipAsync = promisify(gzipCallback);

// 对 JSON 响应启用 gzip（≥1KB 且客户端支持时），并支持追加响应头与原始文本复用
async function json(res, code, body, opts = {}) {
  if (res.headersSent || res.writableEnded) return;
  const text = opts.rawText ?? JSON.stringify(body);
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...(opts.headers ?? {}),
  };
  const accept = String(res.req?.headers["accept-encoding"] ?? "");
  if (text.length >= 1024 && /\bgzip\b/.test(accept)) {
    const buf = await gzipAsync(Buffer.from(text));
    headers["content-encoding"] = "gzip";
    headers["content-length"] = String(buf.length);
    headers.vary = "Accept-Encoding";
    res.writeHead(code, headers);
    res.end(buf);
    return;
  }
  headers["content-length"] = String(Buffer.byteLength(text));
  res.writeHead(code, headers);
  res.end(text);
}

function computeEtag(text) {
  return `W/"${createHash("sha1").update(text).digest("base64url").slice(0, 16)}"`;
}

// 带 ETag/304 协商的 JSON 响应（用于内容可能较大的会话详情）
async function jsonWithEtag(res, code, body) {
  if (res.headersSent || res.writableEnded) return;
  const text = JSON.stringify(body);
  const etag = computeEtag(text);
  const headers = { etag, "cache-control": "no-cache" };
  if (res.req?.headers["if-none-match"] === etag) {
    res.writeHead(304, { etag, "cache-control": "no-cache" });
    res.end();
    return;
  }
  await json(res, code, body, { headers, rawText: text });
}

function readBufferBody(req, limit) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        req.resume();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) resolvePromise(Buffer.concat(chunks));
    });
    req.on("error", (e) => {
      if (!settled) reject(e);
    });
  });
}

function sanitizeUploadName(raw) {
  const base = basename(String(raw ?? "").replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  const cleaned = base.replace(/[\\/:*?"<>|]/g, "_") || "file";
  return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned;
}

function looksBinaryBuffer(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  if (sample.includes(0)) return true;
  let suspicious = 0;
  for (const b of sample) {
    if (b < 7 || (b > 14 && b < 32)) suspicious += 1;
  }
  return sample.length > 0 && suspicious / sample.length > 0.05;
}

function readJsonBody(req, limit = 512 * 1024) {
  // 只接受 application/json，迫使浏览器跨站请求走 preflight（同时挡住 text/plain 简单请求）
  const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    req.resume();
    const err = new Error("content-type 必须为 application/json");
    err.statusCode = 415;
    return Promise.reject(err);
  }
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        // 不销毁连接：排空剩余请求体后由路由返回 413，避免浏览器 fetch 报 "Failed to fetch"
        req.resume();
        const err = new Error("body too large");
        err.statusCode = 413;
        fail(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", fail);
  });
}


function isLoopbackHostname(hostname) {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

function hostHeaderAllowed(hostHeader, allowedHost) {
  if (!hostHeader) return false;
  let hostname;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname;
  } catch {
    return false;
  }
  if (isLoopbackHostname(hostname)) return true;
  // 监听 0.0.0.0 / :: 时允许通过任意主机名访问（由使用者自行控制网络暴露）
  if (!allowedHost || allowedHost === "0.0.0.0" || allowedHost === "::") return true;
  return hostname === allowedHost || hostname === `[${allowedHost}]`;
}

// 只放行同源 / 本机 loopback 来源，阻止恶意网页借浏览器跨站调用本机 API 或终端
function requestOriginAllowed(req, allowedHost) {
  if (!hostHeaderAllowed(req.headers.host, allowedHost)) return false;
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return isLoopbackHostname(parsed.hostname) || parsed.host === req.headers.host;
  }
  return req.headers["sec-fetch-site"] !== "cross-site";
}

// 解析请求 URL 与路径；畸形百分号编码不应打崩进程
function parseRequestUrl(req) {
  let url;
  try {
    url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  } catch {
    return null;
  }
  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  return { url, path };
}

export {
  gzipAsync,
  json,
  jsonWithEtag,
  looksBinaryBuffer,
  parseRequestUrl,
  readBufferBody,
  readJsonBody,
  requestOriginAllowed,
  sanitizeUploadName,
};
