import type { SVGProps } from "react";
import {
  Activity,
  Blocks,
  Bot,
  Archive,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Bell,
  Bookmark,
  Check,
  ChevronDown,
  Cloud,
  ChevronLeft,
  ChevronRight,
  Copy,
  Cpu,
  Download,
  Ellipsis,
  ExternalLink,
  Eye,
  File,
  FileAudio,
  FileBraces,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideoCamera,
  Folder,
  FolderOpen,
  Gauge,
  GitBranch,
  GitCompare,
  Globe,
  Hash,
  Info,
  LayoutTemplate,
  Lightbulb,
  List,
  Lock,
  LockOpen,
  LogOut,
  type LucideIcon,
  MessageSquare,
  MessageSquarePlus,
  PanelLeft,
  PanelRight,
  Paperclip,
  Pencil,
  Plus,
  Plug,
  Presentation,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  Shrink,
  Square,
  SquareTerminal,
  Trash2,
  TriangleAlert,
  Users,
  WandSparkles,
  Wrench,
  X,
  Zap,
} from "lucide-react";

/**
 * 全局统一图标规范（基于 Lucide）：
 * - 画布：24×24 viewBox，圆角端点，颜色跟随 currentColor
 * - 描边：统一 2px（12px 尺寸下为 1px 整像素，最锐利）
 * - 尺寸档位：12（极简辅助图标）、14（列表/按钮默认）、16（独立操作）、20（空状态/引导）
 */
export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  size?: number;
}

/** 将 Lucide 图标包装为项目统一的 IconProps 签名（默认 size=16、strokeWidth=2） */
function wrap(Comp: LucideIcon, fixedProps?: Partial<IconProps>) {
  return function WrappedIcon({ size = 16, ...props }: IconProps) {
    return <Comp size={size} strokeWidth={2} {...fixedProps} {...props} />;
  };
}

export const PanelLeftIcon = wrap(PanelLeft);
export const PanelRightIcon = wrap(PanelRight);
export const PlusIcon = wrap(Plus);
export const ModelIcon = wrap(Cpu);
export const BulbIcon = wrap(Lightbulb);
export const FolderIcon = wrap(Folder);
export const FolderOpenIcon = wrap(FolderOpen);
export const FileIcon = wrap(File);

/** 代码类文件：统一文件外框 + 尖括号 */
export const CodeFileIcon = wrap(FileCode);
/** 样式类文件：井号（CSS 选择器符号） */
export const StyleFileIcon = wrap(Hash);
/** 配置结构类文件（json/yaml/toml 等）：文件外框 + 花括号 */
export const BracesFileIcon = wrap(FileBraces);
/** 文档类文件：折角文档 + 文本行 */
export const TextFileIcon = wrap(FileText);
/** 图片类文件：文件外框 + 风景 */
export const ImageFileIcon = wrap(FileImage);
/** 表格类文件：文件外框 + 精简单元格 */
export const SheetFileIcon = wrap(FileSpreadsheet);
/** PDF 文件：折角文档（由 file-type-pdf 样式着红色区分） */
export const PdfFileIcon = wrap(FileText);
/** 演示文稿类文件：投影屏幕 */
export const SlideFileIcon = wrap(Presentation);
/** 音频类文件：文件外框 + 耳机 */
export const AudioFileIcon = wrap(FileAudio);
/** 视频类文件：文件外框 + 摄像机 */
export const VideoFileIcon = wrap(FileVideoCamera);

export const PaperclipIcon = wrap(Paperclip);
export const TerminalIcon = wrap(SquareTerminal);
export const DiffIcon = wrap(GitCompare);
export const GitBranchIcon = wrap(GitBranch);
export const ArchiveIcon = wrap(Archive);
export const RestoreIcon = wrap(RotateCcw);
export const RefreshIcon = wrap(RefreshCw);
export const WandSparklesIcon = wrap(WandSparkles);
export const PencilIcon = wrap(Pencil);
export const CopyIcon = wrap(Copy);
export const TrashIcon = wrap(Trash2);
export const DownloadIcon = wrap(Download);
export const ArrowUpIcon = wrap(ArrowUp);
export const ArrowDownIcon = wrap(ArrowDown);
export const ArrowRightIcon = wrap(ArrowRight);

/** 停止按钮：实心圆角方块，视觉重量足够醒目 */
export const StopIcon = wrap(Square, { fill: "currentColor" });

export const SearchIcon = wrap(Search);
export const MoreIcon = wrap(Ellipsis);
export const SettingsIcon = wrap(Settings);
export const CloseIcon = wrap(X);
export const CloudIcon = wrap(Cloud);
export const GlobeIcon = wrap(Globe);
export const ExternalLinkIcon = wrap(ExternalLink);
export const LogOutIcon = wrap(LogOut);
export const ShieldIcon = wrap(ShieldCheck);
export const UsersIcon = wrap(Users);
export const ChevronDownIcon = wrap(ChevronDown);
export const ChevronLeftIcon = wrap(ChevronLeft);
export const ChevronRightIcon = wrap(ChevronRight);
export const ChatIcon = wrap(MessageSquare);
export const NewChatIcon = wrap(MessageSquarePlus);
export const ActivityIcon = wrap(Activity);
export const WrenchIcon = wrap(Wrench);
export const SkillIcon = wrap(Zap);
export const PluginIcon = wrap(Blocks);
export const AgentIcon = wrap(Bot);
export const McpIcon = wrap(Plug);

export function BookmarkIcon({ filled = false, ...props }: IconProps & { filled?: boolean }) {
  return <Bookmark size={props.size ?? 16} strokeWidth={2} fill={filled ? "currentColor" : "none"} {...props} />;
}

export const BellIcon = wrap(Bell);
export const LayoutIcon = wrap(LayoutTemplate);
export const GaugeIcon = wrap(Gauge);
export const CompressIcon = wrap(Shrink);
export const CheckIcon = wrap(Check);
export const AlertIcon = wrap(TriangleAlert);
export const InfoIcon = wrap(Info);
export const ListIcon = wrap(List);
export const EyeIcon = wrap(Eye);
export const LockIcon = wrap(Lock);
export const LockOpenIcon = wrap(LockOpen);
