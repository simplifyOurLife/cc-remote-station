/** 对话窗格共用的本机存储（会话列表缓存、用量快照、标题、会话偏好、列宽）和格式化小工具 */
import { ChatSession, PermissionMode } from "./api";
import { ChatState } from "./chatModel";

/** 历史会话列表的本地缓存（按主机 + 目录），打开时先显示它 */
const listCacheKey = (hostId: string, dir: string | null) => `ccws.sessionList.${hostId}.${dir ?? "*"}`;
export function cachedSessions(hostId: string, dir: string | null): ChatSession[] | null {
  try {
    return JSON.parse(localStorage.getItem(listCacheKey(hostId, dir)) ?? "null");
  } catch {
    return null;
  }
}
export function cacheSessions(hostId: string, dir: string | null, list: ChatSession[]) {
  try {
    localStorage.setItem(listCacheKey(hostId, dir), JSON.stringify(list));
  } catch {
    // 存不下就不缓存
  }
}

/** 闲置多久：8 分钟 / 3 小时 / 2 天 */
export function idleText(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} 小时` : `${Math.floor(h / 24)} 天`;
}

/**
 * 这一轮是不是因额度用完而中断：是就返回额度重置时间（Unix 秒）。老版本 CLI 的提示里直接带时间
 * （「Claude AI usage limit reached|1764000000」）；新版本看额度事件里被拒的窗口，几个窗口都被拒就等最晚的那个
 */
export function limitResetAt(e: Record<string, any>, limits: ChatState["rateLimits"]): number | null {
  const text = String(e.result ?? "");
  if (!e.is_error && !/limit/i.test(text)) return null;
  const now = Date.now() / 1000;
  const m = text.match(/\|(\d{10})\b/);
  if (m && Number(m[1]) > now) return Number(m[1]);
  const at = Object.values(limits).flatMap((r) => (r.status === "rejected" && r.resetsAt && r.resetsAt > now ? [r.resetsAt] : []));
  return at.length ? Math.max(...at) : null;
}

/** 现在被拒（且还没到重置时间）的额度窗口名 */
export function rejectedWindows(limits: ChatState["rateLimits"]): string[] {
  const now = Date.now() / 1000;
  return Object.values(limits).flatMap((r) => (r.status === "rejected" && (!r.resetsAt || r.resetsAt > now) ? [r.window] : []));
}

/** 只给某个模型单独算的周额度窗口 → 模型 */
const MODEL_WINDOWS: Record<string, string> = { seven_day_opus: "opus", seven_day_sonnet: "sonnet", seven_day_overage_included: "fable" };

/**
 * 换哪个模型能马上继续：被拒的全是某个模型单独的周额度时（5 小时、7 天总额度还有），换成没被拒的 Sonnet / Opus；
 * 总额度用完了换模型也没用，返回 null
 */
export function switchTarget(windows: string[]): string | null {
  if (!windows.length || !windows.every((w) => w in MODEL_WINDOWS)) return null;
  const hit = new Set(windows.map((w) => MODEL_WINDOWS[w]));
  return !hit.has("sonnet") ? "sonnet" : !hit.has("opus") ? "opus" : null;
}

/** 耗时：23s / 1m23s / 1h02m */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** 记在本机的用量快照（按主机）：额度只在回复后才报告，先显示上次的 */
export interface SavedUsage {
  rateLimits: ChatState["rateLimits"];
  contextWindow: number | null;
  /** 上次新会话首轮的上下文大小（系统提示 + 工具 + CLAUDE.md），新会话还没回复时拿来预估 */
  baseContext: number | null;
}
const usageKey = (hostId: string) => `ccws.usage.${hostId}`;
export function loadUsage(hostId: string): SavedUsage {
  try {
    const v = JSON.parse(localStorage.getItem(usageKey(hostId)) ?? "null");
    if (v && typeof v === "object") return { rateLimits: v.rateLimits ?? {}, contextWindow: v.contextWindow ?? null, baseContext: v.baseContext ?? null };
  } catch {
    // 读不到就当没有
  }
  return { rateLimits: {}, contextWindow: null, baseContext: null };
}
export function saveUsage(hostId: string, u: SavedUsage) {
  try {
    localStorage.setItem(usageKey(hostId), JSON.stringify(u));
  } catch {
    // 存不下只是下次打开先显示空
  }
}
export function withSavedUsage(s: ChatState, u: Omit<SavedUsage, "baseContext">): ChatState {
  return { ...s, rateLimits: u.rateLimits, usage: { ...s.usage, contextWindow: s.usage.contextWindow ?? u.contextWindow } };
}

/** 读成 data: 地址，对话里的图片都用这种 */
export const readImage = (f: File) =>
  new Promise<string>((ok, fail) => {
    const reader = new FileReader();
    reader.onload = () => ok(reader.result as string);
    reader.onerror = () => fail(reader.error);
    reader.readAsDataURL(f);
  });

/** 输入框草稿：key 是会话 id，还没有会话 id 的新对话见 draftSlots.ts */
export const draftKey = (hostId: string, sessionOrCwd: string) => `ccws.draft.${hostId}.${sessionOrCwd}`;
export const TITLES_KEY = "ccws.sessionTitles";
/** 某个窗格重命名了会话后广播，其他窗格据此刷新标题 */
export const TITLES_EVENT = "ccws-session-renamed";
const SESSION_PREFS_KEY = "ccws.sessionPrefs";

interface SessionPrefs {
  mode: PermissionMode;
  model: string;
}

function allSessionPrefs(): Record<string, SessionPrefs | undefined> {
  try {
    return JSON.parse(localStorage.getItem(SESSION_PREFS_KEY) ?? "{}");
  } catch {
    return {};
  }
}

/**
 * 每个会话上次用的权限模式和模型（只存本机），继续历史会话时恢复。按「主机 + 会话 id」存：复制过历史的两台主机会有相同的 id。
 * 早先只按会话 id 存的认不出是哪台主机的：模型照用，权限模式只认更严的「计划」，其余回到默认。没记过的用默认值
 */
export function sessionPrefs(hostId: string, sessionId: string): SessionPrefs {
  const all = allSessionPrefs();
  const old = all[sessionId];
  return all[`${hostId} ${sessionId}`] ?? { mode: old?.mode === "plan" ? "plan" : "default", model: old?.model ?? "" };
}

export function rememberSessionPrefs(hostId: string, sessionId: string, prefs: SessionPrefs) {
  try {
    localStorage.setItem(SESSION_PREFS_KEY, JSON.stringify({ ...allSessionPrefs(), [`${hostId} ${sessionId}`]: prefs }));
  } catch {
    // 存不下只是下次不恢复
  }
}

export const CHAT_WIDTH_KEY = "ccws.chatWidth";
export const CHAT_WIDTH_DEFAULT = 900;
export const CHAT_WIDTH_MIN = 600;

/** 对话列宽度（px），0 表示铺满；所有会话共用 */
export function savedChatWidth(): number {
  try {
    const v = Number(localStorage.getItem(CHAT_WIDTH_KEY) ?? CHAT_WIDTH_DEFAULT);
    return v === 0 || v >= CHAT_WIDTH_MIN ? v : CHAT_WIDTH_DEFAULT;
  } catch {
    return CHAT_WIDTH_DEFAULT;
  }
}

/** 用户重命名过的会话标题（只存本机，不改云端会话文件） */
export function loadTitles(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(TITLES_KEY) ?? "{}");
  } catch {
    return {};
  }
}
/** 距今多久：刚刚 / N 分钟前 / N 小时前 / N 天前，超过 30 天写日期 */
export function ago(mtime: number) {
  const s = Math.max(0, Date.now() / 1000 - mtime);
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} 天前`;
  return new Date(mtime * 1000).toLocaleDateString();
}

export const basename = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
