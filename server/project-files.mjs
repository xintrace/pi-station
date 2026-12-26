import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { runGit } from "./git.mjs";

// 项目文件列表（供输入框 @ 引用补全）：优先 git ls-files（遵守 .gitignore），非仓库回退目录遍历
const projectFilesCache = new Map();
const PROJECT_SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", ".nuxt", ".cache", ".turbo",
  "coverage", ".venv", "venv", "__pycache__", "target", ".idea", ".vscode",
]);
const PROJECT_MAX_FILES = 8000;

async function walkProjectFiles(root, dir = "", depth = 0, out = []) {
  if (depth > 8 || out.length >= PROJECT_MAX_FILES) return out;
  let entries;
  try {
    entries = await readdir(join(root, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (out.length >= PROJECT_MAX_FILES) break;
    if (e.name.startsWith(".") || PROJECT_SKIP_DIRS.has(e.name)) continue;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) await walkProjectFiles(root, rel, depth + 1, out);
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

async function listProjectFiles(root) {
  const hit = projectFilesCache.get(root);
  if (hit && Date.now() - hit.at < 3000) return hit.files;
  let files = [];
  try {
    const out = await runGit(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
    files = out.split("\0").filter(Boolean);
  } catch {
    files = [];
  }
  if (files.length === 0) files = await walkProjectFiles(root);
  files = [...new Set(files)].slice(0, PROJECT_MAX_FILES);
  projectFilesCache.set(root, { at: Date.now(), files });
  return files;
}

function rankProjectFiles(files, q) {
  const query = String(q ?? "").trim().replace(/^\.\//, "").toLowerCase();
  if (!query) {
    return files
      .slice()
      .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))
      .slice(0, 50);
  }
  const scored = [];
  for (const f of files) {
    const lower = f.toLowerCase();
    if (!lower.includes(query)) continue;
    const base = lower.slice(lower.lastIndexOf("/") + 1);
    const score = base.startsWith(query) ? 0 : base.includes(query) ? 1 : lower.startsWith(query) ? 2 : 3;
    scored.push({ f, score });
  }
  scored.sort((a, b) => a.score - b.score || a.f.length - b.f.length || a.f.localeCompare(b.f));
  return scored.slice(0, 50).map((x) => x.f);
}

export { listProjectFiles, rankProjectFiles };
