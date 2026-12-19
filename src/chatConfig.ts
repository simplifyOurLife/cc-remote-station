import { ChatState, SlashCommand } from "./chatModel";
import { PermissionMode, SkillFile } from "./api";

/** 启动途中切了会话或关了窗格：这次启动作废，调用方不用报错 */
export const STALE = new Error("stale chat start");

/**
 * 缓存有效期：超过就按完整上下文重新计费。订阅账号下 CLI 和 stream-json 模式写的都是 1 小时缓存
 * （会话文件 usage.cache_creation 里只有 ephemeral_1h）。以前按 5 分钟算，闲置 5–60 分钟会误报「缓存已过期」，
 * 提醒多了就没人看，真冷启动反而被点过去
 */
export const CACHE_TTL_MS = 60 * 60 * 1000;
/** 缓存已过期且上下文超过这个时，发消息前先拦下确认 */
export const COLD_WARN_TOKENS = 50_000;
/** 超过这个的大会话冷启动：提醒卡改成醒目的红色（一次重写约等于几十轮普通对话） */
export const COLD_HEAVY_TOKENS = 150_000;
/** 当前会话上下文超过这个、缓存还在时建议趁热压缩 */
export const HOT_COMPACT_TOKENS = 200_000;
/** 历史会话每批渲染的消息数 */
export const PAGE = 60;
/** 输入框删空后，下一步预测隔这么久再出现 */
export const SUGGEST_QUIET_MS = 2000;
export const MODELS = ["", "opus", "sonnet", "haiku"];
export const SESSIONS_KEY = "ccws.chatSessionsOpen";

/** 分叉的起点：原会话 id 和截至分叉时的消息、目录、模型和权限模式 */
export interface ChatFork {
  sessionId: string;
  items: ChatState["items"];
  /** 工具结果和子代理步骤：不带的话分叉标签里的工具卡片全显示 RUN */
  results: ChatState["results"];
  subs: ChatState["subs"];
  tasks: ChatState["tasks"];
  cwd: string;
  title: string;
  mode: PermissionMode;
  model: string;
}

/** 还没扫到技能文件时用的空列表（固定引用，技能目录不必每次渲染都重算） */
export const NO_SKILL_FILES: SkillFile[] = [];
/** 两份会话记录逐行内容相同（先比长度和 uuid，都对上再比全文） */
export function sameLines(a: Record<string, any>[], b: Record<string, any>[]) {
  return a.length === b.length && a.every((l, i) => l.uuid === b[i].uuid) && a.every((l, i) => JSON.stringify(l) === JSON.stringify(b[i]));
}

/** 本地实现的斜杠命令：CLI 的 -p 模式不提供这些（它们依赖交互界面），发送前在本地拦截执行 */
export const LOCAL_COMMANDS: SlashCommand[] = [
  { name: "resume", description: "本地 · 选择一个历史会话继续，可跟关键词过滤" },
  { name: "continue", description: "本地 · 继续当前目录最近的一次会话" },
  { name: "clear", description: "本地 · 清空，开新会话" },
  { name: "fork", description: "本地 · 分叉：在新会话里接着聊，原会话不变" },
  { name: "export", description: "本地 · 导出当前对话为 Markdown" },
  { name: "mcp", description: "本地 · 查看 MCP 服务器状态和工具，可重连、启停" },
  { name: "usage", description: "本地 · 订阅额度、本会话花费和用量构成" },
  { name: "context", description: "本地 · 上下文按类别的占用" },
  { name: "model", description: "本地 · 切换模型和思考强度，可直接跟模型名", argumentHint: "[模型]" },
  { name: "effort", description: "本地 · 设置思考强度，可直接跟 low/medium/high/xhigh/max", argumentHint: "[强度]" },
  { name: "status", description: "本地 · 版本、账号、模型、权限模式等当前状态" },
  { name: "output-style", description: "本地 · 切换输出风格（简洁、讲解、学习…）" },
  { name: "agents", description: "本地 · 查看可用的子代理" },
  { name: "config", description: "本地 · Claude Code 设置（自动压缩、语言、默认模型…）" },
];

export type NativePanel = "usage" | "context" | "model" | "status" | "output-style" | "agents" | "config";

/** ⌘ 菜单里的原生命令面板入口 */
export const PANEL_MENU: [NativePanel, string][] = [
  ["usage", "用量与额度"],
  ["context", "上下文占用"],
  ["model", "模型与思考强度"],
  ["output-style", "输出风格"],
  ["agents", "子代理"],
  ["config", "Claude Code 设置"],
  ["status", "当前状态"],
];
