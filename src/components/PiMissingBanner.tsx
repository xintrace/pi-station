import { useEffect, useRef, useState } from "react";
import type { PiStatus } from "../api";
import { copyToClipboard } from "../clipboard";
import { translateServerError, useT } from "../i18n";
import { AlertIcon, CheckIcon, CopyIcon, RefreshIcon } from "./Icons";

const INSTALL_CMD = "curl -fsSL https://pi.dev/install.sh | sh";

interface PiMissingBannerProps {
  status: PiStatus;
  checking: boolean;
  onRecheck: () => void;
}

/** 未检测到 pi 时展示的全局引导：安装命令、PATH / PIWEB_PI_BIN 提示与重新检测 */
export function PiMissingBanner({ status, checking, onRecheck }: PiMissingBannerProps) {
  const tr = useT();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // ENOENT 时的路径和原因已在标题、安装命令与查找路径中说明，避免重复展示同一段错误
  const diagnostic =
    status.error && !status.error.startsWith("未找到 pi 可执行文件") ? translateServerError(status.error) : "";

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  async function copyCommand() {
    const ok = await copyToClipboard(INSTALL_CMD);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 2000);
  }

  return (
    <div className="pi-banner" role="status" aria-live="polite">
      <AlertIcon size={16} />
      <div className="pi-banner-body">
        <div className="pi-banner-title">{tr("未检测到 pi CLI")}</div>
        <p className="pi-banner-desc">{tr("piweb 需要 pi CLI 才能新建会话和发送消息。请先安装 pi：")}</p>
        <div className="pi-banner-cmd">
          <code>{INSTALL_CMD}</code>
          <button
            type="button"
            className="pi-banner-copy"
            title={copied ? tr("已复制安装命令") : tr("复制安装命令")}
            onClick={() => void copyCommand()}
          >
            {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
            <span>{copied ? tr("已复制") : tr("复制")}</span>
          </button>
        </div>
        <div className="pi-banner-hint">
          {tr("已安装但未检测到？确保 pi 在 PATH 中，或设置环境变量 PIWEB_PI_BIN 指向 pi 的可执行文件后重启 piweb。")}{" "}
          <span className="pi-banner-bin">{tr("当前查找：{bin}", { bin: status.bin })}</span>
        </div>
        {diagnostic && <div className="pi-banner-error">{diagnostic}</div>}
      </div>
      <div className="pi-banner-actions">
        <button type="button" className="btn" onClick={onRecheck} disabled={checking}>
          <RefreshIcon size={12} />
          {checking ? tr("检测中…") : tr("重新检测")}
        </button>
        <a className="btn pi-banner-doc" href="https://pi.dev" target="_blank" rel="noreferrer">
          {tr("安装文档")}
        </a>
      </div>
    </div>
  );
}
