import type { SVGProps } from "react";

function Base({ children, size = 16, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  );
}

export function PanelLeftIcon() {
  return (
    <Base>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M5.8 3v10" />
    </Base>
  );
}

export function PanelRightIcon() {
  return (
    <Base>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M10.2 3v10" />
    </Base>
  );
}

export function PlusIcon() {
  return (
    <Base>
      <path d="M8 3.5v9M3.5 8h9" />
    </Base>
  );
}

export function SparkleIcon() {
  return (
    <Base size={13}>
      <path d="M8 2.6c.35 2.9 2.5 5.05 5.4 5.4-2.9.35-5.05 2.5-5.4 5.4-.35-2.9-2.5-5.05-5.4-5.4 2.9-.35 5.05-2.5 5.4-5.4z" />
      <path d="M12.6 10.6c.14 1.2.94 2 2.14 2.14-1.2.14-2 .94-2.14 2.14-.14-1.2-.94-2-2.14-2.14 1.2-.14 2-.94 2.14-2.14z" />
    </Base>
  );
}

export function BulbIcon() {
  return (
    <Base size={13}>
      <path d="M8 2.6a3.9 3.9 0 0 0-2.2 7.1c.5.36.8.85.85 1.4h2.7c.05-.55.35-1.04.85-1.4A3.9 3.9 0 0 0 8 2.6z" />
      <path d="M6.6 12.6h2.8M6.9 14h2.2" />
    </Base>
  );
}

export function FolderIcon() {
  return (
    <Base size={13}>
      <path d="M2.5 4.5a1 1 0 0 1 1-1h3l1.4 1.6h5.6a1 1 0 0 1 1 1V11a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1V4.5z" />
    </Base>
  );
}

export function GitBranchIcon() {
  return (
    <Base size={13}>
      <circle cx="4.5" cy="3.8" r="1.6" />
      <circle cx="4.5" cy="12.2" r="1.6" />
      <circle cx="11.5" cy="4.5" r="1.6" />
      <path d="M4.5 5.4v5.2M11.5 6.1c0 2.6-7 2-7 4.5" />
    </Base>
  );
}

export function ArchiveIcon() {
  return (
    <Base size={13}>
      <rect x="2.4" y="2.6" width="11.2" height="3.2" rx="0.8" />
      <path d="M3.4 5.8v6.4a1 1 0 0 0 1 1h7.2a1 1 0 0 0 1-1V5.8M6.3 8.4h3.4" />
    </Base>
  );
}

export function PencilIcon() {
  return (
    <Base size={13}>
      <path d="M10.3 2.8l2.9 2.9L5.4 13.5l-3.4.5.5-3.4 7.8-7.8z" />
    </Base>
  );
}

export function DownloadIcon() {
  return (
    <Base size={13}>
      <path d="M8 2.5v7M5.2 7l2.8 2.8L10.8 7M3 11.5v1a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1" />
    </Base>
  );
}

export function SearchIcon() {
  return (
    <Base size={13}>
      <circle cx="7" cy="7" r="4.2" />
      <path d="M10.2 10.2L13 13" />
    </Base>
  );
}

export function MoreIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="4" cy="8" r="1.3" />
      <circle cx="8" cy="8" r="1.3" />
      <circle cx="12" cy="8" r="1.3" />
    </svg>
  );
}
