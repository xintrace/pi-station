import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import {
  CHAT_WIDTH_DEFAULT,
  FONT_SIZE_DEFAULT,
  STATION_KEYS,
  clampChatWidth,
  clampFontSize,
  readThemePreference,
  resolveTheme,
} from "../src/stationPrefs.ts";

test("theme prefs: resolveTheme 与偏好解析/滑块裁剪", () => {
  assert.equal(resolveTheme("dark", false), "dark");
  assert.equal(resolveTheme("light", true), "light");
  assert.equal(resolveTheme("auto", true), "dark");
  assert.equal(resolveTheme("auto", false), "light");
  assert.equal(readThemePreference("purple"), "auto");
  assert.equal(readThemePreference("dark"), "dark");
  assert.equal(clampFontSize(8), 12);
  assert.equal(clampFontSize(22.4), 20);
  assert.equal(clampFontSize(NaN), FONT_SIZE_DEFAULT);
  assert.equal(clampChatWidth(100), 720);
  assert.equal(clampChatWidth(9999), 1440);
  assert.equal(clampChatWidth(NaN), CHAT_WIDTH_DEFAULT);
});

function runIndexInitScript(storedValue, prefersDark) {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const match = html.match(/<script>(\(function\(\)\{var p="auto"[\s\S]*?)<\/script>/);
  assert.ok(match, "index.html 应包含首屏主题初始化内联脚本");
  const root = { dataset: {}, classList: { toggles: [], toggle(cls, on) { this.toggles.push([cls, on]); } }, style: {} };
  const sandbox = {
    window: { matchMedia: () => ({ matches: prefersDark }) },
    document: { documentElement: root },
    localStorage: { getItem: (k) => (k === STATION_KEYS.theme ? storedValue : null) },
  };
  vm.runInNewContext(match[1], sandbox);
  return root;
}

test("theme prefs: index.html 首屏防闪脚本按 localStorage 与系统深浅色设置 data-theme", () => {
  assert.equal(runIndexInitScript("dark", false).dataset.theme, "dark");
  assert.equal(runIndexInitScript("auto", true).dataset.theme, "dark");
  assert.equal(runIndexInitScript("auto", false).dataset.theme, "light");
  assert.equal(runIndexInitScript("light", true).dataset.theme, "light");
  const autoDark = runIndexInitScript("auto", true);
  assert.equal(autoDark.style.colorScheme, "dark");
  assert.deepEqual(autoDark.classList.toggles, [["dark", true]]);
});

function parseVars(css, selector) {
  const idx = css.indexOf(selector);
  assert.ok(idx >= 0, `找不到选择器 ${selector}`);
  const start = css.indexOf("{", idx);
  const end = css.indexOf("}", start);
  const block = css.slice(start + 1, end);
  const vars = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars[m[1]] = m[2].trim();
  return vars;
}

function luminance(hex) {
  const c = hex.replace("#", "");
  const full = c.length === 3 ? c.split("").map((x) => x + x).join("") : c;
  const rgb = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function contrast(a, b) {
  const la = luminance(a), lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

test("theme contrast: 浅色与深色主题的文本和状态色在 bg/panel 上满足 WCAG AA 4.5:1", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  for (const selector of [":root {", '[data-theme="dark"] {']) {
    const vars = parseVars(css, selector);
    for (const surface of ["--bg", "--panel"]) {
      for (const name of ["--text", "--muted", "--faint", "--blue", "--green", "--amber", "--red"]) {
        const ratio = contrast(vars[name], vars[surface]);
        assert.ok(ratio >= 4.5, `${selector} ${name} (${vars[name]}) on ${surface} (${vars[surface]}) 对比度 ${ratio.toFixed(2)} < 4.5`);
      }
    }
  }
});
