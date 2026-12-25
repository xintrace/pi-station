import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isNewerVersion } from "../server/versions.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("isNewerVersion: 语义化版本比较", () => {
  assert.equal(isNewerVersion("1.2.0", "1.1.9"), true);
  assert.equal(isNewerVersion("2.0.0", "1.9.9"), true);
  assert.equal(isNewerVersion("1.1.1", "1.1.0"), true);
  assert.equal(isNewerVersion("v0.0.5", "0.0.4"), true);
  assert.equal(isNewerVersion("1.1.0", "1.1.0"), false);
  assert.equal(isNewerVersion("1.0.9", "1.1.0"), false);
  assert.equal(isNewerVersion("1.2.0", "1.2.0-beta.1"), true);
  assert.equal(isNewerVersion("1.2.0-beta.1", "1.2.0"), false);
  assert.equal(isNewerVersion("bad", "1.0.0"), false);
  assert.equal(isNewerVersion("1.0.1", null), false);
});

test("GET /api/versions 返回当前版本与更新提示并支持缓存", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-station-ver-"));
  const agentDir = join(temp, "agent");
  await mkdir(join(agentDir, "install"), { recursive: true });
  await writeFile(join(agentDir, "install", "current-version"), "1.2.3\n");

  let latest = { station: "99.0.0", pi: "88.0.0" };
  let hits = 0;
  const registry = createServer((req, res) => {
    hits += 1;
    // 模拟慢速 npm 响应，验证接口不会被远端查询阻塞
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.startsWith("/pi-station/")) {
        res.end(JSON.stringify({ version: latest.station }));
      } else if (req.url?.includes("pi-coding-agent")) {
        res.end(JSON.stringify({ version: latest.pi }));
      } else {
        res.writeHead(404);
        res.end("{}");
      }
    }, 800);
  });
  await new Promise((resolve) => registry.listen(0, "127.0.0.1", resolve));
  const registryPort = registry.address().port;
  t.after(() => registry.close());

  const port = 39167;
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PI_STATION_PORT: String(port),
      PI_STATION_SESSIONS: join(temp, "sessions"),
      PI_CODING_AGENT_DIR: agentDir,
      PI_STATION_NPM_REGISTRY: `http://127.0.0.1:${registryPort}`,
    },
    stdio: "ignore",
  });
  t.after(async () => {
    child.kill();
    await rm(temp, { recursive: true, force: true });
  });

  let healthy = false;
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) {
        healthy = true;
        break;
      }
    } catch {
      // 等待启动
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(healthy, "服务应在 5 秒内启动");

  const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
  // 首次请求不应等待 800ms 的 npm 响应，应立即带回本地版本
  const t0 = Date.now();
  const immediate = await fetch(`${base}/api/versions`).then((r) => r.json());
  assert.ok(Date.now() - t0 < 500, "接口应立即返回，不阻塞等待远端 npm");
  assert.equal(immediate.station.current, pkg.version);
  assert.equal(immediate.pi.current, "1.2.3");

  // 后台预热完成后，下一次请求即可拿到缓存的最新版本
  let first = null;
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 150));
    first = await fetch(`${base}/api/versions`).then((r) => r.json());
    if (first.station.latest !== null && first.pi.latest !== null) break;
  }
  assert.deepEqual(first.station, { current: pkg.version, latest: "99.0.0", updateAvailable: true });
  assert.deepEqual(first.pi, { current: "1.2.3", latest: "88.0.0", updateAvailable: true });
  assert.equal(hits, 2);

  // 缓存命中：不重复请求 registry
  await fetch(`${base}/api/versions`).then((r) => r.json());
  assert.equal(hits, 2);

  // 本地 pi 升级后无需重启或强制刷新，下一次请求立即读到新版本号
  await writeFile(join(agentDir, "install", "current-version"), "1.9.0\n");
  const afterLocalUpgrade = await fetch(`${base}/api/versions`).then((r) => r.json());
  assert.equal(afterLocalUpgrade.pi.current, "1.9.0");
  assert.equal(hits, 2);

  // 强制刷新 + 已是最新
  latest = { station: pkg.version, pi: "1.2.3" };
  const second = await fetch(`${base}/api/versions?force=1`).then((r) => r.json());
  assert.equal(second.station.updateAvailable, false);
  assert.equal(second.pi.updateAvailable, false);
  assert.equal(hits, 4);
});
