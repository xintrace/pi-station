import { useEffect, useState } from "react";
import { useT } from "../i18n";

type ConfirmOptions = { danger?: boolean };
type ConfirmRequest = { message: string; options?: ConfirmOptions; resolve: (ok: boolean) => void };

let listener: ((req: ConfirmRequest) => void) | null = null;

/**
 * 应用内确认框。替代阻塞式 window.confirm，避免在嵌入/自动化环境中
 * 原生对话框无法关闭时页面整体卡死。
 */
export function askConfirm(message: string, options?: ConfirmOptions): Promise<boolean> {
  if (!listener) return Promise.resolve(window.confirm(message));
  return new Promise<boolean>((resolve) => {
    listener?.({ message, options, resolve });
  });
}

export function ConfirmHost() {
  const tr = useT();
  const [request, setRequest] = useState<ConfirmRequest | null>(null);

  useEffect(() => {
    listener = (req) => {
      setRequest((prev) => {
        // 前一个未决请求默认取消，避免悬挂
        prev?.resolve(false);
        return req;
      });
    };
    return () => {
      listener = null;
    };
  }, []);

  if (!request) return null;

  function settle(ok: boolean) {
    const req = request;
    setRequest(null);
    req?.resolve(ok);
  }

  return (
    <div
      className="confirm-backdrop app-confirm-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) settle(false);
      }}
    >
      <div className="confirm-box" role="alertdialog" aria-modal="true" aria-label={tr("确认操作")}>
        <div className="confirm-title">{tr("确认操作")}</div>
        <div className="confirm-desc">{request.message}</div>
        <div className="confirm-actions">
          <button type="button" className="confirm-btn" onClick={() => settle(false)}>
            {tr("取消")}
          </button>
          <button
            type="button"
            className={"confirm-btn" + (request.options?.danger ? " danger" : "")}
            onClick={() => settle(true)}
          >
            {tr("确定")}
          </button>
        </div>
      </div>
    </div>
  );
}
