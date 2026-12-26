// 通过 pi `-e` 注入到普通会话 host 的内部扩展：
// 供「编辑重发」在原会话文件内调用 navigateTree 移动 leaf，而不是 fork 出第二个会话文件、重建整个 runtime。
export default function piwebBranchExtension(pi) {
  pi.registerCommand("piweb:branch", {
    description: "piweb internal: branch from the parent of a user message",
    handler: async (args, ctx) => {
      const targetId = args.trim();
      if (!targetId) return;
      try {
        const result = await ctx.navigateTree(targetId, { summarize: false });
        if (result?.cancelled) ctx.ui.notify("分支已取消", "warning");
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
      }
    },
  });
}
