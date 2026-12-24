import { useEffect, useId, useState } from "react";
import { gitBranches, type GitBranches } from "../api";

interface NewSessionSetupProps {
  cwd: string;
  knownCwds: string[];
  branch: string;
  onChangeCwd: (cwd: string) => void;
  onChangeBranch: (branch: string) => void;
}

export function NewSessionSetup({
  cwd,
  knownCwds,
  branch,
  onChangeCwd,
  onChangeBranch,
}: NewSessionSetupProps) {
  const uid = useId();
  const [dirText, setDirText] = useState(cwd);
  const [gitInfo, setGitInfo] = useState<GitBranches | null>(null);

  useEffect(() => {
    setDirText(cwd);
  }, [cwd]);

  useEffect(() => {
    let alive = true;
    setGitInfo(null);
    if (!cwd) return;
    gitBranches(cwd)
      .then((info) => {
        if (alive) setGitInfo(info);
      })
      .catch(() => {
        if (alive) setGitInfo({ isRepo: false, current: "", branches: [] });
      });
    return () => {
      alive = false;
    };
  }, [cwd]);

  function commitDir() {
    const next = dirText.trim().replace(/\/+$/, "") || "/";
    setDirText(next);
    if (next !== cwd) onChangeCwd(next);
  }

  return (
    <div className="ns-setup" onKeyDown={(e) => e.stopPropagation()}>
      <div className="ns-title">新会话</div>
      <div className="ns-row">
        <label className="ns-label" htmlFor={`${uid}-dir`}>目录</label>
        <input
          id={`${uid}-dir`}
          className="ns-input"
          list={`${uid}-cwd-list`}
          value={dirText}
          spellCheck={false}
          onChange={(e) => setDirText(e.target.value)}
          onBlur={commitDir}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitDir();
              (e.target as HTMLInputElement).blur();
            }
          }}
          placeholder="/path/to/project"
        />
        <datalist id={`${uid}-cwd-list`}>
          {knownCwds.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
      </div>
      <div className="ns-row">
        <label className="ns-label" htmlFor={`${uid}-branch`}>分支</label>
        <input
          id={`${uid}-branch`}
          className="ns-input"
          list={`${uid}-branch-list`}
          value={branch}
          spellCheck={false}
          disabled={Boolean(gitInfo && !gitInfo.isRepo)}
          onChange={(e) => onChangeBranch(e.target.value)}
          onBlur={() => {
            const t = branch.trim();
            if (t !== branch) onChangeBranch(t);
          }}
          placeholder={
            gitInfo === null
              ? "加载分支…"
              : gitInfo.isRepo
                ? `保持当前分支（${gitInfo.current || "HEAD"}）`
                : "非 git 仓库"
          }
        />
        <datalist id={`${uid}-branch-list`}>
          {(gitInfo?.branches ?? []).map((b) => (
            <option key={b} value={b} />
          ))}
        </datalist>
      </div>
      <div className="ns-hint">
        {branch.trim() && branch.trim() !== gitInfo?.current
          ? `发送第一条消息时切换到分支 ${branch.trim()}（本地不存在则新建）`
          : "默认使用当前目录与当前分支；发送第一条消息时启动"}
      </div>
    </div>
  );
}
