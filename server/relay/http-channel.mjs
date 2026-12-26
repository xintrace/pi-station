// 通过 host socket 复用的 HTTP channel（支持 SSE 流式响应与 credit 窗口流控）。
// 改编自 earendil-works/pi 的 remote-http.ts（MIT License, Copyright (c) 2026 Earendil Inc.）。

import { request } from "node:http";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "trailer",
  "upgrade",
]);
const PART_BYTES = 256 * 1024;
const EMPTY = new Uint8Array(0);
export const DEFAULT_WINDOW_BYTES = 256 * 1024;

function responseHead(id, response) {
  const status = response.statusCode ?? 0;
  if (status < 200 || status > 599) return undefined;
  const headers = [];
  const raw = response.rawHeaders;
  for (let at = 0; at + 1 < raw.length; at += 2) {
    const lower = raw[at].toLowerCase();
    // Set-Cookie 由本机 piweb 自己下发（用于只读围观会话凭证），不属于 hop-by-hop 头，原样透传
    if (HOP_BY_HOP.has(lower)) continue;
    headers.push([raw[at], raw[at + 1]]);
  }
  if (headers.length > 256) return undefined;
  return { version: 2, type: "response", connection_id: id, status, headers };
}

export function textAnswer(id, status, text, sink) {
  sink.control({ version: 2, type: "response", connection_id: id, status, headers: [["content-type", "text/plain; charset=utf-8"]] });
  sink.data(id, "binary", Buffer.from(text, "utf8"));
  sink.data(id, "end", EMPTY);
}

/**
 * open: { id, head, headers, target: { host, port }, window }
 * sink: { data(id, type, bytes), control(message), ended(id) }
 */
export function httpChannel(open, sink) {
  const { id, head } = open;
  let available = open.window || DEFAULT_WINDOW_BYTES;
  const pending = [];
  let source;
  let ended = false;
  let over = false;

  const end = (code) => {
    if (over) return;
    over = true;
    upstream.destroy();
    if (code !== undefined) sink.control({ version: 2, type: "connection_close", connection_id: id, code });
    sink.ended(id);
  };

  const flush = () => {
    while (pending.length > 0 && available > 0) {
      const chunk = pending[0];
      const part = chunk.subarray(0, Math.min(chunk.byteLength, available, PART_BYTES));
      sink.data(id, "binary", part);
      available -= part.byteLength;
      if (part.byteLength === chunk.byteLength) pending.shift();
      else pending[0] = chunk.subarray(part.byteLength);
    }
    if (pending.length > 0) source?.pause();
    else source?.resume();
    if (ended && pending.length === 0 && !over) {
      sink.data(id, "end", EMPTY);
      over = true;
      sink.ended(id);
    }
  };

  const upstream = request(
    { host: open.target.host, port: open.target.port, method: head.method, path: head.path, headers: open.headers.flat(), setHost: false },
    (response) => {
      if (over) {
        response.resume();
        return;
      }
      source = response;
      const answer = responseHead(id, response);
      if (!answer || !sink.control(answer)) {
        response.resume();
        end(1011);
        return;
      }
      response.on("data", (chunk) => {
        if (over) return;
        pending.push(Buffer.from(chunk));
        flush();
      });
      response.on("end", () => {
        ended = true;
        flush();
      });
      response.on("error", () => end(1011));
      response.on("close", () => {
        if (!ended) end(1011);
      });
    },
  );

  upstream.on("error", () => end(1011));

  return {
    data: (type, payload) => {
      if (over) return;
      if (type === "end") {
        upstream.end();
        return;
      }
      const bytes = payload.byteLength;
      upstream.write(payload, () => {
        if (!over && bytes > 0) sink.control({ version: 2, type: "credit", connection_id: id, bytes });
      });
    },
    credit: (bytes) => {
      if (over) return;
      available += bytes;
      flush();
    },
    close: () => {
      if (over) return;
      over = true;
      upstream.destroy();
      sink.ended(id);
    },
  };
}
