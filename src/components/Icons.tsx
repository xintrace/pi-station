import type { ReactNode, SVGProps } from "react";

/** 统一的图标尺寸约定：16px 画布、1.5px 描边、圆角端点，颜色跟随 currentColor */
export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  size?: number;
}

function Base({ children, size = 16, ...props }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  );
}

export function PanelLeftIcon(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M5.8 3v10" />
    </Base>
  );
}

export function PanelRightIcon(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M10.2 3v10" />
    </Base>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M8 3.5v9M3.5 8h9" />
    </Base>
  );
}

export function SparkleIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M8 2.6c.35 2.9 2.5 5.05 5.4 5.4-2.9.35-5.05 2.5-5.4 5.4-.35-2.9-2.5-5.05-5.4-5.4 2.9-.35 5.05-2.5 5.4-5.4z" />
      <path d="M12.6 10.6c.14 1.2.94 2 2.14 2.14-1.2.14-2 .94-2.14 2.14-.14-1.2-.94-2-2.14-2.14 1.2-.14 2-.94 2.14-2.14z" />
    </Base>
  );
}

export function BulbIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M8 2.6a3.9 3.9 0 0 0-2.2 7.1c.5.36.8.85.85 1.4h2.7c.05-.55.35-1.04.85-1.4A3.9 3.9 0 0 0 8 2.6z" />
      <path d="M6.6 12.6h2.8M6.9 14h2.2" />
    </Base>
  );
}

export function FolderIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M2.5 4.5a1 1 0 0 1 1-1h3l1.4 1.6h5.6a1 1 0 0 1 1 1V11a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1V4.5z" />
    </Base>
  );
}

export function FolderOpenIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M2.5 4.5a1 1 0 0 1 1-1h3l1.4 1.6h4.1a1 1 0 0 1 1 1v1" />
      <path d="M2.5 4.5v6.5a1 1 0 0 0 1 1h8.2a1 1 0 0 0 .94-.66l1.26-3.24a.7.7 0 0 0-.66-.96H4.1a.7.7 0 0 0-.66.46L2.5 11.4" />
    </Base>
  );
}

export function FileIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M4 2.2h4.9L11.8 5v7.8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1z" />
      <path d="M8.9 2.2V5h2.9" />
    </Base>
  );
}

/** 代码类文件（ts/js/py/go 等）：尖括号加斜杠 */
export function CodeFileIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M5.4 5.2 3.2 8l2.2 2.8M10.6 5.2 12.8 8l-2.2 2.8M9.2 4.2 6.8 11.8" />
    </Base>
  );
}

/** 样式类文件（css/scss/less 等）：井号 */
export function StyleFileIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M6.6 3.2 5.4 12.8M10.6 3.2 9.4 12.8M3.2 6.2h9.6M3 9.8h9.6" />
    </Base>
  );
}

/** 配置结构类文件（json/yaml/toml 等）：花括号 */
export function BracesFileIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M6.2 3.4c-1 0-1.6.6-1.6 1.6v1.3c0 .9-.4 1.5-1.3 1.7.9.2 1.3.8 1.3 1.7V11c0 1 .6 1.6 1.6 1.6" />
      <path d="M9.8 3.4c1 0 1.6.6 1.6 1.6v1.3c0 .9.4 1.5 1.3 1.7-.9.2-1.3.8-1.3 1.7V11c0 1-.6 1.6-1.6 1.6" />
    </Base>
  );
}

/** 文档类文件（md/txt/rst 等）：文本行 */
export function TextFileIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M3.4 4h9.2M3.4 8h9.2M3.4 12h5.8" />
    </Base>
  );
}

/** 图片类文件（png/jpg/svg 等）：风景画框 */
export function ImageFileIcon(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="2.4" y="3.2" width="11.2" height="9.6" rx="1.4" />
      <circle cx="5.9" cy="6.5" r=".9" />
      <path d="M2.9 11.6 6.3 8.4l2.3 2 1.9-1.6 2.6 2.4" />
    </Base>
  );
}

/** 表格类文件（xlsx/csv 等）：网格表格 */
export function SheetFileIcon(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="2.6" y="3" width="10.8" height="10" rx="1.4" />
      <path d="M2.6 6.6h10.8M2.6 9.9h10.8M6.4 3v10M10 3v10" />
    </Base>
  );
}

/** PDF 文件：折角文档页加 P 形标记 */
export function PdfFileIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M4 2.2h4.9L11.8 5v7.8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1z" />
      <path d="M8.9 2.2V5h2.9" />
      <path d="M5.6 11.4V8.2h1.1a1 1 0 0 1 0 2H5.6" />
    </Base>
  );
}

/** 演示文稿类文件（pptx/key 等）：投影屏幕 */
export function SlideFileIcon(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="2.4" y="2.8" width="11.2" height="7.6" rx="1.2" />
      <path d="M8 10.4v2.6M5.6 13h4.8M5.4 5.6h5.2M5.4 8h3.4" />
    </Base>
  );
}

/** 音频类文件（mp3/wav/flac 等）：双连音符 */
export function AudioFileIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M6.6 11.4V4.6l5-1.2v6.4" />
      <circle cx="5" cy="11.6" r="1.6" />
      <circle cx="10" cy="9.8" r="1.6" />
    </Base>
  );
}

/** 视频类文件（mp4/mov/mkv 等）：摄像机 */
export function VideoFileIcon(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="2.2" y="4.4" width="8" height="7.2" rx="1.4" />
      <path d="M10.2 7.4 13.8 5.4v5.2l-3.6-2" />
    </Base>
  );
}

export function PaperclipIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M10.8 4.6 6.2 9.2a2 2 0 0 0 2.8 2.8l4.9-4.9a3.2 3.2 0 0 0-4.5-4.5L4.3 7.7a4.4 4.4 0 0 0 6.2 6.2l4-4" />
    </Base>
  );
}

export function TerminalIcon(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M5 6.5 7 8l-2 1.5M8.5 9.8h2.5" />
    </Base>
  );
}

export function DiffIcon(props: IconProps) {
  return (
    <Base {...props}>
      <circle cx="4.8" cy="4.4" r="1.6" />
      <circle cx="11.2" cy="11.6" r="1.6" />
      <path d="M11.2 4.4v3.4M4.8 9.6v3.4M6.4 4.4h2.2a2.6 2.6 0 0 1 2.6 2.6M9.6 11.6H7.4a2.6 2.6 0 0 1-2.6-2.6" />
    </Base>
  );
}

export function GitBranchIcon(props: IconProps) {
  return (
    <Base {...props}>
      <circle cx="4.5" cy="3.8" r="1.6" />
      <circle cx="4.5" cy="12.2" r="1.6" />
      <circle cx="11.5" cy="4.5" r="1.6" />
      <path d="M4.5 5.4v5.2M11.5 6.1c0 2.6-7 2-7 4.5" />
    </Base>
  );
}

export function ArchiveIcon(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="2.4" y="2.6" width="11.2" height="3.2" rx="0.8" />
      <path d="M3.4 5.8v6.4a1 1 0 0 0 1 1h7.2a1 1 0 0 0 1-1V5.8M6.3 8.4h3.4" />
    </Base>
  );
}

export function RestoreIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M3.2 8a4.8 4.8 0 1 0 1.5-3.55L3.2 6.2" />
      <path d="M3.2 3.2v3h3" />
    </Base>
  );
}

export function RefreshIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M12.8 8a4.8 4.8 0 1 1-1.5-3.55l1.5 1.75" />
      <path d="M12.8 3.2v3h-3" />
    </Base>
  );
}

export function PencilIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M10.3 2.8l2.9 2.9L5.4 13.5l-3.4.5.5-3.4 7.8-7.8z" />
    </Base>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.6" />
      <path d="M10.5 5.5V4.1a1.6 1.6 0 0 0-1.6-1.6H4.1a1.6 1.6 0 0 0-1.6 1.6v4.8a1.6 1.6 0 0 0 1.6 1.6h1.4" />
    </Base>
  );
}

export function TrashIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M2.8 4.2h10.4M6.2 4.2V3a1 1 0 0 1 1-1h1.6a1 1 0 0 1 1 1v1.2M4.2 4.2l.6 8a1 1 0 0 0 1 .9h4.4a1 1 0 0 0 1-.9l.6-8M6.6 6.8v3.6M9.4 6.8v3.6" />
    </Base>
  );
}

export function DownloadIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M8 2.5v7M5.2 7l2.8 2.8L10.8 7M3 11.5v1a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1" />
    </Base>
  );
}

export function ArrowUpIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M8 12.5v-9M4.5 7 8 3.5 11.5 7" />
    </Base>
  );
}

export function ArrowDownIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M8 3.5v9M4.5 9 8 12.5 11.5 9" />
    </Base>
  );
}

export function ArrowRightIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M2.5 8h11M9.5 4l4 4-4 4" />
    </Base>
  );
}

export function StopIcon(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="4.2" y="4.2" width="7.6" height="7.6" rx="1.2" fill="currentColor" stroke="none" />
    </Base>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <Base {...props}>
      <circle cx="7" cy="7" r="4.2" />
      <path d="M10.2 10.2 13 13" />
    </Base>
  );
}

export function MoreIcon(props: IconProps) {
  return (
    <Base {...props}>
      <circle cx="3.8" cy="8" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="12.2" cy="8" r="1.2" fill="currentColor" stroke="none" />
    </Base>
  );
}

export function SettingsIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M8.00 2.10 C8.32 2.10 8.69 2.34 8.96 2.58 C9.22 2.83 9.41 3.30 9.61 3.58 C9.81 3.87 9.91 4.14 10.15 4.28 C10.39 4.41 10.68 4.37 11.02 4.40 C11.36 4.43 11.87 4.36 12.21 4.46 C12.56 4.57 12.95 4.77 13.11 5.05 C13.27 5.33 13.25 5.76 13.17 6.12 C13.09 6.47 12.77 6.87 12.63 7.18 C12.48 7.50 12.30 7.73 12.30 8.00 C12.30 8.27 12.48 8.50 12.63 8.82 C12.77 9.13 13.09 9.53 13.17 9.88 C13.25 10.24 13.27 10.67 13.11 10.95 C12.95 11.23 12.56 11.43 12.21 11.54 C11.87 11.64 11.36 11.57 11.02 11.60 C10.68 11.63 10.39 11.59 10.15 11.72 C9.91 11.86 9.81 12.13 9.61 12.42 C9.41 12.70 9.22 13.17 8.96 13.42 C8.69 13.66 8.32 13.90 8.00 13.90 C7.68 13.90 7.31 13.66 7.04 13.42 C6.78 13.17 6.59 12.70 6.39 12.42 C6.19 12.13 6.09 11.86 5.85 11.72 C5.61 11.59 5.32 11.63 4.98 11.60 C4.64 11.57 4.13 11.64 3.79 11.54 C3.44 11.43 3.05 11.23 2.89 10.95 C2.73 10.67 2.75 10.24 2.83 9.88 C2.91 9.53 3.23 9.13 3.37 8.82 C3.52 8.50 3.70 8.27 3.70 8.00 C3.70 7.73 3.52 7.50 3.37 7.18 C3.23 6.87 2.91 6.47 2.83 6.12 C2.75 5.76 2.73 5.33 2.89 5.05 C3.05 4.77 3.44 4.57 3.79 4.46 C4.13 4.36 4.64 4.43 4.98 4.40 C5.32 4.37 5.61 4.41 5.85 4.28 C6.09 4.14 6.19 3.87 6.39 3.58 C6.59 3.30 6.78 2.83 7.04 2.58 C7.31 2.34 7.68 2.10 8.00 2.10 Z" />
      <circle cx="8" cy="8" r="2.0" />
    </Base>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M4 4l8 8M12 4l-8 8" />
    </Base>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M4 6l4 4 4-4" />
    </Base>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M6 4l4 4-4 4" />
    </Base>
  );
}

export function ChatIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M2.5 4.2a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v4.6a2 2 0 0 1-2 2H7l-3 2.4v-2.4H4.5a2 2 0 0 1-2-2V4.2z" />
    </Base>
  );
}

export function ActivityIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M1.8 8h2.8l1.7-4.4 3 8.8 1.7-4.4h3.2" />
    </Base>
  );
}

export function WrenchIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M9.8 4.2a.67.67 0 0 0 0 .93l1.07 1.07a.67.67 0 0 0 .93 0l2.51-2.51a4 4 0 0 1-5.29 5.29l-4.61 4.61a1.41 1.41 0 0 1-2-2l4.61-4.61a4 4 0 0 1 5.29-5.29L9.8 4.2z" />
    </Base>
  );
}

export function BookmarkIcon(props: IconProps & { filled?: boolean }) {
  const { size = 16, className, filled = false } = props;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M6 4h12a1 1 0 0 1 1 1v15l-7-4.5L5 20V5a1 1 0 0 1 1-1z" />
    </svg>
  );
}

export function BellIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M4 6.8a4 4 0 0 1 8 0c0 2.6.8 3.5 1.4 4.1.3.3.1.9-.4.9H3c-.5 0-.7-.6-.4-.9.6-.6 1.4-1.5 1.4-4.1z" />
      <path d="M6.5 12.3a1.7 1.7 0 0 0 3 0" />
    </Base>
  );
}

export function LayoutIcon(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="2" y="2.8" width="12" height="10.4" rx="2" />
      <path d="M2 6.2h12M6.4 6.2v7" />
    </Base>
  );
}

export function GaugeIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M2.5 11.5a6 6 0 1 1 11 0" />
      <path d="M8 9.6 10.6 6.6" />
      <circle cx="8" cy="10" r="1" fill="currentColor" stroke="none" />
    </Base>
  );
}

export function CompressIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M2.5 6H6V2.5M13.5 6H10V2.5M2.5 10H6v3.5M13.5 10H10v3.5" />
    </Base>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M3 8.4 6.4 11.8 13 4.6" />
    </Base>
  );
}

export function AlertIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M8 2.4 14.2 12.8a.8.8 0 0 1-.7 1.2H2.5a.8.8 0 0 1-.7-1.2L8 2.4z" />
      <path d="M8 6.4v3.2M8 11.6h.01" />
    </Base>
  );
}

export function InfoIcon(props: IconProps) {
  return (
    <Base {...props}>
      <circle cx="8" cy="8" r="5.6" />
      <path d="M8 7.4v3.2M8 5.2h.01" />
    </Base>
  );
}

export function ListIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M5.6 4h8.4M5.6 8h8.4M5.6 12h8.4" />
      <path d="M2.6 4h.01M2.6 8h.01M2.6 12h.01" strokeWidth="2" />
    </Base>
  );
}

export function EyeIcon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M1.8 8s2.4-4.2 6.2-4.2S14.2 8 14.2 8s-2.4 4.2-6.2 4.2S1.8 8 1.8 8z" />
      <circle cx="8" cy="8" r="1.9" />
    </Base>
  );
}

export function LockIcon(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="3.2" y="7" width="9.6" height="6.5" rx="1.5" />
      <path d="M5.4 7V5.2a2.6 2.6 0 0 1 5.2 0V7" />
    </Base>
  );
}

export function LockOpenIcon(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="3.2" y="7" width="9.6" height="6.5" rx="1.5" />
      <path d="M5.4 7V5.2a2.6 2.6 0 0 1 4.9-1.2" />
    </Base>
  );
}
