// 预拨一条到 relay 网关的 TCP/TLS 连接，供即将打开的 WebSocket 通道立刻使用，省去 TLS 握手 RTT。
// 改编自 earendil-works/pi 的 relay-dial.ts（MIT License, Copyright (c) 2026 Earendil Inc.）。

import { isIP, connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";

function ignore() {}

export function connectTo(url) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "wss:") return netConnect({ host, port: Number(url.port || 80) });
  const servername = isIP(host) === 0 ? host : "";
  return tlsConnect({ host, port: Number(url.port || 443), servername, ALPNProtocols: ["http/1.1"] });
}

export class RelayDial {
  constructor(url) {
    this.url = url;
    this.spare = undefined;
    this.closed = false;
  }

  warm() {
    if (!this.spare) this.dial();
  }

  take() {
    const spare = this.spare;
    this.spare = undefined;
    this.dial();
    if (spare === undefined) return connectTo(this.url);
    spare.socket.off("end", spare.lost).off("close", spare.lost).off("error", ignore);
    if (spare.socket.destroyed || !spare.socket.readable) {
      spare.socket.destroy();
      return connectTo(this.url);
    }
    return spare.socket.ref();
  }

  close() {
    this.closed = true;
    this.spare?.socket.destroy();
    this.spare = undefined;
  }

  dial() {
    if (this.closed) return;
    const socket = connectTo(this.url);
    const spare = { socket, lost: () => this.lost(spare) };
    socket.on("error", ignore);
    socket.once("end", spare.lost).once("close", spare.lost).resume();
    socket.unref();
    this.spare = spare;
  }

  lost(spare) {
    if (this.spare !== spare) return;
    this.spare = undefined;
    spare.socket.destroy();
  }
}
