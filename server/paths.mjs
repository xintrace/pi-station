import { realpath, mkdir, readFile, writeFile, rename, unlink, stat, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname, basename, relative, sep } from "node:path";

function realpathSafe(p) {
  return realpath(p);
}

async function normalizeCwd(raw) {
  let p = String(raw ?? "").trim();
  if (p === "~") p = homedir();
  else if (p.startsWith("~/")) p = join(homedir(), p.slice(2));
  return realpathSafe(p);
}

function isWithin(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[a-zA-Z]:/.test(rel));
}

// 同一配置文件串行执行 read-check-write，消除并发请求里 baseMtime stat 与 rename 之间的 TOCTOU 窗口
const fileLocks = new Map();

function withFileLock(file, task) {
  const key = String(file);
  const prev = fileLocks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(task);
  fileLocks.set(key, run);
  return run.finally(() => {
    if (fileLocks.get(key) === run) fileLocks.delete(key);
  });
}

// 无锁内部实现；需要与外部 mtime 校验保持同一互斥区间时，放进 withFileLock 调用
async function writeTextAtomicUnlocked(file, text) {
  await mkdir(dirname(file), { recursive: true });
  let prevRaw = null;
  try {
    prevRaw = await readFile(file, "utf8");
  } catch {}
  if (prevRaw !== null) {
    await writeFile(`${file}.bak`, prevRaw, { encoding: "utf8", mode: 0o600 }).catch(() => {});
    await chmod(`${file}.bak`, 0o600).catch(() => {});
  }
  const tmp = join(dirname(file), `.${basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    // 配置里可能含 API Key，权限固定为仅当前用户可读写的 0o600
    await writeFile(tmp, text, { encoding: "utf8", mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  } catch (e) {
    try { await unlink(tmp); } catch {}
    throw e;
  }
  const st = await stat(file);
  return { mtime: st.mtimeMs };
}

// 原子写入文本文件，覆盖前保留最近一次内容为 .bak；权限 0o600，按文件路径串行写入
function writeTextAtomic(file, text) {
  return withFileLock(file, () => writeTextAtomicUnlocked(file, text));
}

export { isWithin, normalizeCwd, realpathSafe, writeTextAtomic, writeTextAtomicUnlocked, withFileLock };
