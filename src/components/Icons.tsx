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
