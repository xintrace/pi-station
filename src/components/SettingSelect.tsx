import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronDownIcon } from "./Icons";
import { useT } from "../i18n";

export interface SettingOption {
  value: string;
  label: string;
  sub?: string;
  /** 分组标题（如 provider），相邻同组选项只显示一次分组头 */
  group?: string;
}

interface SettingSelectProps {
  value: string;
  options: SettingOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  placeholder?: string;
  leading?: ReactNode;
  searchable?: boolean;
  disabled?: boolean;
}

interface PopupPos {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
}

/** 与会话里模型/思考菜单同款的设置下拉：圆角浮层 + 主文案/次级说明 */
export function SettingSelect({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder,
  leading,
  searchable = false,
  disabled = false,
}: SettingSelectProps) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [pos, setPos] = useState<PopupPos | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);

  const current = options.find((o) => o.value === value);
  const kw = filter.trim().toLowerCase();
  const filtered = kw
    ? options.filter((o) =>
        `${o.label} ${o.sub ?? ""} ${o.group ?? ""} ${o.value}`.toLowerCase().includes(kw),
      )
    : options;

  function showPopup() {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(Math.max(rect.width, 200), 480);
    const left = Math.min(Math.max(rect.left, 8), Math.max(8, window.innerWidth - width - 8));
    const below = window.innerHeight - rect.bottom - 12;
    const above = rect.top - 12;
    const placeBelow = below >= 180 || below >= above;
    const space = placeBelow ? below : above;
    setPos({
      left,
      width,
      maxHeight: Math.max(120, Math.min(320, space)),
      ...(placeBelow
        ? { top: rect.bottom + 4 }
        : { bottom: window.innerHeight - rect.top + 4 }),
    });
    setFilter("");
    setOpen(true);
  }

  useEffect(() => {
    if (!open || !searchable) return;
    const id = window.setTimeout(() => filterRef.current?.focus(), 30);
    return () => window.clearTimeout(id);
  }, [open, searchable]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (wrapRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    // 弹窗定位是 fixed：外层滚动时直接收起，避免浮层漂浮在错误位置
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onResize = () => setOpen(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  const popStyle: CSSProperties | undefined = pos
    ? {
        position: "fixed",
        left: pos.left,
        top: pos.top,
        bottom: pos.bottom,
        width: pos.width,
        maxHeight: pos.maxHeight,
        zIndex: 320,
      }
    : undefined;

  return (
    <div className="set-select" ref={wrapRef}>
      <button
        type="button"
        ref={triggerRef}
        className="set-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : showPopup())}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open && !disabled) {
            e.preventDefault();
            showPopup();
          }
        }}
      >
        {leading && <span className="set-select-lead">{leading}</span>}
        <span className={`set-select-value ${current ? "" : "placeholder"}`}>
          {tr(current?.label ?? placeholder ?? "请选择")}
        </span>
        <span className="set-select-caret">
          <ChevronDownIcon />
        </span>
      </button>
      {open &&
        pos &&
        createPortal(
          <div ref={popRef} className="set-select-pop" role="listbox" aria-label={ariaLabel} style={popStyle}>
            {searchable && (
              <input
                ref={filterRef}
                className="model-filter"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder={tr("搜索{what}…", { what: tr(ariaLabel.replace(/^默认/, "") || "选项") })}
                aria-label={tr("搜索{what}", { what: tr(ariaLabel) })}
              />
            )}
            {filtered.length === 0 && <div className="model-empty">{tr("没有匹配项")}</div>}
            {filtered.map((opt, i) => {
              const showGroup =
                Boolean(opt.group) && !kw && opt.group !== filtered[i - 1]?.group;
              return (
                <Fragment key={opt.value || "__unset"}>
                  {showGroup && <div className="set-select-group">{tr(opt.group ?? "")}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={opt.value === value}
                    className={`model-item ${opt.value === value ? "on" : ""}`}
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                    }}
                  >
                    <span className="model-name">{tr(opt.label)}</span>
                    {opt.sub && <span className="model-id">{tr(opt.sub)}</span>}
                  </button>
                </Fragment>
              );
            })}
          </div>,
          document.body,
        )}
    </div>
  );
}
