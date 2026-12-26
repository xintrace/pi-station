// piweb 的 Radius 远程连接管理器：负责 OAuth 登录状态、令牌刷新、远程开关、共享名单（access report）、
// 设备列表与一次性 /open 授权链接，以及 HostLink 隧道的生命周期与 SSE 状态广播。
// 行为对齐 earendil-works/pi 的 radius 插件（remote.ts / access-report.ts / identity.ts / radius-api.ts，
// MIT License, Copyright (c) 2026 Earendil Inc.）。

import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { createSseChannel } from "./sse-stream.mjs";
import { HostLink, isOrigin } from "./relay/host-link.mjs";
import { isUuid } from "./relay/protocol.mjs";
import { relayMarkFromHeaders } from "./relay/headers.mjs";
import {
  DEFAULT_RADIUS_GATEWAY,
  loginWithBrowser,
  loginWithDeviceCode,
  normalizeGateway,
  refreshCredential,
  trustedHttpUrl,
} from "./radius-oauth.mjs";

const DEFAULT_SHELL = "https://radius.earendil.com";
const STORE_FILE_NAME = "piweb-radius.json";
const MAX_SHARED_USERS = 1000;
const API_TIMEOUT_MS = 20_000;

function idleLoginState() {
  return {
    active: false,
    method: null,
    userCode: null,
    verificationUri: null,
    verificationUriComplete: null,
    authUrl: null,
    error: null,
  };
}

function httpError(statusCode, message, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

export function shellOf(gateway) {
  const override = process.env.PIWEB_RADIUS_SHELL || process.env.PI_ROAM_RADIUS_SHELL;
  if (override && isOrigin(override)) return override;
  return gateway === DEFAULT_RADIUS_GATEWAY ? DEFAULT_SHELL : undefined;
}

export function shellPageOf(shell, organization, server) {
  return `${shell}/pi/${encodeURIComponent(organization)}/${encodeURIComponent(server)}`;
}

/** 从用户输入或分享名片文本中提取 Radius 用户 ID（usr_…）。 */
export function extractShareUid(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  if (/^[A-Za-z0-9_-]{1,128}$/.test(raw)) return raw;
  const match = raw.match(/usr_[A-Za-z0-9]+/);
  return match ? match[0] : null;
}

export function extractShareName(text, uid) {
  const raw = String(text || "").trim();
  const named = raw.match(/我是\s*([^\s，,（(]{1,40})/) || raw.match(/名片[:：]\s*([^\s，,（(]{1,40})/);
  return named ? named[1] : String(uid);
}

function sanitizeSharedUsers(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    const uid = typeof item === "string" ? item : item?.uid;
    if (typeof uid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(uid) || seen.has(uid)) continue;
    seen.add(uid);
    const name = typeof item?.name === "string" && item.name.trim() ? item.name.trim().slice(0, 200) : uid;
    out.push({ uid, name });
    if (out.length >= MAX_SHARED_USERS) break;
  }
  return out;
}

export function createRadiusRemote({
  agentDir,
  getPort,
  fetchImpl = fetch,
  openBrowserFn,
  logger = console,
}) {
  const gateway = normalizeGateway(process.env.PIWEB_RADIUS_GATEWAY || DEFAULT_RADIUS_GATEWAY);
  const product = process.env.PIWEB_RADIUS_PRODUCT || "pi-roam";
  // bridge 默认 pi-host（让 Radius 列表以 kind=pi 识别本机）；可用环境变量覆盖，设为空字符串则不传该参数
  const bridge = process.env.PIWEB_RADIUS_BRIDGE !== undefined ? process.env.PIWEB_RADIUS_BRIDGE : "pi-host";
  const storeFile = join(agentDir, STORE_FILE_NAME);
  const secret = randomBytes(32).toString("hex");
  const sse = createSseChannel({});

  let credential = null;
  let identity = null;
  let sharedUsers = [];
  let remoteOn = false;
  let serverId = randomUUID();
  let origin = null;
  let customName = null;

  let status = "off"; // off | connecting | online | offline
  let problem = null;
  let login = idleLoginState();
  let loginController = null;
  let refreshPromise = null;
  let link = null;
  let saveChain = Promise.resolve();
  let lastSentJson = "";
  let snapshotCache = null;
  let initialized = false;
  const diagEvents = [];

  function recordDiag(type, data = {}) {
    diagEvents.push({ t: new Date().toISOString(), type, ...data });
    while (diagEvents.length > 120) diagEvents.shift();
    if (type !== "ws-loopback-connect" && type !== "ws-loopback-open" && type !== "ws-pair-start" && type !== "ws-pair-open" && type !== "http-api") {
      logger.log?.(`[piweb remote diag] ${type} ${JSON.stringify(data)}`);
    }
  }

  function loadPersistedSyncData(raw) {
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") return;
    if (isUuid(data.serverId)) serverId = data.serverId;
    sharedUsers = sanitizeSharedUsers(data.sharedUsers);
    if (data.origin && isOrigin(data.origin)) origin = data.origin;
    if (typeof data.name === "string" && data.name.trim()) customName = data.name.trim().slice(0, 63);
    const cred = data.credential;
    if (cred && typeof cred.access === "string" && typeof cred.refresh === "string" && cred.gateway === gateway) {
      credential = cred;
      if (data.identity && typeof data.identity.principal === "string" && typeof data.identity.organization === "string") {
        identity = data.identity;
      }
      remoteOn = Boolean(data.remoteOn);
    }
  }

  async function loadPersisted() {
    try {
      loadPersistedSyncData(await readFile(storeFile, "utf8"));
    } catch (err) {
      if (err?.code !== "ENOENT") logger.warn?.(`[piweb remote] 读取 ${STORE_FILE_NAME} 失败：${err?.message || err}`);
    }
  }

  function savePersisted() {
    const snapshotData = JSON.stringify(
      { version: 1, credential, identity, sharedUsers, remoteOn, serverId, origin, name: customName },
      null,
      2,
    );
    const dir = dirname(storeFile);
    const tmp = join(dir, `.${basename(storeFile)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    const task = async () => {
      await mkdir(dir, { recursive: true });
      try {
        await writeFile(tmp, snapshotData, { encoding: "utf8", mode: 0o600 });
        await chmod(tmp, 0o600);
        await rename(tmp, storeFile);
        await chmod(storeFile, 0o600);
      } catch (err) {
        await unlink(tmp).catch(() => {});
        throw err;
      }
    };
    const run = saveChain.catch(() => {}).then(task);
    saveChain = run.catch(() => {});
    return run;
  }

  function rebuildSnapshot() {
    const shell = shellOf(gateway);
    const shellUrl =
      identity && shell ? shellPageOf(shell, identity.organization, serverId) : null;
    return {
      gateway,
      signedIn: Boolean(credential),
      user: identity
        ? {
            name: identity.name || identity.email || identity.principal,
            email: identity.email || "",
            principal: identity.principal,
            organization: identity.organization,
            organizationName: identity.organizationName || identity.organization,
          }
        : null,
      principalId: identity?.principal || null,
      sharedUsers: sharedUsers.map((u) => ({ ...u })),
      remote: {
        on: remoteOn,
        status: remoteOn ? status : "off",
        problem: remoteOn ? problem : null,
        origin,
        shellUrl,
        serverId,
      },
      login: { ...login },
    };
  }

  function getSnapshot() {
    return snapshotCache || rebuildSnapshot();
  }

  function emit() {
    snapshotCache = rebuildSnapshot();
    const json = JSON.stringify(snapshotCache);
    if (json !== lastSentJson) {
      lastSentJson = json;
      sse.broadcast(`event: remote\ndata: ${json}\n\n`);
    }
  }

  async function apiFetch(path, method, bearer, body, timeoutMs = API_TIMEOUT_MS) {
    const response = await fetchImpl(new URL(path, gateway), {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response;
  }

  async function fetchContext(bearer) {
    const response = await apiFetch("/v1/context", "GET", bearer);
    if (response.status === 401) {
      throw Object.assign(new Error("Radius 登录已失效 (401)"), { status: 401, code: "unauthorized" });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`读取 Radius 身份失败（HTTP ${response.status}）`);
    }
    const data = await response.json();
    const principal = data?.actor?.principal_id;
    const org = data?.organization?.id;
    if (typeof principal !== "string" || !principal || typeof org !== "string" || !org) {
      throw new Error("Radius /v1/context 响应格式不正确");
    }
    return {
      principal,
      organization: org,
      organizationName: data.organization.name || org,
      email: typeof data.actor.email === "string" ? data.actor.email : "",
      name: typeof data.actor.name === "string" ? data.actor.name : "",
    };
  }

  async function fetchOrgMembersRaw(bearer) {
    if (!identity?.organization) return [];
    const response = await apiFetch(
      `/v1/organizations/${encodeURIComponent(identity.organization)}/members`,
      "GET",
      bearer,
      undefined,
      12_000,
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`读取组织成员失败（HTTP ${response.status}）`);
    }
    const data = await response.json();
    if (!Array.isArray(data?.members)) return [];
    return data.members.filter((m) => typeof m?.user_id === "string" && typeof m?.email === "string");
  }

  /** 读取当前用户自己的成员行显示名：GET /v1/organizations/<org>/members/<user>（普通成员也有权限读自己）。 */
  async function fetchSelfMemberName(bearer) {
    if (!identity?.organization || !identity?.principal) return null;
    const path = `/v1/organizations/${encodeURIComponent(identity.organization)}/members/${encodeURIComponent(identity.principal)}`;
    const response = await apiFetch(path, "GET", bearer, undefined, 10_000);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const data = await response.json();
    const member = data?.member;
    if (!member || typeof member !== "object") return null;
    if (typeof member.display_name === "string" && member.display_name.trim()) return member.display_name.trim().slice(0, 200);
    if (typeof member.email === "string" && member.email.trim()) return member.email.trim();
    return null;
  }

  async function fillDisplayName(bearer) {
    if (!identity) return;
    let resolved = null;
    // 1) 官方同款单成员接口（context 里通常只有 usr_… id，真正的名字/邮箱在 member 行里）
    try {
      resolved = await fetchSelfMemberName(bearer);
    } catch {}
    // 2) 批量成员列表兜底（管理员或开放组织接口可用时）
    if (!resolved) {
      try {
        const members = await fetchOrgMembersRaw(bearer);
        const self = members.find((m) => m.user_id === identity.principal);
        if (self?.display_name?.trim()) resolved = self.display_name.trim();
        else if (self?.email) resolved = self.email;
      } catch {}
    }
    // 3) context 自身字段兜底，尽量不要把 usr_ ID 当名字展示
    if (!resolved && typeof identity.name === "string" && identity.name.trim() && identity.name !== identity.principal) {
      resolved = identity.name.trim();
    }
    if (!resolved && identity.email && identity.email.includes("@")) {
      resolved = identity.email.split("@")[0];
    }
    identity.name = (resolved || identity.name || identity.principal).slice(0, 200);
  }

  async function getBearer(signal) {
    if (!credential) throw httpError(401, "尚未登录 Radius");
    if (credential.expires > Date.now()) return credential.access;
    if (!refreshPromise) {
      const currentCred = credential;
      refreshPromise = refreshCredential(gateway, currentCred, undefined, fetchImpl)
        .then(async (next) => {
          credential = next;
          await savePersisted();
          emit();
          return next.access;
        })
        .finally(() => {
          refreshPromise = null;
        });
    }
    const tokenPromise = refreshPromise;
    if (!signal) return tokenPromise;
    return Promise.race([
      tokenPromise,
      new Promise((_, reject) => {
        if (signal.aborted) reject(new Error("aborted"));
        else signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    ]);
  }

  async function finishLogin(cred) {
    const nextIdentity = await fetchContext(cred.access);
    identity = nextIdentity;
    credential = { ...cred, gateway };
    await fillDisplayName(cred.access);
    login = idleLoginState();
    await savePersisted();
    emit();
    if (remoteOn) startLink();
  }

  function startBrowserLogin() {
    if (login.active) return getSnapshot();
    loginController?.abort();
    const controller = new AbortController();
    loginController = controller;
    login = { ...idleLoginState(), active: true, method: "browser" };
    emit();
    void (async () => {
      try {
        const cred = await loginWithBrowser({
          gateway,
          product,
          signal: controller.signal,
          fetchImpl,
          onAuthUrl: (url) => {
            if (loginController !== controller) return;
            login.authUrl = url;
            if (openBrowserFn) openBrowserFn(url);
            emit();
          },
        });
        if (loginController !== controller) return;
        await finishLogin(cred);
      } catch (err) {
        if (loginController !== controller) return;
        login = { ...idleLoginState(), error: err?.message || String(err) };
        emit();
      } finally {
        if (loginController === controller) loginController = null;
      }
    })();
    return getSnapshot();
  }

  function startDeviceLogin() {
    if (login.active) return getSnapshot();
    loginController?.abort();
    const controller = new AbortController();
    loginController = controller;
    login = { ...idleLoginState(), active: true, method: "device" };
    emit();
    void (async () => {
      try {
        const cred = await loginWithDeviceCode({
          gateway,
          product,
          signal: controller.signal,
          fetchImpl,
          onDeviceCode: (info) => {
            if (loginController !== controller) return;
            login.userCode = info.userCode;
            login.verificationUri = info.verificationUri;
            login.verificationUriComplete = info.verificationUriComplete || null;
            if (openBrowserFn) openBrowserFn(info.verificationUriComplete || info.verificationUri);
            emit();
          },
        });
        if (loginController !== controller) return;
        await finishLogin(cred);
      } catch (err) {
        if (loginController !== controller) return;
        login = { ...idleLoginState(), error: err?.message || String(err) };
        emit();
      } finally {
        if (loginController === controller) loginController = null;
      }
    })();
    return getSnapshot();
  }

  function cancelLogin() {
    loginController?.abort();
    loginController = null;
    login = idleLoginState();
    emit();
    return getSnapshot();
  }

  function currentAccessSet() {
    return { users: sharedUsers.map((u) => u.uid).slice(0, MAX_SHARED_USERS), admissions: [] };
  }

  async function pushAccess(overrideSet) {
    if (!credential) return false;
    const bearer = await getBearer();
    const response = await apiFetch(
      `/v1/servers/${encodeURIComponent(serverId)}/access`,
      "PUT",
      bearer,
      overrideSet || currentAccessSet(),
    );
    await response.body?.cancel().catch(() => {});
    if (!response.ok) throw new Error(`上报访问名单失败（HTTP ${response.status}）`);
    return true;
  }

  function startLink() {
    if (link || !remoteOn || !credential || !identity) return;
    status = "connecting";
    problem = null;
    const created = new HostLink({
      gateway,
      serverId,
      bridge: bridge === "" ? undefined : bridge,
      name: () => customName || hostname(),
      getBearer,
      getPort,
      secret,
      owner: { principal: identity.principal, organization: identity.organization },
      isUserAllowed: (uid) => sharedUsers.some((u) => u.uid === uid),
      onStatus: (nextStatus, nextProblem) => {
        if (link !== created) return;
        status = nextStatus;
        problem = nextProblem || null;
        emit();
      },
      onOrigin: (nextOrigin) => {
        if (link !== created) return;
        if (origin !== nextOrigin) {
          origin = nextOrigin;
          void savePersisted().catch(() => {});
        }
        emit();
      },
      onConnected: () => {
        if (link !== created) return;
        void pushAccess().catch((err) => logger.warn?.(`[piweb remote] ${err?.message || err}`));
      },
      onDiag: recordDiag,
      logger,
    });
    link = created;
    emit();
    link.start();
  }

  async function stopLink() {
    const current = link;
    link = null;
    if (current) await current.stop().catch(() => {});
  }

  async function setRemote(on) {
    const next = Boolean(on);
    if (next && !credential) throw httpError(400, "请先登录 Radius 再开启远程访问");
    if (next === remoteOn) {
      if (next && !link) startLink();
      return getSnapshot();
    }
    if (next) {
      remoteOn = true;
      await savePersisted();
      startLink();
      return getSnapshot();
    }
    // 关闭时：先尽力向 Radius 上报空名单让它立刻拦截新请求，再停掉隧道
    if (link) {
      await Promise.race([
        pushAccess({ users: [], admissions: [] }).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 6000)),
      ]);
    }
    remoteOn = false;
    await stopLink();
    status = "off";
    problem = null;
    await savePersisted();
    emit();
    return getSnapshot();
  }

  async function logout() {
    cancelLogin();
    await setRemote(false).catch(() => {});
    credential = null;
    identity = null;
    refreshPromise = null;
    origin = null;
    status = "off";
    problem = null;
    await savePersisted();
    emit();
    return getSnapshot();
  }

  async function addShare(input) {
    if (!identity) throw httpError(401, "请先登录 Radius");
    const fromText = typeof input?.text === "string" && input.text.trim() ? input.text : null;
    const uid = fromText ? extractShareUid(fromText) : typeof input?.uid === "string" ? input.uid.trim() : null;
    if (!uid) throw httpError(400, fromText ? "没有识别到 usr_ 开头的 Radius 用户 ID" : "缺少有效的用户 ID");
    if (uid === identity.principal) throw httpError(400, "你自己已经是这台电脑的所有者，无需添加自己");
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) throw httpError(400, "用户 ID 格式不正确");
    if (!sharedUsers.some((u) => u.uid === uid)) {
      if (sharedUsers.length >= MAX_SHARED_USERS) throw httpError(400, "共享人数已达上限（1000）");
      const name = typeof input?.name === "string" && input.name.trim()
        ? input.name.trim().slice(0, 200)
        : fromText
          ? extractShareName(fromText, uid)
          : uid;
      sharedUsers = [...sharedUsers, { uid, name }];
      await savePersisted();
      emit();
      if (remoteOn && link) {
        await pushAccess().catch((err) => logger.warn?.(`[piweb remote] 上报共享名单失败：${err?.message || err}`));
      }
    }
    return getSnapshot();
  }

  async function removeShare(uid) {
    const clean = String(uid || "");
    sharedUsers = sharedUsers.filter((u) => u.uid !== clean);
    await savePersisted();
    emit();
    // 本机立即关闭已撤销用户的活跃通道，不依赖 Radius 缓存 cookie 何时过期
    link?.closeUserChannels((userId) => sharedUsers.some((u) => u.uid === userId));
    if (remoteOn && link) {
      await pushAccess().catch((err) => logger.warn?.(`[piweb remote] 上报共享名单失败：${err?.message || err}`));
    }
    return getSnapshot();
  }

  async function listOrgMembers() {
    if (!credential || !identity) throw httpError(401, "请先登录 Radius");
    const bearer = await getBearer();
    const members = await fetchOrgMembersRaw(bearer);
    return members
      .filter((m) => m.user_id !== identity.principal)
      .map((m) => ({
        uid: m.user_id,
        name: (typeof m.display_name === "string" && m.display_name.trim()) || m.email,
        email: m.email,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async function listDevices() {
    if (!credential) throw httpError(401, "请先登录 Radius");
    const bearer = await getBearer();
    const response = await apiFetch("/v1/pi/servers?kind=pi", "GET", bearer);
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      if (response.status === 404 && text.includes("pi_shell_not_enabled")) {
        throw httpError(403, "当前 Radius 账号未开通浏览器设备列表功能（pi_shell），仍可直接用公网地址访问", "PI_SHELL_NOT_ENABLED");
      }
      throw httpError(502, `读取共享设备列表失败（HTTP ${response.status}）`);
    }
    const data = await response.json();
    const list = Array.isArray(data?.servers) ? data.servers : [];
    return list
      .filter((s) => s && s.kind === "pi" && isUuid(s.serverId) && s.organization?.id)
      .map((s) => ({
        server: s.serverId,
        name: typeof s.name === "string" && s.name.trim() ? s.name : s.serverId,
        organization: s.organization.id,
        organizationName: s.organization.name || s.organization.id,
        status: ["online", "offline", "unknown"].includes(s.status) ? s.status : "unknown",
        shared: s.shared === true,
      }));
  }

  async function openDevice(input) {
    if (!credential) throw httpError(401, "请先登录 Radius");
    const organization = typeof input?.organization === "string" ? input.organization.trim() : "";
    const server = typeof input?.server === "string" ? input.server.trim() : "";
    if (!organization || organization.length > 128) throw httpError(400, "缺少有效的组织标识");
    if (!isUuid(server)) throw httpError(400, "无效的 server id");
    const bearer = await getBearer();
    const path = `/v1/pi/servers/${encodeURIComponent(organization)}/${encodeURIComponent(server)}/open?path=${encodeURIComponent("/")}`;
    const response = await apiFetch(path, "POST", bearer, undefined);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw httpError(502, `获取打开授权链接失败（HTTP ${response.status}）`);
    }
    const data = await response.json();
    const url = trustedHttpUrl(data?.url);
    if (!url) throw httpError(502, "Radius 返回的授权链接格式不正确");
    recordDiag("grant-issued", { server: server.slice(0, 8), self: server === serverId });
    return { url };
  }

  function getDiagnostics() {
    return { remote: getSnapshot().remote, signedIn: getSnapshot().signedIn, events: diagEvents };
  }

  function isOwnerRequest(req) {
    const mark = relayMarkFromHeaders(req.headers, secret);
    return mark === null || mark.kind === "owner";
  }

  /** 返回经中继 secret 校验过的 principal 类型（owner / user / guest），非中继请求返回 null。 */
  function relayPrincipalKind(req) {
    return relayMarkFromHeaders(req.headers, secret)?.kind ?? null;
  }

  function registerEvents(res, req) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    sse.register(res, req);
    sse.send(res, ": connected\n\n");
    sse.send(res, `event: remote\ndata: ${JSON.stringify(getSnapshot())}\n\n`);
  }

  async function init() {
    if (initialized) return;
    initialized = true;
    await loadPersisted();
    if (!credential) {
      emit();
      return;
    }
    // 启动时恢复身份与（如之前开启的）远程连接；网络暂时不可达时保留凭据后台重试
    try {
      const bearer = await getBearer();
      identity = await fetchContext(bearer);
      await fillDisplayName(bearer);
      await savePersisted();
    } catch (err) {
      if (err?.status === 401 || err?.code === "invalid_grant") {
        logger.warn?.("[piweb remote] 已保存的 Radius 登录失效，回到未登录状态");
        credential = null;
        identity = null;
        remoteOn = false;
        await savePersisted().catch(() => {});
        emit();
        return;
      }
      logger.warn?.(`[piweb remote] 恢复 Radius 身份暂时失败：${err?.message || err}`);
    }
    emit();
    if (credential && remoteOn && identity) startLink();
  }

  emit();

  return {
    getSnapshot,
    isOwnerRequest,
    relayPrincipalKind,
    registerEvents,
    startBrowserLogin,
    startDeviceLogin,
    cancelLogin,
    logout,
    setRemote,
    addShare,
    removeShare,
    listOrgMembers,
    listDevices,
    openDevice,
    getDiagnostics,
    init,
    async dispose() {
      await stopLink();
      sse.stop();
    },
  };
}
