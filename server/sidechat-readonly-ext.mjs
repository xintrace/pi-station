// 仅通过 pi `-e` 注入到侧边聊天专用进程的 pi 扩展：在工具执行前与用户 bash 执行前强制只读策略。
import { checkSidechatBashCommand, isSidechatToolCallAllowed } from "./sidechat-policy.mjs";

export default function sidechatReadonlyExtension(pi) {
  pi.on("tool_call", (event) => {
    if ((process.env.PIWEB_SIDECHAT ?? process.env.PI_STATION_SIDECHAT) !== "1") return undefined;
    return isSidechatToolCallAllowed(event.toolName, event.input, () => {
      try {
        return pi.getAllTools?.() ?? [];
      } catch {
        return [];
      }
    });
  });

  pi.on("user_bash", (event) => {
    if ((process.env.PIWEB_SIDECHAT ?? process.env.PI_STATION_SIDECHAT) !== "1") return undefined;
    const reason = checkSidechatBashCommand(event.command);
    if (reason) {
      return {
        result: {
          output: reason,
          exitCode: 1,
          cancelled: false,
          truncated: false,
        },
      };
    }
    return undefined;
  });
}
