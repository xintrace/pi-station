# piweb

English | [简体中文](./README.zh-CN.md) | [Landing Page](https://xintrace.github.io/piweb/)

[![npm version](https://img.shields.io/npm/v/@xintrace/piweb.svg)](https://www.npmjs.com/package/@xintrace/piweb)
[![npm downloads](https://img.shields.io/npm/dm/@xintrace/piweb.svg)](https://www.npmjs.com/package/@xintrace/piweb)
[![license](https://img.shields.io/npm/l/@xintrace/piweb.svg)](https://github.com/xintrace/piweb/blob/main/LICENSE)

A lightweight, light-themed local web client for the [pi coding agent](https://github.com/badlogic/pi-mono). piweb reads session JSONL files directly from `~/.pi/agent/sessions` and talks to pi over `pi --mode rpc` to send prompts, steer or abort turns, switch models and thinking levels, and manage sessions and configuration — with zero UI framework dependencies beyond React.

## Screenshot

> All sessions, file paths, diffs, providers, and configuration values shown here are **mock data** generated solely for illustration.

![piweb main workspace with an edit diff card and Git diff panel](https://xintrace.github.io/piweb/screenshots/chat-workspace.png)

Three-pane layout with project-grouped sessions on the left, rich message history in the center (thinking blocks, line-level `edit` diff cards, `bash` tool cards, Markdown tables and syntax-highlighted code blocks), branch/bookmark navigation, per-turn edited-file summary, a main-window tab bar for temporary side chats forked from the current session, and a right-hand context panel with workspace Git diff, files, and terminal.

## Quick Start

Requires Node.js >= 20.11 and the `pi` CLI installed and available on `PATH`.

Install from npm ([`@xintrace/piweb`](https://www.npmjs.com/package/@xintrace/piweb)):

```bash
npx @xintrace/piweb               # run without installing, opens http://127.0.0.1:30142
# or
npm install -g @xintrace/piweb
piweb
```

From a local checkout:

```bash
npm install
npm run build && npm start   # open http://127.0.0.1:30142
```

Development mode (two terminals):

```bash
npm run dev:api   # API + RPC bridge on 30142
npm run dev       # Vite dev server on 30143, proxying /api to 30142
```

### CLI

After a global install, use the `piweb` command:

```bash
piweb                    # start on http://127.0.0.1:30142
piweb --open             # start and open the browser
piweb --port 30150       # start on another port
piweb status             # list running servers
piweb open               # open the running server in the browser
piweb stop --port 30142  # stop a running server (--all stops every instance)
piweb update             # update the global npm install (--check only checks)
piweb --version          # print the installed version
piweb --help             # show full help
```

| Command | Description |
| --- | --- |
| `piweb [start]` | Start the server (default) |
| `piweb status` | List running servers |
| `piweb stop [--port N] [--all]` | Stop a running server |
| `piweb open [--port N]` | Open the running server in the browser |
| `piweb update [--check]` | Update the global install, or only check for updates |
| `piweb version` | Print the installed version (`-v`, `--version`) |
| `piweb help` | Show help (`-h`, `--help`) |

Start options: `-p, --port <port>`, `-H, --host <host>`, `--sessions <dir>`, `--open` / `--no-open`.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PIWEB_PORT` | `30142` | HTTP listen port |
| `PIWEB_HOST` | `127.0.0.1` | HTTP listen address |
| `PIWEB_SESSIONS` | `~/.pi/agent/sessions` | Root directory of session JSONL files |
| `PIWEB_PI_BIN` | `pi` | Path to the `pi` binary used to spawn RPC hosts |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Pi agent directory (settings, models, MCP, agents, skills) |

## Features

### Sessions & Sidebar

- **Three-pane layout**: left session sidebar (grouped by project, drag-to-reorder projects, collapsible groups, width resizable from 180–560px, toggle with `⌘B`) / centered message stream (max 1040px) / collapsible right context panel. Rename, export, and file-panel buttons sit in the top-right corner.
- **Live updates via SSE**: session lists refresh in real time and follow the active branch of each session JSONL (walking `parentId` links).
- **Branch browser & bookmarks**: parses pi's full session tree (folding `label` entries). When multiple branches exist, a branch switcher appears next to the main session title in the tab bar (with read-only history badges, a return-to-current action, and rename entry); non-active branches open in a read-only historical view where you can still **Edit & resend** via `fork`. Supports pi `/label` bookmarks and local per-session bookmarks (stored in `localStorage`) that scroll to and highlight a message.
- **Conversation navigation rail**: a minimal persistent vertical rail on the right side of the conversation marks only user messages (blue dots) and assistant text replies (gray dots), ignoring tool calls and thinking blocks. Nodes are placed by their position in the session (nodes that land too close together merge into a cluster) and the current node is highlighted while scrolling; hovering or keyboard-focusing expands a navigation list (role, time and preview) to the left, and clicking a node or list entry smoothly scrolls to the message and briefly highlights it.
- **Context menus**: right-click or hover `⋯` on a session for rename, export HTML / Markdown / JSON, clone as new session, or archive/restore. Session files are never deleted by archive.
- **Command palette**: press `⌘K` / `Ctrl+K` to search sessions or run quick actions (new session, open settings, toggle sidebar/panel, toggle code wrapping). Sidebar collapsed state persists across reloads.
- **Multi-session status & notifications**: sidebar dots indicate running (blue), awaiting extension input (amber), and finished-but-unread (green) sessions, with a `●` prefix when extension requests are unanswered. Background completions and pending extension requests trigger in-app toasts and browser notifications (permission requested on first send; unfocused-page completions also notify).

### Messaging & Tools

- **Optimistic send & streaming**: prompts render immediately at the bottom of the thread (auto-rollback and composer restore on failure). Assistant text/thinking deltas and tool execution updates stream live, and refreshes preserve existing messages to avoid flicker.
- **Smart scrolling**: sticks to the bottom during output unless you scroll up to read history, in which case a "Back to bottom" pill appears. Sending a message always scrolls to the bottom.
- **Queueing & interruption**: send with `Enter` (`Shift+Enter` for newline; running turns queue via `steer`), abort with `Esc` or the stop button, switch queue mode (`steer` / `follow-up`), and view or clear queued messages.
- **Model, thinking & directory controls**: model and thinking-level menus pop upward above the bottom-left of the composer. New-session drafts expose directory and git branch pickers right above the input (dropdown filter, manual path, native folder picker with `localStorage` favorites, local branches or create-new-branch — branch checkout runs before the first message and aborts safely on conflicts).
- **Rich tool cards**: `edit` renders line-level diffs (additions, deletions, context) and `write` renders file previews, with `+added −removed` summaries in the header. Running tools update live (`bash` auto-expands and follows output). Click any card to inspect full output.
- **Markdown & code**: headings, lists, tables, blockquotes, and highlighted code blocks (highlight.js light theme, loaded on demand) with language labels and one-click copy. Code block auto-wrapping can be toggled in settings. Hovering a message offers copy, quote-to-composer (`> ` prefix), and bookmark actions.
- **Full pi history rendering**: renders assistant `thinking` blocks, `compaction` dividers (expandable summaries), `branch_summary`, `context_edit` markers, `custom_message` extension messages, and inline images from user/tool entries.

### Forking, Attachments & Commands

- **Edit & resend / fork**: hover a user message for **Edit & resend** (or clone from the session menu): clicking edit only fills the composer with the original text while the current message view stays untouched; the `fork` into a new branch session happens when you send, restarting from that message without modifying the original. If you edit the first user message of a session (nothing precedes the fork point), the original session is automatically deleted after your edited message is sent, so no duplicate session is left in the sidebar (if deletion fails it falls back to Archived, where it can still be restored).
- **Attachments & multimodal input**: paste or drag images into the composer (thumbnail previews, removable), or click the paperclip / drag arbitrary files. Pending attachments are kept per session, so switching sessions preserves them. Text files are inlined as `<file>` blocks, images are sent as image attachments, and other files are saved to `~/.pi/agent/pi-station-uploads/` with the path attached for the agent to read.
- **`@` file references**: typing `@` opens project file completion (`git ls-files` first, respecting `.gitignore`, falling back to directory traversal outside git repos) with arrow-key / Tab / Enter selection. Matched text files are attached as `<file name="...">` blocks (100 KB per file, 300 KB total cap; binary or oversized files keep the literal `@path`), collapsed into expandable cards in sent messages.
- **Slash commands & shell**: the `/` menu includes `/compact`, `/clone`, `/export`, and `/new` (mapped to pi RPCs), plus RPC commands returned by pi. Typing `!command` runs directly through pi's `bash` RPC (`Enter` to run, `Esc` to abort) with output recorded in the session.

### Context & Session Runtime

- **Context popover**: click **Context XX%** below the composer (computed locally from JSONL for instant display) to view token input/output/cache/cost stats, run **Compact** with an optional focus instruction, and toggle auto-compaction / auto-retry. Compaction progress and results stream via `compaction_start` / `compaction_end`.
- **Per-session runtime menu**: **Runtime** (or the "Current session" settings tab) adjusts steering/follow-up delivery modes, auto-compaction, and auto-retry for the live session over RPC without writing `settings.json` (resets to defaults in new sessions). Automatic retries are surfaced in the thread with a stop-retry control.
- **Idle host recycling**: RPC hosts idle for 10 minutes are cleaned up automatically.

- **Temporary side-chat tabs** (the "+" button in the main window tab bar, or "New side chat" in `⌘K`): a read-only temporary branch forked from the current session (inherits the current branch history with a boundary notice), stored in a separate directory so it never changes the main session, never shows up in the sidebar, and does not affect the main session's context; falls back to an empty temporary session when the current session has no saved history yet; supports multiple tabs (each an independent temporary branch, switching tabs keeps them running), streaming replies, collapsible thinking, tool chips, and Stop; closing a tab or switching main sessions cleans up its temporary session.

### Context Panel (Right Sidebar)

- Reads the real project directory tree, Git status, and Git diffs, with a file viewer supporting content / per-file diff switching and "edited files in this turn" shortcuts.
- Embedded **Terminal** (xterm.js + node-pty) launched lazily on first use in the session's working directory: interactive login shell, resize handling, Restart and Clear controls; keeps the PTY connection alive while switching panel tabs.

### Settings & Management

Open via the sidebar **Settings** button or `⌘,` / `Ctrl+,`. The modal shares one shell with tabs ordered **Model / Session / Tools / Subagents / MCP / Skills / Plugins / Interface / Notices** (scrolling horizontally on narrow screens).

- **Settings editing** (Session / Tools / Notices / Interface):
  - Supports user-level `~/.pi/agent/settings.json` and project-level `<cwd>/.pi/settings.json`, with trust status from `trust.json` and project scope restrictions for user-only keys.
  - Every field shows its description, live source / effective value, and a modified indicator dot; configured fields offer **Clear** to revert to inheritance/default. Default tools use `+/-` chip semantics; dropdowns use the shared floating `SettingSelect` style, with searchable, provider-grouped default-model options calibrated against `get_available_models` when a host is live (falling back to `models.json` / model cache with source labels).
  - **Diff confirmation & backups**: saving previews a field-by-field diff (old → new). Writes are atomic, preserve unknown keys and `$schema`, keep a `.bak` backup, and detect external edits via `mtime`. **Restore backup** previews differences before overwriting (rotating the current file to `.bak` first).
  - **Restart prompts**: after saving you are prompted to restart RPC hosts for the chosen scope (user-level can restart all hosts with one click; running sessions require a second confirmation; draft session hosts are left untouched).
- **Management panels** share a consistent toolbar + left-list + right-detail two-column layout (stacking vertically on narrow screens):
  - **Model**: combines default model / thinking level settings (with diff confirm and `.bak` protection) and provider management — custom providers from `models.json` and built-in providers from pi's `models-store.json` catalog cache (read-only) are listed together, showing context window, max output, thinking/image support, pricing, and API key status, with validated JSON editing, `.bak`, and `mtime` conflict detection. Each model has a switch, with bulk **Enable all / Disable all** actions globally and per provider; disabled models are hidden from the model picker (grouped by provider, with single-line name and id rows) and default-model candidates without modifying `models.json` (stored in `pi-station-disabled-models.json`).
  - **Subagents**: aggregates user (`~/.pi/agent/agents`), project (`.pi/agents`), and installed-package agents; create, edit, and delete user/project Markdown definitions with frontmatter `name` / `description` validation.
  - **MCP**: reads/writes user `~/.pi/agent/mcp.json` and project `.pi/mcp.json`; add (stdio/http), enable/disable, configure tool exposure, remove, or edit the full JSON file.
  - **Skills**: aggregates user (`~/.pi/agent/skills`, `~/.agents/skills`), project (`.pi/skills`), and package skills with keyword and source filters, `SKILL.md` preview, and create/edit/delete for user and project skills.
  - **Plugins**: manages `settings.json` `packages` (npm / git / local packages with version, install status, and resource counts, plus add/remove) and local extensions under `~/.pi/agent/extensions`.
  - Panel footers offer **Refresh** and **Restart all RPC hosts** (skipping draft sessions) to apply model / MCP / skill / plugin changes.
- **Interface tab**: settings search box, sidebar width, default directory for new sessions, favorite directories, code block auto-wrapping, and a keyboard-shortcut reference (`localStorage`).

### Performance & Runtime Hardening

- Heavy UI (settings, terminal, file viewer, syntax highlighting) is code-split and loaded on demand.
- JSON and static responses are gzip-compressed when the client supports it; session detail responses carry `ETag` and answer `304 Not Modified`; session images are cached immutably.
- Session parsing cache is bounded by total byte size; session lists are computed concurrently.
- All `/api/*` requests and the terminal WebSocket validate `Origin`/`Host` (loopback or same-origin only) and JSON endpoints require `application/json`; malformed URL encoding returns `400` instead of crashing the server. Render errors are isolated by an error boundary.

### Extension UI Bridge

Handles pi extension fire-and-forget UI methods inline: `notify` → toast, `setStatus` → status bar, `setWidget` → text block, `setTitle` → title, and `set_editor_text` → composer prefill. Interactive `confirm` / `select` / `input` / `editor` requests render inline above the composer, persist per session across reloads (replayed by the server), and surface as amber waiting dots in the sidebar.

## Project Structure

```
server.mjs                Pure Node backend: session JSONL parsing, SSE, pi --mode rpc bridge, config & fs/git APIs
src/
  App.tsx                 Layout and application state
  api.ts                  fetch / SSE hooks and RPC wrappers
  messages.ts             Session entries → UI message model
  types.ts                Data types
  i18n.ts, i18n-en.ts     Bilingual strings (English / Chinese, auto-detected or persisted)
  styles.css              All styles (no CSS/UI framework)
  components/
    Sidebar.tsx           Project-grouped session sidebar
    ChatThread.tsx        Message stream, tool cards, bookmark bar, conversation navigation rail
    SessionBranchMenu.tsx Branch switcher dropdown attached to the main session title
    Composer.tsx          Prompt editor, attachments, @ mentions, / and ! commands
    ContextMeter.tsx      Context usage popover and compaction controls
    ContextPanel.tsx      Right-hand Files / Diff / Terminal panel
    SideTabSessions.tsx   Multi-tab side chat container inside the main window tab bar
    SideChat.tsx          Single side chat tab (temporary branch of the current session)
    TerminalPane.tsx      Embedded xterm.js + node-pty terminal pane
    FileViewer.tsx        File content and single-file diff viewer
    SettingsDialog.tsx    Unified settings and management dialog
    ManagePanels.tsx      Model / Subagent / MCP / Skill / Plugin panels
    SessionRuntimeMenu.tsx  Per-session RPC runtime controls
    CommandPalette.tsx    ⌘K command palette
    ErrorBoundary.tsx     Render error isolation
  export.ts               Markdown / JSON session export helpers
test/                     Node test runner tests (messages + server security/ETag)
```

## Development

```bash
npm run dev        # Vite dev server (proxying /api to 30142)
npm run dev:api    # Node API server
npm run typecheck  # tsc --noEmit
npm run lint       # Biome lint
npm run test       # Node test runner (requires Node 22.6+ for TS stripping)
npm run build      # Production build
```

## Known Limitations

- **Shared session files**: do not send messages to a session currently being used by another pi process (such as a local TUI or pi-web instance). Each piweb RPC host is a separate `pi` process that writes to the same session JSONL file.
- **Terminal access**: the embedded terminal uses a local PTY and is intended for `127.0.0.1` access only; it defaults to `$SHELL` (or `/bin/zsh` on macOS) as a login shell.
- **Multi-window viewing**: opening the same live session in another tab or window restores streaming text and thinking snapshots from the server's `liveTurn` cache when switching back to it.
- **Language**: UI strings are Chinese-keyed with an English dictionary; the interface defaults to English for English browsers and Chinese otherwise (configurable in settings).
