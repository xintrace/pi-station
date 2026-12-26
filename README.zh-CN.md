# piweb

[![npm version](https://img.shields.io/npm/v/@xintrace/piweb.svg)](https://www.npmjs.com/package/@xintrace/piweb)
[![npm downloads](https://img.shields.io/npm/dm/@xintrace/piweb.svg)](https://www.npmjs.com/package/@xintrace/piweb)
[![license](https://img.shields.io/npm/l/@xintrace/piweb.svg)](https://github.com/xintrace/piweb/blob/main/LICENSE)

[English](./README.md) | 简体中文 | [介绍页](https://xintrace.github.io/piweb/)

一个轻量、浅色主题的本地 Web 客户端，用于 [pi coding agent](https://github.com/badlogic/pi-mono)。piweb 直接读取 `~/.pi/agent/sessions` 下的会话 JSONL 文件，并通过 `pi --mode rpc` 与 pi 通信，支持发送提示词、引导或中止回合、切换模型与思考等级，以及管理会话和配置——除 React 外不依赖任何 UI 框架。

## 截图

> 这里展示的所有会话、文件路径、diff、provider 和配置值均为**模拟数据**，仅用于示意。

![piweb 主界面，包含 edit diff 卡片和 Git diff 面板](https://xintrace.github.io/piweb/screenshots/chat-workspace.png)

三栏布局：左侧按项目分组的会话列表，中间为富文本消息历史（thinking 块、行级 `edit` diff 卡片、`bash` 工具卡片、Markdown 表格和语法高亮代码块），支持分支/书签导航和本轮编辑文件摘要，主窗口顶部标签栏可并排打开多个基于当前会话 fork 的临时对话，右侧上下文面板包含工作区 Git diff、文件和终端。

## 快速开始

需要 Node.js >= 20.11，并已安装 `pi` CLI 且可在 `PATH` 中找到。

从 npm 安装（[`@xintrace/piweb`](https://www.npmjs.com/package/@xintrace/piweb)）：

```bash
npx @xintrace/piweb               # 免安装直接运行，打开 http://127.0.0.1:30142
# 或
npm install -g @xintrace/piweb
piweb
```

从本地源码运行：

```bash
npm install
npm run build && npm start   # 打开 http://127.0.0.1:30142
```

开发模式（两个终端）：

```bash
npm run dev:api   # API + RPC 桥接，端口 30142
npm run dev       # Vite 开发服务器，端口 30143，将 /api 代理到 30142
```

### 命令行

全局安装后，直接使用 `piweb` 命令：

```bash
piweb                    # 启动，默认 http://127.0.0.1:30142
piweb --open             # 启动并打开浏览器
piweb --port 30150       # 使用其他端口启动
piweb status             # 查看运行中的实例
piweb open               # 在浏览器中打开运行中的实例
piweb stop --port 30142  # 停止指定端口的实例（--all 停止全部实例）
piweb update             # 更新全局安装（--check 仅检查版本）
piweb --version          # 查看已安装版本
piweb --help             # 查看完整帮助
```

| 命令 | 说明 |
| --- | --- |
| `piweb [start]` | 启动服务（默认行为） |
| `piweb status` | 查看运行中的实例 |
| `piweb stop [--port N] [--all]` | 停止运行中的实例 |
| `piweb open [--port N]` | 在浏览器中打开运行中的实例 |
| `piweb update [--check]` | 更新全局安装，或仅检查版本 |
| `piweb version` | 查看已安装版本（`-v`、`--version`） |
| `piweb help` | 查看帮助（`-h`、`--help`） |

启动选项：`-p, --port <port>`、`-H, --host <host>`、`--sessions <dir>`、`--open` / `--no-open`。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PIWEB_PORT` | `30142` | HTTP 监听端口 |
| `PIWEB_HOST` | `127.0.0.1` | HTTP 监听地址 |
| `PIWEB_SESSIONS` | `~/.pi/agent/sessions` | 会话 JSONL 文件根目录 |
| `PIWEB_PI_BIN` | `pi` | 用于启动 RPC 宿主的 `pi` 可执行文件路径 |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Pi agent 目录（settings、models、MCP、agents、skills） |

## 功能特性

### 会话与侧边栏

- **三栏布局**：左侧会话侧边栏（按项目分组，支持拖拽排序项目、折叠分组，宽度可在 180–560px 间调整，`⌘B` 切换显示）/ 中间消息流（最大 1040px）/ 可折叠的右侧上下文面板。右上角提供重命名、导出和文件面板按钮。
- **SSE 实时更新**：会话列表实时刷新，并跟随每个会话 JSONL 的当前活跃分支（沿 `parentId` 链回溯）。
- **分支浏览与书签**：解析 pi 完整的会话树（折叠 `label` 条目）。存在多个分支时，主会话标题旁会显示分支切换下拉（带只读历史徽标、回到当前分支和重命名入口）；非活跃分支以只读历史视图打开，但仍可通过 `fork` **编辑并重发**。支持 pi 的 `/label` 书签以及本地按会话书签（存储在 `localStorage`），点击可滚动并高亮对应消息。
- **会话导航线**：对话右侧常驻一条极简竖向导航线，只标记用户消息（蓝点）与助手文本回复（灰点），忽略工具调用和思考过程。节点按消息在会话中的位置分布（距离过近的节点会合并为一个簇），滚动时自动高亮当前节点；悬停或键盘聚焦时向左展开会话导航列表（角色、时间与内容预览），点击节点或列表条目即可平滑滚动到对应消息并短暂高亮。
- **上下文菜单**：右键或悬停 `⋯` 可重命名、导出 HTML / Markdown / JSON、克隆为新会话或归档/恢复。归档不会删除会话文件。
- **命令面板**：`⌘K` / `Ctrl+K` 搜索会话或执行快捷操作（新建会话、打开设置、切换侧栏/文件面板、切换代码块换行）。侧边栏收起状态会跨刷新保留。
- **多会话状态与通知**：侧边栏圆点指示运行中（蓝色）、等待扩展输入（琥珀色）以及已完成但未读（绿色）的会话；扩展请求未响应时前缀显示 `●`。后台完成和待处理的扩展请求会触发应用内 toast 和浏览器通知（首次发送时请求权限；页面未聚焦时的完成也会通知）。

### 消息与工具

- **乐观发送与流式输出**：提示词立即渲染在线程底部（失败时自动回滚并恢复输入框内容）。助手文本/thinking 增量与工具执行状态实时流式更新，刷新时保留已有消息以避免闪烁。
- **智能滚动**：输出期间自动吸底；向上滚动查看历史时暂停吸底并出现「回到最新」按钮。发送消息始终滚动到底部。
- **排队与中断**：`Enter` 发送（`Shift+Enter` 换行，运行中的回合通过 `steer` 排队），`Esc` 或停止按钮中止，可切换队列模式（`steer` / `follow-up`），并查看或清空排队消息。
- **模型、思考与目录控制**：模型和思考等级菜单从输入框左下方朝上弹出。新会话草稿在输入框上方提供目录与 Git 分支选择器（下拉过滤、手动输入路径、带 `localStorage` 收藏的原生文件夹选择器，可选本地分支或新建分支——分支 checkout 在首条消息前执行，冲突时安全中止）。
- **富工具卡片**：`edit` 渲染行级 diff（新增、删除、上下文），`write` 渲染文件预览，卡片头部显示 `+added −removed` 汇总。运行中的工具实时更新（`bash` 自动展开并跟随输出）。点击任意卡片查看完整输出。
- **Markdown 与代码**：支持标题、列表、表格、引用以及高亮代码块（highlight.js 浅色主题，按需加载），带语言标签和一键复制。可在设置中切换代码块自动换行。悬停消息可复制、引用到输入框（`>` 前缀）或添加书签。
- **完整 pi 历史渲染**：渲染助手 `thinking` 块、`compaction` 分隔线（可展开摘要）、`branch_summary`、`context_edit` 标记、`custom_message` 扩展消息，以及用户/工具条目中的内联图片。

### Fork、附件与命令

- **编辑重发 / fork**：悬停用户消息可**编辑并重发**（或从会话菜单克隆）：点击编辑只把原文回填输入框，当前消息流保持原样；发送后才会通过 `fork` 创建新分支会话、从该条消息处重新开始，不修改原会话。如果编辑的是会话首条用户消息（fork 点之前没有内容），发送后原会话会被自动删除，侧边栏不会留下重复会话（删除失败时退回归档，仍可从「已归档」恢复）。
- **附件与多模态输入**：粘贴或拖拽图片到输入框（缩略图预览、可移除），或点击回形针 / 拖拽任意文件。待发送附件按会话分别保留，切换会话不会丢失。文本文件以内联 `<file>` 块发送，图片作为图片附件发送，其他文件保存到 `~/.pi/agent/pi-station-uploads/` 并附带路径供 agent 读取。
- **`@` 文件引用**：输入 `@` 打开项目文件补全（优先 `git ls-files`，遵守 `.gitignore`，非 Git 仓库时回退为目录遍历），支持方向键 / Tab / Enter 选择。命中的文本文件以 `<file name="...">` 块附加（单文件 100 KB，总计 300 KB 上限；二进制或超大文件保留字面量 `@path`），发送后折叠为可展开卡片。
- **斜杠命令与 shell**：`/` 菜单包含 `/compact`、`/clone`、`/export`、`/new`（映射到 pi RPC），以及 pi 返回的 RPC 命令。输入 `!command` 直接通过 pi 的 `bash` RPC 执行（`Enter` 运行，`Esc` 中止），输出会记录在会话中。

### 上下文与会话运行时

- **上下文弹层**：点击输入框下方的 **Context XX%**（由 JSONL 本地即时计算）查看 token 输入/输出/缓存/费用统计，可带可选聚焦指令执行 **Compact**，并切换自动压缩 / 自动重试。压缩进度与结果通过 `compaction_start` / `compaction_end` 流式展示。
- **按会话运行时菜单**：**Runtime**（或设置中的「当前会话」标签页）通过 RPC 调整当前活跃会话的 steer/follow-up 投递模式、自动压缩和自动重试，不写入 `settings.json`（新会话恢复默认）。自动重试会在消息流中展示，并提供停止重试的控制。
- **空闲宿主回收**：RPC 宿主空闲 10 分钟后自动清理。

- **临时对话标签**（主窗口顶部标签栏「+」，或 `⌘K` 中的「新建侧边聊天」）：以当前会话为基准 fork 出的只读临时分支（继承当前会话历史并附加边界说明），存放在独立目录，不写入主会话、不出现在左侧会话列表，也不影响主会话上下文；当前会话尚未落盘或没有历史时退回空白临时会话；支持同时开启多个临时对话标签（每个独立临时分支，在主会话与临时对话标签之间切换时回答不中断）、流式回答、思考折叠、工具标签与停止；关闭标签或切换主会话后自动清理对应临时会话。

### 上下文面板（右侧栏）

- 读取真实项目目录树、Git 状态和 Git diff，文件查看器支持在文件内容与单文件 diff 间切换，并提供「本轮编辑过的文件」快捷入口。
- 内嵌**终端**（xterm.js + node-pty），首次使用时在会话工作目录中懒启动：交互式登录 shell，支持尺寸调整、重启与清空；切换面板标签时保持 PTY 连接不断开。

### 设置与管理

通过侧边栏**设置**按钮或 `⌘,` / `Ctrl+,` 打开。模态框使用统一外壳，标签页顺序为 **模型 / 会话 / 工具 / 子代理 / MCP / 技能 / 插件 / 界面 / 通知**（窄屏下可横向滚动）。

- **设置编辑**（会话 / 工具 / 通知 / 界面）：
  - 支持用户级 `~/.pi/agent/settings.json` 与项目级 `<cwd>/.pi/settings.json`，依据 `trust.json` 显示信任状态，并对仅限用户的键施加项目作用域限制。
  - 每个字段展示说明、实时来源 / 生效值以及修改指示点；已配置字段提供**清除**以恢复继承/默认值。默认工具使用 `+/-` chip 语义；下拉框使用统一的浮动 `SettingSelect` 样式，默认模型选项可搜索并按 provider 分组，在宿主运行时依据 `get_available_models` 校准（否则回退到 `models.json` / 模型缓存并标注来源）。
  - **Diff 确认与备份**：保存前预览逐字段 diff（旧 → 新）。写入是原子的，保留未知键与 `$schema`，保留 `.bak` 备份，并通过 `mtime` 检测外部修改。**恢复备份**会先预览差异再覆盖（覆盖前先将当前文件轮转为 `.bak`）。
  - **重启提示**：保存后会提示为所选作用域重启 RPC 宿主（用户级可一键重启所有宿主；运行中的会话需要二次确认；草稿会话宿主保持不变）。
- **管理面板**采用一致的工具栏 + 左侧列表 + 右侧详情的双栏布局（窄屏下纵向堆叠）：
  - **模型**：结合默认模型 / 思考等级设置（带 diff 确认和 `.bak` 保护）与 provider 管理——同时列出 `models.json` 中的自定义 provider 和 pi 的 `models-store.json` 目录缓存中的内置 provider（只读），展示上下文窗口、最大输出、thinking/图片支持、价格和 API key 状态，支持带校验的 JSON 编辑、`.bak` 与 `mtime` 冲突检测。每个模型都有开关，提供全局和按 provider 的批量**全部启用 / 全部禁用**操作；被禁用的模型会从模型选择器（按 provider 分组，单行显示 name 和 id）和默认模型候选中隐藏，且不修改 `models.json`（状态保存在 `pi-station-disabled-models.json`）。
  - **子代理**：聚合用户（`~/.pi/agent/agents`）、项目（`.pi/agents`）以及已安装包中的代理；支持创建、编辑、删除用户/项目 Markdown 定义，并校验 frontmatter 的 `name` / `description`。
  - **MCP**：读写用户 `~/.pi/agent/mcp.json` 与项目 `.pi/mcp.json`；支持添加（stdio/http）、启用/禁用、配置工具暴露范围、删除，或编辑完整 JSON 文件。
  - **技能**：聚合用户（`~/.pi/agent/skills`、`~/.agents/skills`）、项目（`.pi/skills`）和包中的技能，支持按关键词与来源过滤、预览 `SKILL.md`，以及创建/编辑/删除用户和项目技能。
  - **插件**：管理 `settings.json` 中的 `packages`（npm / git / 本地包，展示版本、安装状态和资源数量，支持添加/移除）以及 `~/.pi/agent/extensions` 下的本地扩展。
  - 面板底部提供**刷新**和**重启所有 RPC 宿主**（跳过草稿会话），以应用模型 / MCP / 技能 / 插件变更。
- **界面标签页**：设置搜索框、侧边栏宽度、新会话默认目录、收藏目录、代码块自动换行以及快捷键一览（保存在 `localStorage`）。

### 性能与运行时加固

- 设置、终端、文件查看器、语法高亮等重型 UI 按需拆包加载。
- 客户端支持时，JSON 与静态资源响应启用 gzip 压缩；会话详情响应带 `ETag` 并支持 `304 Not Modified`；会话图片使用长期缓存。
- 会话解析缓存按总字节数限制上限；会话列表并发计算。
- 所有 `/api/*` 请求与终端 WebSocket 校验 `Origin`/`Host`（仅允许本机 loopback 或同源），JSON 接口要求 `application/json`；非法 URL 编码返回 `400` 而不是让进程崩溃；渲染异常由 ErrorBoundary 隔离。

### 扩展 UI 桥接

内联处理 pi 扩展的即发即弃 UI 方法：`notify` → toast，`setStatus` → 状态栏，`setWidget` → 文本块，`setTitle` → 标题，`set_editor_text` → 预填输入框。交互式 `confirm` / `select` / `input` / `editor` 请求渲染在输入框上方，按会话跨刷新持久化（由服务端重放），并在侧边栏显示琥珀色等待圆点。

## 项目结构

```text
server.mjs               纯 Node 后端：会话 JSONL 解析、SSE、pi --mode rpc 桥接、配置与 fs/git API
src/
  App.tsx                布局与应用状态
  api.ts                 fetch / SSE hooks 与 RPC 封装
  messages.ts            会话条目 → UI 消息模型
  types.ts               数据类型
  i18n.ts, i18n-en.ts    双语文案（英文 / 中文，自动检测或持久化）
  styles.css             全部样式（无 CSS/UI 框架）
  components/
    Sidebar.tsx           按项目分组的会话侧边栏
    ChatThread.tsx        消息流、工具卡片、书签栏、会话导航线
    SessionBranchMenu.tsx 挂在主会话标题旁的分支切换下拉
    Composer.tsx          提示词编辑器、附件、@ 引用、/ 与 ! 命令
    ContextMeter.tsx      上下文用量弹层与压缩控制
    ContextPanel.tsx      右侧文件 / Diff / 终端面板
    SideTabSessions.tsx   主窗口标签栏内的临时对话标签容器
    SideChat.tsx          单个临时对话标签（以当前会话为基准的临时分支）
    TerminalPane.tsx      内嵌 xterm.js + node-pty 终端面板
    FileViewer.tsx        文件内容与单文件 diff 查看器
    SettingsDialog.tsx    统一设置与管理对话框
    ManagePanels.tsx      模型 / 子代理 / MCP / 技能 / 插件面板
    SessionRuntimeMenu.tsx  按会话的 RPC 运行时控制
    CommandPalette.tsx    ⌘K 命令面板
    ErrorBoundary.tsx     渲染异常隔离
  export.ts               Markdown / JSON 会话导出辅助函数
test/                     Node 测试（消息转换 + 服务端安全/ETag）
```

## 开发

```bash
npm run dev        # Vite 开发服务（/api 代理到 30142）
npm run dev:api    # Node API 服务
npm run typecheck  # tsc --noEmit
npm run lint       # Biome 检查
npm run test       # Node 测试运行器（需要 Node 22.6+ 以剥离 TS 类型）
npm run build      # 生产构建
```

## 已知限制

- **共享会话文件**：不要向同时被其他 pi 进程（例如本地 TUI 或 pi-web 实例）使用的会话发送消息。每个 piweb RPC 宿主都是独立的 `pi` 进程，会写入同一个会话 JSONL 文件。
- **终端访问**：内嵌终端使用本地 PTY，仅适用于 `127.0.0.1` 访问；默认以 `$SHELL`（macOS 上为 `/bin/zsh`）作为登录 shell。
- **多窗口查看**：在其他标签页或窗口打开同一活跃会话时，切回时会从服务端的 `liveTurn` 缓存恢复流式文本和 thinking 快照。
- **语言**：UI 文案以中文为键并附带英文词典；英文浏览器默认显示英文，其余默认显示中文（可在设置中调整）。
