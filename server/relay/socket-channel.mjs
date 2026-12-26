// 中继 WebSocket channel：每个浏览器 WS 通道对应一条独立的到 relay 的子 socket（pi-server.channel.v1），
// 在 relay 侧与本机 loopback WebSocket 之间双向转发，并做高低水位背压。
// 改编自 earendil-works/pi 的 remote-socket.ts（MIT License, Copyright (c) 2026 Earendil Inc.）。

import { WebSocket } from "ws";
import { CHANNEL_SUBPROTOCOL, MESSAGE_MAX_BYTES } from "./protocol.mjs";
import { connectTo } from "./relay-dial.mjs";

const OPEN_MS = 15_000;
const HIGH_BYTES = 256 * 1024;
const LOW_BYTES = 64 * 1024;

function subprotocols(head) {
  const out = [];
  for (const [name, value] of head.headers ?? []) {
    if (String(name).toLowerCase() !== "sec-websocket-protocol") continue;
    for (const p of String(value).split(",")) if (p.trim()) out.push(p.trim());
  }
  return out;
}

function joined(headers) {
  const obj = {};
  for (const [name, value] of headers) {
    const lower = String(name).toLowerCase();
    if (lower === "host") continue;
    obj[lower] = obj[lower] === undefined ? String(value) : `${obj[lower]}, ${value}`;
  }
  return obj;
}

function sendable(code) {
  if (code === 1005) return 1000;
  const valid = (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1006) || (code >= 3000 && code <= 4999);
  return valid ? code : 1011;
}

function closeWith(socket, code, reason) {
  if (!socket) return;
  if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
  else if (socket.readyState === WebSocket.OPEN) {
    socket.resume();
    socket.close(sendable(code), reason);
  }
}

function pipe(from, to, first) {
  let unsent = 0;
  const send = (data, isBinary) => {
    const bytes = data.byteLength;
    unsent += bytes;
    to.send(data, { binary: isBinary }, () => {
      unsent -= bytes;
      if (from.isPaused && unsent <= LOW_BYTES) from.resume();
    });
    if (!from.isPaused && unsent > HIGH_BYTES) from.pause();
  };
  for (const [data, binary] of first) send(data, binary);
  from.on("message", send);
}

/**
 * open: { id, head, headers, target, url, ticket, bearer(), connection() }
 * signal: 外层 host link 的 AbortSignal（关闭时一并关闭配对 socket）
 */
export function socketChannel(open, sink, signal) {
  const { id } = open;
  const trace = (event, detail = {}) => open.onEvent?.(event, detail);
  trace("loopback-connect");
  // 仅连接本机 127.0.0.1 回环端口：TLS 已在 Radius 网关终结，本机 hop 与 piweb HTTP 监听同为 loopback 明文
  const loopback = new WebSocket(
    `ws://${open.target.host}:${open.target.port}${open.head.path}`, // nosemgrep: javascript.lang.security.detect-insecure-websocket
    subprotocols(open.head),
    {
      headers: joined(open.headers),
      maxPayload: MESSAGE_MAX_BYTES,
      perMessageDeflate: false,
      followRedirects: false,
      handshakeTimeout: OPEN_MS,
    },
  );
  let relay;
  let paired = false;
  let over = false;

  const cleanupSignal = () => signal?.removeEventListener("abort", onAbort);
  const end = (code, reason, refusal) => {
    if (over) return;
    over = true;
    cleanupSignal();
    if (!paired && refusal !== undefined) {
      sink.control({ version: 2, type: "connection_close", connection_id: id, code: refusal });
    }
    closeWith(loopback, code, reason);
    closeWith(relay, code, reason);
    sink.ended(id);
  };
  const onAbort = () => { trace("abort"); end(1001, "host link closed", 1011); };
  signal?.addEventListener("abort", onAbort, { once: true });

  const early = [];
  const hold = (data, isBinary) => early.push([Buffer.from(data), isBinary]);

  loopback.on("unexpected-response", (_req, response) => {
    response.resume();
    const status = response.statusCode ?? 0;
    trace("loopback-reject", { status });
    end(1011, "", status === 401 || status === 403 ? 1008 : 1011);
  });
  loopback.on("error", (err) => { trace("loopback-err", { msg: err?.message }); end(1011, "", 1011); });
  loopback.on("close", (code, reason) => { trace("loopback-close", { code, paired }); end(code, reason, 1011); });

  loopback.on("open", () => {
    trace("loopback-open");
    loopback.pause();
    loopback.on("message", hold);
    void pair(open.ticket);
  });

  async function pair(ticket) {
    let channel;
    try {
      const headers =
        ticket === undefined
          ? { authorization: `Bearer ${await open.bearer()}` }
          : { "x-radius-channel-ticket": ticket };
      if (over) return;
      trace("pair-start", { hasTicket: ticket !== undefined, usingCreateConn: Boolean(open.connection) });
      channel = new WebSocket(open.url, CHANNEL_SUBPROTOCOL, {
        headers,
        createConnection: open.connection ?? (() => connectTo(open.url)),
        maxPayload: MESSAGE_MAX_BYTES,
        perMessageDeflate: false,
        followRedirects: false,
        handshakeTimeout: OPEN_MS,
      });
    } catch (err) {
      trace("pair-throw", { msg: err?.message });
      end(1011, "", 1011);
      return;
    }
    relay = channel;
    channel.on("error", (err) => {
      trace("relay-err", { msg: err?.message });
      if (channel === relay) end(1011, "", 1011);
    });
    channel.on("close", (code, reason) => {
      trace("relay-close", { code, reason: reason.toString().slice(0, 60), paired });
      if (channel === relay) end(code, reason, 1011);
    });
    channel.once("unexpected-response", (_req, response) => {
      response.resume();
      trace("relay-unexpected", { status: response.statusCode, hadTicket: ticket !== undefined, paired, over });
      if (over || paired) return;
      if (ticket === undefined) {
        end(1011, "", 1011);
        return;
      }
      relay = undefined;
      channel.terminate();
      void pair(undefined);
    });
    channel.on("open", () => {
      trace("pair-open");
      paired = true;
      loopback.off("message", hold);
      loopback.resume();
      pipe(loopback, channel, early);
      pipe(channel, loopback, []);
    });
  }

  if (signal?.aborted) end(1001, "aborted", 1011);

  return {
    data: () => {},
    credit: () => {},
    close: () => end(1001, "", undefined),
  };
}
