# Pi Station

浅色、简洁的 pi coding agent 本地 Web 客户端：直接读取 `~/.pi/agent/sessions` 的会话 JSONL，通过 `pi --mode rpc` 发送消息、中断、切换思考等级与管理会话。

## 运行

```bash
npm install
npm run build && npm start   # 打开 http://127.0.0.1:30142
```

开发模式（两个终端）：

```bash
npm run dev:api   # 后端 + 静态托管：30142
npm run dev       # Vite dev server：30143，/api 代理到 30142
```

环境变量：`PI_STATION_PORT`（默认 30142）、`PI_STATION_HOST`（默认 127.0.0.1）、`PI_STATION_SESSIONS`（默认 `~/.pi/agent/sessions`）、`PI_STATION_PI_BIN`（默认 `pi`）。

## 现状

- 三栏布局：左侧会话列表（按项目分组，支持项目拖拽排序、项目折叠展开、标题筛选、会话归档/恢复，可拖拽调宽 180–560px、可收起，快捷键 ⌘B）/ 中间消息流（1040px 居中）/ 右侧可折叠文件面板；重命名、导出、文件面板开关 3 个功能按钮固定在窗口最右上角
- 会话列表通过 SSE 实时刷新；读取 session JSONL 的 active 分支（沿 `parentId` 回溯）
- 消息流渲染用户消息、助手 Markdown（marked + DOMPurify，支持标题/列表/表格/代码块/引用）、工具调用卡片（点击展开输出），扩展审批 / 选择 / 输入请求内联在输入框上方
- 发送消息（⌘Enter / Ctrl+Enter；运行中自动 `steer` 排队）、中断（Esc / ■）、排队消息条（显示内容并支持清空回填）、重命名、导出 HTML
- 模型切换与思考强度菜单位于输入框左下方（向上弹出）；输入框右下方为「上下文」占用百分比按钮（本地解析 JSONL 即时显示，点击弹出详情卡）
- 新建会话：点击即时在前端切出新会话草稿（后台异步启动 RPC host 并回填 key 与模型），发送首条消息落盘后自动切到真实会话
- 新会话支持选择工作目录与 git 分支：目录与分支小按钮位于输入框正上方左侧（无横条外框），样式与模型/思考按钮一致；目录支持下拉筛选、输入路径和系统原生选择器添加常用目录（localStorage 保存），分支支持本地列表与新建分支；分支切换在发送第一条消息前执行，工作区冲突时中止并保留输入文本
- 上下文面板：读取真实目录树、git 状态与 diff、文件内容（内容 / Diff 切换）
- `session_info` 条目不会打断分支回溯

## 目录

```
server.mjs                纯 Node 后端：会话解析、SSE、pi --mode rpc 桥、fs/git 只读接口
src/
  App.tsx                 布局与状态
  api.ts                  fetch / SSE hooks 与 RPC 封装
  messages.ts             session entries → 界面消息
  types.ts                数据类型
  styles.css              全部样式（无 UI 框架依赖）
  components/
    Sidebar.tsx           侧栏（项目分组、新建会话）
    ChatThread.tsx        消息流
    Composer.tsx          输入框
    ContextPanel.tsx      右侧 文件 / Diff / 终端 面板
    FileViewer.tsx        文件内容 / 单文件 diff 查看
```

## 已知限制

- 上下文面板的「终端」标签仍是占位，尚未接 PTY
- 不要对正被其它 pi 进程（如本机 TUI / pi-web）使用的会话发送消息：RPC host 是独立 pi 进程，会写同一个 session 文件
- 多标签/另一窗口打开同一正在运行的会话时，新打开的窗口不会实时显示流式文本（需重新切一次会话才会显示运行中状态）

## 近期新增能力

- 消息多模态：输入框直接粘贴/拖拽图片发送（缩略图预览、可移除）。
- 消息分叉：user 消息悬停点「编辑重发」（或右键会话菜单的克隆）调 pi `fork` 在新分支会话继续，原会话不变。
- 上下文压缩：输入框下方「上下文 XX%」卡片内可一键压缩；监听 `compaction_start/end` 显示压缩状态与结果。
- 内置命令与 shell：`/` 菜单包含 `/compact`、`/clone`、`/export`、`/new`（映射到对应 RPC）；输入 `!命令` 直接走 pi `bash` RPC（Enter 执行、Esc 中断），结果写入会话。
- 会话菜单：侧栏会话行支持右键或悬停 `⋯` 菜单（重命名、导出 HTML、克隆为新会话、归档/恢复）。
