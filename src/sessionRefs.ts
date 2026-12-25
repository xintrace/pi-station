// `#` 会话引用在前端的展示与回填工具：<session-reference> 折叠块 <-> [title](#session:id)

export interface SessionRefItem {
  title: string;
  id: string;
  body: string;
  count: number;
  omitted: number;
}

const BLOCK_RE = /<session-reference\s+([^>]*?)>([\s\S]*?)<\/session-reference>[ \t]*/g;

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const ATTR_RES: Record<string, RegExp> = {
  id: /(?:^|\s)id="([^"]*)"/,
  title: /(?:^|\s)title="([^"]*)"/,
  count: /(?:^|\s)count="([^"]*)"/,
  omitted: /(?:^|\s)omitted="([^"]*)"/,
};

function attr(attrs: string, name: string): string {
  const m = ATTR_RES[name]?.exec(attrs);
  return m?.[1] ? decodeEntities(m[1]) : "";
}

export function sessionRefToken(title: string, id: string): string {
  const clean = (title || id)
    .replace(/[\]\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80) || id;
  return `[${clean}](#session:${id})`;
}

export function splitSessionRefs(text: string): { refs: SessionRefItem[]; rest: string } {
  const refs: SessionRefItem[] = [];
  const rest = String(text ?? "")
    .replace(BLOCK_RE, (_m, attrs: string, body: string) => {
      const id = attr(attrs, "id");
      if (id) {
        refs.push({
          title: attr(attrs, "title") || id,
          id,
          body: decodeEntities(body.trim()),
          count: Number(attr(attrs, "count")) || 0,
          omitted: Number(attr(attrs, "omitted")) || 0,
        });
      }
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { refs, rest };
}

/** 编辑重发 / 复制 / 列表预览时把展开后的引用块还原为紧凑的 `[title](#session:id)` */
export function replaceSessionRefsWithTokens(text: string): string {
  if (!String(text).includes("<session-reference ")) return text;
  return String(text)
    .replace(BLOCK_RE, (_m, attrs: string) => {
      const id = attr(attrs, "id");
      if (!id) return "";
      return sessionRefToken(attr(attrs, "title") || id, id);
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
