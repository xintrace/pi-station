import { useEffect, useState } from "react";
import { fsFile, gitDiff } from "../api";

export function FileViewer({ cwd, path }: { cwd: string; path: string }) {
  const [text, setText] = useState<string | null>(null);
  const [binary, setBinary] = useState(false);
  const [diff, setDiff] = useState<string | null>(null);
  const [mode, setMode] = useState<"content" | "diff">("content");

  useEffect(() => {
    let alive = true;
    setText(null);
    setBinary(false);
    setDiff(null);
    fsFile(cwd, path)
      .then((f) => {
        if (!alive) return;
        if (f.binary) { setBinary(true); return; }
        setText(f.content ?? "");
      })
      .catch((e: unknown) => { if (alive) setText(`无法读取：${String(e)}`); });
    return () => { alive = false; };
  }, [cwd, path]);

  useEffect(() => {
    if (mode !== "diff") return;
    let alive = true;
    setDiff(null);
    gitDiff(cwd, path)
      .then((d) => { if (alive) setDiff(d); })
      .catch(() => { if (alive) setDiff(""); });
    return () => { alive = false; };
  }, [cwd, path, mode]);

  return (
    <div className="viewer">
      <div className="viewer-head">
        <span className="viewer-path" title={path}>{path}</span>
        <button className={`viewer-tab ${mode === "content" ? "active" : ""}`} onClick={() => setMode("content")}>内容</button>
        <button className={`viewer-tab ${mode === "diff" ? "active" : ""}`} onClick={() => setMode("diff")}>Diff</button>
      </div>
      <div className="viewer-body">
        {mode === "content" &&
          (binary ? (
            <div className="empty">二进制文件，未预览</div>
          ) : text === null ? (
            <div className="empty">加载中…</div>
          ) : (
            text.split("\n").map((line, i) => (
              <div key={i} className="file-line"><span className="n">{i + 1}</span>{line}</div>
            ))
          ))}
        {mode === "diff" &&
          (diff === null ? (
            <div className="empty">加载中…</div>
          ) : diff.trim() === "" ? (
            <div className="empty">该文件无差异</div>
          ) : (
            diff.split("\n").map((line, i) => (
              <div key={i} className={`file-line ${line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : ""}`}>{line}</div>
            ))
          ))}
      </div>
    </div>
  );
}
