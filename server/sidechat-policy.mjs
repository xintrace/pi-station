// SideChat（侧边聊天）只读策略：拦截写文件工具与非只读 shell 命令，同时保留读代码/查文件/只读 git 能力。

const SIMPLE_READ_COMMANDS = new Set([
  "ls", "pwd", "cat", "head", "tail", "wc", "stat", "file", "du", "df",
  "echo", "printf", "which", "whereis", "realpath", "dirname", "basename", "tree", "jq",
]);

const READ_ONLY_TOOL_NAMES = new Set([
  "read", "grep", "find", "ls", "web_search", "web_fetch", "fetch_content",
  "tool_search", "symbol_search", "project_report", "module_report",
  "lens_diagnostics", "search_context", "lsp_navigation", "ast_grep_search",
]);

// 即使自带提示或属于网关类工具，也禁止在侧边聊天里间接触发写入或启动子任务
const ALWAYS_BLOCKED_TOOLS = new Set(["mcp", "codemode", "run_code", "edit", "write", "apply_patch"]);

function basenameCmd(raw) {
  const idx = Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\"));
  return (idx >= 0 ? raw.slice(idx + 1) : raw).toLowerCase();
}

/**
 * 解析「仅由管道连接的白名单只读命令」的 argv；出现未加引号/未转义的 shell 元字符、变量替换、命令替换、重定向、后台执行或换行即拒绝。
 * 返回 string[][]（每段一个 argv），解析失败返回 null。
 */
export function parseReadOnlyPipeline(command) {
  if (typeof command !== "string") return null;
  if (command.length > 2000) return null;
  if (/[\r\n\0]/.test(command)) return null;

  const segments = [[]];
  let token = "";
  let hasToken = false;
  let quote = null;

  const pushToken = () => {
    if (hasToken) {
      segments.at(-1).push(token);
      token = "";
      hasToken = false;
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else token += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\") {
        const next = command[++i];
        if (next === undefined) return null;
        token += next;
      } else if (ch === "`" || ch === "$") {
        return null; // 双引号内仍可发生命令替换/变量替换
      } else {
        token += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      pushToken();
    } else if (ch === "'") {
      quote = "'";
      hasToken = true;
    } else if (ch === '"') {
      quote = '"';
      hasToken = true;
    } else if (ch === "\\") {
      const next = command[++i];
      if (next === undefined) return null;
      token += next;
      hasToken = true;
    } else if (ch === "|") {
      if (command[i + 1] === "|") return null;
      pushToken();
      segments.push([]);
    } else if (";&><`$(){}".includes(ch)) {
      return null;
    } else {
      token += ch;
      hasToken = true;
    }
  }
  if (quote !== null) return null;
  pushToken();
  for (const seg of segments) {
    if (seg.length === 0) return null;
  }
  return segments;
}

function validateGitArgs(rest) {
  let i = 0;
  while (rest[i] === "-C" || rest[i] === "--no-pager" || rest[i] === "--literal-pathspecs") {
    i += rest[i] === "-C" ? 2 : 1;
  }
  if (rest[i] === undefined || rest[i].startsWith("-")) {
    return "仅允许白名单内的 git 只读子命令（status/log/diff/show/branch --list 等）";
  }
  const sub = rest[i];
  const subArgs = rest.slice(i + 1);
  for (const a of subArgs) {
    if (a.startsWith("--output") || a.startsWith("--ext-diff") || a.startsWith("--textconv") || a.startsWith("--exec")) {
      return `git 参数 ${a} 可能写文件或调用外部命令，已拦截`;
    }
  }
  const readSubs = new Set([
    "status", "log", "diff", "show", "blame", "rev-parse", "ls-files", "ls-tree",
    "show-ref", "rev-list", "describe", "whatchanged", "shortlog", "grep", "cat-file", "name-rev",
  ]);
  if (readSubs.has(sub)) return null;
  if (sub === "branch") {
    if (subArgs.some((a) => ["-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy", "--set-upstream-to", "--edit-description"].includes(a))) {
      return "git branch 写分支操作已拦截（仅允许 branch / branch --list 查看）";
    }
    const positional = subArgs.filter((a) => !a.startsWith("-"));
    if (positional.length > 0 && !subArgs.some((a) => a === "--list" || a === "-l" || a === "--list-only")) {
      return "git branch 后跟分支名会创建分支，已拦截（查看分支请加 --list）";
    }
    return null;
  }
  if (sub === "tag") {
    if (subArgs.some((a) => ["-a", "-s", "-u", "-m", "-F", "-d", "--annotate", "--sign", "--message", "--file", "--delete"].includes(a))) {
      return "git tag 创建/删除标签操作已拦截（仅允许查看）";
    }
    return null;
  }
  if (sub === "remote") {
    if (subArgs.length === 0 || subArgs.every((a) => a === "-v" || a === "--verbose")) return null;
    if (subArgs[0] === "get-url") return null;
    return "git remote 仅允许查看（remote -v / get-url）";
  }
  if (sub === "config") {
    if (subArgs.some((a) => ["--edit", "-e", "--unset", "--unset-all", "--replace-all", "--add", "--rename-section", "--remove-section"].includes(a))) {
      return "git config 修改配置已拦截";
    }
    const positional = subArgs.filter((a) => !a.startsWith("-"));
    const hasSetMode = subArgs.some((a) => a === "--add" || a === "--replace-all");
    if (positional.length > 1 || positional.some((p) => p.includes("=")) || hasSetMode) {
      return "git config 仅允许读取（--list / --get / 单键名）";
    }
    return null;
  }
  if (sub === "stash") {
    if (subArgs[0] === "list" || subArgs[0] === "show") return null;
    return "git stash 仅允许 list / show";
  }
  return `git ${sub} 不在只读子命令白名单内，已拦截`;
}

function validateSegmentArgv(argv) {
  const cmd = basenameCmd(argv[0]);
  const args = argv.slice(1);
  if (SIMPLE_READ_COMMANDS.has(cmd)) return null;
  if (cmd === "grep" || cmd === "egrep" || cmd === "fgrep" || cmd === "rg") {
    if (args.some((a) => a.startsWith("--pre") || a === "--hostname-bin")) {
      return `${cmd} 的 --pre 参数会执行外部命令，已拦截`;
    }
    return null;
  }
  if (cmd === "find") {
    for (const a of args) {
      if (a === "-delete" || a.startsWith("-exec") || a.startsWith("-ok") || a === "-fprint" || a === "-fprint0" || a === "-fls") {
        return `find ${a} 会执行命令或写入文件，已拦截`;
      }
    }
    return null;
  }
  if (cmd === "fd" || cmd === "fdfind") {
    if (args.some((a) => a === "-x" || a === "-X" || a.startsWith("--exec"))) {
      return "fd --exec/-x 会执行外部命令，已拦截";
    }
    return null;
  }
  if (cmd === "git") return validateGitArgs(args);
  return null; // 不在白名单时由 checkSegment 外层统一拦截
}

/**
 * 校验 `!command` 或 bash 工具 command 是否允许在只读 SideChat 中执行；返回 null 表示允许，否则返回拒绝原因。
 */
export function checkSidechatBashCommand(command) {
  const segments = parseReadOnlyPipeline(command);
  if (!segments) {
    return "侧边聊天为只读模式：bash 仅允许简单只读命令（可用 | 连接），禁止重定向、变量/命令替换、多命令串联或脚本；如需写操作请在主会话执行。";
  }
  const allowedNames = new Set([
    ...SIMPLE_READ_COMMANDS, "grep", "egrep", "fgrep", "rg", "find", "fd", "fdfind", "git",
  ]);
  for (const seg of segments) {
    const cmd = basenameCmd(seg[0]);
    if (!allowedNames.has(cmd)) {
      return `侧边聊天为只读模式：命令「${cmd}」不在只读白名单内，已阻止执行。`;
    }
    const reason = validateSegmentArgv(seg);
    if (reason) return `侧边聊天为只读模式：${reason}`;
  }
  return null;
}

/**
 * pi `tool_call` 事件拦截器：返回 `{ block: true, reason }` 或 undefined（放行）。
 */
export function isSidechatToolCallAllowed(toolName, input, getAllTools) {
  const name = String(toolName ?? "");
  if (name === "bash") {
    const reason = checkSidechatBashCommand(input?.command ?? "");
    return reason ? { block: true, reason } : undefined;
  }
  if (name === "powershell") {
    return { block: true, reason: "侧边聊天为只读模式：不支持执行 PowerShell 命令。" };
  }
  if (READ_ONLY_TOOL_NAMES.has(name) && !ALWAYS_BLOCKED_TOOLS.has(name)) {
    return undefined;
  }
  if (ALWAYS_BLOCKED_TOOLS.has(name)) {
    return { block: true, reason: `侧边聊天为只读模式，已阻止工具调用：${name}。如需修改文件或执行写操作，请在主会话中进行。` };
  }
  try {
    const tools = typeof getAllTools === "function" ? getAllTools() : [];
    const info = Array.isArray(tools) ? tools.find((t) => t?.name === name) : undefined;
    if (
      info &&
      info.annotations?.readOnlyHint === true &&
      info.annotations?.destructiveHint !== true &&
      !(Array.isArray(info.reachesTools) && info.reachesTools.length > 0)
    ) {
      return undefined;
    }
  } catch {
    // 查询工具元数据失败时按只读 fail-closed 处理
  }
  return {
    block: true,
    reason: `侧边聊天为只读模式，已阻止工具调用：${name || "(unknown)"}（仅放行只读工具，且拒绝会调用其他工具的网关）。如需执行此操作，请在主会话中进行。`,
  };
}
