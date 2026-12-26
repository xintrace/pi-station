import test from "node:test";
import assert from "node:assert/strict";
import piwebBranchExtension from "../server/piweb-branch-ext.mjs";

function setup() {
  const commands = new Map();
  piwebBranchExtension({
    registerCommand(name, opts) {
      commands.set(name, opts);
    },
  });
  const cmd = commands.get("piweb:branch");
  return { commands, cmd };
}

function mockCtx(resultOrError) {
  const calls = { navigate: [], notify: [] };
  return {
    calls,
    ctx: {
      async navigateTree(targetId, options) {
        calls.navigate.push([targetId, options]);
        if (resultOrError instanceof Error) throw resultOrError;
        return resultOrError ?? { cancelled: false };
      },
      ui: {
        notify(text, type) {
          calls.notify.push([text, type]);
        },
      },
    },
  };
}

test("piweb-branch-ext 注册 piweb:branch 并在原会话树内无摘要导航", async () => {
  const { commands, cmd } = setup();
  assert.ok(commands.has("piweb:branch"));
  const { calls, ctx } = mockCtx({ cancelled: false });
  await cmd.handler("  entry-123  ", ctx);
  assert.deepEqual(calls.navigate, [["entry-123", { summarize: false }]]);
  assert.deepEqual(calls.notify, []);
});

test("空参数不触发导航", async () => {
  const { cmd } = setup();
  const { calls, ctx } = mockCtx({ cancelled: false });
  await cmd.handler("   ", ctx);
  assert.deepEqual(calls.navigate, []);
});

test("导航被取消时给出提示", async () => {
  const { cmd } = setup();
  const { calls, ctx } = mockCtx({ cancelled: true });
  await cmd.handler("e1", ctx);
  assert.deepEqual(calls.notify, [["分支已取消", "warning"]]);
});

test("导航抛错时通过 notify 上报错误而不向外抛出", async () => {
  const { cmd } = setup();
  const { calls, ctx } = mockCtx(new Error("busy session"));
  await cmd.handler("e1", ctx);
  assert.deepEqual(calls.notify, [["busy session", "error"]]);
});
