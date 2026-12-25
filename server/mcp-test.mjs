// MCP 服务器「不保存试连测试」：在独立子进程中复用 pi 自带的 MCP 连接运行时试连，带超时强杀与清理。
import { spawn } from "node:child_process";
import { existsSync, realpathSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function mcpConfigFingerprint(config) {
  return stableStringify(config ?? {});
}

/** 校验试连的服务器配置，返回错误字符串或 null（不写文件、不执行 shell） */
export function validateMcpTestConfig(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) return "服务器配置必须是对象";
  const url = config.url;
  const command = config.command;
  if (url !== undefined) {
    if (typeof url !== "string" || !url.trim()) return "url 必须是非空字符串";
    let parsed;
    try { parsed = new URL(url); } catch { return "url 不是合法的 URL"; }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "url 仅支持 http/https 协议";
  } else if (typeof command !== "string" || !command.trim()) {
    return "stdio 服务器必须提供非空 command";
  }
  if (command !== undefined && typeof command !== "string") return "command 必须是字符串";
  if (config.args !== undefined && (!Array.isArray(config.args) || !config.args.every((x) => typeof x === "string"))) {
    return "args 必须是字符串数组";
  }
  if (config.type !== undefined && !["stdio", "http", "streamable-http"].includes(config.type)) {
    return "type 只能是 stdio / http / streamable-http";
  }
  for (const field of ["env", "headers"]) {
    if (config[field] !== undefined) {
      const v = config[field];
      if (!v || typeof v !== "object" || Array.isArray(v) || !Object.values(v).every((x) => typeof x === "string")) {
        return `${field} 必须是字符串值的对象`;
      }
    }
  }
  return null;
}

async function resolvePiDistPath(agentDir, piBin, relativeDistPath) {
  const candidates = [];
  try {
    const ver = readFileSync(join(agentDir, "install", "current-version"), "utf8").trim();
    if (ver) {
      candidates.push(join(agentDir, "install", "releases", ver, "node_modules", "@earendil-works", "pi-coding-agent", "dist", relativeDistPath));
    }
  } catch {}
  const starts = [];
  if (piBin) {
    try { starts.push(dirname(realpathSync(piBin))); } catch {}
  }
  starts.push(dirname(fileURLToPath(import.meta.url)));
  for (const start of starts) {
    let dir = start;
    for (let i = 0; i < 10; i += 1) {
      candidates.push(join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", relativeDistPath));
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error("无法定位 Pi 的 MCP 运行时模块（pi-coding-agent dist）");
}

async function runInChild(payload) {
  const { name, config, cwd, agentDir, piBin } = payload;
  const runtimePath = await resolvePiDistPath(agentDir, piBin, "extensions/mcp/runtime.js");
  const runtime = await import(pathToFileURL(runtimePath).href);
  const { McpServerConnection, McpOAuthCredentialStore, McpServerLog, createDefaultTransport } = runtime;
  const entry = { name: name || "test", config, source: "pi-station-test", scope: "global" };
  const credentials = new McpOAuthCredentialStore();
  const providerToken = (() => {
    let runtimePromise = null;
    return async (provider) => {
      try {
        if (!runtimePromise) {
          runtimePromise = import(pathToFileURL(await resolvePiDistPath(agentDir, piBin, "index.js")).href)
            .then((m) => m.ModelRuntime.create({
              authPath: join(agentDir, "auth.json"),
              modelsPath: join(agentDir, "models.json"),
              refreshOnCreate: false,
            }));
        }
        const rt = await runtimePromise;
        return (await rt.getAuth(provider))?.auth?.apiKey;
      } catch {
        return undefined;
      }
    };
  })();

  const startedAt = Date.now();
  const connection = new McpServerConnection({
    entry,
    cwd: cwd || process.cwd(),
    createTransport: createDefaultTransport,
    credentials,
    providerToken,
    log: new McpServerLog(join(agentDir, "mcp.log")),
    onTools: () => {},
  });
  try {
    const budgetMs = Number(payload.timeoutMs) || 12000;
    let timer = null;
    try {
      await Promise.race([
        connection.getClient(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`连接超时（${Math.round(budgetMs / 1000)} 秒）`)), budgetMs);
        }),
      ]);
    } catch (err) {
      if (connection.state === "connecting" || connection.state === "connected") {
        return {
          ok: false, state: "failed", error: String(err?.message ?? err),
          tools: [], toolCount: 0, latencyMs: Date.now() - startedAt,
        };
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
    const connected = connection.state === "connected";
    let error = null;
    if (!connected) {
      if (connection.error) error = connection.error;
      else error = connection.state === "needs-auth" ? "服务器需要 OAuth 登录授权" : "连接未就绪";
    }
    return {
      ok: connected,
      state: connection.state,
      tools: (connection.tools ?? []).map((t) => t.name).sort(),
      toolCount: (connection.tools ?? []).length,
      resources: Boolean(connection.hasResources),
      error,
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    await connection.close().catch(() => {});
  }
}

function runChildProcess(payload, maxMs = 20000) {
  return new Promise((resolve, reject) => {
    const self = fileURLToPath(import.meta.url);
    const child = spawn(process.execPath, [self, "--runner"], {
      cwd: payload.cwd || process.cwd(),
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill("SIGKILL"); } catch {}
      reject(new Error("MCP 试连进程超时已终止"));
    }, maxMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.length > 2 * 1024 * 1024) out = out.slice(-1024 * 1024);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      err = (err + chunk).slice(-4000);
    });
    child.on("error", (e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const lines = out.trim().split("\n").filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          const parsed = JSON.parse(lines[i]);
          if (parsed && typeof parsed === "object") return resolve(parsed);
        } catch {}
      }
      reject(new Error(`试连子进程异常退出（code=${code}）：${err.trim() || out.trim().slice(-300) || "无输出"}`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

export async function testMcpServerConfig({ name, config, cwd, agentDir, piBin, timeoutMs = 15000 }) {
  const invalid = validateMcpTestConfig(config);
  if (invalid) return { ok: false, state: "invalid", error: invalid, tools: [], toolCount: 0, latencyMs: 0, fingerprint: mcpConfigFingerprint(config), testedAt: Date.now() };
  try {
    const result = await runChildProcess({ name, config, cwd, agentDir, piBin, timeoutMs });
    return { ...result, fingerprint: mcpConfigFingerprint(config), testedAt: Date.now() };
  } catch (e) {
    return {
      ok: false, state: "error", error: String(e?.message ?? e), tools: [], toolCount: 0, latencyMs: 0,
      fingerprint: mcpConfigFingerprint(config), testedAt: Date.now(),
    };
  }
}

// 作为独立子进程运行：从 stdin 读取试连参数，stdout 最后一行输出 JSON 结果
if (process.argv[2] === "--runner") {
  (async () => {
    let raw = "";
    for await (const chunk of process.stdin) {
      raw += chunk.toString("utf8");
      if (raw.length > 256 * 1024) throw new Error("payload too large");
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      throw new Error(`试连参数 JSON 解析失败：${e?.message ?? e}`);
    }
    const result = await runInChild(payload);
    process.stdout.write(JSON.stringify(result) + "\n", () => process.exit(0));
  })().catch((e) => {
    process.stdout.write(JSON.stringify({
      ok: false, state: "error", error: String(e?.message ?? e), tools: [], toolCount: 0, latencyMs: 0,
    }) + "\n", () => process.exit(1));
  });
}
