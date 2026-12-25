import { memo, useMemo, type CSSProperties } from "react";
import { parseAnsi } from "../ansi";

export const AnsiText = memo(function AnsiText({ text }: { text: string }) {
  const spans = useMemo(() => parseAnsi(text), [text]);
  return (
    <>
      {spans.map((s, i) => {
        const style: CSSProperties = {};
        let color = s.fg;
        let background = s.bg;
        if (s.inverse) [color, background] = [background ?? "var(--text)", color ?? "var(--panel)"];
        if (color) style.color = color;
        if (background) style.backgroundColor = background;
        if (s.bold) style.fontWeight = 600;
        if (s.italic) style.fontStyle = "italic";
        if (s.underline) style.textDecoration = "underline";
        if (s.dim && !s.bold) style.opacity = 0.72;
        return (
          <span key={i} style={style}>
            {s.text}
          </span>
        );
      })}
    </>
  );
});
