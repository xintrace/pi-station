import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PI_PKG = "@earendil-works/pi-coding-agent";
const STATION_PKG = "@xintrace/piweb";
const LATEST_TTL_OK = 10 * 60 * 1000;

// 只缓存远端 npm 查询结果；本地已安装版本每次实时读取，避免升级后仍显示旧版本
let latestCache = null;
let inflight = null;

function parseVersion(v) {
  const m = String(v ?? "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? null };
}

/** latest 是否严格高于 current（非法版本号返回 false） */
export function isNewerVersion(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  if (a.patch !== b.patch) return a.patch > b.patch;
  if (a.pre === b.pre) return false;
  if (!a.pre) return true;
  if (!b.pre) return false;
  return a.pre.localeCompare(b.pre, undefined, { numeric: true }) > 0;
}

async function readStationVersion(rootDir) {
  try {
    const pkg = JSON.parse(await readFile(join(rootDir, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

async function execVersion(cmd) {
  try {
    const { stdout } = await execFileAsync(cmd, ["--version"], { timeout: 5000, maxBuffer: 64 * 1024 });
    const m = String(stdout).match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/);
    return m ? m[0] : null;
  } catch {
    return null;
  }
}

async function readPiVersion(agentDir) {
  // 托管安装（install/current-version）是几字节小文件，直接实时读取，不做缓存
  try {
    const v = (await readFile(join(agentDir, "install", "current-version"), "utf8")).trim();
    if (/^\d+\.\d+\.\d+/.test(v)) return v;
  } catch {
    // 非托管安装，继续尝试 CLI
  }
  const candidates = ["pi", join(agentDir, "bin", "pi"), join(homedir(), ".local", "bin", "pi")];
  for (const cmd of candidates) {
    const v = await execVersion(cmd);
    if (v) return v;
  }
  return null;
}

async function fetchLatestVersion(pkg, registry, retries = 1) {
  const base = registry.replace(/\/+$/, "");
  const url = `${base}/${pkg.replace("/", "%2F")}/latest`;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(8000),
        headers: { accept: "application/json" },
      });
      if (res.ok) {
        const data = await res.json();
        if (typeof data?.version === "string" && data.version.trim()) return data.version.trim();
      }
    } catch {
      // 网络抖动时进入重试
    }
    if (attempt < retries) await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

let lastAttemptAt = 0;

function refreshLatest(registry) {
  if (inflight) return inflight;
  lastAttemptAt = Date.now();
  inflight = (async () => {
    const [station, pi] = await Promise.all([
      fetchLatestVersion(STATION_PKG, registry),
      fetchLatestVersion(PI_PKG, registry),
    ]);
    // 失败不覆盖上次成功的结果；全部成功才刷新缓存时间戳
    const allOk = station !== null && pi !== null;
    latestCache = {
      at: allOk ? Date.now() : (latestCache?.at ?? 0),
      station: station ?? latestCache?.station ?? null,
      pi: pi ?? latestCache?.pi ?? null,
    };
    return latestCache;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

function buildEntry(current, latest) {
  return {
    current,
    latest,
    updateAvailable: Boolean(current && latest && isNewerVersion(latest, current)),
  };
}

/**
 * 立即返回本地当前版本与已知最新版本，不阻塞等待 npm 网络请求。
 * 缓存缺失或过期时在后台异步刷新（15 秒节流）；仅显式 force 时同步等待刷新完成。
 */
export async function getVersions(rootDir, agentDir, options = {}) {
  const registry = options.registry || process.env.PIWEB_NPM_REGISTRY || process.env.PI_STATION_NPM_REGISTRY || "https://registry.npmjs.org";
  const force = Boolean(options.force);
  const stale = !latestCache || latestCache.station === null || latestCache.pi === null || Date.now() - latestCache.at >= LATEST_TTL_OK;
  if (force) {
    await refreshLatest(registry);
  } else if (stale && Date.now() - lastAttemptAt > 15_000) {
    void refreshLatest(registry).catch(() => {});
  }

  const [stationCurrent, piCurrent] = await Promise.all([
    readStationVersion(rootDir),
    readPiVersion(agentDir),
  ]);
  return {
    station: buildEntry(stationCurrent, latestCache?.station ?? null),
    pi: buildEntry(piCurrent, latestCache?.pi ?? null),
    checkedAt: Date.now(),
  };
}
