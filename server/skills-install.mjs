import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { isWithin } from "./paths.mjs";

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILL_MD_BYTES = 512 * 1024;
const MAX_SCAN_DEPTH = 6;
const MAX_SCAN_SKILLS = 200;
const MAX_COPY_FILES = 3000;
const MAX_COPY_BYTES = 100 * 1024 * 1024;
const SCAN_TTL_MS = 15 * 60 * 1000;
const MAX_CACHED_SCANS = 8;
const SKIP_NAMES = new Set([".git", ".hg", ".svn", "node_modules"]);

class SkillInstallError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "SkillInstallError";
    this.statusCode = statusCode;
  }
}

function expandHomePath(p) {
  const s = String(p ?? "").trim();
  if (s === "~") return homedir();
  if (s.startsWith("~/")) return join(homedir(), s.slice(2));
  return s;
}

// 与 server.mjs 的 parseFrontmatter 保持一致：解析 name / description 等简单键值
function parseFrontmatter(raw) {
  const text = String(raw ?? "");
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!m) return { data: {}, body: text };
  const data = {};
  let key = null;
  let blockMode = null;
  for (const line of m[1].split(/\r?\n/)) {
    const indent = /^\s/.test(line);
    const trimmed = line.trim();
    if (!indent && trimmed && trimmed.includes(":")) {
      const idx = trimmed.indexOf(":");
      key = trimmed.slice(0, idx).trim();
      let val = trimmed.slice(idx + 1).trim();
      blockMode = val === ">" || val === ">-" || val === "|" || val === "|-" ? val : null;
      if (blockMode) {
        data[key] = "";
        continue;
      }
      if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
        val = val.slice(1, -1);
      }
      data[key] = val;
    } else if (key && indent && trimmed) {
      if (blockMode) data[key] = data[key] ? `${data[key]} ${trimmed}` : trimmed;
      else if (typeof data[key] === "string" && data[key]) data[key] = `${data[key]} ${trimmed}`;
    }
  }
  return { data, body: text.slice(m[0].length) };
}

function normalizeSkillSubpath(p) {
  const s = String(p ?? "").replace(/^\/+/, "");
  if (s === "SKILL.md") return "";
  if (s.endsWith("/SKILL.md")) return s.slice(0, -"/SKILL.md".length);
  return s;
}

function runGitCommand(args, opts) {
  return new Promise((resolvePromise, reject) => {
    execFile("git", args, opts, (err, stdout, stderr) => {
      if (err) {
        const code = err.code;
        if (code === "ENOENT") {
          return reject(new SkillInstallError("未找到 git 命令，请先安装 git", 500));
        }
        const detail = String(stderr || stdout || err.message || "").trim();
        return reject(new SkillInstallError(detail.slice(-1000) || `git 执行失败：${err.message}`, 502));
      }
      resolvePromise({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

// 解析 GitHub 仓库 / tree / blob 链接，或 owner/repo 简写
function parseGitHubSource(input) {
  let raw = String(input ?? "").trim();
  if (!raw) throw new SkillInstallError("请输入 GitHub 仓库地址", 400);
  if (raw.length > 512) throw new SkillInstallError("GitHub 地址过长", 400);
  if (!/^https?:\/\//i.test(raw)) {
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/.*)?$/.test(raw)) {
      raw = `https://github.com/${raw}`;
    } else {
      throw new SkillInstallError("仅支持 GitHub 仓库地址，例如 https://github.com/owner/repo", 400);
    }
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new SkillInstallError("GitHub 地址格式不正确", 400);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new SkillInstallError("仅支持 GitHub 仓库地址，例如 https://github.com/owner/repo", 400);
  }
  const host = u.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") {
    throw new SkillInstallError("仅支持从 github.com 安装技能", 400);
  }
  let parts;
  try {
    parts = u.pathname.split("/").filter(Boolean).map((seg) => decodeURIComponent(seg));
  } catch {
    throw new SkillInstallError("GitHub 地址格式不正确", 400);
  }
  if (parts.length < 2) throw new SkillInstallError("GitHub 地址缺少 owner/repo", 400);
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, "");
  if (
    !/^[A-Za-z0-9_.-]+$/.test(owner) ||
    !/^[A-Za-z0-9_.-]+$/.test(repo) ||
    owner.startsWith(".") ||
    repo.startsWith(".")
  ) {
    throw new SkillInstallError("GitHub 地址格式不正确", 400);
  }
  let branch = null;
  let subpath = "";
  let treePath = "";
  if (parts[2] === "tree" || parts[2] === "blob") {
    if (!parts[3]) throw new SkillInstallError("GitHub 链接缺少分支名", 400);
    branch = parts[3];
    if (branch.startsWith("-")) throw new SkillInstallError("GitHub 链接缺少分支名", 400);
    // blob 链接直接指向 SKILL.md 时，取其所在目录
    subpath = normalizeSkillSubpath(parts.slice(4).join("/"));
    treePath = [branch, ...parts.slice(4)].join("/");
  } else if (parts.length > 2) {
    throw new SkillInstallError("不支持的 GitHub 链接格式，请使用仓库地址或 /tree/分支/子目录 链接", 400);
  }
  if (subpath.includes("..") || subpath.startsWith("/")) {
    throw new SkillInstallError("GitHub 地址格式不正确", 400);
  }
  return {
    cloneUrl: `https://github.com/${owner}/${repo}.git`,
    owner,
    repo,
    branch,
    subpath,
    treePath,
    label: `${owner}/${repo}${branch ? `#${branch}` : ""}${subpath ? `/${subpath}` : ""}`,
  };
}

async function realDirSafe(p) {
  const real = await realpath(p).catch(() => null);
  if (!real) return null;
  const st = await stat(real).catch(() => null);
  return st?.isDirectory() ? real : null;
}

async function resolveCloneScanRoot(cloneDir, subpath) {
  const cloneReal = await realpath(cloneDir).catch(() => cloneDir);
  if (!subpath) return cloneReal;
  const target = resolve(cloneDir, subpath);
  const real = await realDirSafe(target);
  return real && isWithin(cloneReal, real) ? real : null;
}

async function cloneRepo(parsed, parentDir) {
  const dir = await mkdtemp(join(parentDir, "piweb-skill-"));
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1" };
  const clone = async (branch) => {
    const args = ["clone", "--depth", "1", "--no-tags", "--single-branch"];
    if (branch) args.push("--branch", branch);
    args.push("--", parsed.cloneUrl, dir);
    await runGitCommand(args, { env, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
  };
  let subpath = parsed.subpath;
  try {
    await clone(parsed.branch);
  } catch (firstErr) {
    if (!parsed.branch) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw firstErr;
    }
    const entries = await readdir(dir).catch(() => []);
    for (const name of entries) await rm(join(dir, name), { recursive: true, force: true }).catch(() => {});
    // 通过远端分支列表匹配 /tree/ 后的完整路径，兼容分支名包含 / 的情况
    let matched = null;
    try {
      const { stdout } = await runGitCommand(["ls-remote", "--heads", "--", parsed.cloneUrl], {
        env,
        timeout: 30000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const heads = stdout
        .split(/\r?\n/)
        .map((line) => line.split("\t")[1] || "")
        .filter((ref) => ref.startsWith("refs/heads/"))
        .map((ref) => ref.slice("refs/heads/".length));
      for (const name of heads) {
        if (parsed.treePath === name || parsed.treePath.startsWith(`${name}/`)) {
          if (!matched || name.length > matched.length) matched = name;
        }
      }
    } catch {}
    if (!matched) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw firstErr;
    }
    try {
      await clone(matched);
    } catch {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw firstErr;
    }
    subpath = normalizeSkillSubpath(parsed.treePath.slice(matched.length));
  }
  const scanRoot = await resolveCloneScanRoot(dir, subpath);
  if (!scanRoot) {
    const missing = subpath || parsed.subpath || parsed.treePath;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new SkillInstallError(`仓库中不存在路径：${missing}`, 400);
  }
  return { dir, scanRoot };
}

async function readSkillMeta(dir, relativePath, seen) {
  const file = join(dir, "SKILL.md");
  const st = await stat(file).catch(() => null);
  if (!st?.isFile()) return null;
  const fallbackName = basename(dir);
  const base = { relative: relativePath, name: fallbackName, description: "", valid: false, error: null };
  if (st.size > MAX_SKILL_MD_BYTES) {
    return { ...base, error: "SKILL.md 超过 512KB 上限" };
  }
  const raw = await readFile(file, "utf8").catch(() => null);
  if (raw === null) return { ...base, error: "无法读取 SKILL.md" };
  const fm = parseFrontmatter(raw);
  const declared = typeof fm.data.name === "string" ? fm.data.name.trim() : "";
  const name = declared || fallbackName;
  const description = typeof fm.data.description === "string" ? fm.data.description.trim() : "";
  let error = null;
  if (!declared) error = "frontmatter 缺少 name 字段";
  else if (!SKILL_NAME_RE.test(name)) error = "技能名需为小写字母、数字和连字符，且不超过 64 个字符";
  else if (!description) error = "frontmatter 缺少 description 字段";
  else if (seen.has(name)) error = `技能名「${name}」与 ${seen.get(name)} 重复`;
  if (!error) seen.set(name, relativePath);
  return { relative: relativePath, name, description, valid: !error, error };
}

// 递归查找包含 SKILL.md 的技能目录；找到后不再向下遍历
async function scanSkillDir(root) {
  const rootReal = await realDirSafe(root);
  if (!rootReal) throw new SkillInstallError("技能目录不存在", 400);
  const results = [];
  const seen = new Map();
  async function walk(dir, depth) {
    if (depth > MAX_SCAN_DEPTH || results.length >= MAX_SCAN_SKILLS) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    if (entries.length === 0) return;
    const hasSkill = entries.some((e) => e.isFile() && e.name === "SKILL.md");
    if (hasSkill) {
      const rel = relative(rootReal, dir) || ".";
      const meta = await readSkillMeta(dir, rel, seen);
      if (meta) results.push(meta);
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || SKIP_NAMES.has(e.name)) continue;
      await walk(join(dir, e.name), depth + 1);
    }
  }
  await walk(rootReal, 0);
  results.sort((a, b) => a.relative.localeCompare(b.relative));
  return results;
}

async function resolveLocalSkillRoot(rawTarget, cwd) {
  let s = expandHomePath(rawTarget);
  if (!s) throw new SkillInstallError("请输入本地技能目录路径", 400);
  if (s.length > 1024) throw new SkillInstallError("本地路径过长", 400);
  if (!isAbsolute(s)) s = resolve(cwd || homedir(), s);
  const real = await realpath(s).catch(() => null);
  if (!real) throw new SkillInstallError(`本地路径不存在：${rawTarget}`, 400);
  const st = await stat(real).catch(() => null);
  if (st?.isFile()) {
    if (basename(real) !== "SKILL.md") throw new SkillInstallError("本地文件需为 SKILL.md", 400);
    return dirname(real);
  }
  if (!st?.isDirectory()) throw new SkillInstallError("本地路径不是目录", 400);
  return real;
}

async function copySkillTree(src, dst, counters) {
  const entries = await readdir(src, { withFileTypes: true });
  await mkdir(dst, { recursive: true });
  for (const e of entries) {
    if (e.name.startsWith(".piweb-skill-") || SKIP_NAMES.has(e.name)) continue;
    if (e.isSymbolicLink()) continue;
    const s = join(src, e.name);
    const d = join(dst, e.name);
    if (e.isDirectory()) {
      await copySkillTree(s, d, counters);
    } else if (e.isFile()) {
      const st = await stat(s);
      counters.files += 1;
      counters.bytes += st.size;
      if (counters.files > MAX_COPY_FILES) {
        throw new SkillInstallError("技能目录文件数量超过上限（3000 个）", 400);
      }
      if (counters.bytes > MAX_COPY_BYTES) {
        throw new SkillInstallError("技能目录大小超过上限（100MB）", 400);
      }
      await copyFile(s, d);
      await chmod(d, st.mode & 0o777).catch(() => {});
    }
  }
}

function createSkillInstaller({ agentDir, tempRoot = tmpdir() }) {
  // token -> { dir, scanRoot, timer }：远程仓库扫描后缓存克隆目录，安装时直接复用
  const cache = new Map();

  function dropScan(token) {
    const entry = cache.get(token);
    if (!entry) return;
    cache.delete(token);
    if (entry.timer) clearTimeout(entry.timer);
    void rm(entry.dir, { recursive: true, force: true }).catch(() => {});
  }

  function cleanupAllSync() {
    for (const token of [...cache.keys()]) {
      const entry = cache.get(token);
      cache.delete(token);
      if (entry?.timer) clearTimeout(entry.timer);
      try {
        rmSync(entry.dir, { recursive: true, force: true });
      } catch {}
    }
  }

  async function scan({ source, target, cwd }) {
    if (source === "github") {
      const parsed = parseGitHubSource(target);
      const cloned = await cloneRepo(parsed, tempRoot);
      try {
        const skills = await scanSkillDir(cloned.scanRoot);
        const token = randomUUID();
        const timer = setTimeout(() => dropScan(token), SCAN_TTL_MS);
        timer.unref?.();
        cache.set(token, { dir: cloned.dir, scanRoot: cloned.scanRoot, timer });
        while (cache.size > MAX_CACHED_SCANS) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined || oldest === token) break;
          dropScan(oldest);
        }
        return { source, token, label: parsed.label, skills };
      } catch (e) {
        await rm(cloned.dir, { recursive: true, force: true }).catch(() => {});
        throw e;
      }
    }
    if (source === "local") {
      const root = await resolveLocalSkillRoot(target, cwd);
      const skills = await scanSkillDir(root);
      return { source, token: null, label: root, skills };
    }
    throw new SkillInstallError("不支持的技能来源", 400);
  }

  async function install({ source, target, token, select, overwrite, scope, projectCwd, cwd }) {
    let scanRoot = null;
    let cacheToken = null;
    if (source === "github") {
      const key = String(token ?? "").trim();
      const entry = cache.get(key);
      if (!entry) throw new SkillInstallError("扫描结果已过期，请重新读取技能列表", 400);
      scanRoot = entry.scanRoot;
      cacheToken = key;
    } else if (source === "local") {
      scanRoot = await resolveLocalSkillRoot(target, cwd);
    } else {
      throw new SkillInstallError("不支持的技能来源", 400);
    }

    const root =
      scope === "project"
        ? projectCwd
          ? join(projectCwd, ".pi", "skills")
          : null
        : join(agentDir, "skills");
    if (!root) throw new SkillInstallError("缺少当前项目目录 cwd", 400);

    const wanted = Array.isArray(select) ? [...new Set(select.map((x) => String(x ?? "")))] : [];
    if (wanted.length === 0) throw new SkillInstallError("请至少选择一个技能", 400);
    if (wanted.length > 50) throw new SkillInstallError("一次最多安装 50 个技能", 400);

    const available = await scanSkillDir(scanRoot);
    const byRelative = new Map(available.map((item) => [item.relative, item]));
    const chosen = [];
    for (const rel of wanted) {
      const meta = byRelative.get(rel);
      if (!meta) throw new SkillInstallError(`未找到所选技能：${rel}`, 400);
      if (!meta.valid) throw new SkillInstallError(`技能「${meta.name}」不可安装：${meta.error}`, 400);
      chosen.push(meta);
    }
    const names = new Set();
    for (const meta of chosen) {
      if (names.has(meta.name)) throw new SkillInstallError(`技能名「${meta.name}」重复`, 400);
      names.add(meta.name);
    }

    const conflicts = [];
    for (const meta of chosen) {
      const dest = join(root, meta.name);
      if (!isWithin(root, dest)) throw new SkillInstallError("非法的技能路径", 400);
      const st = await stat(dest).catch(() => null);
      if (st && !overwrite) conflicts.push(meta.name);
    }
    if (conflicts.length > 0) {
      const err = new SkillInstallError(`技能已存在：${conflicts.join("、")}。勾选「覆盖已存在的同名技能」后再安装。`, 409);
      err.conflicts = conflicts;
      throw err;
    }

    await mkdir(root, { recursive: true });
    const prepared = [];
    try {
      // 先全部复制到同目录下的隐藏 staging，确认成功后再替换，避免留下半成品
      for (const meta of chosen) {
        const srcDir = meta.relative === "." ? scanRoot : join(scanRoot, meta.relative);
        const staging = join(root, `.piweb-skill-tmp-${randomUUID()}`);
        prepared.push({ meta, staging, dest: join(root, meta.name) });
        await copySkillTree(srcDir, staging, { files: 0, bytes: 0 });
      }
    } catch (e) {
      for (const item of prepared) await rm(item.staging, { recursive: true, force: true }).catch(() => {});
      throw e;
    }

    const done = [];
    try {
      for (const item of prepared) {
        const st = await stat(item.dest).catch(() => null);
        if (st && !overwrite) throw new SkillInstallError(`技能「${item.meta.name}」已存在`, 409);
        let backup = null;
        if (st) {
          backup = join(root, `.piweb-skill-bak-${randomUUID()}`);
          await rename(item.dest, backup);
        }
        try {
          await rename(item.staging, item.dest);
        } catch (e) {
          if (backup) await rename(backup, item.dest).catch(() => {});
          throw e;
        }
        done.push({ dest: item.dest, backup });
      }
    } catch (e) {
      for (const item of done.reverse()) {
        await rm(item.dest, { recursive: true, force: true }).catch(() => {});
        if (item.backup) await rename(item.backup, item.dest).catch(() => {});
      }
      for (const item of prepared) await rm(item.staging, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
    for (const item of done) {
      if (item.backup) await rm(item.backup, { recursive: true, force: true }).catch(() => {});
    }
    if (cacheToken) dropScan(cacheToken);
    return {
      ok: true,
      installed: prepared.map((item) => ({ name: item.meta.name, path: join(item.dest, "SKILL.md") })),
    };
  }

  return { scan, install, dropScan, cleanupAllSync };
}

export { createSkillInstaller, parseGitHubSource, SkillInstallError };
