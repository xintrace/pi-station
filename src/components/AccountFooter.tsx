import { useEffect, useRef, useState } from "react";
import { logoutRadius, openRemoteDevice } from "../api";
import { copyToClipboard } from "../clipboard";
import { useT } from "../i18n";
import { runRemoteAction, useRemoteSnapshot } from "../hooks/useRemote";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloudIcon,
  CopyIcon,
  GlobeIcon,
  LogOutIcon,
  SettingsIcon,
} from "./Icons";

interface AccountFooterProps {
  onOpenSettings: (tab?: "general" | "remote") => void;
}

/**
 * 侧栏左下角账户菜单（方案 A）：
 * - 未登录：显示「设置 + 未登录」胶囊，菜单含「登录 Radius / 开启远程」与「设置」；
 * - 已登录：显示头像、用户名与远程在线状态，菜单含普通设置、远程面板直达、复制分享名片和退出登录。
 * 通过分享链接连进来的非所有者访客只看到普通「设置」入口。
 */
export function AccountFooter({ onOpenSettings }: AccountFooterProps) {
  const tr = useT();
  const { data, restricted } = useRemoteSnapshot();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [linkBusy, setLinkBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    // 捕获阶段拦截 Esc，避免触发全局的中止生成快捷键
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  // 非所有者远程访客，或状态尚未返回时：保留原有的一键「设置」按钮（无布局跳动）
  if (restricted || !data) {
    return (
      <div className="sb-foot">
        <button type="button" className="sb-settings" title={tr("设置 (⌘,)")} onClick={() => onOpenSettings()}>
          <SettingsIcon size={14} />
          <span>{tr("设置")}</span>
        </button>
      </div>
    );
  }

  const online = data.remote.on && data.remote.status === "online";
  const connecting = data.remote.on && data.remote.status === "connecting";

  const handleLogout = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await runRemoteAction(logoutRadius());
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCopyOpenLink = async () => {
    if (!data.user || linkBusy) return;
    setLinkBusy(true);
    setError(null);
    try {
      const { url } = await openRemoteDevice({ organization: data.user.organization, server: data.remote.serverId });
      await copyToClipboard(url);
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 2200);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLinkBusy(false);
    }
  };

  const handleCopyCard = async () => {
    if (!data.principalId || !data.user) return;
    const card = `我的 piweb Radius ID：${data.principalId}（${data.user.name}）`;
    const ok = await copyToClipboard(card);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div className="sb-foot sb-foot-account" ref={rootRef}>
      {open && (
        <div className="sb-account-menu" role="menu">
          {data.signedIn && data.user ? (
            <>
              <div className="sb-account-head">
                <div className="sb-account-head-name">{data.user.name}</div>
                {data.user.email && <div className="sb-account-head-sub">{data.user.email}</div>}
                <div className="sb-account-head-id">{data.user.principal}</div>
              </div>
              <button
                type="button"
                className="sb-menu-item"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  onOpenSettings("general");
                }}
              >
                <span className="sb-menu-l"><SettingsIcon size={14} /><span>{tr("设置")}</span></span>
                <span className="sb-menu-kbd">⌘,</span>
              </button>
              <button
                type="button"
                className="sb-menu-item"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  onOpenSettings("remote");
                }}
              >
                <span className="sb-menu-l"><GlobeIcon size={14} /><span>{tr("远程与设备")}</span></span>
                <span className={`sb-menu-state${online ? " green" : ""}`}>
                  {online ? "Online" : connecting ? tr("连接中") : tr("已关闭")}
                </span>
              </button>
              {online && (
                <button
                  type="button"
                  className="sb-menu-item"
                  role="menuitem"
                  disabled={linkBusy}
                  title={tr("生成一次性授权链接并复制，发给另一台设备打开即可免配置登录访问（含终端）")}
                  onClick={() => void handleCopyOpenLink()}
                >
                  <span className="sb-menu-l">
                    <GlobeIcon size={14} />
                    <span>{linkCopied ? tr("已复制远程打开链接") : linkBusy ? tr("正在生成…") : tr("复制远程打开链接")}</span>
                  </span>
                </button>
              )}
              <button type="button" className="sb-menu-item" role="menuitem" onClick={() => void handleCopyCard()}>
                <span className="sb-menu-l">
                  {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                  <span>{copied ? tr("已复制分享名片") : tr("复制我的分享名片")}</span>
                </span>
              </button>
              <div className="sb-menu-sep" />
              <button
                type="button"
                className="sb-menu-item danger"
                role="menuitem"
                disabled={busy}
                onClick={() => void handleLogout()}
              >
                <span className="sb-menu-l"><LogOutIcon size={14} /><span>{busy ? tr("退出中…") : tr("退出 Radius 登录")}</span></span>
              </button>
              <div className="sb-menu-note">{tr("退出后回到纯本地模式，不影响本地会话和 pi 配置。")}</div>
            </>
          ) : (
            <>
              <div className="sb-account-head">
                <div className="sb-account-head-name">{tr("远程未登录")}</div>
                <div className="sb-account-head-tip">{tr("登录 Radius 后可远程访问本机或连接他人设备")}</div>
              </div>
              <button
                type="button"
                className="sb-menu-item accent"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  onOpenSettings("remote");
                }}
              >
                <span className="sb-menu-l"><CloudIcon size={14} /><span>{tr("登录 Radius 开启远程")}</span></span>
                <ChevronRightIcon size={13} />
              </button>
              <button
                type="button"
                className="sb-menu-item"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  onOpenSettings("general");
                }}
              >
                <span className="sb-menu-l"><SettingsIcon size={14} /><span>{tr("设置")}</span></span>
                <span className="sb-menu-kbd">⌘,</span>
              </button>
              <div className="sb-menu-note">{tr("未登录不影响本地会话、模型配置和工具使用。")}</div>
            </>
          )}
          {error && <div className="sb-menu-note sb-menu-error">{error}</div>}
        </div>
      )}

      {data.signedIn && data.user ? (
        <button
          type="button"
          className={`sb-account${open ? " open" : ""}`}
          onClick={() => {
            setError(null);
            setOpen((v) => !v);
          }}
          aria-haspopup="menu"
          aria-expanded={open}
          title={`${data.user.name}${data.user.email ? ` (${data.user.email})` : ""}\n${online ? tr("已接入 Radius 隧道，其他设备可通过公网地址访问本机；不代表当前有人正在连接") : tr("远程访问开关当前未开启或正在重连")}`}
        >
          <span className="sb-account-av">{(data.user.name || "U").slice(0, 1).toUpperCase()}</span>
          <span className="sb-account-txt">
            <span className="sb-account-name">{data.user.name}</span>
            <span className={`sb-account-sub${online ? " green" : ""}`}>
              {online ? tr("远程访问已开启") : connecting ? tr("远程连接中…") : tr("远程访问未开启")}
            </span>
          </span>
          <ChevronDownIcon size={13} className={open ? "sb-account-caret open" : "sb-account-caret"} />
        </button>
      ) : (
        <button
          type="button"
          className={`sb-account${open ? " open" : ""}`}
          onClick={() => {
            setError(null);
            setOpen((v) => !v);
          }}
          aria-haspopup="menu"
          aria-expanded={open}
          title={tr("设置 (⌘,)")}
        >
          <SettingsIcon size={15} />
          <span className="sb-account-name">{tr("设置")}</span>
          <span className="sb-account-badge">{tr("未登录")}</span>
        </button>
      )}
    </div>
  );
}
