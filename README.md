# Pi Station

浅色、简洁的 pi coding agent 本地 Web 客户端（当前为界面骨架 / 可点击 Demo）。

## 运行

```bash
pnpm install        # 或 npm install
pnpm dev            # http://127.0.0.1:30142
pnpm build          # 产物在 dist/
pnpm typecheck
```

## 现状

- 三栏布局：侧栏会话列表 / 中间消息流（860px 居中）/ 右侧可折叠上下文面板
- 侧栏只有仓库名（小灰字）与会话标题，状态用小圆点表示
- 工具调用默认一行等宽字，点击展开输出块；扩展审批内联在时间线里
- 输入框自动增高，空输入时发送按钮禁用
- 数据全部来自 `src/demo-data.ts`，尚未接入 daemon / pi RPC

## 目录

```
src/
  App.tsx                 布局与状态
  demo-data.ts            会话、消息、工具卡片数据模型
  styles.css              全部样式（无 UI 框架依赖）
  components/
    Sidebar.tsx           侧栏
    ChatThread.tsx        消息流（用户 / 助手 / 工具 / 审批）
    Composer.tsx          输入框
    ContextPanel.tsx      右侧 文件/Diff/终端 面板
```

## 下一步可接

- `pi --mode rpc` 或 `@earendil-works/pi-coding-agent` SDK 作为数据源
- SSE 推送事件流，替换 `demo-data.ts`
- 会话文件读取、Diff 与终端接入
