import { useSyncExternalStore } from "react";
import { api } from "./api";

/** 界面主题：minimal 简约深色（默认）/ neon 霓虹；简约的样式见 styles/minimal.css */
export type UiTheme = "minimal" | "neon";

const KEY = "ccws.theme";
const listeners = new Set<() => void>();

function saved(): UiTheme {
  try {
    return localStorage.getItem(KEY) === "neon" ? "neon" : "minimal";
  } catch {
    return "minimal";
  }
}

let current = saved();

export const getUiTheme = () => current;

/** 渲染前先挂到 <html> 上，避免启动时闪一下另一套配色 */
export function applyUiTheme() {
  document.documentElement.dataset.theme = current;
  // 任务栏和托盘图标跟着换；换不了不影响界面
  api.themeIcon(current).catch(() => {});
}

export function setUiTheme(theme: UiTheme) {
  current = theme;
  applyUiTheme();
  try {
    localStorage.setItem(KEY, theme);
  } catch {
    // 存不下只是下次恢复默认
  }
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export const useUiTheme = () => useSyncExternalStore(subscribe, getUiTheme);

export const useMinimal = () => useUiTheme() === "minimal";
