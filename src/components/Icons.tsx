import type { SVGProps } from "react";

function Base({ children, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      width="16"
      height="16"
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

export function FolderIcon() {
  return (
    <Base>
      <path d="M2.5 4.5a1 1 0 0 1 1-1h3l1.4 1.6h5.6a1 1 0 0 1 1 1V11a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1V4.5z" />
    </Base>
  );
}

export function GitBranchIcon() {
  return (
    <Base>
      <circle cx="4.5" cy="3.8" r="1.6" />
      <circle cx="4.5" cy="12.2" r="1.6" />
      <circle cx="11.5" cy="4.5" r="1.6" />
      <path d="M4.5 5.4v5.2M11.5 6.1c0 2.6-7 2-7 4.5" />
    </Base>
  );
}
