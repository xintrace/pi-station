import { FileArchive } from "lucide-react";
import {
  AudioFileIcon,
  BracesFileIcon,
  CodeFileIcon,
  FileIcon,
  ImageFileIcon,
  PdfFileIcon,
  SheetFileIcon,
  SlideFileIcon,
  StyleFileIcon,
  TextFileIcon,
  VideoFileIcon,
} from "./Icons";

export type FileTypeKind =
  | "code"
  | "style"
  | "config"
  | "doc"
  | "image"
  | "sheet"
  | "pdf"
  | "slide"
  | "archive"
  | "audio"
  | "video"
  | "other";

const EXT_KIND: Record<string, FileTypeKind> = {
  // 代码
  ts: "code", tsx: "code", js: "code", jsx: "code", mjs: "code", cjs: "code",
  py: "code", go: "code", rs: "code", java: "code", kt: "code", kts: "code", swift: "code",
  rb: "code", php: "code", c: "code", cc: "code", cpp: "code", cxx: "code",
  h: "code", hh: "code", hpp: "code", m: "code", mm: "code",
  cs: "code", dart: "code", scala: "code", lua: "code", pl: "code",
  sh: "code", bash: "code", zsh: "code", fish: "code", ps1: "code", bat: "code", cmd: "code",
  html: "code", htm: "code", vue: "code", svelte: "code", astro: "code",
  sql: "code", graphql: "code", gql: "code",
  // 样式
  css: "style", scss: "style", sass: "style", less: "style", styl: "style",
  // 配置 / 数据
  json: "config", jsonc: "config", yaml: "config", yml: "config", toml: "config",
  ini: "config", cfg: "config", conf: "config", properties: "config",
  xml: "config", env: "config", plist: "config", hcl: "config",
  // 文档
  md: "doc", mdx: "doc", txt: "doc", rst: "doc", log: "doc",
  doc: "doc", docx: "doc", odt: "doc", rtf: "doc", pages: "doc",
  // 图片
  png: "image", jpg: "image", jpeg: "image", gif: "image", svg: "image",
  webp: "image", bmp: "image", ico: "image", avif: "image",
  tif: "image", tiff: "image", heic: "image", heif: "image",
  // 表格
  xls: "sheet", xlsx: "sheet", xlsm: "sheet", xlsb: "sheet",
  csv: "sheet", tsv: "sheet", ods: "sheet", numbers: "sheet",
  // PDF
  pdf: "pdf",
  // 演示文稿
  ppt: "slide", pptx: "slide", pps: "slide", ppsx: "slide", odp: "slide", key: "slide",
  // 压缩包
  zip: "archive", rar: "archive", "7z": "archive", tar: "archive",
  gz: "archive", tgz: "archive", bz2: "archive", xz: "archive", zst: "archive", lz4: "archive",
  // 音频
  mp3: "audio", wav: "audio", flac: "audio", aac: "audio", ogg: "audio", oga: "audio",
  opus: "audio", m4a: "audio", wma: "audio", aiff: "audio", aif: "audio", mid: "audio", midi: "audio",
  // 视频
  mp4: "video", m4v: "video", mov: "video", mkv: "video", webm: "video",
  avi: "video", flv: "video", wmv: "video", mpg: "video", mpeg: "video", ogv: "video",
};

/** 无扩展名的常见配置文件名 */
const CONFIG_FILE_NAMES = new Set([
  ".gitignore", ".gitattributes", ".dockerignore", ".npmrc", ".nvmrc",
  ".prettierrc", ".eslintrc", ".editorconfig",
]);

/** 按扩展名/文件名归类文件类型，用于选择不同图标 */
export function fileTypeKind(path: string): FileTypeKind {
  const base = path.split(/[\\/]/).pop() ?? "";
  const lower = base.toLowerCase();
  if (lower.startsWith(".env") || CONFIG_FILE_NAMES.has(lower)) return "config";
  if (lower === "dockerfile" || lower === "makefile") return "code";
  const dot = lower.lastIndexOf(".");
  if (dot <= 0 || dot === lower.length - 1) return "other";
  return EXT_KIND[lower.slice(dot + 1)] ?? "other";
}

/** 按文件类型显示不同图标的文件图标（统一最小 14px，保证内部符号清晰） */
export function FileTypeIcon({
  path,
  size = 14,
  className,
}: {
  path: string;
  size?: number;
  className?: string;
}) {
  const kind = fileTypeKind(path);
  const cls = [className, "file-type-icon", `file-type-${kind}`].filter(Boolean).join(" ");
  switch (kind) {
    case "code":
      return <CodeFileIcon size={size} className={cls} />;
    case "style":
      return <StyleFileIcon size={size} className={cls} />;
    case "config":
      return <BracesFileIcon size={size} className={cls} />;
    case "doc":
      return <TextFileIcon size={size} className={cls} />;
    case "image":
      return <ImageFileIcon size={size} className={cls} />;
    case "sheet":
      return <SheetFileIcon size={size} className={cls} />;
    case "pdf":
      return <PdfFileIcon size={size} className={cls} />;
    case "slide":
      return <SlideFileIcon size={size} className={cls} />;
    case "archive":
      return <FileArchive size={size} strokeWidth={2} className={cls} />;
    case "audio":
      return <AudioFileIcon size={size} className={cls} />;
    case "video":
      return <VideoFileIcon size={size} className={cls} />;
    default:
      return <FileIcon size={size} className={cls} />;
  }
}
