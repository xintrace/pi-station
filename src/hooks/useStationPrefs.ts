import { useCallback, useEffect, useState } from "react";
import {
  clampSidebarWidth,
  loadCodeWrap,
  loadDefaultCwd,
  loadSavedDirs,
  loadSidebarCollapsed,
  loadSidebarWidth,
  normalizeSavedDirs,
  STATION_KEYS,
  writePref,
  type StationPrefsPatch,
} from "../stationPrefs";

/**
 * Pi Station 界面偏好状态与持久化：
 * 侧栏宽度/收起、代码块换行、默认新会话目录、常用目录。
 */
export function useStationPrefs() {
  const [sbWidth, setSbWidthState] = useState<number>(loadSidebarWidth);
  const [sbOpen, setSbOpen] = useState<boolean>(() => !loadSidebarCollapsed());
  const [codeWrap, setCodeWrap] = useState<boolean>(loadCodeWrap);
  const [savedDirs, setSavedDirs] = useState<string[]>(loadSavedDirs);
  const [defaultCwd, setDefaultCwd] = useState<string>(loadDefaultCwd);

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
    writePref(STATION_KEYS.sbCollapsed, sbOpen ? "0" : "1");
  }, [sbOpen]);

  useEffect(() => {
    writePref(STATION_KEYS.codeWrap, codeWrap ? "1" : "0");
    document.body.classList.toggle("code-wrap", codeWrap);
  }, [codeWrap]);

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
    savedDirs,
    setSavedDirs,
    defaultCwd,
    setDefaultCwd,
    applyStationPrefs,
  };
}
