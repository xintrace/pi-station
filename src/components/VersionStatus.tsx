import { useEffect, useState } from "react";
import { copyToClipboard } from "../clipboard";
import { useT } from "../i18n";

interface VersionEntry {
  current: string | null;
  latest: string | null;
  updateAvailable: boolean;
}

interface VersionsPayload {
  station: VersionEntry;
  pi: VersionEntry;
  checkedAt: number;
}

const STATION_UPGRADE_CMD = "npm install -g pi-station@latest";
const PI_UPGRADE_CMD = "pi update";

export function VersionStatus() {
  const tr = useT();
  const [data, setData] = useState<VersionsPayload | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const timers: ReturnType<typeof setTimeout>[] = [];

    function loadOnce(attempt: number) {
      fetch("/api/versions", { cache: "no-store" })
        .then((res) => (res.ok ? (res.json() as Promise<VersionsPayload>) : null))
        .then((json) => {
          if (!alive || !json?.station || !json?.pi) return;
          setData(json);
          // 远端 latest 尚未查到（冷启动预热中）时静默补拉，拿到后立即补上更新提示
          if ((json.station.latest === null || json.pi.latest === null) && attempt < 4) {
            const delays = [1500, 3500, 7000, 12000];
            timers.push(setTimeout(() => loadOnce(attempt + 1), delays[attempt] ?? 12000));
          }
        })
        .catch(() => {});
    }

    loadOnce(0);
    return () => {
      alive = false;
      timers.forEach(clearTimeout);
    };
  }, []);

  async function copyCommand(key: string, cmd: string) {
    const ok = await copyToClipboard(cmd);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
    }
  }

  if (!data) return null;

  const renderItem = (key: string, label: string, entry: VersionEntry, cmd: string) => {
    const copied = copiedKey === key;
    return (
      <span className="version-item" key={key}>
        <span className="version-name">{label}</span>
        <span className="version-current">{entry.current ? `v${entry.current}` : tr("未知")}</span>
        {entry.updateAvailable && entry.latest && (
          <button
            type="button"
            className={`version-link ${copied ? "copied" : ""}`}
            title={copied ? tr("已复制升级命令") : tr("点击复制升级命令：{cmd}", { cmd })}
            onClick={() => void copyCommand(key, cmd)}
          >
            {copied ? tr("已复制命令") : tr("可升级至 {version}", { version: entry.latest })}
          </button>
        )}
      </span>
    );
  };

  return (
    <div className="version-status">
      {renderItem("station", "Pi Station", data.station, STATION_UPGRADE_CMD)}
      <span className="version-dot" aria-hidden="true">·</span>
      {renderItem("pi", "pi", data.pi, PI_UPGRADE_CMD)}
    </div>
  );
}
