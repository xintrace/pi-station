import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import {
  addRemoteShare,
  cancelRemoteLogin,
  createWatchShareLink,
  fetchRemoteDevices,
  fetchRemoteOrgMembers,
  fetchWatchShareLinks,
  logoutRadius,
  openRemoteDevice,
  removeRemoteShare,
  revokeWatchShareLink,
  setRemoteEnabled,
  startRemoteLogin,
} from "../api";
import { copyToClipboard } from "../clipboard";
import { runRemoteAction, useRemoteSnapshot } from "../hooks/useRemote";
import { useT } from "../i18n";
import { SettingSelect } from "./SettingSelect";
import type { RemoteDeviceItem, RemoteOrgMember, SessionSummary, WatchLinkItem } from "../types";
import { CloudIcon, ExternalLinkIcon, GlobeIcon, RefreshIcon, ShieldIcon, UsersIcon } from "./Icons";

interface RemoteSettingsProps {
  initialSessionFile?: string | null;
}

export function RemoteSettings({ initialSessionFile = null }: RemoteSettingsProps) {
  const tr = useT();
  const { data } = useRemoteSnapshot();
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [shareText, setShareText] = useState("");
  const [orgState, setOrgState] = useState<{ loading: boolean; error: string | null; list: RemoteOrgMember[] }>({
    loading: false,
    error: null,
    list: [],
  });
  const [devState, setDevState] = useState<{ loading: boolean; error: string | null; list: RemoteDeviceItem[] }>({
    loading: false,
    error: null,
    list: [],
  });
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [grantLink, setGrantLink] = useState<string | null>(null);
  const [genLinkBusy, setGenLinkBusy] = useState(false);
  const [grantBoxOpen, setGrantBoxOpen] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [grantIssuedAt, setGrantIssuedAt] = useState<number | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [watchSessions, setWatchSessions] = useState<SessionSummary[]>([]);
  const [watchSel, setWatchSel] = useState<string>(initialSessionFile || "");
  const [watchTtl, setWatchTtl] = useState<number>(24);
  const [watchLinks, setWatchLinks] = useState<WatchLinkItem[]>([]);
  const [watchCreated, setWatchCreated] = useState<{ id: string; urlPath: string } | null>(null);
  const [watchBase, setWatchBase] = useState<"relay" | "local">("local");
  const [watchBusy, setWatchBusy] = useState(false);
  const loadedPrincipalRef = useRef<string | null>(null);
  const noticeTimerRef = useRef<number | null>(null);

  const showFeedback = useCallback((kind: "ok" | "err", text: string) => {
    setFeedback({ kind, text });
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    if (kind === "ok") {
      noticeTimerRef.current = window.setTimeout(() => setFeedback(null), 3500);
    }
  }, []);

  useEffect(() => () => {
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
  }, []);

  const ownerOrg = data?.user?.organization ?? null;
  const selfServerId = data?.remote.serverId ?? "";
  const isRemoteOnline = Boolean(data?.remote.on && data?.remote.status === "online");

  const issueGrant = useCallback(async (manual: boolean) => {
    if (!ownerOrg || !selfServerId) return;
    if (manual) setGenLinkBusy(true);
    try {
      const { url } = await openRemoteDevice({ organization: ownerOrg, server: selfServerId });
      const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 240, errorCorrectionLevel: "M" });
      setGrantLink(url);
      setQrDataUrl(dataUrl);
      setGrantIssuedAt(Date.now());
    } catch (err) {
      if (manual) {
        setFeedback({ kind: "err", text: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      if (manual) setGenLinkBusy(false);
    }
  }, [ownerOrg, selfServerId]);

  useEffect(() => {
    let alive = true;
    fetch("/api/sessions", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : []))
      .then((list: SessionSummary[]) => {
        if (alive && Array.isArray(list)) setWatchSessions(list);
      })
      .catch((e) => { void e; });
    const loadLinks = () => {
      void fetchWatchShareLinks()
        .then((r) => { if (alive) setWatchLinks(r.links); })
        .catch((e) => { void e; });
    };
    loadLinks();
    const timer = window.setInterval(loadLinks, 2000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!watchSel && watchSessions.length > 0) {
      setWatchSel(initialSessionFile || watchSessions[0].file);
    }
  }, [watchSel, watchSessions, initialSessionFile]);

  useEffect(() => {
    if (watchBase === "local" && data?.remote.on && data?.remote.status === "online") {
      setWatchBase("relay");
    }
  }, [data?.remote.on, data?.remote.status, watchBase]);

  useEffect(() => {
    if (!grantBoxOpen || !isRemoteOnline) return;
    const refreshTimer = window.setInterval(() => { void issueGrant(false); }, 40_000);
    const tickTimer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => {
      window.clearInterval(refreshTimer);
      window.clearInterval(tickTimer);
    };
  }, [grantBoxOpen, isRemoteOnline, issueGrant]);

  const loadDevices = useCallback(async () => {
    setDevState((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const { devices } = await fetchRemoteDevices();
      setDevState({ loading: false, error: null, list: devices });
    } catch (err) {
      setDevState((prev) => ({ ...prev, loading: false, error: err instanceof Error ? err.message : String(err) }));
    }
  }, []);

  const loadOrgMembers = useCallback(async () => {
    setOrgState((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const { members } = await fetchRemoteOrgMembers();
      setOrgState({ loading: false, error: null, list: members });
    } catch (err) {
      setOrgState((prev) => ({ ...prev, loading: false, error: err instanceof Error ? err.message : String(err) }));
    }
  }, []);

  const principal = data?.user?.principal ?? null;
  useEffect(() => {
    if (!data?.signedIn || !principal) {
      loadedPrincipalRef.current = null;
      return;
    }
    if (loadedPrincipalRef.current === principal) return;
    loadedPrincipalRef.current = principal;
    void loadDevices();
    void loadOrgMembers();
  }, [data?.signedIn, principal, loadDevices, loadOrgMembers]);

  if (!data) {
    return <div className="set-empty">{tr("正在读取远程连接状态…")}</div>;
  }

  const run = async (key: string, fn: () => Promise<unknown>, okText?: string) => {
    if (busy) return;
    setBusy(key);
    setFeedback(null);
    try {
      await fn();
      if (okText) showFeedback("ok", okText);
    } catch (err) {
      showFeedback("err", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const copyValue = async (key: string, value: string) => {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1600);
      showFeedback("ok", tr("已复制到剪贴板"));
    }
  };

  const handleOpenDevice = async (dev: RemoteDeviceItem) => {
    const key = `${dev.organization}:${dev.server}`;
    if (openingKey) return;
    setOpeningKey(key);
    setFeedback(null);
    try {
      const { url } = await openRemoteDevice({ organization: dev.organization, server: dev.server });
      const parsed = new URL(url);
      const isLoopbackHttp = parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
      if (parsed.protocol !== "https:" && !isLoopbackHttp) throw new Error(tr("拒绝打开非加密链接"));
      const trustedHost =
        parsed.hostname === window.location.hostname ||
        parsed.hostname.endsWith(".rdtun.com") ||
        parsed.hostname === "radius.earendil.com";
      if (!trustedHost) throw new Error(tr("拒绝打开非可信域名链接"));
      // pi-lens-ignore: no-open-redirect — URL 已完成 https 协议与可信域名（当前来源 / *.rdtun.com / 官方 Radius shell）白名单校验
      window.open(parsed.href, "_blank", "noopener,noreferrer");
      showFeedback("ok", tr("已打开 {name} 的 piweb（新标签页）", { name: dev.name }));
    } catch (err) {
      showFeedback("err", err instanceof Error ? err.message : String(err));
    } finally {
      setOpeningKey(null);
    }
  };

  const handleCreateWatch = async () => {
    if (watchBusy || !watchSel) return;
    setWatchBusy(true);
    setFeedback(null);
    try {
      const created = await createWatchShareLink({ sessionFile: watchSel, ttlSeconds: watchTtl * 3600 });
      setWatchCreated({ id: created.id, urlPath: created.urlPath });
      const { links } = await fetchWatchShareLinks();
      setWatchLinks(links);
      const base = watchBase === "relay" && data?.remote.origin ? data.remote.origin : window.location.origin;
      const ok = await copyToClipboard(`${base}${created.urlPath}`);
      showFeedback("ok", ok ? tr("已生成只读围观链接并复制，可直接发给朋友") : tr("已生成只读围观链接，请手动复制"));
    } catch (err) {
      showFeedback("err", err instanceof Error ? err.message : String(err));
    } finally {
      setWatchBusy(false);
    }
  };

  const handleRevokeWatch = async (id: string) => {
    if (watchBusy) return;
    setWatchBusy(true);
    try {
      await revokeWatchShareLink(id);
      const { links } = await fetchWatchShareLinks();
      setWatchLinks(links);
      showFeedback("ok", tr("已撤销该围观链接，对方页面会立即断开"));
    } catch (err) {
      showFeedback("err", err instanceof Error ? err.message : String(err));
    } finally {
      setWatchBusy(false);
    }
  };

  const handleToggleGrantBox = () => {
    if (grantBoxOpen) {
      setGrantBoxOpen(false);
      return;
    }
    setGrantBoxOpen(true);
    setGrantLink(null);
    setQrDataUrl(null);
    setGrantIssuedAt(null);
    void issueGrant(true);
  };

  const remote = data.remote;
  const online = remote.on && remote.status === "online";
  const login = data.login;
  const loginVerifyUrl = login.verificationUriComplete || login.verificationUri;
  const remoteBase = watchBase === "relay" && remote.origin ? remote.origin : window.location.origin;
  const orgUnaddedOptions = orgState.list
    .filter((m) => !data.sharedUsers.some((s) => s.uid === m.uid))
    .map((m) => ({ value: m.uid, label: m.name, sub: m.email }));

  return (
    <div className="rmc-root">
      {feedback && (
        <div className={`set-banner rmc-banner${feedback.kind === "err" ? " error" : ""}`} role={feedback.kind === "err" ? "alert" : "status"}>
          <span>{feedback.text}</span>
          <button type="button" className="rmc-banner-x" onClick={() => setFeedback(null)} aria-label={tr("关闭")}>×</button>
        </div>
      )}

      {/* 卡片 1：Radius 账号 */}
      <section className="rmc-card">
        <div className="rmc-card-head">
          <div className="rmc-card-title"><CloudIcon size={15} /><span>{tr("Radius 账号")}</span></div>
          <span className={`rmc-tag${data.signedIn ? " ok" : ""}`}>{data.signedIn ? tr("已登录") : tr("未登录 · 可选")}</span>
        </div>

        {!data.signedIn ? (
          <>
            <p className="rmc-desc">{tr("不登录时为纯本地模式，不连接任何云端；登录后可远程访问本机或连接他人共享的设备。")}</p>
            <div className="rmc-actions">
              <button
                type="button"
                className="btn primary"
                disabled={login.active || busy !== null}
                onClick={() => void run("login-browser", () => runRemoteAction(startRemoteLogin("browser")))}
              >
                {tr("使用浏览器登录")}
              </button>
              <button
                type="button"
                className="btn"
                disabled={login.active || busy !== null}
                onClick={() => void run("login-device", () => runRemoteAction(startRemoteLogin("device")))}
              >
                {tr("使用设备码登录")}
              </button>
            </div>

            {login.active && (
              <div className="rmc-subbox">
                <div className="rmc-subbox-head">
                  <span>{login.method === "device" ? tr("设备码登录进行中") : tr("浏览器登录进行中，请在浏览器完成授权")}</span>
                  <button
                    type="button"
                    className="set-mini-btn"
                    onClick={() => void run("cancel-login", () => runRemoteAction(cancelRemoteLogin()))}
                  >
                    {tr("取消")}
                  </button>
                </div>
                {login.method === "device" && login.userCode && (
                  <div className="rmc-subbox-body">
                    <div className="rmc-code-row">
                      <code className="rmc-user-code">{login.userCode}</code>
                      <button type="button" className="btn" onClick={() => void copyValue("code", login.userCode || "")}>
                        {copiedKey === "code" ? tr("已复制") : tr("复制")}
                      </button>
                      {loginVerifyUrl && (
                        <a className="btn" href={loginVerifyUrl} target="_blank" rel="noreferrer">
                          {tr("打开验证页面")}<ExternalLinkIcon size={12} />
                        </a>
                      )}
                    </div>
                    <div className="rmc-hint">{tr("在任意设备的浏览器打开验证链接并输入此代码。")}</div>
                  </div>
                )}
                {login.method === "browser" && login.authUrl && (
                  <div className="rmc-subbox-body">
                    <div className="rmc-hint">{tr("若浏览器未自动弹出，可手动打开授权链接：")}</div>
                    <div className="rmc-actions" style={{ marginTop: 0 }}>
                      <a className="btn" href={login.authUrl} target="_blank" rel="noreferrer">{tr("打开登录页面")}</a>
                      <button type="button" className="btn" onClick={() => void copyValue("authUrl", login.authUrl || "")}>{tr("复制链接")}</button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {login.error && !login.active && (
              <div className="set-banner error rmc-banner" role="alert">
                <span>{login.error}</span>
                <button
                  type="button"
                  className="rmc-banner-x"
                  onClick={() => void runRemoteAction(cancelRemoteLogin()).catch((e) => { void e; })}
                >
                  ×
                </button>
              </div>
            )}
          </>
        ) : (
          data.user && (
            <div className="rmc-account-row">
              <span className="rmc-avatar">{(data.user.name || "U").slice(0, 1).toUpperCase()}</span>
              <div className="rmc-account-info">
                <div className="rmc-account-name">{data.user.name}</div>
                <div className="rmc-mono-sub" title={data.user.principal}>
                  {data.user.email ? `${data.user.email} · ` : ""}{data.user.principal}
                </div>
              </div>
              <button
                type="button"
                className="btn"
                disabled={busy !== null}
                onClick={() => void run("logout", () => runRemoteAction(logoutRadius()))}
              >
                {tr("退出登录")}
              </button>
            </div>
          )
        )}
      </section>

      {/* 卡片 2：本机远程访问（开关 + 公网地址 + 我的设备二维码） */}
      {data.signedIn && (
        <section className="rmc-card">
          <div className="rmc-card-head">
            <div className="rmc-card-title"><ShieldIcon size={15} /><span>{tr("本机远程访问")}</span></div>
            <div className="rmc-head-status">
              {online && <span className="rmc-tag ok">{tr("在线")}</span>}
              {remote.on && remote.status === "connecting" && <span className="rmc-tag">{tr("连接中…")}</span>}
              {remote.status === "offline" && <span className="rmc-tag warn">Offline</span>}
              <div className="set-switch-row">
                <button
                  type="button"
                  role="switch"
                  aria-checked={remote.on}
                  aria-label={tr("允许远程访问本机")}
                  className={`set-switch${remote.on ? " on" : ""}`}
                  disabled={busy !== null}
                  onClick={() => void run("toggle-remote", () => runRemoteAction(setRemoteEnabled(!remote.on)))}
                >
                  <span className="set-switch-knob" />
                </button>
                <span className="set-switch-text">{remote.on ? tr("开") : tr("关")}</span>
              </div>
            </div>
          </div>
          <p className="rmc-desc">{tr("开启后，本机主动向 Radius 建立出站加密隧道；其他授权设备可通过公网地址访问本机，无需公网 IP 或端口映射。")}</p>

          {remote.status === "offline" && remote.problem && (
            <div className="set-banner warn rmc-banner">{remote.problem}（{tr("正在后台自动重连")}）</div>
          )}

          {online && remote.origin && (
            <div className="rmc-subrow">
              <div className="rmc-label-row">
                <span className="rmc-label">{tr("本机公网地址")}</span>
                <span className="rmc-hint">{tr("已授权设备可直接访问")}</span>
              </div>
              <div className="rmc-url-row">
                <code className="rmc-url" title={remote.origin}>{remote.origin}</code>
                <button type="button" className="btn" onClick={() => void copyValue("origin", remote.origin || "")}>
                  {copiedKey === "origin" ? tr("已复制") : tr("复制")}
                </button>
                <a className="btn" href={remote.origin} target="_blank" rel="noopener noreferrer">{tr("打开")}</a>
              </div>
              <p className="rmc-hint">{tr("未登录授权的设备直接打开此地址会被网关拦截（401），请让其他设备用下方的登录二维码扫码进入。")}</p>
            </div>
          )}

          {online && (
            <div className="rmc-subrow">
              <div className="rmc-label-row">
                <span className="rmc-label">{tr("我的设备扫码登录（含终端，仅限本人设备）")}</span>
              </div>
              <div className="rmc-actions" style={{ marginTop: 8 }}>
                <button type="button" className="btn" disabled={genLinkBusy} onClick={handleToggleGrantBox}>
                  {grantBoxOpen ? tr("收起二维码") : tr("显示登录二维码 / 链接")}
                </button>
                {grantBoxOpen && (
                  <button type="button" className="btn" disabled={genLinkBusy} onClick={() => void issueGrant(true)}>
                    {tr("立即刷新")}
                  </button>
                )}
              </div>
              {grantBoxOpen && (
                <div className="rmc-qr-layout">
                  <div className="rmc-qr-frame">
                    {qrDataUrl
                      ? <img src={qrDataUrl} width={156} height={156} alt={tr("远程登录二维码")} />
                      : <span className="rmc-hint">{tr("正在生成…")}</span>}
                  </div>
                  <div className="rmc-qr-info">
                    <div className="rmc-label">{tr("用手机自带相机扫码（不要用微信内置浏览器）")}</div>
                    <p className="rmc-hint">{tr("二维码每 40 秒自动换新，扫到的始终是 60 秒有效期内的票据；登录后凭证有效 12 小时。")}</p>
                    <div className="rmc-timer">
                      {grantIssuedAt
                        ? tr("距下次刷新 {sec}s", { sec: Math.max(0, 40 - Math.floor((nowTick - grantIssuedAt) / 1000)) })
                        : tr("正在准备…")}
                    </div>
                    {grantLink && (
                      <div className="rmc-input-row">
                        <input type="text" readOnly value={grantLink} onFocus={(e) => e.target.select()} aria-label={tr("远程打开链接")} />
                        <button type="button" className="btn" onClick={() => void copyValue("grantLink", grantLink)}>
                          {copiedKey === "grantLink" ? tr("已复制") : tr("复制")}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* 卡片 3：分享给别人（只读围观） */}
      <section className="rmc-card">
        <div className="rmc-card-head">
          <div className="rmc-card-title"><UsersIcon size={15} /><span>{tr("分享给别人（只读围观）")}</span></div>
          <span className="rmc-tag">{tr("不能发言或开终端")}</span>
        </div>
        <p className="rmc-desc">{tr("朋友只能实时观看指定会话的对话与输出，看不到你的其它会话；可随时撤销。")}</p>

        <div className="rmc-field-block">
          <div className="rmc-label">{tr("选择会话")}</div>
          <SettingSelect
            value={watchSel}
            ariaLabel={tr("选择会话")}
            searchable
            placeholder={tr("选择会话")}
            options={watchSessions.map((s) => ({ value: s.file, label: s.title || s.name || s.id }))}
            onChange={setWatchSel}
          />
        </div>

        <div className="rmc-field-grid">
          <div className="rmc-field-block" style={{ marginBottom: 0 }}>
            <div className="rmc-label">{tr("有效期")}</div>
            <SettingSelect
              value={String(watchTtl)}
              ariaLabel={tr("有效期")}
              options={[
                { value: "1", label: tr("1 小时") },
                { value: "24", label: tr("24 小时") },
                { value: "72", label: tr("3 天") },
                { value: "168", label: tr("7 天") },
              ]}
              onChange={(v) => setWatchTtl(Number(v))}
            />
          </div>
          {remote.origin && remote.on && (
            <div className="rmc-field-block" style={{ marginBottom: 0 }}>
              <div className="rmc-label">{tr("链接地址")}</div>
              <SettingSelect
                value={watchBase}
                ariaLabel={tr("链接地址")}
                options={[
                  { value: "relay", label: tr("Radius 公网地址") },
                  { value: "local", label: tr("本机 / 局域网地址") },
                ]}
                onChange={(v) => setWatchBase(v as "local" | "relay")}
              />
            </div>
          )}
        </div>

        <div className="rmc-actions">
          <button type="button" className="btn primary" disabled={watchBusy || !watchSel} onClick={() => void handleCreateWatch()}>
            {watchBusy ? tr("处理中…") : tr("生成并复制只读链接")}
          </button>
        </div>

        {watchCreated && (
          <div className="rmc-url-row" style={{ marginTop: 10 }}>
            <code className="rmc-url" title={`${remoteBase}${watchCreated.urlPath}`}>{remoteBase}{watchCreated.urlPath}</code>
            <button type="button" className="btn" onClick={() => void copyValue("watchUrl", `${remoteBase}${watchCreated.urlPath}`)}>
              {copiedKey === "watchUrl" ? tr("已复制") : tr("复制链接")}
            </button>
          </div>
        )}

        {watchLinks.length > 0 && (
          <div className="rmc-list">
            {watchLinks.map((item) => {
              const s = watchSessions.find((x) => x.file === item.sessionFile);
              const active = item.viewers > 0;
              return (
                <div key={item.id} className="rmc-row">
                  <div className="rmc-row-main">
                    <div className="rmc-row-title">
                      <span>{s ? s.title || s.name : tr("已分享会话")}</span>
                      <span className={`rmc-viewers${active ? " on" : ""}`}>
                        {active ? `● ${tr("{n} 人正在看", { n: item.viewers })}` : tr("暂无观众")}
                      </span>
                    </div>
                    <div className="rmc-hint">{tr("有效至 {time}", { time: new Date(item.expiresAt).toLocaleString() })}</div>
                  </div>
                  <button type="button" className="btn" disabled={watchBusy} onClick={() => void handleRevokeWatch(item.id)}>{tr("撤销此链接")}</button>
                </div>
              );
            })}
          </div>
        )}

        <details className="rmc-details">
          <summary className="rmc-details-summary">
            {tr("允许通过公网网关访问的人（白名单）")}{data.signedIn && data.sharedUsers.length > 0 ? ` · ${data.sharedUsers.length}` : ""}
          </summary>
          <p className="rmc-hint" style={{ marginTop: 8 }}>
            {data.signedIn
              ? tr("朋友用自己的 Radius 账号打开公网链接前需先在这里放行；进门后服务端仍强制只读。你自己的手机扫码登录后不受此限。")
              : tr("登录 Radius 后可配置允许通过公网网关访问的用户；不登录时本机链接可直接使用。")}
          </p>
          {data.signedIn && (
            <div className="rmc-field-block" style={{ marginTop: 10, marginBottom: 0 }}>
              {data.sharedUsers.length > 0 && (
                <div className="rmc-chip-row" style={{ marginBottom: 10 }}>
                  {data.sharedUsers.map((u) => (
                    <span key={u.uid} className="rmc-chip">
                      <span>{u.name}</span>
                      <button
                        type="button"
                        className="rmc-chip-x"
                        aria-label={tr("移除 {name}", { name: u.name })}
                        onClick={() => void run(`rm-${u.uid}`, () => runRemoteAction(removeRemoteShare(u.uid)), tr("已移除并同步名单"))}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="rmc-field-block">
                <div className="rmc-label">{tr("从组织成员添加")}</div>
                {orgState.error ? (
                  <div className="rmc-hint">{orgState.error} <button type="button" className="rm-link-btn" onClick={() => void loadOrgMembers()}>{tr("重试")}</button></div>
                ) : (
                  <SettingSelect
                    value=""
                    ariaLabel={tr("组织成员")}
                    searchable
                    placeholder={orgState.loading ? tr("正在读取…") : orgUnaddedOptions.length ? tr("选择成员添加…") : tr("暂无可添加成员")}
                    options={orgUnaddedOptions}
                    onChange={(uid) => {
                      const m = orgState.list.find((x) => x.uid === uid);
                      if (m) void run(`org-${uid}`, () => runRemoteAction(addRemoteShare({ uid: m.uid, name: m.name })), tr("已添加 {name}", { name: m.name }));
                    }}
                  />
                )}
              </div>
              <div className="rmc-field-block" style={{ marginBottom: 0 }}>
                <div className="rmc-label">{tr("或粘贴用户 ID / 分享名片")}</div>
                <div className="rmc-input-row">
                  <input
                    type="text"
                    placeholder={tr("粘贴对方的 usr_… ID")}
                    value={shareText}
                    onChange={(e) => setShareText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && shareText.trim()) {
                        e.preventDefault();
                        void run("add-share", async () => {
                          await runRemoteAction(addRemoteShare({ text: shareText }));
                          setShareText("");
                        }, tr("已添加并同步名单"));
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn"
                    disabled={busy !== null || !shareText.trim()}
                    onClick={() => void run("add-share", async () => {
                      await runRemoteAction(addRemoteShare({ text: shareText }));
                      setShareText("");
                    }, tr("已添加并同步名单"))}
                  >
                    {tr("添加")}
                  </button>
                </div>
              </div>
            </div>
          )}
        </details>
      </section>

      {/* 卡片 4：共享给我的设备（去控制别人） */}
      {data.signedIn && (
        <section className="rmc-card">
          <div className="rmc-card-head">
            <div className="rmc-card-title"><GlobeIcon size={15} /><span>{tr("共享给我的设备（我去控制别人）")}</span></div>
            <button type="button" className="set-mini-btn rmc-refresh-btn" disabled={devState.loading} onClick={() => void loadDevices()}>
              <RefreshIcon size={12} />{tr("刷新")}
            </button>
          </div>
          <p className="rmc-desc">{tr("点「连接并控制」在新标签页打开对方的 piweb，所有命令都在对方机器上执行。")}</p>

          {devState.error ? (
            <div className="set-banner error rmc-banner">{devState.error}</div>
          ) : devState.loading && devState.list.length === 0 ? (
            <div className="rmc-hint rmc-pad">{tr("正在加载设备列表…")}</div>
          ) : devState.list.length === 0 ? (
            <div className="rmc-hint rmc-pad">{tr("暂无自己的其他设备或他人共享的设备")}</div>
          ) : (
            <div className="rmc-list" style={{ marginTop: 4 }}>
              {devState.list.map((dev) => {
                const key = `${dev.organization}:${dev.server}`;
                const canOpen = dev.status === "online";
                return (
                  <div key={key} className="rmc-row">
                    <div className="rmc-row-main">
                      <div className="rmc-row-title">
                        <span>{dev.name}</span>
                        <span className={`rmc-viewers${canOpen ? " on" : ""}`}>
                          {canOpen ? `● ${tr("在线")}` : dev.status === "offline" ? tr("离线") : tr("未知")}
                        </span>
                      </div>
                      <div className="rmc-hint">{dev.organizationName} · {dev.shared ? tr("共享给我") : tr("我的设备")}</div>
                    </div>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={!canOpen || openingKey !== null}
                      onClick={() => void handleOpenDevice(dev)}
                    >
                      {openingKey === key ? tr("授权中…") : tr("连接并控制")}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
