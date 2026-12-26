import { execFile } from "node:child_process";

const PROBE_TTL_MS = 3000;
const PROBE_TIMEOUT_MS = 5000;

/** 最近一次探测结果；`checkedAt` 也用于短 TTL 缓存，避免前端轮询反复起探针进程 */
let cache = null;
let inflight = null;

function parseVersion(text) {
  const m = String(text ?? "").match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/);
  return m ? m[0] : null;
}

/**
 * 把 pi 缺失/启动失败错误转成可直接展示给用户的文案。
 * 同时用于检测接口、host_error 事件和需要有具体错误码的接口响应。
 */
export function piUnavailableMessage(bin, err) {
  const name = bin || "pi";
  const code = err?.code;
  if (code === "ENOENT") {
    return `未找到 pi 可执行文件「${name}」。请先安装 pi CLI，并确保 pi 在 PATH 中，或通过环境变量 PIWEB_PI_BIN 指定 pi 的路径。`;
  }
  if (code === "EACCES") {
    return `pi 可执行文件「${name}」没有执行权限。请检查文件权限，或通过环境变量 PIWEB_PI_BIN 指定正确的路径。`;
  }
  const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : "";
  const detail = (stderr || String(err?.message ?? "")).trim();
  if (typeof code === "number") {
    return `pi 运行失败（${name}，退出码 ${code}）${detail ? `：${detail}` : "。"}`;
  }
  if (err?.killed) return `pi 执行超时（${name}）。`;
  return detail ? `无法启动 pi（${name}）：${detail}` : `无法启动 pi（${name}）。`;
}

function probeVersion(bin) {
  return new Promise((resolve) => {
    execFile(
      bin,
      ["--version"],
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          resolve({ error, version: null });
          return;
        }
        resolve({ error: null, version: parseVersion(`${stdout ?? ""}\n${stderr ?? ""}`) });
      },
    );
  });
}

/** 实时探测 `bin --version`；默认短 TTL 缓存，force 时强制重新探测 */
export async function probePiStatus(bin, { force = false, ttlMs = PROBE_TTL_MS } = {}) {
  const now = Date.now();
  if (!force && cache && cache.bin === bin && now - cache.checkedAt < ttlMs) return cache;
  if (inflight) return inflight;
  inflight = probeVersion(bin)
    .then(({ error, version }) => {
      cache = error
        ? {
            available: false,
            bin,
            version: null,
            error: piUnavailableMessage(bin, error),
            checkedAt: Date.now(),
          }
        : {
            available: true,
            bin,
            version,
            error: null,
            checkedAt: Date.now(),
          };
      return cache;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** RPC host spawn 失败时立即刷新缓存，避免状态接口仍返回过期的「可用」结果 */
export function markPiUnavailable(bin, err) {
  cache = {
    available: false,
    bin,
    version: null,
    error: piUnavailableMessage(bin, err),
    checkedAt: Date.now(),
  };
  return cache;
}
