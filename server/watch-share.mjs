// 会话级只读围观（分享观看）后端管理器：
// - token 只存 SHA-256 哈希（0600 原子落盘，重启保留），支持有效期与主动撤销；
// - 客户端用路径中的 token 调 /api/watch/redeem 兑换 HttpOnly cookie（piweb_watch），
//   之后浏览器所有请求（含 SSE、甚至用户在 DevTools 里手发的请求）都会自动带上该 cookie；
// - 服务端在统一请求入口与终端 WS 升级处对带围观 cookie 的请求做硬白名单沙箱（仅放行 /api/watch/* 与静态资源），
//   因此围观者无法调用 /api/rpc/command、/api/terminal、设置或其它会话接口。

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeTextAtomic } from "./paths.mjs";

const WATCH_COOKIE = "piweb_watch";
const STORE_NAME = "piweb-watch-links.json";
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 7 * 24 * 3600;
const DEFAULT_TTL_SECONDS = 24 * 3600;
const LIVE_PUSH_INTERVAL_MS = 300;
const FULL_INFO_INTERVAL_MS = 2500;

function hashToken(token) {
  return createHash("sha256").update(String(token)).digest();
}

function parseCookieValues(header, name) {
  const out = [];
  if (!header) return out;
  for (const part of String(header).split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    out.push(part.slice(eq + 1).trim());
  }
  return out;
}

export function createWatchShare({
  agentDir,
  buildInfo,      // async (link) => WatchInfo JSON（由 server.mjs 注入，使用现有 session parser）
  fetchLive,      // (link) => ({ running, live })（同步读内存 liveTurns，不打扰 agent）
  logger = console,
  now = () => Date.now(),
}) {
  const storeFile = join(agentDir, STORE_NAME);
  let links = [];
  /** 在线观看者：linkId -> Set<SSE res> */
  const clientsByLink = new Map();
  /** 内存会话：cookie sessionToken -> { linkId, expiresAt }（重启丢失后客户端可用 URL 中的原 token 重新兑换） */
  const sessions = new Map();
  const dirtyLinks = new Set();
  const lastFullPush = new Map();
  const wasRunning = new Map();
  let flushTimer = null;

  async function persist() {
    await writeTextAtomic(storeFile, JSON.stringify({ version: 1, links }, null, 2));
  }

  function findLinkById(id) {
    return links.find((l) => l.id === id) || null;
  }

  function isExpired(link, t = now()) {
    return !link || link.expiresAt <= t;
  }

  async function purgeExpired() {
    const valid = links.filter((l) => !isExpired(l));
    if (valid.length !== links.length) {
      links = valid;
      await persist().catch((err) => logger.warn?.(`[piweb watch] 清理过期链接失败: ${err?.message || err}`));
    }
  }

  async function load() {
    try {
      const raw = JSON.parse(await readFile(storeFile, "utf8"));
      if (Array.isArray(raw?.links)) {
        links = raw.links.filter(
          (l) =>
            l &&
            typeof l.id === "string" &&
            typeof l.tokenHash === "string" &&
            typeof l.sessionFile === "string" &&
            typeof l.expiresAt === "number",
        );
      }
    } catch (err) {
      if (err?.code !== "ENOENT") logger.warn?.(`[piweb watch] 读取围观链接失败: ${err?.message || err}`);
    }
    await purgeExpired();
  }

  function sseWrite(res, obj) {
    if (res.writableEnded || res.destroyed) return false;
    if (res.writableLength > 4 * 1024 * 1024) {
      try { res.destroy(); } catch {}
      return false;
    }
    try {
      res.write(`event: watch\ndata: ${JSON.stringify(obj)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  function removeClient(linkId, res) {
    const set = clientsByLink.get(linkId);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) clientsByLink.delete(linkId);
  }

  function endLinkClients(linkId, reason) {
    const set = clientsByLink.get(linkId);
    if (!set) return;
    clientsByLink.delete(linkId);
    for (const res of set) {
      sseWrite(res, { type: "ended", reason });
      try { res.end(); } catch {}
    }
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushDirty();
    }, LIVE_PUSH_INTERVAL_MS);
    flushTimer.unref?.();
  }

  async function flushDirty() {
    const ids = [...dirtyLinks];
    dirtyLinks.clear();
    if (ids.length === 0) return;
    const nowMs = now();
    for (const linkId of ids) {
      const link = findLinkById(linkId);
      if (!link || isExpired(link, nowMs)) continue;
      if (!clientsByLink.get(linkId)?.size) continue;
      const state = fetchLive(link);
      for (const res of [...(clientsByLink.get(linkId) ?? [])]) {
        if (!sseWrite(res, { type: "live", ...state })) removeClient(linkId, res);
      }
      const lastFull = lastFullPush.get(linkId) ?? 0;
      // 生成结束时立即全量同步一次，生成中最多每 2.5s 同步一次持久化条目（含工具卡结果）
      const prevRunning = wasRunning.get(linkId);
      wasRunning.set(linkId, Boolean(state.running));
      const becameIdle = prevRunning === true && state.running === false;
      if (becameIdle || nowMs - lastFull >= FULL_INFO_INTERVAL_MS) {
        lastFullPush.set(linkId, nowMs);
        try {
          const info = await buildInfo(link);
          if (clientsByLink.get(linkId)?.size) {
            for (const res of [...clientsByLink.get(linkId)]) {
              if (!sseWrite(res, { type: "info", info })) removeClient(linkId, res);
            }
          }
        } catch (err) {
          logger.warn?.(`[piweb watch] 推送全量信息失败: ${err?.message || err}`);
        }
      }
    }
  }

  // 心跳：发送保活注释，并检查 token 是否到期；到期自动推 ended 并断开
  const heartbeat = setInterval(() => {
    const nowMs = now();
    for (const [linkId, set] of [...clientsByLink.entries()]) {
      const link = findLinkById(linkId);
      if (!link || isExpired(link, nowMs)) {
        endLinkClients(linkId, "expired");
        continue;
      }
      for (const res of [...set]) {
        if (res.writableEnded || res.destroyed) {
          set.delete(res);
          continue;
        }
        try { res.write(": ping\n\n"); } catch { removeClient(linkId, res); }
      }
      if (set.size === 0) clientsByLink.delete(linkId);
    }
    // 顺便清理过期的内存会话
    for (const [token, s] of sessions) {
      const link = findLinkById(s.linkId);
      if (!link || isExpired(link, nowMs) || s.expiresAt <= nowMs) sessions.delete(token);
    }
  }, 15_000);
  heartbeat.unref?.();

  return {
    async init() {
      await load();
    },

    async createLink({ sessionFile, ttlSeconds, label = "" }) {
      const ttl = Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Number(ttlSeconds) || DEFAULT_TTL_SECONDS));
      const token = randomBytes(24).toString("base64url");
      const link = {
        id: randomUUID(),
        tokenHash: hashToken(token).toString("hex"),
        sessionFile,
        label: String(label || "").slice(0, 80),
        createdAt: now(),
        expiresAt: now() + ttl * 1000,
      };
      links = [link, ...links.filter((l) => !isExpired(l))].slice(0, 200);
      await persist();
      return { id: link.id, token, expiresAt: link.expiresAt };
    },

    listLinks() {
      return links
        .filter((l) => !isExpired(l))
        .map((l) => ({
          id: l.id,
          sessionFile: l.sessionFile,
          createdAt: l.createdAt,
          expiresAt: l.expiresAt,
          viewers: clientsByLink.get(l.id)?.size ?? 0,
        }));
    },

    async revokeLink(id) {
      links = links.filter((l) => l.id !== id);
      await persist();
      endLinkClients(id, "revoked");
      for (const [token, s] of sessions) if (s.linkId === id) sessions.delete(token);
      return true;
    },

    /** 用原 token 兑换 HttpOnly 会话 cookie；返回 { info, setCookie, link } 或 null。 */
    async redeem(token, isHttps = false) {
      const digest = hashToken(token);
      let matched = null;
      for (const link of links) {
        const stored = Buffer.from(link.tokenHash, "hex");
        if (stored.length === digest.length && timingSafeEqual(stored, digest) && !isExpired(link)) {
          matched = link;
          break;
        }
      }
      if (!matched) return null;
      const sessionToken = randomBytes(24).toString("base64url");
      const maxAgeSec = Math.max(1, Math.floor((matched.expiresAt - now()) / 1000));
      sessions.set(sessionToken, { linkId: matched.id, expiresAt: matched.expiresAt });
      const info = await buildInfo(matched);
      // Cookie Path 收窄到 /api/watch：浏览器只在围观接口自动携带它，
      // 主人同一浏览器打开围观页后主界面 API / 终端 WS 不受影响；显式带 Cookie 越界仍由服务端 403 拦截
      const cookie =
        `${WATCH_COOKIE}=${sessionToken}; Path=/api/watch; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}` +
        (isHttps ? "; Secure" : "");
      return { info, setCookie: cookie, ticket: sessionToken, link: matched };
    },

    /** 请求是否携带围观凭证（cookie / X-Piweb-Watch 头 / ticket 查询参数；存在即进入沙箱）。 */
    hasWatchCredential(req, url) {
      if (parseCookieValues(req.headers?.cookie, WATCH_COOKIE).length > 0) return true;
      if (req.headers?.["x-piweb-watch"]) return true;
      if (url?.searchParams?.has("ticket")) return true;
      return false;
    },

    /** 解析有效 ticket（查内存会话表，过期或撤销则失效）。 */
    resolveTicket(value) {
      if (typeof value !== "string" || !value) return null;
      const s = sessions.get(value);
      if (!s || s.expiresAt <= now()) return null;
      const link = findLinkById(s.linkId);
      if (!link || isExpired(link)) return null;
      return { sessionToken: value, link };
    },

    /** 解析请求携带的有效围观会话（cookie / header / ticket 参数三种途径任一即可）。 */
    resolveSession(req, ticketParam) {
      if (typeof ticketParam === "string" && ticketParam) {
        const hit = this.resolveTicket(ticketParam);
        if (hit) return hit;
      }
      const headerTicket = req.headers?.["x-piweb-watch"];
      if (typeof headerTicket === "string" && headerTicket) {
        const hit = this.resolveTicket(headerTicket);
        if (hit) return hit;
      }
      for (const value of parseCookieValues(req.headers?.cookie, WATCH_COOKIE)) {
        const hit = this.resolveTicket(value);
        if (hit) return hit;
      }
      return null;
    },

    async getInfo(req, ticketParam) {
      const resolved = this.resolveSession(req, ticketParam);
      if (!resolved) return null;
      return buildInfo(resolved.link);
    },

    openEvents(req, res, ticketParam) {
      const resolved = this.resolveSession(req, ticketParam);
      if (!resolved) return false;
      const { link } = resolved;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      try { res.socket?.setKeepAlive?.(true, 30000); } catch { /* 忽略 */ }
      let set = clientsByLink.get(link.id);
      if (!set) {
        set = new Set();
        clientsByLink.set(link.id, set);
      }
      set.add(res);
      try { res.write(": connected\n\n"); } catch { removeClient(link.id, res); }
      // 告知当前并发观看人数给所有正在看的人（可选信息，前端忽略即可）
      const onClose = () => removeClient(link.id, res);
      res.on("close", onClose);
      res.on("error", onClose);
      return true;
    },

    /** 在 server.mjs 的 emitRpc 中调用；payload 里只关心 _sessionFile 匹配或该会话有活跃 host。 */
    notifyRpcEvent(payload) {
      if (!payload) return;
      const matchedFiles = new Set();
      let globalEvent = false;
      if (Array.isArray(payload)) {
        for (const item of payload) {
          if (item && typeof item._sessionFile === "string" && item._sessionFile) matchedFiles.add(item._sessionFile);
          else if (item) globalEvent = true;
        }
      } else if (typeof payload === "object") {
        if (typeof payload._sessionFile === "string" && payload._sessionFile) matchedFiles.add(payload._sessionFile);
        else globalEvent = true;
      } else {
        return;
      }
      if (!matchedFiles.size && !globalEvent) return;
      for (const l of links) {
        if (!clientsByLink.get(l.id)?.size) continue;
        // 只标脏事件实际涉及的会话链接；非会话级全局事件只触发轻量 live 快照刷新
        if (globalEvent || matchedFiles.has(l.sessionFile)) dirtyLinks.add(l.id);
      }
      scheduleFlush();
    },

    /** 供本地进程关闭/重启时清理（测试用）。 */
    dispose() {
      clearInterval(heartbeat);
      if (flushTimer) clearTimeout(flushTimer);
      for (const [linkId] of clientsByLink) endLinkClients(linkId, "server-restart");
    },
  };
}
