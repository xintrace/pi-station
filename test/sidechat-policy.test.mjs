import test from "node:test";
import assert from "node:assert/strict";
import {
  checkSidechatBashCommand,
  isSidechatToolCallAllowed,
} from "../server/sidechat-policy.mjs";
import sidechatReadonlyExtension from "../server/sidechat-readonly-ext.mjs";

test("sidechat policy: 允许常见只读命令与只读 git", () => {
  for (const cmd of [
    "ls -la src",
    "cat package.json | head -20",
    "rg 'foo;bar' src",
    'grep -n "a>b" file.txt',
    "rg 'a\"b' src",
    "find . -name '*.ts'",
    "fd -e ts",
    "git status",
    "git log --oneline -5",
    "git diff HEAD~1",
    "git branch --list",
    "git branch",
    "git remote -v",
    "git config --list",
    "git stash list",
  ]) {
    assert.equal(checkSidechatBashCommand(cmd), null, `应允许: ${cmd}`);
  }
});

test("sidechat policy: 拦截写操作、命令替换、重定向与逃逸", () => {
  for (const cmd of [
    "rm -rf /tmp/x",
    "touch a.txt",
    "echo hi > a.txt",
    "cat a; rm b",
    "ls && touch x",
    "true || touch x",
    "ls & touch x",
    "cat x | sh",
    "$(touch /tmp/pwn)",
    "`touch /tmp/pwn`",
    'grep x "$(touch /tmp/pwn)"',
    'echo "`touch /tmp/pwn`"',
    "find . -name x -delete",
    "find . -exec rm {} +",
    "fd -x rm",
    "rg --pre 'sh -c id' foo",
    "git branch evil",
    "git branch -D main",
    "git tag -a v1 -m hi",
    "git checkout main",
    "git commit -m x",
    "git push",
    "git diff --output=/tmp/leak",
    "git config user.name hacker",
    "git config --edit",
    "sed -i 's/a/b/' f",
    "ls\nrm -rf /tmp/x",
    "ls 'unclosed",
  ]) {
    assert.notEqual(checkSidechatBashCommand(cmd), null, `应拦截: ${cmd}`);
  }
});

test("sidechat policy: tool_call 按只读 fail-closed 拦截写工具与网关", () => {
  assert.deepEqual(
    isSidechatToolCallAllowed("edit", { path: "a" }),
    { block: true, reason: isSidechatToolCallAllowed("edit", { path: "a" }).reason },
  );
  for (const name of ["edit", "write", "mcp", "codemode", "run_code", "subagent", "unknown_custom"]) {
    const r = isSidechatToolCallAllowed(name, {}, () => []);
    assert.equal(r?.block, true, name);
  }
  for (const name of ["read", "grep", "find", "ls", "web_search"]) {
    assert.equal(isSidechatToolCallAllowed(name, {}), undefined, name);
  }
  assert.equal(isSidechatToolCallAllowed("bash", { command: "git status" }), undefined);
  assert.equal(isSidechatToolCallAllowed("bash", { command: "rm -rf ." })?.block, true);
  assert.equal(isSidechatToolCallAllowed("powershell", { command: "dir" })?.block, true);

  const meta = (extra) => () => [{ name: "custom_ro", annotations: { readOnlyHint: true }, ...extra }];
  assert.equal(isSidechatToolCallAllowed("custom_ro", {}, meta({})), undefined);
  assert.equal(isSidechatToolCallAllowed("custom_ro", {}, meta({ annotations: { readOnlyHint: true, destructiveHint: true } }))?.block, true);
  assert.equal(isSidechatToolCallAllowed("custom_ro", {}, meta({ reachesTools: ["bash"] }))?.block, true);
});

test("sidechat extension: 仅在 PI_STATION_SIDECHAT=1 时生效，user_bash 以失败结果返回拒绝原因", () => {
  const handlers = {};
  sidechatReadonlyExtension({ on: (name, fn) => { handlers[name] = fn; }, getAllTools: () => [] });
  const prev = process.env.PI_STATION_SIDECHAT;
  try {
    delete process.env.PI_STATION_SIDECHAT;
    assert.equal(handlers.tool_call({ toolName: "write", input: {} }), undefined);
    process.env.PI_STATION_SIDECHAT = "1";
    assert.equal(handlers.tool_call({ toolName: "write", input: {} }).block, true);
    const blocked = handlers.user_bash({ command: "touch /tmp/x", cwd: "/tmp" });
    assert.equal(blocked.result.exitCode, 1);
    assert.match(blocked.result.output, /只读/);
    assert.equal(handlers.user_bash({ command: "ls -la", cwd: "/tmp" }), undefined);
  } finally {
    if (prev === undefined) delete process.env.PI_STATION_SIDECHAT;
    else process.env.PI_STATION_SIDECHAT = prev;
  }
});
