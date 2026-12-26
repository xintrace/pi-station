// Host link：piweb 作为 server 主动连到 Radius relay 的一条出站 WebSocket（pi-server.host.v6），
// 承载心跳重连、channel 多路复用（HTTP 走数据帧复用，WebSocket 走独立子 socket）和 principal 过滤。
// 改编自 earendil-works/pi 的 remote-link.ts（MIT License, Copyright (c) 2026 Earendil Inc.）。

import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import {
  controlText,
  decodeFrame,
  encodeFrame,
  HEADERS_MAX,
  HOST_SUBPROTOCOL,
  isUuid,
  MESSAGE_MAX_BYTES,
  parseRelayMessage,
} from "./protocol.mjs";
import { connectTo, RelayDial } from "./relay-dial.mjs";
import { httpChannel } from "./http-channel.mjs";
import { socketChannel } from "./socket-channel.mjs";
import { buildLoopbackHeaders } from "./headers.mjs";

const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const HANDSHAKE_MS = 30_000;
const BEAT_MS = 5_000;
const IDLE_MS = 20_000;
const LOST_MS = 60_000;
const REPLACED = { code: 1012, reason: "Server host replaced" };
const DEFAULT_WINDOW_BYTES = 256 * 1024;

/** 与官方一致的墙钟心跳：20s 静默发 ping，60s 无消息视为断开。 */
export function heartbeat(now, heard, pinged) {
  if (now - heard >= LOST_MS) return "lost";
  if (now - Math.max(heard, pinged) >= IDLE_MS) return "ping";
  return "wait";
}

export function isOrigin(value) {
  if (typeof value !== "string") return false;
  try {
    const u = new URL(value);
    return (u.protocol === "https:" || u.protocol === "http:") && u.origin === value;
  } catch {
    return false;
  }
}

/** 从握手 upgrade 响应头里读取 relay 分配的公网地址（origin 与邀请链接前缀），Pi 自己不拼域名。 */
export function addressesOf(headers) {
  const origin = headers["x-radius-origin"];
  const join = headers["x-radius-join-url"];
  if (!isOrigin(origin)) return null;
  if (typeof join !== "string") return null;
  let joinUrl;
  try {
    joinUrl = new URL(join);
  } catch {
    return null;
  }
  if ((joinUrl.protocol !== "https:" && joinUrl.protocol !== "http:") || joinUrl.search || joinUrl.hash) return null;
  return { origin, joinUrl: joinUrl.href.replace(/\/+$/, "") };
}

function relayWsUrl(gateway, path) {
  const url = new URL(path, gateway);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url;
}

/**
 * opts:
 * - gateway, serverId, name(), getBearer(), getPort(), secret
 * - owner: { principal, organization }
 * - isUserAllowed(uid) -> boolean
 * - bridge: string | undefined（undefined 时不传 bridge 参数）
 * - onStatus(status, problemMessage?), onOrigin(origin), onConnected(), logger
 */
export class HostLink {
  constructor(opts) {
    this.opts = opts;
    this.controller = new AbortController();
    this.running = null;
    this.currentLink = null;
  }

  start() {
    if (!this.running) {
      this.running = this.loop(this.controller.signal).finally(() => {
        this.running = null;
      });
    }
  }

  async stop() {
    this.controller.abort();
    if (this.running) await this.running.catch(() => {});
  }

  onSocketOpen() {
    this.opts.onStatus("online", null);
    this.opts.onConnected?.();
  }

  closeUserChannels(keepUserId) {
    const link = this.currentLink;
    if (!link) return;
    for (const [id, entry] of [...link.channels.entries()]) {
      if (entry.userId === null) continue; // owner 渠道不受影响
      if (keepUserId(entry.userId)) continue;
      link.closeEntry(id, 1008);
    }
  }

  async loop(signal) {
    let backoff = RETRY_MIN_MS;
    let claim = "replace";
    while (!signal.aborted) {
      this.opts.onStatus("connecting", null);
      const ended = await this.connectOnce(claim, signal).catch((err) => ({
        kind: "failed",
        problem: err?.message || "连接 Radius 失败",
        waitMs: 0,
      }));
      if (signal.aborted) return;
      if (ended.kind !== "failed") {
        backoff = RETRY_MIN_MS;
        claim = ended.kind === "replaced" ? "wait" : "replace";
      }
      this.opts.onStatus("offline", ended.problem);
      this.opts.onDiag?.("link-offline", { kind: ended.kind, problem: String(ended.problem).slice(0, 160), waitMs: ended.waitMs || 0 });
      const waitMs = ended.kind === "failed" ? Math.max(backoff, ended.waitMs) : backoff;
      await sleep(waitMs, undefined, { signal }).catch(() => {});
      if (signal.aborted) return;
      backoff = Math.min(backoff * 2, RETRY_MAX_MS);
    }
  }

  async connectOnce(claim, signal) {
    const { gateway, serverId } = this.opts;
    const bearer = await this.opts.getBearer(signal);
    signal.throwIfAborted();
    const url = relayWsUrl(gateway, `/v1/servers/${encodeURIComponent(serverId)}/connect`);
    const name = String(this.opts.name() || "").trim();
    if (name) url.searchParams.set("name", name.slice(0, 63));
    if (this.opts.bridge !== undefined) url.searchParams.set("bridge", this.opts.bridge);
    url.searchParams.set("channel_tickets", "1");
    url.searchParams.set("join_prefix", "/_piweb/invite/");
    if (claim === "replace") url.searchParams.set("replace", "1");

    const socket = new WebSocket(url, HOST_SUBPROTOCOL, {
      headers: { authorization: `Bearer ${bearer}` },
      handshakeTimeout: HANDSHAKE_MS,
      maxPayload: MESSAGE_MAX_BYTES + 18,
      perMessageDeflate: false,
      followRedirects: false,
    });
    const link = new ActiveSocket(socket, { url }).bind(this, this.opts.owner);
    signal.addEventListener("abort", () => {
      link.closeAllChannels();
      if (socket.readyState === WebSocket.OPEN) socket.close(1000);
      else socket.terminate();
    }, { once: true });
    this.currentLink = link;
    try {
      return await link.closed;
    } finally {
      if (this.currentLink === link) this.currentLink = null;
    }
  }
}

class ActiveSocket {
  constructor(socket, meta) {
    this.socket = socket;
    this.meta = meta;
    this.owner = null;
    this.channels = new Map();
    this.dial = null;
    this.opened = false;
    this.heard = Date.now();
    this.pinged = 0;
    this.why = null;
    this.waitMs = 0;
    this.beat = null;
    let settle;
    this.closed = new Promise((resolve) => { settle = resolve; });
    this.settle = settle;
    this.hostRef = null;

    socket.on("upgrade", (response) => {
      const host = this.host();
      if (host) {
        const addresses = addressesOf(response.headers);
        if (addresses) host.opts.onOrigin(addresses.origin);
      }
    });
      socket.on("open", () => {
        this.hostRef?.opts.onDiag?.("link-open", {});
      this.opened = true;
      this.dial = new RelayDial(new URL("/", meta.url));
      this.heard = Date.now();
      this.beat = setInterval(() => this.checkBeat(), BEAT_MS);
      this.beat.unref?.();
      this.host()?.onSocketOpen();
    });
    socket.on("unexpected-response", (_req, response) => {
      const status = response.statusCode ?? 0;
      const retryAfter = Number(response.headers["retry-after"]);
      response.resume();
      if (status === 429 && Number.isFinite(retryAfter)) {
        this.waitMs = Math.min(Math.max(retryAfter, 0), 3600) * 1000;
      }
      this.why = this.refusalMessage(status);
      socket.terminate();
    });
    socket.on("error", (err) => {
      this.why ??= err?.code || err?.message || "WebSocket 错误";
    });
    socket.on("message", (data, isBinary) => {
      this.heard = Date.now();
      if (isBinary) this.onFrame(Buffer.from(data));
      else this.onText(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
    });
    socket.on("close", (code, reason) => {
      clearInterval(this.beat);
      this.dial?.close();
      this.closeAllChannels();
      const said = reason.toString("utf8");
      this.hostRef?.opts.onDiag?.("link-close", { code, reason: said.slice(0, 120), opened: this.opened });
      if (!this.opened) {
        const details = this.why || `握手未完成即关闭 (${code})`;
        this.settle({ kind: "failed", problem: details, waitMs: this.waitMs });
      } else if (code === REPLACED.code && said === REPLACED.reason) {
        this.settle({ kind: "replaced", problem: "已被同 ID 的另一条连接顶替" });
      } else {
        this.settle({ kind: "closed", problem: this.why || `连接断开 (${code})` });
      }
    });
  }

  host() {
    return this.hostRef;
  }

  refusalMessage(status) {
    if (status === 401) return "Radius 登录已失效 (401)，请重新登录";
    if (status === 403) return "Radius 拒绝了远程连接 (403)，请检查账号权限";
    if (status === 409) return "已有另一连接占用 (409)，等待重试";
    if (status === 429) return "Radius 连接频率受限 (429)，稍后重试";
    return `Radius 握手失败 (${status})`;
  }

  checkBeat() {
    const now = Date.now();
    if (now < this.heard) this.heard = now;
    if (now < this.pinged) this.pinged = now;
    switch (heartbeat(now, this.heard, this.pinged)) {
      case "lost":
        this.why = "超过 60 秒未收到 Radius 消息";
        this.socket.terminate();
        return;
      case "ping":
        this.pinged = now;
        this.control({ version: 2, type: "ping" });
        return;
      default:
        return;
    }
  }

  // 以下由 ActiveSocket 绑定 HostLink 实例后调用
  bind(hostLink, owner) {
    this.hostRef = hostLink;
    this.owner = owner;
    return this;
  }

  data(id, type, payload) {
    if (this.socket.readyState === WebSocket.OPEN) {
      try { this.socket.send(encodeFrame(id, type, payload)); } catch {}
    }
  }

  control(message) {
    const text = controlText(message);
    if (text === undefined || this.socket.readyState !== WebSocket.OPEN) return false;
    try {
      this.socket.send(text);
      return true;
    } catch {
      return false;
    }
  }

  ended(id) {
    const entry = this.channels.get(id);
    this.channels.delete(id);
    if (entry && entry.kind === "ws") this.hostRef?.opts.onDiag?.("ws-end", { id: id.slice(0, 8), path: entry.path, ageMs: Date.now() - entry.at });
  }

  closeEntry(id, code) {
    const entry = this.channels.get(id);
    if (!entry) return;
    this.channels.delete(id);
    this.control({ version: 2, type: "connection_close", connection_id: id, code });
    entry.channel.close();
  }

  closeAllChannels() {
    for (const entry of this.channels.values()) entry.channel.close();
    this.channels.clear();
  }

  onFrame(buf) {
    const frame = decodeFrame(buf);
    if (frame) this.channels.get(frame.channel)?.channel.data(frame.type, frame.payload);
  }

  onText(text) {
    const parsed = parseRelayMessage(text);
    if (parsed.kind === "invalid") {
      this.hostRef?.opts.logger?.warn?.(`[piweb remote] 忽略非法 relay 消息: ${parsed.reason}`);
      return;
    }
    const msg = parsed.message;
    switch (msg.type) {
      case "ping":
        this.control({ version: 2, type: "pong" });
        return;
      case "pong":
        return;
      case "credit":
        this.channels.get(msg.connection_id)?.channel.credit(msg.bytes);
        return;
      case "connection_close":
        this.channels.get(msg.connection_id)?.channel.close();
        return;
      case "connection_open":
        this.openChannel(msg);
        return;
      default:
        return;
    }
  }

  principalInfo(principal) {
    if (!principal) return undefined;
    const isOwnerPrincipal =
      (principal.kind === "user" || principal.kind === "service_account") &&
      !(principal.kind === "user" && principal.joining === true) &&
      this.owner &&
      principal.id === this.owner.principal &&
      principal.organization_id === this.owner.organization;
    if (isOwnerPrincipal) return { kind: "owner", subject: null, userId: null };
    if (principal.kind === "user" && principal.joining !== true) {
      const allowed = this.hostRef?.opts.isUserAllowed(principal.id);
      if (allowed) return { kind: "user", subject: principal.id, userId: principal.id };
    }
    return undefined;
  }

  openChannel(msg) {
    const id = msg.connection_id;
    const { request: head, public_origin: publicOrigin, kind, channel_ticket: ticket } = msg;
    if (this.channels.has(id) || kind === "stream" || !head || !isOrigin(publicOrigin)) {
      this.hostRef?.opts.onDiag?.("refuse", { id: id.slice(0, 8), kind, why: "bad-head-or-kind-or-origin", hasHead: Boolean(head), publicOrigin });
      this.refuse(id, 1008);
      return;
    }
    const info = this.principalInfo(msg.principal);
    if (!info) {
      this.hostRef?.opts.onDiag?.("refuse", {
        id: id.slice(0, 8), kind, path: head.path.slice(0, 120), why: "principal-not-allowed",
        principalKind: msg.principal?.kind ?? null, principalId: msg.principal?.id ?? null,
      });
      this.refuse(id, 1008);
      return;
    }
    const port = this.hostRef.opts.getPort();
    if (!port || head.headers.length > HEADERS_MAX) {
      this.hostRef?.opts.onDiag?.("refuse", { id: id.slice(0, 8), kind, path: head.path.slice(0, 120), why: "no-port-or-headers" });
      this.refuse(id, 1011);
      return;
    }
    if (kind === "http") this.dial?.warm();
    const headers = buildLoopbackHeaders(head.headers, {
      port,
      publicOrigin,
      secret: this.hostRef.opts.secret,
      principalKind: info.kind,
      subject: info.subject,
      websocket: kind === "ws",
    });
    const target = { host: "127.0.0.1", port };
    const signal = this.hostRef.controller.signal;
    try {
      let channel;
      if (kind === "http") {
        channel = httpChannel({ id, head, headers, target, window: msg.window || DEFAULT_WINDOW_BYTES }, this);
      } else {
        const url = relayWsUrl(this.hostRef.opts.gateway, `/v1/servers/${encodeURIComponent(this.hostRef.opts.serverId)}/channels/${id}`);
        const dial = this.dial;
        channel = socketChannel(
          {
            id,
            head,
            headers,
            target,
            url,
            ticket,
            bearer: (ctxSignal) => this.hostRef.opts.getBearer(ctxSignal || signal),
            connection: () => dial?.take() ?? connectTo(url),
            onEvent: (event, detail) => this.hostRef?.opts.onDiag?.("ws-" + event, { id: id.slice(0, 8), ...detail }),
          },
          this,
          signal,
        );
      }
      this.channels.set(id, { channel, userId: info.userId, kind, path: head.path.slice(0, 120), at: Date.now() });
      const cleanPath = head.path.split("?")[0].slice(0, 100);
      if (kind === "ws" || cleanPath.startsWith("/api/")) {
        this.hostRef?.opts.onDiag?.(kind === "ws" ? "ws-open" : "http-api", { id: id.slice(0, 8), path: cleanPath, method: head.method, principalKind: info.kind });
      }
    } catch (err) {
      this.hostRef?.opts.onDiag?.("refuse", { id: id.slice(0, 8), kind, path: head.path.slice(0, 120), why: "channel-throw:" + String(err?.message || err) });
      this.refuse(id, 1011);
    }
  }

  refuse(id, code) {
    if (isUuid(id)) this.control({ version: 2, type: "connection_close", connection_id: id, code });
  }
}
