import { realpath, mkdir, readFile, writeFile, rename, unlink, stat } from "node:fs/promises";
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

// 原子写入文本文件，覆盖前保留最近一次内容为 .bak
async function writeTextAtomic(file, text) {
  await mkdir(dirname(file), { recursive: true });
  let prevRaw = null;
  try {
    prevRaw = await readFile(file, "utf8");
  } catch {}
  if (prevRaw !== null) await writeFile(`${file}.bak`, prevRaw, "utf8").catch(() => {});
  const tmp = join(dirname(file), `.${basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    await writeFile(tmp, text, "utf8");
    await rename(tmp, file);
  } catch (e) {
    try { await unlink(tmp); } catch {}
    throw e;
  }
  const st = await stat(file);
  return { mtime: st.mtimeMs };
}

export { isWithin, normalizeCwd, realpathSafe, writeTextAtomic };
