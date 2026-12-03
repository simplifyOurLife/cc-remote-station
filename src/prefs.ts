import type { ITheme } from "@xterm/xterm";

export interface TerminalPrefs {
  fontFamily: string;
  fontSize: number;
  theme: "neon" | "dark" | "light";
  scrollback: number;
  /** 预测回显：网络延迟高时，打的字先在本地显示，云端回显后校正 */
  predictiveEcho: boolean;
}

export interface Snippet {
  id: string;
  name: string;
  command: string;
  /** 发送后自动回车执行 */
  run: boolean;
}

/** 存在 ui.json 的界面偏好 */
export interface UiPrefs {
  terminal: TerminalPrefs;
  snippets: Snippet[];
}

export const defaultPrefs: UiPrefs = {
  terminal: {
    fontFamily: '"JetBrains Mono", "Cascadia Mono", Consolas, Menlo, "SF Mono", "Microsoft YaHei UI", "PingFang SC", monospace',
    fontSize: 14,
    theme: "neon",
    scrollback: 10000,
    predictiveEcho: true,
  },
  snippets: [
    { id: "claude", name: "启动 Claude Code", command: "claude", run: true },
    { id: "claude-continue", name: "继续上次对话", command: "claude --continue", run: true },
    { id: "claude-resume", name: "选择历史对话", command: "claude --resume", run: true },
  ],
};

/** ui.json 可能缺字段（早期版本或手改），逐项补齐默认值 */
export function mergePrefs(raw: Record<string, unknown>): UiPrefs {
  const r = raw as Partial<UiPrefs>;
  return {
    terminal: { ...defaultPrefs.terminal, ...(r.terminal ?? {}) },
    snippets: r.snippets ?? defaultPrefs.snippets,
  };
}

/** 对话的「下一步预测」开关（存本机，默认开）：开着时云端 claude 带 --prompt-suggestions 启动，每轮多一次小请求 */
const SUGGEST_KEY = "ccws.promptSuggestions";
export function promptSuggestionsOn(): boolean {
  try {
    return localStorage.getItem(SUGGEST_KEY) !== "0";
  } catch {
    return true;
  }
}
export function setPromptSuggestions(on: boolean) {
  try {
    localStorage.setItem(SUGGEST_KEY, on ? "1" : "0");
  } catch {
    // 存不下就按默认
  }
}

/** 对话的「额度恢复后自动继续」开关（存本机，默认关）：额度用完时等到重置时间自动发「继续」 */
const AUTO_CONTINUE_KEY = "ccws.autoContinue";
export function autoContinueOn(): boolean {
  try {
    return localStorage.getItem(AUTO_CONTINUE_KEY) === "1";
  } catch {
    return false;
  }
}
export function setAutoContinue(on: boolean) {
  try {
    localStorage.setItem(AUTO_CONTINUE_KEY, on ? "1" : "0");
  } catch {
    // 存不下就按默认
  }
}

/** 云端经 MCP 改动本机文件时的系统通知（存本机）：off 关闭 / delete 删除和移动（默认）/ all 所有改动 */
export type FileAlert = "off" | "delete" | "all";
const FILE_ALERT_KEY = "ccws.fileAlert";
export function fileAlert(): FileAlert {
  try {
    const v = localStorage.getItem(FILE_ALERT_KEY);
    return v === "off" || v === "all" ? v : "delete";
  } catch {
    return "delete";
  }
}
export function setFileAlert(v: FileAlert) {
  try {
    localStorage.setItem(FILE_ALERT_KEY, v);
  } catch {
    // 存不下就按默认
  }
}

export const themes: Record<TerminalPrefs["theme"], ITheme> = {
  // 与界面同一套夜间配色：紫黑底、青电光标、洋红选区，ANSI 色调成霓虹但保证在深底上可读
  neon: {
    background: "#0a0817",
    foreground: "#e6e3ff",
    cursor: "#2de2ff",
    cursorAccent: "#0a0817",
    selectionBackground: "#ff3d9a55",
    black: "#1b1736",
    red: "#ff5470",
    green: "#5cf2b0",
    yellow: "#ffc14d",
    blue: "#6e8bff",
    magenta: "#ff3d9a",
    cyan: "#2de2ff",
    white: "#c9c4f0",
    brightBlack: "#5a5390",
    brightRed: "#ff8095",
    brightGreen: "#8affcb",
    brightYellow: "#ffd88a",
    brightBlue: "#9aafff",
    brightMagenta: "#ff7ab8",
    brightCyan: "#8cf0ff",
    brightWhite: "#ffffff",
  },
  dark: {
    background: "#14161b",
    foreground: "#d8dee9",
    cursor: "#d8dee9",
    selectionBackground: "#3b4252",
  },
  // 浅色下重新调 ANSI 色：默认黄/青在白底上几乎看不清
  light: {
    background: "#fafafa",
    foreground: "#1f2328",
    cursor: "#1f2328",
    selectionBackground: "#b6d6fd",
    black: "#24292f",
    red: "#cf222e",
    green: "#116329",
    yellow: "#7d4e00",
    blue: "#0969da",
    magenta: "#8250df",
    cyan: "#1b7c83",
    white: "#6e7781",
    brightBlack: "#57606a",
    brightRed: "#a40e26",
    brightGreen: "#1a7f37",
    brightYellow: "#633c01",
    brightBlue: "#218bff",
    brightMagenta: "#a475f9",
    brightCyan: "#3192aa",
    brightWhite: "#8c959f",
  },
};
