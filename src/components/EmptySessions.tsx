import { useEffect, useRef, useState } from "react";
import type { PiStatus } from "../api";
import { copyToClipboard } from "../clipboard";
import { formatSessionsPath } from "../appHelpers";
import { useT } from "../i18n";
import { CheckIcon, CopyIcon, PlusIcon, TerminalIcon } from "./Icons";

function CopyLabel({ copied, label, doneLabel }: { copied: boolean; label: string; doneLabel: string }) {
  return (
    <>
      {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
      {label && <span>{copied ? doneLabel : label}</span>}
    </>
  );
}

interface EmptySessionsProps {
  piStatus: PiStatus | null;
  sessionsRoot: string | null;
  homeDir: string | null;
  onNewSession: () => void;
}

/** 无任何会话时的首次使用引导：区分未安装 pi、检测中与已安装 pi 但尚无会话三种情况 */
export function EmptySessions({ piStatus, sessionsRoot, homeDir, onNewSession }: EmptySessionsProps) {
  const tr = useT();
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  useEffect(
    () => () => {
      for (const t of timersRef.current) clearTimeout(t);
      timersRef.current = [];
    },
    [],
  );

  async function copyText(text: string, which: "cmd" | "path") {
    if (!text || !(await copyToClipboard(text))) return;
    if (which === "cmd") setCopiedCmd(true);
    else setCopiedPath(true);
    const timer = setTimeout(() => {
      if (which === "cmd") setCopiedCmd(false);
      else setCopiedPath(false);
    }, 2000);
    timersRef.current.push(timer);
  }

  if (!piStatus) {
    return (
      <div className="placeholder">
        <div className="empty-sessions" role="status">
          <p className="empty-sessions-desc">{tr("正在检测 pi 环境…")}</p>
        </div>
      </div>
    );
  }

  if (!piStatus.available) {
    return (
      <div className="placeholder">
        <div className="empty-sessions">
          <h2 className="empty-sessions-title">{tr("还没有会话，且未检测到 pi")}</h2>
          <p className="empty-sessions-desc">
            {tr("piweb 已启动，但尚未找到可用的 pi。请按上方提示安装 pi，或设置 PIWEB_PI_BIN 后点击「重新检测」。")}
          </p>
          {sessionsRoot && (
            <div className="empty-sessions-path" title={sessionsRoot}>
              <span>{tr("会话目录：")}</span>
              <code>{formatSessionsPath(sessionsRoot, homeDir)}</code>
            </div>
          )}
        </div>
      </div>
    );
  }

  const displayPath = sessionsRoot ? formatSessionsPath(sessionsRoot, homeDir) : null;
  const title = piStatus.version
    ? tr("pi 已安装（{version}），当前还没有会话", { version: `v${piStatus.version}` })
    : tr("pi 已安装，当前还没有会话");

  return (
    <div className="placeholder">
      <div className="empty-sessions" role="status">
        <h2 className="empty-sessions-title">{title}</h2>
        <p className="empty-sessions-desc">{tr("pi 环境正常，只是还没有创建过任何会话。通过以下任一方式发送第一条消息即可开始：")}</p>

        <div className="empty-sessions-options">
          <div className="empty-sessions-option">
            <div className="empty-sessions-option-head">
              <strong>{tr("方式一：直接在 piweb 中开始（推荐）")}</strong>
            </div>
            <p>{tr("点击下方按钮新建会话，在输入框发送第一条消息后会自动保存会话记录。")}</p>
            <button type="button" className="btn primary" onClick={onNewSession}>
              <PlusIcon size={14} />
              {tr("新建会话")}
            </button>
          </div>

          <div className="empty-sessions-option">
            <div className="empty-sessions-option-head">
              <strong>{tr("方式二：在终端中运行 pi")}</strong>
            </div>
            <p>{tr("在终端进入项目目录后运行 pi，完成登录并发送一条消息；新会话会自动出现在左侧列表中，无需刷新页面。")}</p>
            <div className="pi-banner-cmd empty-sessions-cmd">
              <TerminalIcon size={14} />
              <code>pi</code>
              <button
                type="button"
                className="pi-banner-copy"
                onClick={() => void copyText("pi", "cmd")}
                title={tr("复制 pi 命令")}
              >
                <CopyLabel copied={copiedCmd} label={tr("复制")} doneLabel={tr("已复制")} />
              </button>
            </div>
          </div>
        </div>

        {displayPath && (
          <div className="empty-sessions-path" title={sessionsRoot ?? undefined}>
            <span>{tr("会话目录：")}</span>
            <code>{displayPath}</code>
            <button
              type="button"
              className="pi-banner-copy"
              onClick={() => void copyText(sessionsRoot ?? "", "path")}
              title={tr("复制会话目录路径")}
              aria-label={tr("复制会话目录路径")}
            >
              <CopyLabel copied={copiedPath} label="" doneLabel="" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
