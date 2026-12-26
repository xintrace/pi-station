// pi 会话里输出的本地文件链接（file:///abs/path#L811-L829）解析：
// 转为应用内文件查看器使用的绝对路径与可选行号范围。

export interface FileLinkTarget {
  path: string;
  line?: number;
  endLine?: number;
}

/** 解析 #L811、#L811-L829、#L811C1-L829C3 或 #811 形式的行号锚点 */
export function parseLineAnchor(hash: string): { line?: number; endLine?: number } {
  const raw = String(hash ?? "").replace(/^#/, "").trim();
  const match = /^L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(raw);
  if (!match) return {};
  const line = Number(match[1]);
  if (!Number.isSafeInteger(line) || line < 1) return {};
  const endRaw = match[2] === undefined ? undefined : Number(match[2]);
  if (endRaw === undefined) return { line };
  if (!Number.isSafeInteger(endRaw) || endRaw < 1) return { line };
  return endRaw >= line ? { line, endLine: endRaw } : { line };
}

/**
 * 解析 file:// 链接。只接受本地绝对路径（host 为空或 localhost），
 * 其它协议、远程主机或无法解码的地址返回 null。
 */
export function parseFileLinkHref(href: string): FileLinkTarget | null {
  const raw = String(href ?? "").trim();
  if (!/^file:/i.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "file:") return null;
  if (url.hostname && url.hostname !== "localhost") return null;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (!path.startsWith("/") || path.length < 2) return null;
  if (/[\u0000-\u001f]/.test(path)) return null;
  return { path, ...parseLineAnchor(url.hash) };
}

/** 把文件链接目标转为点击提示文本（path 或 path:line[-end]） */
export function formatFileLinkTarget(target: FileLinkTarget): string {
  if (!target.line) return target.path;
  const range = target.endLine && target.endLine !== target.line ? `${target.line}-${target.endLine}` : `${target.line}`;
  return `${target.path}:${range}`;
}
