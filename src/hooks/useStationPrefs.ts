import { useCallback, useEffect, useState } from "react";
import {
  clampChatWidth,
  clampFontSize,
  clampSidebarWidth,
  loadAutoCollapse,
  loadChatWidth,
  loadCodeWrap,
  loadDefaultCwd,
  loadFontSize,
  loadSavedDirs,
  loadSidebarCollapsed,
  loadSidebarWidth,
  loadThemePref,
  normalizeSavedDirs,
  STATION_KEYS,
  resolveTheme,
  THEME_CHANGE_EVENT,
  writePref,
  type StationPrefsPatch,
  type ThemePreference,
} from "../stationPrefs";

function applyResolvedTheme(pref: ThemePreference): "light" | "dark" {
  const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");
  const resolved = resolveTheme(pref, darkMedia.matches);
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.classList.toggle("dark", resolved === "dark");
  root.style.colorScheme = resolved;
  root.style.background = resolved === "dark" ? "#1a1b1e" : "#fafafa";
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", resolved === "dark" ? "#1a1b1e" : "#fafafa");
  window.dispatchEvent(new CustomEvent(THEME_CHANGE_EVENT, { detail: { theme: resolved } }));
  return resolved;
}

/**
 * piweb 界面偏好状态与持久化：
 * 侧栏宽度/收起、代码块换行、主题、字号/内容宽度、默认新会话目录、常用目录。
 */
export function useStationPrefs() {
  const [sbWidth, setSbWidthState] = useState<number>(loadSidebarWidth);
  const [sbOpen, setSbOpen] = useState<boolean>(
    () => !loadSidebarCollapsed() && !window.matchMedia("(max-width: 900px)").matches,
  );
  const [codeWrap, setCodeWrap] = useState<boolean>(loadCodeWrap);
  const [autoCollapse, setAutoCollapse] = useState<boolean>(loadAutoCollapse);
  const [savedDirs, setSavedDirs] = useState<string[]>(loadSavedDirs);
  const [defaultCwd, setDefaultCwd] = useState<string>(loadDefaultCwd);
  const [theme, setThemeState] = useState<ThemePreference>(loadThemePref);
  const [fontSize, setFontSizeState] = useState<number>(loadFontSize);
  const [chatWidth, setChatWidthState] = useState<number>(loadChatWidth);

  /** 拖拽时传 { persist: false } 避免每个 pointermove 都写 localStorage，松手后再持久化 */
  const setSbWidth = useCallback(
    (value: number | ((prev: number) => number), options?: { persist?: boolean }) => {
      const persist = options?.persist ?? true;
      setSbWidthState((prev) => {
        const next = clampSidebarWidth(typeof value === "function" ? value(prev) : value);
        if (persist) writePref(STATION_KEYS.sbWidth, String(next));
        return next === prev ? prev : next;
      });
    },
    [],
  );

  useEffect(() => {
    // 手机端抽屉的开关不覆盖桌面端的侧栏偏好，避免移动端访问后桌面也变成收起
    if (window.matchMedia("(max-width: 900px)").matches) return;
    writePref(STATION_KEYS.sbCollapsed, sbOpen ? "0" : "1");
  }, [sbOpen]);

  useEffect(() => {
    writePref(STATION_KEYS.codeWrap, codeWrap ? "1" : "0");
    document.body.classList.toggle("code-wrap", codeWrap);
  }, [codeWrap]);

  useEffect(() => {
    writePref(STATION_KEYS.autoCollapse, autoCollapse ? "1" : "0");
  }, [autoCollapse]);

  useEffect(() => {
    writePref(STATION_KEYS.theme, theme);
    applyResolvedTheme(theme);
    if (theme !== "auto") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyResolvedTheme("auto");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [theme]);

  useEffect(() => {
    writePref(STATION_KEYS.fontSize, String(fontSize));
    document.documentElement.style.setProperty("--chat-font-size", `${fontSize}px`);
  }, [fontSize]);

  useEffect(() => {
    writePref(STATION_KEYS.chatWidth, String(chatWidth));
    document.documentElement.style.setProperty("--chat-max-width", `${chatWidth}px`);
  }, [chatWidth]);

  useEffect(() => {
    writePref(STATION_KEYS.savedDirs, JSON.stringify(savedDirs));
  }, [savedDirs]);

  useEffect(() => {
    writePref(STATION_KEYS.defaultCwd, defaultCwd || null);
  }, [defaultCwd]);

  const applyStationPrefs = useCallback(
    (patch: StationPrefsPatch) => {
      if (patch.sbWidth !== undefined) setSbWidth(patch.sbWidth);
      if (patch.defaultCwd !== undefined) setDefaultCwd(patch.defaultCwd.trim());
      if (patch.savedDirs !== undefined) setSavedDirs(normalizeSavedDirs(patch.savedDirs));
      if (patch.codeWrap !== undefined) setCodeWrap(patch.codeWrap);
      if (patch.autoCollapse !== undefined) setAutoCollapse(patch.autoCollapse);
      if (patch.theme !== undefined) setThemeState(patch.theme);
      if (patch.fontSize !== undefined) setFontSizeState(clampFontSize(patch.fontSize));
      if (patch.chatWidth !== undefined) setChatWidthState(clampChatWidth(patch.chatWidth));
    },
    [setSbWidth],
  );

  return {
    sbWidth,
    setSbWidth,
    sbOpen,
    setSbOpen,
    codeWrap,
    setCodeWrap,
    autoCollapse,
    setAutoCollapse,
    savedDirs,
    setSavedDirs,
    defaultCwd,
    setDefaultCwd,
    theme,
    fontSize,
    chatWidth,
    applyStationPrefs,
  };
}
