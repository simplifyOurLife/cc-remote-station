import type { ITheme } from "@xterm/xterm";
import { kbd, modKey } from "./platform";
import type { UiTheme } from "./theme";

export interface TerminalPrefs {
  fontFamily: string;
  fontSize: number;
  /** neon = 跟随界面主题（见 terminalTheme） */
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

/** ui.json 可能缺字段（早期版本或手改），逐项补齐默认值；类型不对就报错，和文件损坏一样由设置页提示恢复 */
export function mergePrefs(raw: Record<string, unknown>): UiPrefs {
  const bad = (what: string) => new Error(`ui.json 内容不对：${what}`);
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  /** 有值的字段类型要和默认值一样，没有的用默认值 */
  const fill = <T extends object>(base: T, v: unknown, what: string): T => {
    if (!isObject(v)) throw bad(what);
    const given = Object.entries(v).filter(([, x]) => x != null);
    for (const [k, x] of given) if (k in base && typeof x !== typeof base[k as keyof T]) throw bad(`${what}的 ${k}`);
    return { ...base, ...Object.fromEntries(given) };
  };
  const terminal = fill(defaultPrefs.terminal, raw.terminal ?? {}, "终端设置");
  if (!["neon", "dark", "light"].includes(terminal.theme)) throw bad("终端设置的 theme");
  const list = raw.snippets ?? defaultPrefs.snippets;
  if (!Array.isArray(list)) throw bad("快捷命令");
  const snippets = list.map((s, i) => fill<Snippet>({ id: crypto.randomUUID(), name: "", command: "", run: true }, s, `第 ${i + 1} 条快捷命令`));
  return { terminal, snippets };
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

/** 缓存过期后继续大会话时的冷启动提醒（存本机，默认开）：关了就不显示提醒卡、第一次发送也不拦 */
const COLD_NOTICE_KEY = "ccws.coldNotice";
export function coldNoticeOn(): boolean {
  try {
    return localStorage.getItem(COLD_NOTICE_KEY) !== "0";
  } catch {
    return true;
  }
}
export function setColdNotice(on: boolean) {
  try {
    localStorage.setItem(COLD_NOTICE_KEY, on ? "1" : "0");
  } catch {
    // 存不下就按默认
  }
}

/**
 * 对话额度用完时怎么办（存本机）：ask 当场弹选项卡问（默认，同 CLI）/ wait 等重置后自动续跑（AUTO_RESUME_PROMPT）/ stop 停下。
 * 早先的开关存的是 "1"（自动继续），照旧算 wait
 */
export type LimitAction = "ask" | "wait" | "stop";
const AUTO_CONTINUE_KEY = "ccws.autoContinue";
export function limitAction(): LimitAction {
  try {
    const v = localStorage.getItem(AUTO_CONTINUE_KEY);
    return v === "1" || v === "wait" ? "wait" : v === "stop" ? "stop" : "ask";
  } catch {
    return "ask";
  }
}
export function setLimitAction(v: LimitAction) {
  try {
    localStorage.setItem(AUTO_CONTINUE_KEY, v);
  } catch {
    // 存不下就按默认
  }
}

/** 对话输入框的发送键（存本机）：enter 按 Enter 发送、Shift+Enter 换行（默认）/ ctrl 按 Ctrl+Enter 发送、Enter 换行 */
export type SendKey = "enter" | "ctrl";
const SEND_KEY = "ccws.sendKey";
export function sendKey(): SendKey {
  try {
    return localStorage.getItem(SEND_KEY) === "ctrl" ? "ctrl" : "enter";
  } catch {
    return "enter";
  }
}
export function setSendKey(v: SendKey) {
  try {
    localStorage.setItem(SEND_KEY, v);
  } catch {
    // 存不下就按默认
  }
}
/** 这次按键是不是「发送」：Enter 模式下 Shift+Enter 换行、其余 Enter 都发；Ctrl 模式下只有 Ctrl(⌘)+Enter 发。输入法选词时不算 */
export function isSendKey(e: React.KeyboardEvent) {
  if (e.key !== "Enter" || e.altKey || e.nativeEvent.isComposing || e.keyCode === 229) return false;
  return sendKey() === "ctrl" ? modKey(e) : !e.shiftKey;
}
/** 回答进行中这次按键是不是「插话」（不中断、插进当前这一轮）：Enter 模式下是 Ctrl(⌘)+Enter，Ctrl 模式下是 Ctrl(⌘)+Shift+Enter */
export function isSteerKey(e: React.KeyboardEvent) {
  if (e.key !== "Enter" || e.altKey || e.nativeEvent.isComposing || e.keyCode === 229 || !modKey(e)) return false;
  return sendKey() === "ctrl" ? e.shiftKey : !e.shiftKey;
}
/** 输入框里「发送」「换行」「插话」各按什么，提示文字用（Mac 上 Ctrl 写成 ⌘） */
export function sendKeyLabels(v: SendKey = sendKey()) {
  return v === "ctrl"
    ? { send: kbd("Ctrl+Enter"), newline: "Enter", steer: kbd("Ctrl+Shift+Enter") }
    : { send: "Enter", newline: "Shift+Enter", steer: kbd("Ctrl+Enter") };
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

/** 终端实际用的配色：选「跟随界面」时，霓虹界面配霓虹、简约界面配简约 */
export const terminalTheme = (theme: TerminalPrefs["theme"], ui: UiTheme): ITheme =>
  theme === "neon" && ui === "minimal" ? themes.minimal : themes[theme];

const themes: Record<TerminalPrefs["theme"] | "minimal", ITheme> = {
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
  // 简约界面：底色和界面一致的暖灰，ANSI 色压低饱和度
  minimal: {
    background: "#262624",
    foreground: "#e3e0d6",
    cursor: "#f0eee6",
    cursorAccent: "#262624",
    selectionBackground: "#ffffff2e",
    black: "#3c3b38",
    red: "#e5776d",
    green: "#8fb573",
    yellow: "#d9a94e",
    blue: "#7fa6d6",
    magenta: "#c793c4",
    cyan: "#77b5b3",
    white: "#c2c0b6",
    brightBlack: "#85837b",
    brightRed: "#f0968d",
    brightGreen: "#a9cc8e",
    brightYellow: "#e8c276",
    brightBlue: "#a0c0e6",
    brightMagenta: "#d9aed6",
    brightCyan: "#97cccb",
    brightWhite: "#faf9f5",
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
