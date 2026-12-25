/* Pi Station 落地页：语言切换、复制命令、版本徽章、滚动阴影与截图预览。
   所有文案均为本文件与 index.html 中的静态内容，不使用 innerHTML。 */

(() => {
  "use strict";

  /**
   * 英文文案，使用轻量标记：
   *   `code`                   → <code>
   *   [text](https://…)        → <a target="_blank" rel="noopener">
   *   \n                       → <br>
   * 中文文案直接取自 index.html 的初始 DOM（克隆保存、切换时还原）。
   */
  const EN = {
    "page.title": "Pi Station — a local web client for the pi coding agent",
    "page.desc":
      "Pi Station is a lightweight local web client for the pi coding agent: it reads session JSONL directly, drives conversations over pi --mode rpc, and manages sessions, files, a terminal, and settings in your browser.",

    "nav.features": "Features",
    "nav.interface": "Interface",
    "nav.install": "Install",

    "hero.title": "A local web client\nfor the pi coding agent",
    "hero.lede":
      "Reads session JSONL directly from `~/.pi/agent/sessions` and drives conversations over `pi --mode rpc`. Resume sessions, inspect files and Git diffs, open a terminal, and manage models, MCP, skills, and plugins in your browser.",
    "hero.start": "Get started",
    "hero.github": "View on GitHub",
    "hero.meta":
      "Requires Node.js ≥ 20.11 and the `pi` CLI on your `PATH` · MIT licensed · Listens only on `127.0.0.1:30142`",

    copy: "Copy",
    copied: "Copied",
    copyFailed: "Copy failed",

    "stage.title": "One window for the whole workflow",
    "stage.lede":
      "Three panes: sessions grouped by project, a streaming thread with rich tool cards, and a workspace context panel.",
    "stage.alt":
      "Pi Station main workspace: sessions grouped in the sidebar, a thread with edit diff cards, and a Git diff panel on the right",
    "stage.open": "Open full size ↗",
    "stage.sim": "Illustration only: sessions, paths, diffs, and config values are mock data.",

    "cap.sidebar.t": "Sessions and branches",
    "cap.sidebar.d":
      "Grouped by project and following each session's active branch in its JSONL; branch switching, bookmarks, a navigation rail, and the ⌘K command palette.",
    "cap.thread.t": "Messages and tools",
    "cap.thread.d":
      "Thinking blocks, line-level edit diffs, write previews, live bash output, Markdown tables, and highlighted code blocks.",
    "cap.panel.t": "Workspace context",
    "cap.panel.d":
      "Real file tree, Git status and diffs, a file viewer, an embedded terminal, and multi-tab side chats.",

    "features.title": "Designed for daily use",
    "features.lede":
      "No UI framework beyond React. Reads pi's real session directory and shares the same configuration as the pi CLI.",

    "f1.t": "Sessions, branches and bookmarks",
    "f1.d":
      "Live session list over SSE, following each session's active branch. Full session-tree parsing with branch switching, /label and local bookmarks, a navigation rail, archive, and HTML / Markdown / JSON export.",
    "f2.t": "Rich messages and tool cards",
    "f2.d":
      "Streaming assistant text and thinking deltas; edit renders line-level diffs, write renders previews, and bash auto-expands to follow output. Markdown tables and highlighted code blocks copy in one click.",
    "f3.t": "Files, diffs and terminal",
    "f3.d":
      "The right panel shows the real file tree, Git status and diffs, and switches between file content and single-file diffs. An embedded xterm.js + node-pty terminal starts on demand, with multi-tab side chats.",
    "f4.t": "Models and providers",
    "f4.d":
      "Switch model and thinking level in place; manage custom and built-in providers with context window, pricing, and key status, and disable models one by one or in bulk. The context popover compacts in one click.",
    "f5.t": "Fork, attachments and commands",
    "f5.d":
      "Edit any user message and resend it as a fork. Paste or drop images and files, reference project files with @, run slash commands with /, and execute shell commands with ! recorded in the session.",
    "f6.t": "A unified settings center",
    "f6.d":
      "Models, session, tools, subagents, MCP, skills, plugins, interface, and notices in one place. Preview a field-by-field diff before saving, with atomic writes, .bak backups, and mtime-based conflict detection.",

    "install.title": "Get started",
    "install.lede":
      "Requires Node.js ≥ 20.11 and the `pi` CLI installed and available on your `PATH`.",

    "c1.title": "Run without installing",
    "c1.req": "Launch with npx, then open http://127.0.0.1:30142",
    "c1.hint":
      "Pulls the latest version on first run; set `PI_STATION_PORT` to change the port.",
    "c2.title": "Install globally",
    "c2.req": "Install the pi-station command for regular use",
    "c2.hint":
      "Package page: [npmjs.com/package/pi-station](https://www.npmjs.com/package/pi-station)",
    "c3.title": "From source",
    "c3.req": "Clone the repository, build, and start",
    "c3.hint":
      "Development mode: `npm run dev:api` (30142) and `npm run dev` (Vite 30143, proxies `/api`).",

    "env.title": "Environment variables",
    "env.var": "Variable",
    "env.default": "Default",
    "env.desc": "Description",
    "env.port.d": "HTTP listen port",
    "env.host.d": "HTTP listen address",
    "env.sessions.d": "Root directory of session JSONL files",
    "env.pi.d": "Path to the pi binary used to spawn RPC hosts",
    "env.agentdir.d": "Pi agent directory (settings, models, MCP, agents, skills)",

    "note.security.t": "Local-first and secure by default",
    "note.security.d":
      "Listens on `127.0.0.1` only; every `/api/*` request and the terminal WebSocket validate `Origin`/`Host` (loopback or same-origin only). For remote access use an SSH tunnel, VPN, or an authenticated reverse proxy — don't expose it directly to the public internet.",
    "note.session.t": "Shared session files",
    "note.session.d":
      "Don't send messages to a session that other pi processes (such as the local TUI or a pi-web instance) are using at the same time: each Pi Station RPC host is a separate `pi` process writing to the same session JSONL file.",

    "footer.note":
      "Sessions, paths, and configuration values in the screenshot are mock data. Pi Station and pi coding agent are the property of their respective authors.",
  };

  const STORAGE_KEY = "pi-station-site-lang";
  const nodes = Array.from(document.querySelectorAll("[data-i18n]"));
  const altNodes = Array.from(document.querySelectorAll("[data-i18n-alt]"));
  const zhChildren = new Map();
  const zhAlt = new Map();
  for (const el of nodes) {
    zhChildren.set(
      el,
      Array.from(el.childNodes, (node) => node.cloneNode(true)),
    );
  }
  for (const el of altNodes) zhAlt.set(el, el.getAttribute("alt") || "");

  const langLinks = Array.from(document.querySelectorAll(".lang-links a[data-lang]"));
  const top = document.getElementById("top");
  const pill = document.getElementById("version-pill");
  const versionText = document.getElementById("version-text");
  const dialog = document.getElementById("lightbox");
  const shotLink = document.getElementById("shot-link");
  const dialogClose = document.getElementById("lightbox-close");
  const metaDesc = document.querySelector('meta[name="description"]');
  const copyTimers = new WeakMap();

  function langFromUrl() {
    try {
      const value = new URLSearchParams(window.location.search).get("lang");
      if (value === "en" || value === "zh") return value;
      if (value && /^zh/i.test(value)) return "zh";
    } catch {
      /* ignore */
    }
    return null;
  }

  let lang = "zh";
  const urlLang = langFromUrl();
  if (urlLang) {
    lang = urlLang;
  } else {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === "en" || saved === "zh") lang = saved;
      else if (navigator.language && !/^zh/i.test(navigator.language)) lang = "en";
    } catch {
      /* 私密模式等环境下 localStorage 不可用 */
    }
  }

  const TOKEN = /`[^`]+`|\[[^\]\n]+\]\([^)\s]+\)|\n/g;

  /** 把轻量标记渲染为 DOM 节点（全部通过 createElement / textContent 构建）。 */
  function renderRich(el, source) {
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const match of source.matchAll(TOKEN)) {
      if (match.index > last) frag.append(document.createTextNode(source.slice(last, match.index)));
      const token = match[0];
      if (token === "\n") {
        frag.append(document.createElement("br"));
      } else if (token.startsWith("`")) {
        const code = document.createElement("code");
        code.textContent = token.slice(1, -1);
        frag.append(code);
      } else {
        const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
        if (link) {
          const a = document.createElement("a");
          a.textContent = link[1];
          a.href = link[2];
          if (/^https?:/i.test(link[2])) {
            a.target = "_blank";
            a.rel = "noopener";
          }
          frag.append(a);
        } else {
          frag.append(document.createTextNode(token));
        }
      }
      last = match.index + token.length;
    }
    if (last < source.length) frag.append(document.createTextNode(source.slice(last)));
    el.replaceChildren(frag);
  }

  function restoreZh(el) {
    const saved = zhChildren.get(el);
    if (!saved) return;
    el.replaceChildren(...saved.map((node) => node.cloneNode(true)));
  }

  function label(key, fallback) {
    if (lang === "en") return EN[key] ?? fallback;
    return fallback;
  }

  function applyLang(next, persist) {
    lang = next === "en" ? "en" : "zh";
    if (persist) {
      try {
        localStorage.setItem(STORAGE_KEY, lang);
      } catch {
        /* ignore */
      }
      try {
        const url = new URL(window.location.href);
        url.searchParams.set("lang", lang);
        window.history.replaceState(null, "", url);
      } catch {
        /* ignore */
      }
    }
    document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
    for (const el of nodes) {
      const key = el.dataset.i18n;
      if (lang === "en" && key in EN) renderRich(el, EN[key]);
      else restoreZh(el);
    }
    for (const el of altNodes) {
      const key = el.dataset.i18nAlt;
      el.setAttribute("alt", lang === "en" && key in EN ? EN[key] : zhAlt.get(el));
    }
    document.title = lang === "en" ? EN["page.title"] : "Pi Station — pi coding agent 的本地 Web 客户端";
    if (metaDesc) {
      if (!metaDesc.dataset.zhDesc) metaDesc.dataset.zhDesc = metaDesc.getAttribute("content") || "";
      metaDesc.setAttribute("content", lang === "en" ? EN["page.desc"] : metaDesc.dataset.zhDesc);
    }
    for (const link of langLinks) {
      const active = link.dataset.lang === lang;
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    }
    // 语言切换会重置按钮文案，同时清掉复制成功的临时状态
    for (const btn of document.querySelectorAll(".copy")) {
      const timer = copyTimers.get(btn);
      if (timer) {
        clearTimeout(timer);
        copyTimers.delete(btn);
      }
      btn.classList.remove("copied");
    }
  }

  for (const link of langLinks) {
    link.addEventListener("click", (event) => {
      event.preventDefault();
      applyLang(link.dataset.lang, true);
    });
  }

  /* ---------- 复制命令 ---------- */

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        /* 回退到 execCommand */
      }
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-999px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }

  for (const btn of document.querySelectorAll(".copy")) {
    btn.addEventListener("click", async () => {
      const ok = await copyText(btn.dataset.copy || "");
      const prev = copyTimers.get(btn);
      if (prev) clearTimeout(prev);
      btn.classList.add("copied");
      btn.textContent = ok ? label("copied", "已复制") : label("copyFailed", "复制失败");
      const timer = setTimeout(() => {
        btn.classList.remove("copied");
        btn.textContent = label("copy", "复制");
        copyTimers.delete(btn);
      }, 1600);
      copyTimers.set(btn, timer);
    });
  }

  /* ---------- 顶部滚动阴影 ---------- */

  function updateTop() {
    if (top) top.classList.toggle("scrolled", window.scrollY > 4);
  }
  window.addEventListener("scroll", updateTop, { passive: true });
  updateTop();

  /* ---------- npm 版本徽章 ---------- */

  if (pill && versionText && typeof fetch === "function") {
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    const timeout = ctrl ? setTimeout(() => ctrl.abort(), 6000) : null;
    fetch("https://registry.npmjs.org/pi-station/latest", {
      headers: { Accept: "application/json" },
      signal: ctrl?.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || typeof data.version !== "string") return;
        versionText.textContent = `npm v${data.version} · MIT`;
        pill.hidden = false;
      })
      .catch(() => {
        /* 离线或请求失败时不显示徽章 */
      })
      .finally(() => {
        if (timeout) clearTimeout(timeout);
      });
  }

  /* ---------- 截图大图预览 ---------- */

  if (dialog && shotLink && typeof dialog.showModal === "function") {
    shotLink.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      dialog.showModal();
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialogClose?.addEventListener("click", () => dialog.close());
  }

  applyLang(lang, false);
})();
