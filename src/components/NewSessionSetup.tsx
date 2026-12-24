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

  const trimmedBranch = branch.trim();
  const willSwitch = Boolean(trimmedBranch && trimmedBranch !== gitInfo?.current);

  return (
    <div className="ns-bar" onKeyDown={(e) => e.stopPropagation()}>
      <div className="ns-row">
        <span className="ns-label">目录</span>
        <input
          id={`${uid}-dir`}
          className="ns-input ns-dir"
          list={`${uid}-cwd-list`}
          value={dirText}
          spellCheck={false}
          aria-label="新会话目录"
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
          title="工作目录：选择已知项目或输入任意路径（Enter/失焦确认）"
        />
        <datalist id={`${uid}-cwd-list`}>
          {knownCwds.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
        <span className="ns-label ns-branch-label">分支</span>
        <input
          id={`${uid}-branch`}
          className="ns-input ns-branch"
          list={`${uid}-branch-list`}
          value={branch}
          spellCheck={false}
          aria-label="新会话分支"
          disabled={Boolean(gitInfo && !gitInfo.isRepo)}
          onChange={(e) => onChangeBranch(e.target.value)}
          onBlur={() => {
            const t = branch.trim();
            if (t !== branch) onChangeBranch(t);
          }}
          placeholder={
            gitInfo === null
              ? "分支加载中…"
              : gitInfo.isRepo
                ? `当前 ${gitInfo.current || "HEAD"}`
                : "非 git 仓库"
          }
          title="目标分支：留空保持当前分支；选择已有分支或输入新分支名，将在发送第一条消息时切换"
        />
        <datalist id={`${uid}-branch-list`}>
          {(gitInfo?.branches ?? []).map((b) => (
            <option key={b} value={b} />
          ))}
        </datalist>
      </div>
      {willSwitch && (
        <div className="ns-note">发送时将切换到分支 {trimmedBranch}（不存在则新建）</div>
      )}
    </div>
  );
}
