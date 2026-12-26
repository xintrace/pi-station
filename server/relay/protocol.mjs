// Radius relay 协议 v6（pi-server.host.v6）的帧与控制消息编解码。
// 改编自 earendil-works/pi 的 apps/roam/plugins/radius/remote-protocol.ts（MIT License, Copyright (c) 2026 Earendil Inc.）。
// 仅保留 piweb 用到的部分，并用零依赖的手写校验替代 Pi Roam schema 库。

export const HOST_SUBPROTOCOL = "pi-server.host.v6";
export const CHANNEL_SUBPROTOCOL = "pi-server.channel.v1";
export const HEADERS_MAX = 256;
export const MESSAGE_MAX_BYTES = 32 * 1024 * 1024;

const CONTROL_MAX_BYTES = 16 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const VERSION = 2;
const HEADER_BYTES = 18; // version(1) + type(1) + channel uuid hex(16)
const TYPE_CODES = { binary: 1, text: 2, end: 3 };
const CODE_TYPES = { 1: "binary", 2: "text", 3: "end" };

export function isUuid(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

function isObj(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function isStr(v, min = 0, max = Infinity) {
  return typeof v === "string" && v.length >= min && v.length <= max;
}

/** 将 payload 编码为通道数据帧（二进制）。type: "binary" | "text" | "end" */
export function encodeFrame(channel, type, payload) {
  const code = TYPE_CODES[type];
  if (!code || !isUuid(channel)) throw new Error("invalid frame channel or type");
  const bytes = payload instanceof Uint8Array ? payload : Buffer.from(payload);
  const frame = Buffer.allocUnsafe(HEADER_BYTES + bytes.byteLength);
  frame[0] = VERSION;
  frame[1] = code;
  frame.write(channel.replaceAll("-", ""), 2, "hex");
  frame.set(bytes, HEADER_BYTES);
  return frame;
}

/** 解析 relay 发来的二进制帧，非法帧返回 undefined。 */
export function decodeFrame(frame) {
  if (!Buffer.isBuffer(frame) || frame.byteLength < HEADER_BYTES) return undefined;
  if (frame[0] !== VERSION) return undefined;
  const type = CODE_TYPES[frame[1]];
  if (!type) return undefined;
  const hex = frame.toString("hex", 2, HEADER_BYTES);
  const channel = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  if (!isUuid(channel)) return undefined;
  return { channel, type, payload: frame.subarray(HEADER_BYTES) };
}

/** 序列化 host 发出的控制消息；超过 relay 16KiB 上限时返回 undefined（不能发，否则会断开整条 host socket）。 */
export function controlText(message) {
  const text = JSON.stringify(message);
  return Buffer.byteLength(text, "utf8") < CONTROL_MAX_BYTES ? text : undefined;
}

function parsePrincipal(value) {
  if (value === undefined) return { ok: true, value: undefined };
  if (!isObj(value)) return { ok: false, reason: "invalid principal" };
  if (!["user", "service_account", "guest", "joining"].includes(value.kind)) {
    return { ok: false, reason: "unknown principal kind" };
  }
  if (!isStr(value.id, 1, 128)) return { ok: false, reason: "invalid principal id" };
  if (value.kind === "user" || value.kind === "service_account") {
    if (!isStr(value.organization_id, 1, 128)) {
      return { ok: false, reason: "principal missing organization" };
    }
  } else if (value.organization_id !== undefined && !isStr(value.organization_id, 1, 128)) {
    return { ok: false, reason: "invalid principal organization" };
  }
  return { ok: true, value };
}

function parseRequestHead(value) {
  if (!isObj(value)) return false;
  if (!isStr(value.method) || !/^[A-Z]{1,16}$/.test(value.method)) return false;
  if (!isStr(value.path, 1, 8192) || !value.path.startsWith("/")) return false;
  if (!Array.isArray(value.headers) || value.headers.length > HEADERS_MAX) return false;
  for (const pair of value.headers) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") return false;
  }
  return true;
}

/** 校验 relay 的 JSON 控制消息；合法返回 { kind: "message", message }，否则 { kind: "invalid", reason }。 */
export function parseRelayMessage(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "invalid", reason: "invalid relay JSON" };
  }
  if (!isObj(value) || value.version !== VERSION || typeof value.type !== "string") {
    return { kind: "invalid", reason: "invalid control envelope" };
  }
  switch (value.type) {
    case "ping":
    case "pong":
      return { kind: "message", message: value };
    case "connection_close":
      if (!isUuid(value.connection_id)) return { kind: "invalid", reason: "invalid close connection_id" };
      return { kind: "message", message: value };
    case "credit":
      if (!isUuid(value.connection_id) || !Number.isInteger(value.bytes) || value.bytes < 1) {
        return { kind: "invalid", reason: "invalid credit message" };
      }
      return { kind: "message", message: value };
    case "connection_open": {
      if (!isUuid(value.connection_id)) return { kind: "invalid", reason: "invalid open connection_id" };
      if (!["http", "ws", "stream"].includes(value.kind)) return { kind: "invalid", reason: "invalid open kind" };
      if (value.channel_ticket !== undefined && !isStr(value.channel_ticket, 0, 256)) {
        return { kind: "invalid", reason: "invalid channel_ticket" };
      }
      if (value.public_origin !== undefined && !isStr(value.public_origin, 0, 2048)) {
        return { kind: "invalid", reason: "invalid public_origin" };
      }
      if (value.window !== undefined && (!Number.isInteger(value.window) || value.window < 1)) {
        return { kind: "invalid", reason: "invalid window" };
      }
      if (value.request !== undefined && !parseRequestHead(value.request)) {
        return { kind: "invalid", reason: "invalid request head" };
      }
      const p = parsePrincipal(value.principal);
      if (!p.ok) return { kind: "invalid", reason: p.reason };
      return { kind: "message", message: value };
    }
    default:
      return { kind: "invalid", reason: "unknown control message type" };
  }
}
