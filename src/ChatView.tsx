import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ImageViewer } from "./ImageViewer";
import { FilePreview } from "./FilePreview";
import { FileLinkContext, FileLinks, PreviewTarget } from "./fileLinks";
import { Loading } from "./Loading";
import { ConnectScreen } from "./ConnectScreen";
import { LinkAlert, LinkFailure } from "./LinkAlert";
import { Logo } from "./Logo";
import { UserAvatar } from "./UserAvatar";
import { hostDateTime, hostShortTime, HostTz, tzLabel, useHostTz } from "./hostTime";
import { Channel } from "@tauri-apps/api/core";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import { ask, choose } from "./modal";
import { PlanCard, QuestionCard } from "./InteractiveCards";
import { api, ChatSession, ConnState, errorText, Host, PermissionMode, resumeCommand } from "./api";
import {
  addLocalUser,
  ChatState,
  contextRequest,
  controlRequest,
  emptyState,
  FLAGS_PREFIX,
  flagsRequest,
  fromHistory,
  initializeRequest,
  Item,
  itemText,
  lastUserAt,
  MCP_ACTION_PREFIX,
  mcpActionRequest,
  mcpStatusRequest,
  PermissionRequest,
  SlashCommand,
  permissionAllow,
  permissionDeny,
  permissionReply,
  reduce,
  settingsRequest,
  system,
  toMarkdown,
  usageRequest,
  userMessage,
} from "./chatModel";
import { Markdown } from "./Markdown";
import { AgentsPanel, ConfigPanel, ContextPanel, ModelPanel, OutputStylePanel, StatusPanel, UsagePanel } from "./NativePanels";
import { RefreshButton } from "./RefreshButton";
import { McpPanel } from "./McpPanel";
import { Combo } from "./Select";
import { PopupMenu } from "./PopupMenu";
import { ChatMinimap } from "./ChatMinimap";
import { ChatQueue, Queued, queued } from "./ChatQueue";
import { openMenu, selectedText } from "./ContextMenu";
import { copyText } from "./copy";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ChatStatus, MODES, nextMode } from "./ChatStatus";
import { PermissionCard, ToolCard } from "./ToolCard";
import { kbd, modKey } from "./platform";
import { coldEstimate, observeQuota, pctText, startCold } from "./quota";
import { autoContinueOn, promptSuggestionsOn } from "./prefs";

/**
 * 缓存有效期：超过就按完整上下文重新计费。订阅账号下 CLI 和 stream-json 模式写的都是 1 小时缓存
 * （会话文件 usage.cache_creation 里只有 ephemeral_1h）。以前按 5 分钟算，闲置 5–60 分钟会误报「缓存已过期」，
 * 提醒多了就没人看，真冷启动反而被点过去
 */
const CACHE_TTL_MS = 60 * 60 * 1000;
/** 缓存已过期且上下文超过这个时，发消息前先拦下确认 */
const COLD_WARN_TOKENS = 50_000;
/** 超过这个的大会话冷启动：提醒卡改成醒目的红色（一次重写约等于几十轮普通对话） */
const COLD_HEAVY_TOKENS = 150_000;
/** 当前会话上下文超过这个、缓存还在时建议趁热压缩 */
const HOT_COMPACT_TOKENS = 200_000;
/** 历史会话每批渲染的消息数 */
const PAGE = 60;
/** 输入框删空后，下一步预测隔这么久再出现 */
const SUGGEST_QUIET_MS = 2000;
const MODELS = ["", "opus", "sonnet", "haiku"];
const SESSIONS_KEY = "ccws.chatSessionsOpen";

/** 历史会话列表的本地缓存（按主机 + 目录），打开时先显示它 */
const listCacheKey = (hostId: string, dir: string | null) => `ccws.sessionList.${hostId}.${dir ?? "*"}`;
function cachedSessions(hostId: string, dir: string | null): ChatSession[] | null {
  try {
    return JSON.parse(localStorage.getItem(listCacheKey(hostId, dir)) ?? "null");
  } catch {
    return null;
  }
}
function cacheSessions(hostId: string, dir: string | null, list: ChatSession[]) {
  try {
    localStorage.setItem(listCacheKey(hostId, dir), JSON.stringify(list));
  } catch {
    // 存不下就不缓存
  }
}

/** Claude 回复上的角色标：小机器人 + CLAUDE */
function ClaudeRole() {
  return (
    <div className="msg-role" aria-hidden="true">
      <Logo size={18} className="logo-role" />
      CLAUDE
    </div>
  );
}

/** 闲置多久：8 分钟 / 3 小时 / 2 天 */
function idleText(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} 小时` : `${Math.floor(h / 24)} 天`;
}

/**
 * 这一轮是不是因额度用完而中断：是就返回额度重置时间（Unix 秒）。老版本 CLI 的提示里直接带时间
 * （「Claude AI usage limit reached|1764000000」）；新版本看额度事件里被拒的窗口，几个窗口都被拒就等最晚的那个
 */
function limitResetAt(e: Record<string, any>, limits: ChatState["rateLimits"]): number | null {
  const text = String(e.result ?? "");
  if (!e.is_error && !/limit/i.test(text)) return null;
  const now = Date.now() / 1000;
  const m = text.match(/\|(\d{10})\b/);
  if (m && Number(m[1]) > now) return Number(m[1]);
  const at = Object.values(limits).flatMap((r) => (r.status === "rejected" && r.resetsAt && r.resetsAt > now ? [r.resetsAt] : []));
  return at.length ? Math.max(...at) : null;
}

/** 耗时：23s / 1m23s / 1h02m */
function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** 正在工作时的实时计时，每秒走一次 */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <span className="elapsed">{duration(now - since)}</span>;
}

/** 你的消息上的角色标：发送时间 + 你 + 兜帽黑客头像 */
function UserRole({ at, tz }: { at?: number; tz: HostTz | null }) {
  return (
    <div className="msg-role user-role">
      {at && (
        <span className="msg-time" title={hostDateTime(at / 1000, tz)}>
          {hostShortTime(at / 1000, tz)}
        </span>
      )}
      你
      <UserAvatar size={18} />
    </div>
  );
}

/** 记在本机的用量快照（按主机）：额度只在回复后才报告，先显示上次的 */
interface SavedUsage {
  rateLimits: ChatState["rateLimits"];
  contextWindow: number | null;
  /** 上次新会话首轮的上下文大小（系统提示 + 工具 + CLAUDE.md），新会话还没回复时拿来预估 */
  baseContext: number | null;
}
const usageKey = (hostId: string) => `ccws.usage.${hostId}`;
function loadUsage(hostId: string): SavedUsage {
  try {
    const v = JSON.parse(localStorage.getItem(usageKey(hostId)) ?? "null");
    if (v && typeof v === "object") return { rateLimits: v.rateLimits ?? {}, contextWindow: v.contextWindow ?? null, baseContext: v.baseContext ?? null };
  } catch {
    // 读不到就当没有
  }
  return { rateLimits: {}, contextWindow: null, baseContext: null };
}
function saveUsage(hostId: string, u: SavedUsage) {
  try {
    localStorage.setItem(usageKey(hostId), JSON.stringify(u));
  } catch {
    // 存不下只是下次打开先显示空
  }
}
function withSavedUsage(s: ChatState, u: Omit<SavedUsage, "baseContext">): ChatState {
  return { ...s, rateLimits: u.rateLimits, usage: { ...s.usage, contextWindow: s.usage.contextWindow ?? u.contextWindow } };
}

/** 分叉的起点：原会话 id 和截至分叉时的消息、目录、模型和权限模式 */
export interface ChatFork {
  sessionId: string;
  items: ChatState["items"];
  /** 工具结果和子代理步骤：不带的话分叉标签里的工具卡片全显示 RUN */
  results: ChatState["results"];
  subs: ChatState["subs"];
  cwd: string;
  title: string;
  mode: PermissionMode;
  model: string;
}

/** 本地实现的斜杠命令：CLI 的 -p 模式不提供这些（它们依赖交互界面），发送前在本地拦截执行 */
const LOCAL_COMMANDS: SlashCommand[] = [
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

type NativePanel = "usage" | "context" | "model" | "status" | "output-style" | "agents" | "config";

/** ⌘ 菜单里的原生命令面板入口 */
const PANEL_MENU: [NativePanel, string][] = [
  ["usage", "用量与额度"],
  ["context", "上下文占用"],
  ["model", "模型与思考强度"],
  ["output-style", "输出风格"],
  ["agents", "子代理"],
  ["config", "Claude Code 设置"],
  ["status", "当前状态"],
];

interface Props {
  host: Host;
  visible: boolean;
  focused: boolean;
  onFocus: () => void;
  onTitle: (title: string) => void;
  onAttention: () => void;
  /** 本轮开始/结束运行，顶部标签据此显示运行特效 */
  onRunning: (running: boolean) => void;
  /** 连接状态变化（主机页的状态灯用）；null = 进程已退出或窗格关闭 */
  onConn: (st: ConnState | null) => void;
  /** 打开时直接继续的历史会话（「新标签打开」） */
  initialSession?: ChatSession;
  /** 新对话的工作目录（从别的对话点「新对话」开过来的） */
  initialDir?: string;
  /** 本窗格已有对话时点「新对话」：新开对话标签，本窗格不动 */
  onNewChat: (dir: string) => void;
  /** 从别的窗格分叉过来：带着那边的消息，第一次启动用 --fork-session 开新会话 */
  initialFork?: ChatFork;
  /** 分叉：新开标签接着聊，本窗格的会话不动 */
  onFork: (fork: ChatFork) => void;
  /** 当前会话 id 变了：上报给标签页，用来发现同一会话已在别处打开 */
  onSession: (sessionId: string | null) => void;
  /** 打开历史会话：已在别的窗格打开就切过去、newTab 时开新标签，这两种返回 true；返回 false 则在本窗格继续 */
  onOpenSession: (s: ChatSession, newTab: boolean) => boolean;
  /** 新开终端标签，用 claude --resume 接着聊这个会话 */
  onResumeInTerminal: (s: ChatSession) => void;
  /** 新开终端标签并执行这条命令（文件预览的「在终端打开」） */
  onRunInTerminal: (command: string) => void;
  /** 连接失败卡片上的「编辑主机」 */
  onEditHost?: () => void;
}

interface Completion {
  items: string[];
  /** 与 items 一一对应的说明（斜杠命令有，文件没有） */
  hints?: (string | undefined)[];
  index: number;
  /** 替换范围：输入框里 [start, caret) 的文字会被选中项替换 */
  start: number;
  prefix: "/" | "@";
}

const draftKey = (hostId: string, cwd: string) => `ccws.draft.${hostId}.${cwd}`;
const TITLES_KEY = "ccws.sessionTitles";
/** 某个窗格重命名了会话后广播，其他窗格据此刷新标题 */
const TITLES_EVENT = "ccws-session-renamed";
const SESSION_PREFS_KEY = "ccws.sessionPrefs";

interface SessionPrefs {
  mode: PermissionMode;
  model: string;
}

/** 每个会话上次用的权限模式和模型（只存本机），继续历史会话时恢复 */
function sessionPrefs(): Record<string, SessionPrefs> {
  try {
    return JSON.parse(localStorage.getItem(SESSION_PREFS_KEY) ?? "{}");
  } catch {
    return {};
  }
}

function rememberSessionPrefs(sessionId: string, prefs: SessionPrefs) {
  try {
    localStorage.setItem(SESSION_PREFS_KEY, JSON.stringify({ ...sessionPrefs(), [sessionId]: prefs }));
  } catch {
    // 存不下只是下次不恢复
  }
}

/** 各对话窗格的搜索高亮：CSS.highlights 是全局注册表，合并后统一写入两个名字 */
const paneHighlights = new Map<string, { hits: Range[]; cur: Range[] }>();
function setHighlights(id: string, hits: Range[], cur: Range[]) {
  const reg = (CSS as any).highlights;
  if (!reg) return;
  if (hits.length || cur.length) paneHighlights.set(id, { hits, cur });
  else paneHighlights.delete(id);
  const all = [...paneHighlights.values()];
  reg.set("chat-hit", new Highlight(...all.flatMap((h) => h.hits)));
  reg.set("chat-current", new Highlight(...all.flatMap((h) => h.cur)));
}

const CHAT_WIDTH_KEY = "ccws.chatWidth";
const CHAT_WIDTH_DEFAULT = 900;
const CHAT_WIDTH_MIN = 600;

/** 对话列宽度（px），0 表示铺满；所有会话共用 */
function savedChatWidth(): number {
  try {
    const v = Number(localStorage.getItem(CHAT_WIDTH_KEY) ?? CHAT_WIDTH_DEFAULT);
    return v === 0 || v >= CHAT_WIDTH_MIN ? v : CHAT_WIDTH_DEFAULT;
  } catch {
    return CHAT_WIDTH_DEFAULT;
  }
}

/** 用户重命名过的会话标题（只存本机，不改云端会话文件） */
function loadTitles(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(TITLES_KEY) ?? "{}");
  } catch {
    return {};
  }
}
const basename = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

export function ChatView(props: Props) {
  const { host, visible, focused } = props;
  const propsRef = useRef(props);
  propsRef.current = props;
  // 额度和上下文窗口先用上次在这台主机上记下的，新对话一打开就有数
  const [state, setState] = useState<ChatState>(() => withSavedUsage(emptyState, loadUsage(host.id)));
  const [baseContext, setBaseContext] = useState(() => loadUsage(host.id).baseContext);
  /** 当前是全新会话、还没拿到过上下文大小 */
  const freshRef = useRef(true);
  /** 云主机时区：历史会话、额度重置等时间按 Claude 运行的地方显示 */
  const tz = useHostTz(host.id);
  const chatIdRef = useRef<string | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  sessionIdRef.current = state.sessionId;
  const itemsRef = useRef(state.items);
  itemsRef.current = state.items;
  // 「新标签打开」历史会话时用会话所在目录；否则优先主机的默认工作目录（每台电脑可以设得不同），没设才用家目录
  const startDir = props.initialSession?.cwd || props.initialDir || host.dir || "~";
  const [cwd, setCwd] = useState(startDir);
  const [model, setModel] = useState("");
  const [mode, setMode] = useState<PermissionMode>("default");
  // 启动进程时读 ref：切换会话后立刻预热，此时 state 还没刷新
  const cwdRef = useRef(cwd);
  const modeRef = useRef(mode);
  const modelRef = useRef(model);
  cwdRef.current = cwd;
  modeRef.current = mode;
  modelRef.current = model;
  const [sessions, setSessions] = useState<ChatSession[] | null>(null);
  /** 刚打开、云端 claude 还没响应时显示启动画面 */
  const [booting, setBooting] = useState(true);
  /** 启动画面是因为云端有了正常响应才收起的（才播「对焦」收尾；失败/超时直接收掉） */
  const bootOk = useRef(false);
  /**
   * 还没连上过就失败（读会话列表 / 启动 claude 报错）：不往对话里插错误行，显示和终端同一张「连接失败」卡片；
   * 两处报的是同一个连接问题，只留一张。连上之后的错误属于这段对话，照旧插在记录里
   */
  const [linkErr, setLinkErr] = useState<LinkFailure | null>(null);
  const [relinking, setRelinking] = useState(false);
  /** 第几次尝试连接（卡片上的「第 N 次失败」） */
  const linkTry = useRef(1);
  const [sessionsFailed, setSessionsFailed] = useState(false);
  const linkFailed = (e: unknown, done = true) => {
    if (done) setRelinking(false);
    setLinkErr({ message: errorText(e), fails: linkTry.current, at: Date.now() });
  };
  /** 启动失败：没连上过就出卡片，连上过就在对话里插一行 */
  const startFailed = (e: unknown, prefix = "启动云端 claude 失败", extra: Partial<ChatState> = {}) => {
    if (!bootOk.current) {
      linkFailed(e);
      if (Object.keys(extra).length) setState((s) => ({ ...s, ...extra }));
    } else setState((s) => system({ ...s, ...extra }, `${prefix}：${errorText(e)}`, "error"));
  };
  /** 左侧会话列表展开/收起（记在本机，所有对话共用） */
  const [showSessions, setShowSessionsState] = useState(() => {
    try {
      return localStorage.getItem(SESSIONS_KEY) !== "0";
    } catch {
      return true;
    }
  });
  const setShowSessions = (show: boolean) => {
    setShowSessionsState(show);
    try {
      localStorage.setItem(SESSIONS_KEY, show ? "1" : "0");
    } catch {
      // 存不下只是下次打开恢复展开
    }
  };
  /** 左侧的工作目录：只列这个目录的历史会话，「新对话」也在这里开始；allDirs 时列全部目录 */
  const [listDir, setListDir] = useState(startDir);
  const [allDirs, setAllDirs] = useState(false);
  /** 云端 Claude 最近用过的目录（目录下拉的建议）；还在读为 null */
  const [recentDirs, setRecentDirs] = useState<string[] | null>(null);
  /** 最近一次读取的条件，刷新、删除后按它重读；序号用来丢弃过时的响应 */
  const listQuery = useRef<{ dir: string | null; seq: number }>({ dir: startDir, seq: 0 });
  const [input, setInput] = useState("");
  const [images, setImages] = useState<string[]>([]);
  /** 回答进行中发的消息先候补，不插进正在进行的这一轮；中断后暂停，编辑时也先不发 */
  const [queue, setQueue] = useState<Queued[]>([]);
  const [queuePaused, setQueuePaused] = useState(false);
  const [queueEditing, setQueueEditing] = useState<number | null>(null);
  const [completion, setCompletion] = useState<Completion | null>(null);
  const filesRef = useRef<{ cwd: string; files: string[] } | null>(null);
  /** 下次启动进程时带 --fork-session：在新会话里接着当前历史聊 */
  const forkRef = useRef(false);
  /**
   * 没缓存的会话在读历史时已提前按它启动了进程：事件先攒着，切过去后再回放（不然会落进旧对话的状态）。
   * dropped：还没切过去就换了别的，这个进程不要了
   */
  const early = useRef<{ sessionId: string; events: Record<string, any>[]; dropped: boolean } | null>(null);
  const [titles, setTitles] = useState<Record<string, string>>(loadTitles);
  const [sessionFilter, setSessionFilter] = useState("");
  const [search, setSearch] = useState<{ q: string; index: number } | null>(null);
  /** 搜索开关：区分大小写、只搜我的提问（关掉搜索框后保留） */
  const [searchOpt, setSearchOpt] = useState({ cs: false, mine: false });
  const searchInputRef = useRef<HTMLInputElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const [showCommands, setShowCommands] = useState(false);
  const [uploading, setUploading] = useState(false);
  /** /resume 的会话选择框：q 为过滤关键词 */
  const [picker, setPicker] = useState<{ q: string; index: number } | null>(null);
  const [showMcp, setShowMcp] = useState(false);
  /** 正在重连/启停的 MCP 服务器 */
  const [mcpPending, setMcpPending] = useState<string | null>(null);
  /** 打开中的原生命令面板（/usage /context /model /status） */
  const [panel, setPanel] = useState<NativePanel | null>(null);
  /** 用户在本窗格选过的会话级设置（思考强度、输出风格）：进程重启（换会话、分叉）后重新应用 */
  const flagsRef = useRef<Record<string, string>>({});

  // 会话有了 id 后，把当前权限模式和模型记到这个会话上（下次继续时恢复）
  useEffect(() => {
    if (state.sessionId) rememberSessionPrefs(state.sessionId, { mode, model });
  }, [state.sessionId, mode, model]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [chatWidth, setChatWidth] = useState(savedChatWidth);
  const [resizing, setResizing] = useState(false);

  // 拖对话列两侧的把手改宽度：以列中心对称伸缩，拖到最宽即铺满
  function startResize(e: React.PointerEvent<HTMLDivElement>) {
    const stage = e.currentTarget.parentElement!;
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    setResizing(true);
    let width = chatWidth;
    const move = (ev: PointerEvent) => {
      const rect = stage.getBoundingClientRect();
      const avail = rect.width - 60; // .chat-messages 左右 padding 44 + 给角色标外伸留的 16
      const w = Math.round(2 * Math.abs(ev.clientX - (rect.left + rect.width / 2)));
      width = w >= avail - 4 ? 0 : Math.max(Math.min(CHAT_WIDTH_MIN, avail), w);
      setChatWidth(width);
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      setResizing(false);
      try {
        localStorage.setItem(CHAT_WIDTH_KEY, String(width));
      } catch {
        // 存不下只是下次恢复默认
      }
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  }

  function resetWidth() {
    setChatWidth(CHAT_WIDTH_DEFAULT);
    try {
      localStorage.removeItem(CHAT_WIDTH_KEY);
    } catch {
      // 忽略
    }
  }
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // 输入框按内容实际高度自动长高（长段文字折行也算），最多约 10 行，再多就滚动
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const line = parseFloat(getComputedStyle(el).lineHeight) || 20;
    el.style.height = `${Math.min(el.scrollHeight + 2, line * 10 + 20)}px`;
  }, [input]);

  // 打开即预热：后台启动云端 claude 并拿命令列表；关标签时结束它
  useEffect(() => {
    loadSessions(listQuery.current.dir);
    api
      .chatDirs(host.id)
      .then(setRecentDirs)
      .catch(() => setRecentDirs([]));
    const f = props.initialFork;
    if (f) {
      // 分叉标签：沿用原会话的消息和设置，第一次启动带 --fork-session，之后发的消息都进新会话
      forkRef.current = true;
      setMode(f.mode);
      setModel(f.model);
      modeRef.current = f.mode;
      modelRef.current = f.model;
      lastModel.current = f.model;
      nearBottom.current = true;
      switchTo({ ...emptyState, sessionId: f.sessionId, items: f.items, results: f.results, subs: f.subs }, f.cwd);
      setShownFrom(Math.max(0, f.items.length - PAGE));
      setState((s) => system(s, `分叉自「${f.title}」：这里发的消息存到新会话，原会话不受影响`));
      propsRef.current.onTitle(`⑂ ${f.title.slice(0, 28)}`);
    } else if (props.initialSession) resume(props.initialSession);
    else warm();
    return () => {
      if (chatIdRef.current) api.chatStop(chatIdRef.current);
    };
  }, []);

  useEffect(() => propsRef.current.onSession(state.sessionId), [state.sessionId]);

  // 额度和上下文窗口一有更新就记下来（按主机）
  useEffect(() => {
    saveUsage(host.id, { rateLimits: state.rateLimits, contextWindow: state.usage.contextWindow, baseContext });
  }, [state.rateLimits, state.usage.contextWindow, baseContext]);

  // 新会话第一次拿到上下文大小：记下来，以后新会话还没回复时用它预估
  useEffect(() => {
    if (freshRef.current && state.usage.contextUsed !== null) {
      freshRef.current = false;
      setBaseContext(state.usage.contextUsed);
    }
  }, [state.usage.contextUsed]);

  // 启动画面兜底：云端迟迟没有任何响应也不能一直挡着对话界面
  useEffect(() => {
    const timer = setTimeout(() => setBooting(false), 45000);
    return () => clearTimeout(timer);
  }, []);

  // 草稿按主机+目录保存，切回来或重启应用都还在
  useEffect(() => {
    try {
      setInput(localStorage.getItem(draftKey(host.id, cwd)) ?? "");
    } catch {
      // 存储不可用时只是没有草稿
    }
  }, [cwd]);
  useEffect(() => {
    try {
      localStorage.setItem(draftKey(host.id, cwd), input);
    } catch {
      // 同上
    }
  }, [input]);

  // 新内容到达时，若用户本来就在底部则跟随滚动
  const nearBottom = useRef(true);
  const runningRef = useRef(false);
  runningRef.current = state.running;
  /** 用户翻到上面时又有了新内容：显示「跳到最新」 */
  const [behind, setBehind] = useState(false);
  /** 翻上去超过半屏：没有新内容也给一个「回到底部」 */
  const [away, setAway] = useState(false);
  const toBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottom.current = true;
    setBehind(false);
    el.scrollTop = el.scrollHeight;
  };
  // 内容高度的任何变化都要跟：不只是新消息，还有工具结果、子代理步骤、Markdown/图片渲染完撑高。
  // 只盯 React 状态会漏掉这些，落后超过阈值后就再也不跟了
  useEffect(() => {
    const el = scrollRef.current!;
    const follow = () => {
      if (earlierLoaded.current) earlierLoaded.current = false;
      else if (nearBottom.current) el.scrollTop = el.scrollHeight;
      // 只有回答进行中才算「有新内容」；回答完后翻上去展开卡片、图片加载撑高都不算
      else if (runningRef.current) setBehind(true);
    };
    const mo = new MutationObserver(follow);
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    el.addEventListener("load", follow, true);
    return () => {
      mo.disconnect();
      el.removeEventListener("load", follow, true);
    };
  }, []);
  // 等你审批/回答的卡片一定要看到，翻到上面了也拉回来
  const permCount = state.permissions.length;
  const prevPermCount = useRef(0);
  useEffect(() => {
    if (permCount > prevPermCount.current) toBottom();
    prevPermCount.current = permCount;
  }, [permCount]);
  // 隐藏的标签页里滚不动，切回来时补一次
  useEffect(() => {
    if (visible && nearBottom.current) toBottom();
  }, [visible]);

  useEffect(() => {
    if (visible && focused) inputRef.current?.focus();
  }, [visible, focused]);

  /** 读历史会话：dir 为 null 时读全部目录；不传则按上次的条件重读 */
  const loadSessions = (dir: string | null = listQuery.current.dir) => {
    const seq = listQuery.current.seq + 1;
    listQuery.current = { dir, seq };
    // 重命名只存本机，刷新时也重读一次（兜底：万一错过了其他窗格的广播）
    setTitles(loadTitles());
    // 先显示上次的列表，云端结果回来再替换（高延迟链路上要等好几个来回）
    setSessions(cachedSessions(host.id, dir));
    return api
      .chatSessions(host.id, dir)
      .then((list) => {
        if (listQuery.current.seq !== seq) return;
        setSessions(list);
        setSessionsFailed(false);
        cacheSessions(host.id, dir, list);
        return `> 已刷新 · ${list.length} 个会话`;
      })
      .catch((e) => {
        if (listQuery.current.seq !== seq) return;
        setSessions([]);
        setSessionsFailed(true);
        // 还没连上：和启动失败合成一张卡片（是否重连完毕以启动结果为准）
        if (!bootOk.current) linkFailed(e, false);
        else setState((s) => system(s, `读取历史会话失败：${errorText(e)}`, "error"));
        return false as const;
      });
  };

  /** 左侧切换目录：只看这个目录的会话 */
  const showDir = (dir: string) => {
    const d = dir.trim() || "~";
    setListDir(d);
    setAllDirs(false);
    if (d !== listQuery.current.dir) loadSessions(d);
  };

  // 连接状态报给主机页（启动云端 claude 时连接中，收到第一个响应算连上，见 ensureStarted / onEvent）；关窗格时撤掉
  useEffect(() => () => propsRef.current.onConn(null), []);

  // 运行状态报给顶部标签；窗格关掉时撤掉
  useEffect(() => {
    propsRef.current.onRunning(state.running);
    return () => {
      if (state.running) propsRef.current.onRunning(false);
    };
  }, [state.running]);

  /** 用户没在看这个对话时（失焦或切走了）提醒 */
  const notify = (body: string) => {
    const p = propsRef.current;
    if (document.hasFocus() && p.visible && p.focused) return;
    p.onAttention();
    api.notify(p.host.name, body).catch(() => {});
    getCurrentWindow().requestUserAttention(UserAttentionType.Informational);
  };

  const onEvent = (e: Record<string, any>) => {
    if (e.type === "exit") chatIdRef.current = null;
    // 云端 claude 有了第一次响应（握手回复 / init / 退出），启动画面就可以收起了
    if (e.type === "control_response" || e.type === "system") {
      bootOk.current = true;
      setBooting(false);
      setLinkErr(null);
      setRelinking(false);
      propsRef.current.onConn("ok");
    }
    if (e.type === "exit") {
      setBooting(false);
      propsRef.current.onConn(null);
    }
    // 会话文件位置以 init 为准：新对话、/clear、分叉后的新会话也能同步缓存（目录名编码规则同 chat.rs 列会话）
    if (e.type === "system" && e.subtype === "init" && e.cwd && e.session_id)
      cacheFile.current = `${String(e.cwd).replace(/[^a-zA-Z0-9]/g, "-")}/${e.session_id}.jsonl`;
    if (e.type === "result") {
      notify(e.is_error ? "Claude 本轮出错" : "Claude 已完成本轮回复");
      syncCache();
      lastResult.current = e;
    }
    if (e.type === "control_request" && e.request?.subtype === "can_use_tool") notify(`Claude 等待审批：${e.request.tool_name}`);
    // MCP 重连/启停有了结果：成功就重新查状态，失败由 reduce 在对话里提示
    if (e.type === "control_response" && String(e.response?.request_id ?? "").startsWith(MCP_ACTION_PREFIX)) {
      setMcpPending(null);
      if (e.response.subtype !== "error") write(mcpStatusRequest());
    }
    // 思考强度设置成功：重读实际生效的值
    if (e.type === "control_response" && e.response?.subtype !== "error" && String(e.response?.request_id ?? "").startsWith(FLAGS_PREFIX)) {
      write(settingsRequest());
    }
    // 下一步预测：本轮结束后两三秒才到；中途关了开关就不再显示
    if (e.type === "prompt_suggestion" && typeof e.suggestion === "string" && promptSuggestionsOn()) setSuggestion(e.suggestion.trim() || null);
    // 压缩完没有新回复，上下文大小要主动查（reduce 已把旧值清空，回执会填上）
    if (e.type === "system" && e.subtype === "compact_boundary") write(contextRequest());
    // 冷启动的第一次调用刚结束：马上查一次额度，作为实测的「重建缓存之后」
    if (observeQuota(e, chatIdRef.current, propsRef.current.host.id)) write(usageRequest());
    setState((s) => reduce(s, e));
  };

  const ensureStarted = async () => {
    if (chatIdRef.current) return chatIdRef.current;
    propsRef.current.onConn("wait");
    const channel = new Channel<Record<string, any>>();
    const buf = early.current;
    channel.onmessage = (e) => {
      if (buf?.dropped) return;
      if (buf && early.current === buf) buf.events.push(e);
      else onEvent(e);
    };
    const fork = forkRef.current;
    forkRef.current = false;
    const id = await api.chatStart(
      {
        hostId: host.id,
        cwd: cwdRef.current,
        resume: sessionIdRef.current,
        fork,
        model: modelRef.current || null,
        permissionMode: modeRef.current,
        promptSuggestions: promptSuggestionsOn(),
      },
      channel,
    ).catch((e) => {
      propsRef.current.onConn("error");
      throw e;
    });
    if (buf?.dropped) {
      api.chatStop(id);
      return id;
    }
    chatIdRef.current = id;
    // 和 Agent SDK 一样先发 initialize：不用等第一条消息就能拿到命令列表和可选模型
    await api.chatSend(id, initializeRequest());
    // 额度不用等第一次回复：启动就查一次（不进对话、不耗 token）；再读实际生效的模型和思考强度
    if (Object.keys(flagsRef.current).length) await api.chatSend(id, flagsRequest(flagsRef.current));
    await api.chatSend(id, usageRequest());
    await api.chatSend(id, settingsRequest());
    // 继续的会话最后是压缩点时记录里没有压缩后的用量：查一次补上（只在 contextUsed 为空时生效）
    if (sessionIdRef.current) await api.chatSend(id, contextRequest());
    return id;
  };

  /** 预热：后台启动进程。启动钩子提前跑完，第一条消息不用再等冷启动 */
  const warm = () =>
    ensureStarted().catch((e) => {
      setBooting(false);
      propsRef.current.onConn("error");
      startFailed(e);
    });

  /** 连接失败卡片上的「重新连接」：会话列表和 claude 一起重试 */
  const relink = () => {
    linkTry.current++;
    setRelinking(true);
    loadSessions();
    warm();
  };

  const write = async (message: unknown) => {
    const id = chatIdRef.current;
    if (!id) return;
    await api.chatSend(id, message).catch((e) => setState((s) => system(s, errorText(e), "error")));
  };

  /** 本地命令在这里执行，返回 true 表示已处理、不再发给云端 */
  const runLocalCommand = (text: string): boolean => {
    const m = text.trim().match(/^\/([\w-]+)\s*([\s\S]*)$/);
    if (!m || !LOCAL_COMMANDS.some((c) => c.name === m[1])) return false;
    const arg = m[2].trim();
    // 带参数的 /agents（让 Claude 新建子代理）和 /config key=value 交给云端原样执行
    if (arg && (m[1] === "agents" || m[1] === "config")) return false;
    if (m[1] === "resume") {
      setPicker({ q: arg, index: 0 });
      if (sessions === null) loadSessions();
    } else if (m[1] === "continue") {
      // 优先当前目录最近的会话，没有就取全部里最近的（列表已按时间倒序）
      const latest = sessions?.find((s) => s.cwd === cwd) ?? sessions?.[0];
      if (latest) openSession(latest, false, false);
      else setState((s) => system(s, "没有可以继续的历史会话"));
    } else if (m[1] === "clear") {
      switchTo(emptyState, cwd);
    } else if (m[1] === "fork") {
      if (state.sessionId) fork();
      else setState((s) => system(s, "当前还没有会话，发一条消息后再分叉"));
    } else if (m[1] === "export") {
      exportMarkdown();
    } else if (m[1] === "mcp") {
      openMcp();
    } else if (m[1] === "usage" || m[1] === "context" || m[1] === "status" || m[1] === "agents" || m[1] === "config") {
      openPanel(m[1]);
    } else if (m[1] === "output-style") {
      if (arg) applyFlag("outputStyle", arg);
      else openPanel("output-style");
    } else if (m[1] === "model") {
      if (arg) changeModel(arg === "default" ? "" : arg);
      else openPanel("model");
    } else if (m[1] === "effort") {
      if (arg) changeEffort(arg);
      else openPanel("model");
    }
    return true;
  };

  /** 打开原生命令面板：每次打开都重新取一次数据（没启动就先启动）；/config 由面板自己经 SSH 读 */
  const openPanel = (p: NativePanel) => {
    setPanel(p);
    if (p === "config") return;
    const req = p === "usage" ? usageRequest() : p === "context" ? contextRequest() : settingsRequest();
    ensureStarted()
      .then(() => write(req))
      .catch((e) => startFailed(e));
  };
  const refreshPanel = (p: "usage" | "context") => {
    setState((s) => ({ ...s, native: { ...s.native, [p]: null } }));
    write(p === "usage" ? usageRequest() : contextRequest());
  };

  /** 会话级设置：立即应用，并记下来供进程重启后重新应用 */
  const applyFlag = (key: "effortLevel" | "outputStyle", value: string) => {
    flagsRef.current = { ...flagsRef.current, [key]: value };
    ensureStarted()
      .then(() => write(flagsRequest({ [key]: value })))
      .catch((err) => startFailed(err));
  };
  const changeEffort = (e: string) => applyFlag("effortLevel", e);

  const openMcp = () => {
    setShowMcp(true);
    ensureStarted()
      .then(() => write(mcpStatusRequest()))
      .catch((e) => startFailed(e));
  };

  const mcpAction = (name: string, enabled?: boolean) => {
    setMcpPending(name);
    write(mcpActionRequest(name, enabled));
  };

  /** 额度用完、等重置后自动继续：reset 为额度重置时间，at 为实际发送时间（Unix 秒） */
  const [autoWait, setAutoWait] = useState<{ reset: number; at: number } | null>(null);
  /** 最近一轮的 result：额度事件可能晚于它到，到了再判断一次；发下一条时清掉 */
  const lastResult = useRef<Record<string, any> | null>(null);

  /** text 缺省为输入框内容；输入框为空时按 Enter 发预测，就传预测文字 */
  const send = async (text = input) => {
    const imgs = images;
    if (!text.trim() && !imgs.length) return;
    if (!imgs.length && runLocalCommand(text)) {
      setInput("");
      setCompletion(null);
      return;
    }
    // 等额度期间手动发消息：取消自动继续，按用户的来
    setAutoWait(null);
    // 缓存冷了：第一次按发送只拦下提醒（消息留在输入框），再按一次才真发
    if (coldTokens() !== null) {
      if (!coldArmed) return setColdArmed(true);
      ackCold();
    }
    setColdArmed(false);
    setInput("");
    setImages([]);
    setCompletion(null);
    if (state.running || queue.length) {
      setQueue((q) => [...q, queued(text, imgs)]);
      // 中断暂停后空闲时再发一条：排到队尾，并恢复发送
      if (!state.running) setQueuePaused(false);
      return;
    }
    dispatch(text, imgs);
  };

  const dispatch = async (text: string, imgs: string[]) => {
    lastResult.current = null;
    nearBottom.current = true;
    setSuggestion(null);
    if (!state.items.length) propsRef.current.onTitle(text.trim().slice(0, 30) || basename(cwd));
    setState((s) => addLocalUser(s, text, imgs));
    try {
      const id = await ensureStarted();
      await api.chatSend(id, userMessage(text, imgs, sessionIdRef.current));
    } catch (e) {
      startFailed(e, "发送失败", { running: false });
    }
  };

  // 一轮结束就发下一条候补；等额度恢复期间先不发（发了也是立刻被拒）
  useEffect(() => {
    if (state.running || queuePaused || queueEditing !== null || !queue.length || autoWait) return;
    const [next, ...rest] = queue;
    setQueue(rest);
    dispatch(next.text, next.images);
  }, [state.running, queuePaused, queueEditing, queue, autoWait]);

  useEffect(() => {
    const e = lastResult.current;
    if (state.running || !e || autoWait || !autoContinueOn()) return;
    const reset = limitResetAt(e, state.rateLimits);
    if (!reset) return;
    lastResult.current = null;
    // 重置后多等 1 分钟，再随机错开几秒：多个标签同时用完时不会一起发
    setAutoWait({ reset, at: reset + 60 + Math.floor(Math.random() * 20) });
  }, [state.running, state.rateLimits]);
  /** 到点（或点「立即重试」）：有排队的消息就放行队列，否则发「继续」。直接发算用户事先同意冷启动 */
  const autoGo = () => {
    setAutoWait(null);
    if (state.running) return;
    if (queue.length) {
      if (coldTokens() !== null) ackCold();
      setQueuePaused(false);
      return;
    }
    sendText("继续");
  };
  const autoGoRef = useRef(autoGo);
  autoGoRef.current = autoGo;
  // 按墙上时间检查而不是一个长定时器：电脑睡眠醒来后发现已过点也会马上继续
  useEffect(() => {
    if (!autoWait) return;
    const t = setInterval(() => Date.now() / 1000 >= autoWait.at && autoGoRef.current(), 15_000);
    return () => clearInterval(t);
  }, [autoWait]);

  const interrupt = () => {
    setQueuePaused(true);
    write(controlRequest({ subtype: "interrupt" }));
  };

  /** 插队：把这条挪到最前，中断当前回答，回答一停就发它 */
  const sendNow = (id: number) => {
    setQueue((q) => [...q.filter((x) => x.id === id), ...q.filter((x) => x.id !== id)]);
    setQueuePaused(false);
    if (state.running) write(controlRequest({ subtype: "interrupt" }));
  };

  const decide = (req: PermissionRequest, decision: "allow" | "always" | "deny") => {
    write(permissionReply(req, decision));
    setState((s) => ({ ...s, permissions: s.permissions.filter((p) => p.requestId !== req.requestId) }));
  };

  const changeMode = (m: PermissionMode) => {
    setMode(m);
    write(controlRequest({ subtype: "set_permission_mode", mode: m }));
  };

  /** 模型输入框失焦时生效；进程未启动时只记下，启动时作为 --model 传入 */
  const lastModel = useRef("");
  const changeModel = (m: string) => {
    if (m === lastModel.current) return;
    lastModel.current = m;
    setModel(m);
    write(controlRequest({ subtype: "set_model", model: m || "default" }));
    write(settingsRequest());
  };

  /** 切换到另一个会话：结束当前进程，按新会话（或 --resume）立刻重新预热 */
  const switchTo = (next: ChatState, nextCwd: string) => {
    // 读历史时已为这个会话提前启动的进程：接着用，不重启
    const pre = next.sessionId && early.current?.sessionId === next.sessionId ? early.current : null;
    if (early.current && !pre) early.current.dropped = true;
    early.current = null;
    if (!pre) {
      if (chatIdRef.current) api.chatStop(chatIdRef.current);
      chatIdRef.current = null;
    }
    filesRef.current = null;
    cacheFile.current = null;
    sessionIdRef.current = next.sessionId;
    cwdRef.current = nextCwd;
    freshRef.current = !next.sessionId && !next.items.length;
    setShownFrom(0);
    setColdArmed(false);
    setSuggestion(null);
    setQueue([]);
    setQueuePaused(false);
    setQueueEditing(null);
    setAutoWait(null);
    lastResult.current = null;
    // 额度是账号级的、窗口大小跟模型走，换会话都不清空
    setState((s) => withSavedUsage(next, { rateLimits: s.rateLimits, contextWindow: s.usage.contextWindow }));
    setCwd(nextCwd);
    propsRef.current.onTitle(basename(nextCwd));
    if (pre) pre.events.forEach(onEvent);
    else warm();
  };

  /** 没缓存要等云端读历史：同时就按这个会话把进程起起来（claude --resume 启动要好几秒） */
  const startEarly = (s: ChatSession) => {
    if (early.current) early.current.dropped = true;
    if (chatIdRef.current) api.chatStop(chatIdRef.current);
    chatIdRef.current = null;
    sessionIdRef.current = s.sessionId;
    cwdRef.current = s.cwd;
    early.current = { sessionId: s.sessionId, events: [], dropped: false };
    warm();
  };

  /** 正在载入的历史会话（显示载入动画）；序号用来丢掉被后一次点击取代的结果 */
  const [loadingSession, setLoadingSession] = useState<ChatSession | null>(null);
  const commandsBtn = useRef<HTMLButtonElement>(null);
  /** 从第几条开始渲染：大会话先只画最近 PAGE 条，往上滚到顶或点按钮再加载更早的 */
  const [shownFrom, setShownFrom] = useState(0);
  /** 加载更早消息前的内容高度：渲染后按增量补上 scrollTop，画面不跳 */
  const heightBeforeLoad = useRef<number | null>(null);
  /** 刚在顶部补上了更早的消息：这次内容变化不算「有新内容」 */
  const earlierLoaded = useRef(false);
  const loadEarlier = () => {
    if (shownFrom === 0 || heightBeforeLoad.current !== null) return;
    heightBeforeLoad.current = scrollRef.current!.scrollHeight;
    earlierLoaded.current = true;
    setShownFrom((n) => Math.max(0, n - PAGE));
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && heightBeforeLoad.current !== null) el.scrollTop += el.scrollHeight - heightBeforeLoad.current;
    heightBeforeLoad.current = null;
  }, [shownFrom]);
  // 冷启动提醒：不管是刚载入的历史会话、还是开着的标签闲置了很久，只看「发送这一刻」缓存是否已过期。
  // coldAck：用户已确认过的那次 lastActive（确认后不再拦）；coldArmed：已拦过一次，再按发送就放行
  const [coldAck, setColdAck] = useState<number | null>(null);
  const [coldArmed, setColdArmed] = useState(false);
  // 闲置时没有任何重新渲染，定时刷一下，让提醒在缓存过期后自己出现
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  /** 现在发消息会冷启动计费时，返回会重新写入缓存的上下文大小；否则 null */
  const coldTokens = (): number | null => {
    const ctx = state.usage.contextUsed ?? 0;
    const at = state.lastActive;
    if (state.running || !at || coldAck === at || ctx <= COLD_WARN_TOKENS) return null;
    return Date.now() - at > CACHE_TTL_MS ? ctx : null;
  };
  /** 云端预测的下一句（--prompt-suggestions）：发消息、换会话时清掉 */
  const [suggestion, setSuggestion] = useState<string | null>(null);
  /** 打字不丢预测：输入框清空后静默一会儿再显示（同命令行），删字过程中不闪 */
  const [suggestQuiet, setSuggestQuiet] = useState(false);
  const quietTimer = useRef(0);
  const quietSuggestion = () => {
    clearTimeout(quietTimer.current);
    setSuggestQuiet(true);
    quietTimer.current = window.setTimeout(() => setSuggestQuiet(false), SUGGEST_QUIET_MS);
  };
  useEffect(() => () => clearTimeout(quietTimer.current), []);
  /** 只在输入框空着、没在回复、没弹补全时显示 */
  const shownSuggestion = () =>
    suggestion && !suggestQuiet && !input && !images.length && !state.running && !completion ? suggestion : null;
  /** 估价用的模型：云端实际在用的，进程还没起来就用本窗格选的 */
  const priceModel = state.model ?? (model || null);
  /** 用户确认按冷启动发出：开始实测这一轮。进程已在跑就先查一次额度当「发送前」（新进程启动时本来就会查） */
  const ackCold = () => {
    const ctx = coldTokens()!;
    const est = coldEstimate(ctx, priceModel);
    setColdAck(state.lastActive);
    startCold(host.id, state.sessionId, ctx, priceModel, { idleMin: Math.round((Date.now() - state.lastActive!) / 60_000), est });
    write(usageRequest());
  };
  const resumeSeq = useRef(0);
  /** 当前会话在云端的会话文件（从历史打开时直接知道，新对话等 init 事件拼出来）；本机缓存按它存 */
  const cacheFile = useRef<string | null>(null);
  /** 缓存同步串行进行：同一缓存文件不能两次同时写 */
  const cacheSync = useRef<Promise<unknown>>(Promise.resolve());
  /**
   * 每轮回复结束把新增部分增量拉进本机缓存（只传新增的几 KB）。否则缓存停在打开会话那一刻，
   * 重启后再打开先显示旧内容，要等连上云端补拉，刚聊的才突然冒出来
   */
  const syncCache = () => {
    const file = cacheFile.current;
    if (!file || !sessionIdRef.current || !file.includes(sessionIdRef.current)) return;
    cacheSync.current = cacheSync.current.then(() => api.chatHistory(host.id, file).catch(() => {}));
  };

  /**
   * 先显示了本机缓存：云端结果回来后有新增就补上。期间用户已经发了消息、或又切走了，就不动界面
   * （缓存在后端已经更新，下次打开就是新的）。云端失败只提示一句，缓存内容照常可看
   */
  const refreshFromCloud = (seq: number, remote: Promise<Record<string, any>[]>, shown: ChatState, shownLines: number, partial: boolean) =>
    remote.then(
      (lines) => {
        if (seq !== resumeSeq.current || lines.length === shownLines) return;
        const h = fromHistory(lines);
        // 先显示的只是最后 1MB：更早的补在前面，渲染起点跟着后移，画面不跳
        if (partial && itemsRef.current === shown.items) setShownFrom((f) => Math.max(0, f + h.items.length - shown.items.length));
        setState((st) =>
          // 工具结果和子代理步骤也要换成新的，否则新增部分的工具卡片找不到结果，一直显示 RUN
          st.items === shown.items
            ? { ...st, items: h.items, results: h.results, subs: h.subs, lastActive: h.lastActive, usage: { ...st.usage, contextUsed: h.usage.contextUsed } }
            : st,
        );
      },
      (e) => {
        if (seq === resumeSeq.current)
          setState((st) =>
            system(st, `${partial ? "读取完整历史失败，当前只显示了最近一部分" : "无法从云端更新这个会话，当前显示的是本机缓存"}：${errorText(e)}`, "error"),
          );
      },
    );

  const resume = async (s: ChatSession) => {
    const seq = ++resumeSeq.current;
    setLoadingSession(s);
    try {
      const t0 = performance.now();
      // 有本机缓存就先用它立即显示，云端只补新增的部分（下面 refresh）
      const cached = await api.chatHistoryCached(host.id, s.file).catch(() => null);
      if (seq !== resumeSeq.current) return;
      // 先恢复这个会话上次的权限模式和模型，再启动进程（预热时就按它们启动）
      const saved = sessionPrefs()[s.sessionId];
      if (saved) {
        setMode(saved.mode);
        setModel(saved.model);
        modeRef.current = saved.mode;
        modelRef.current = saved.model;
        lastModel.current = saved.model;
      }
      let lines = cached;
      if (!lines) {
        // 没缓存：进程和读历史同时进行；先读最后 1MB 尽快显示，完整的（最后 3MB，写入缓存）随后补上
        startEarly(s);
        lines = await api.chatHistory(host.id, s.file, true);
        if (seq !== resumeSeq.current) return;
      }
      // 排进缓存同步队列，免得和上一轮结束时的同步同时写缓存
      const remote = cacheSync.current.then(() => api.chatHistory(host.id, s.file));
      cacheSync.current = remote.catch(() => {}); // 失败由 refreshFromCloud 提示
      const t1 = performance.now();
      nearBottom.current = true;
      const hist = fromHistory(lines);
      const t2 = performance.now();
      switchTo({ ...hist, sessionId: s.sessionId }, s.cwd);
      cacheFile.current = s.file;
      setShownFrom(Math.max(0, hist.items.length - PAGE));
      // 耗时分段：读取 = SSH 传输 + 解压 + Rust 解析 + IPC；渲染等下一帧画完再记
      requestAnimationFrame(() =>
        setTimeout(() =>
          console.info(
            `[历史会话] ${s.title.slice(0, 20)}：${cached ? "本机缓存" : "云端最后 1MB"}读取 ${Math.round(t1 - t0)}ms（${lines.length} 行）· 解析 ${Math.round(t2 - t1)}ms · 渲染 ${Math.round(performance.now() - t2)}ms（${hist.items.length} 条，先渲染最近 ${Math.min(PAGE, hist.items.length)} 条）`,
          ),
        ),
      );
      propsRef.current.onTitle((loadTitles()[s.sessionId] ?? s.title).slice(0, 30));
      setLoadingSession(null);
      refreshFromCloud(seq, remote, hist, lines.length, !cached);
    } catch (e) {
      if (seq === resumeSeq.current) {
        // 已为它提前启动了进程：照样切过去（claude 那边有完整上下文，能接着聊），只是界面上没有历史
        if (early.current?.sessionId === s.sessionId) switchTo({ ...emptyState, sessionId: s.sessionId }, s.cwd);
        setState((st) => system(st, `读取会话失败：${errorText(e)}`, "error"));
      }
      // 新标签首次载入失败就不会再唤醒，收掉唤醒屏让人看到报错
      if (s === props.initialSession) setBooting(false);
    } finally {
      if (seq === resumeSeq.current) setLoadingSession(null);
    }
  };

  /**
   * 同一会话不能两个进程同时写：已在别处打开就切过去，否则按 newTab 开新标签或在本窗格继续。
   * 本窗格已有对话时先问，防误点；正在回答时说明会中断。careful = false：用户明确要切（/continue、Ctrl+E 选择框），空闲时不问
   */
  const openSession = async (s: ChatSession, newTab: boolean, careful = true) => {
    // 点的就是当前会话
    if (!newTab && s.sessionId === state.sessionId) return;
    if (propsRef.current.onOpenSession(s, newTab)) return;
    const busy = !!state.sessionId || state.items.some((i) => i.kind === "user");
    if (state.running || (careful && busy)) {
      const name = titles[s.sessionId] ?? s.title;
      const r = await choose(
        state.running
          ? `当前对话还在回答中。在这个标签里打开「${name}」会中断这次回答（已经保存的部分不会丢）。\n\n可以改为在新标签里打开，让当前回答继续。`
          : `在这个标签里换成「${name}」？当前对话不会丢，之后可以从左侧列表再打开。\n\n提示：Ctrl+点击或中键点击会直接在新标签打开，不弹这个提示。`,
        state.running
          ? { title: "切换会话", kind: "warning", okLabel: "中断并切换", altLabel: "新标签打开" }
          : { title: "切换会话", okLabel: "在这里打开", altLabel: "新标签打开" },
      );
      if (r === "alt") propsRef.current.onOpenSession(s, true);
      if (r !== "ok") return;
    }
    resume(s);
  };

  /** 「新对话」按钮：本窗格还空着（没发过消息）或 inPlace（Shift+点击）就在这里开始，否则新开标签，免得打断当前对话 */
  const newChat = (inPlace: boolean) => {
    const dir = listDir.trim() || "~";
    const empty = !state.sessionId && !state.running && !state.items.some((i) => i.kind === "user");
    if (inPlace || empty) switchTo(emptyState, dir);
    else propsRef.current.onNewChat(dir);
  };

  /** 在终端中继续：本窗格正开着这个会话就先切到新对话、结束进程，免得两个进程同时写一个会话 */
  const resumeInTerminal = (s: ChatSession) => {
    if (s.sessionId === state.sessionId) switchTo(emptyState, cwd);
    propsRef.current.onResumeInTerminal(s);
  };

  const removePermission = (req: PermissionRequest) =>
    setState((s) => ({ ...s, permissions: s.permissions.filter((p) => p.requestId !== req.requestId) }));

  const answerQuestion = (req: PermissionRequest, answers: Record<string, string>) => {
    write(permissionAllow(req, { ...req.input, answers }));
    removePermission(req);
  };

  /** 批准计划：先放行 ExitPlanMode（CLI 随之退出计划模式），再切到所选的执行模式 */
  const approvePlan = (req: PermissionRequest, next: "acceptEdits" | "default") => {
    write(permissionAllow(req, req.input));
    removePermission(req);
    changeMode(next);
  };

  const revisePlan = (req: PermissionRequest, feedback: string) => {
    write(permissionDeny(req, `用户希望修改计划：${feedback}`));
    removePermission(req);
  };

  /** 直接发一条文字消息（常用命令按钮用，不动输入框） */
  const sendText = async (text: string) => {
    setShowCommands(false);
    setAutoWait(null);
    lastResult.current = null;
    // 直接点的命令（如提醒卡上的 /compact）算用户已知情
    if (coldTokens() !== null) ackCold();
    setColdArmed(false);
    setSuggestion(null);
    nearBottom.current = true;
    setState((s) => addLocalUser(s, text, []));
    try {
      const id = await ensureStarted();
      await api.chatSend(id, userMessage(text, [], sessionIdRef.current));
    } catch (e) {
      startFailed(e, "发送失败", { running: false });
    }
  };

  /** 从本机选文件传到云主机，把远端路径插进输入框，由 Claude 用 Read 读取（支持图片、PDF、文本等） */
  const attachFiles = async () => {
    const picked = await open({ multiple: true });
    const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
    if (!paths.length) return;
    setUploading(true);
    try {
      const remote: string[] = [];
      for (const p of paths) remote.push(await api.chatUpload(host.id, p));
      setInput((v) => `${v}${v && !v.endsWith(" ") ? " " : ""}${remote.join(" ")} `);
      inputRef.current?.focus();
    } catch (e) {
      setState((s) => system(s, `上传附件失败：${errorText(e)}`, "error"));
    } finally {
      setUploading(false);
    }
  };

  /** 分叉：先说明并确认，再新开标签带着当前消息在新会话里接着聊；本窗格的会话和正在进行的回答都不动 */
  const fork = async () => {
    if (!state.sessionId) return;
    const ok = await ask(
      "分叉会新开一个对话标签，带着当前为止的全部消息，在一个新会话里接着聊。\n\n" +
        "· 原会话留在这个标签里，不受影响，可以继续用\n" +
        "· 新标签里发的消息只存到新会话，适合试另一种方案、问一个岔开的问题\n" +
        (state.running ? "· 当前回答还没结束：新会话只带上已经保存的部分\n" : "") +
        "\n第一次发送时会重新载入上下文，消耗和打开历史会话差不多。",
      { title: "分叉对话", okLabel: "新开标签分叉" },
    );
    if (!ok) return;
    propsRef.current.onFork({
      sessionId: state.sessionId,
      items: state.items,
      results: state.results,
      subs: state.subs,
      cwd,
      title: currentTitle(),
      mode,
      model,
    });
  };

  const currentTitle = () =>
    (state.sessionId && (titles[state.sessionId] ?? sessions?.find((s) => s.sessionId === state.sessionId)?.title)) ||
    basename(cwd);

  const exportMarkdown = async () => {
    const title = currentTitle();
    const path = await save({ defaultPath: `${title.slice(0, 40).replace(/[\\/:*?"<>|]/g, "_")}.md`, filters: [{ name: "Markdown", extensions: ["md"] }] });
    if (!path) return;
    await api
      .saveText(path, toMarkdown(state, title))
      .then(() => setState((s) => system(s, `已导出到 ${path}`)))
      .catch((e) => setState((s) => system(s, `导出失败：${errorText(e)}`, "error")));
  };

  /** 正在就地重命名的会话（WebView 里的 prompt() 不可靠，改成列表内输入框） */
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  /** 正在全屏查看的图片 */
  const [viewImage, setViewImage] = useState<string | null>(null);
  const closeImage = useCallback(() => setViewImage(null), []);
  /** 右侧预览抽屉里的文件 */
  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  // 正文里像路径的行内代码要远端确认存在：结果按「目录+路径」缓存，同一时刻的查询攒成一次 SSH 调用
  const existCache = useRef(new Map<string, Promise<boolean>>());
  const existQueue = useRef<{ key: string; path: string; resolve: (ok: boolean) => void }[]>([]);
  const fileLinks = useMemo<FileLinks>(() => {
    const flush = () => {
      const q = existQueue.current;
      existQueue.current = [];
      api.filesExist(host.id, cwd, q.map((x) => x.path)).then(
        (r) => q.forEach((x, i) => x.resolve(r[i])),
        () =>
          q.forEach((x) => {
            // 没连上不算「不存在」，下次再查
            existCache.current.delete(x.key);
            x.resolve(false);
          }),
      );
    };
    return {
      open: setPreview,
      exists: (path) => {
        const key = `${cwd}\0${path}`;
        let p = existCache.current.get(key);
        if (!p) {
          p = new Promise((resolve) => {
            if (!existQueue.current.length) setTimeout(flush, 80);
            existQueue.current.push({ key, path, resolve });
          });
          existCache.current.set(key, p);
        }
        return p;
      },
    };
  }, [host.id, cwd]);
  const commitRename = () => {
    if (!renaming) return;
    // 以本机存的最新一份为准：其他窗格可能改过别的会话，不能用本窗格的旧副本覆盖
    const next = { ...loadTitles() };
    if (renaming.value.trim()) next[renaming.id] = renaming.value.trim();
    else delete next[renaming.id];
    setRenaming(null);
    setTitles(next);
    // 改的是当前打开的会话：标签名跟着变
    if (renaming.id === state.sessionId) propsRef.current.onTitle(renaming.value.trim() || basename(cwd));
    try {
      localStorage.setItem(TITLES_KEY, JSON.stringify(next));
    } catch {
      // 存不下就只在本次运行里生效
    }
    // 通知其他对话窗格（同主机、别的主机都一样，标题按会话 id 存）
    window.dispatchEvent(new CustomEvent(TITLES_EVENT, { detail: { id: renaming.id, title: renaming.value.trim(), titles: next } }));
  };

  // 别的窗格重命名了会话：列表跟着变；改的正是本窗格打开的会话时，标签名也跟着变
  useEffect(() => {
    const onRenamed = (e: Event) => {
      const d = (e as CustomEvent<{ id: string; title: string; titles: Record<string, string> }>).detail;
      setTitles(d.titles);
      if (d.id === sessionIdRef.current) propsRef.current.onTitle(d.title || basename(cwd));
    };
    window.addEventListener(TITLES_EVENT, onRenamed);
    return () => window.removeEventListener(TITLES_EVENT, onRenamed);
  }, [cwd]);

  const deleteSession = async (s: ChatSession) => {
    const ok = await ask(`删除云端会话「${titles[s.sessionId] ?? s.title}」？\n会删除云主机上的会话文件，终端里也无法再 --resume，不可恢复。`, {
      title: "删除会话",
      kind: "warning",
      okLabel: "删除",
    });
    if (!ok) return;
    // 本地直接收起这一行，不重扫列表（重扫要把上百个会话文件再读一遍，很慢还会闪）
    setRemoving((r) => new Set(r).add(s.sessionId));
    const anim = new Promise((r) => setTimeout(r, 260));
    try {
      await api.chatDelete(host.id, s.file);
    } catch (e) {
      setRemoving((r) => {
        const n = new Set(r);
        n.delete(s.sessionId);
        return n;
      });
      setState((st) => system(st, `删除失败：${errorText(e)}`, "error"));
      return;
    }
    if (s.sessionId === state.sessionId) switchTo(emptyState, cwd);
    await anim;
    setSessions((list) => {
      if (!list) return list;
      const next = list.filter((x) => x.sessionId !== s.sessionId);
      cacheSessions(host.id, listQuery.current.dir, next);
      return next;
    });
  };
  /** 新标签打开历史会话时的首次载入：并进唤醒屏（先读历史、再唤醒），不再叠一层载入遮罩 */
  const firstLoad = loadingSession && loadingSession === props.initialSession ? loadingSession : null;
  /** 正在播放删除动画的会话 */
  const [removing, setRemoving] = useState<Set<string>>(() => new Set());

  // ---- 对话内搜索 ----

  /** 搜索的查询词按开关折叠大小写 */
  const fold = (s: string) => (searchOpt.cs ? s : s.toLowerCase());
  /** 每一处出现：所在消息 + 是该消息里的第几处（按纯文字计数，跳转时对应到渲染出的第几处） */
  const occ = useMemo(() => {
    const q = search ? fold(search.q.trim()) : "";
    const list: { key: string; n: number }[] = [];
    if (!q) return list;
    for (const it of state.items) {
      if (searchOpt.mine && it.kind !== "user") continue;
      const t = fold(itemText(it));
      for (let i = t.indexOf(q), n = 0; i >= 0; i = t.indexOf(q, i + q.length), n++) list.push({ key: it.key, n });
    }
    return list;
  }, [search?.q, state.items, searchOpt]);
  const matches = useMemo(() => [...new Set(occ.map((o) => o.key))], [occ]);
  const curOcc = search && occ.length ? occ[search.index % occ.length] : null;
  const currentMatch = curOcc?.key ?? null;

  useEffect(() => {
    if (search) searchInputRef.current?.focus();
  }, [search !== null]);
  /** 要滚到的消息（搜索命中所在消息还没渲染、缩略导航点击） */
  const [reveal, setReveal] = useState<string | null>(null);
  useEffect(() => {
    if (!reveal) return;
    // 在还没渲染的更早部分：先展开到那里，渲染后本效果会再跑一次
    const idx = state.items.findIndex((it) => it.key === reveal);
    if (idx >= 0 && idx < shownFrom) {
      setShownFrom(Math.max(0, idx - 10));
      return;
    }
    scrollRef.current?.querySelector(`[data-key="${reveal}"]`)?.scrollIntoView({ block: "center" });
    setReveal(null);
  }, [reveal, shownFrom]);

  const stepMatch = (back: boolean) => {
    if (!search || !occ.length) return;
    const n = occ.length;
    setSearch({ ...search, index: (search.index + (back ? n - 1 : 1)) % n });
  };

  // 关键词高亮：用 CSS Custom Highlight 给命中的文字上色，不改 DOM（Markdown 是 innerHTML，插标签会被重渲染冲掉）。
  // 当前这一处用亮色并滚到它所在的位置；同一处只滚一次，流式输出重渲染时不抢滚动
  const hlId = useRef(`p${Math.random().toString(36).slice(2)}`).current;
  const scrolledTo = useRef("");
  useEffect(() => {
    const q = search ? fold(search.q.trim()) : "";
    const root = scrollRef.current;
    const hits: Range[] = [];
    let cur: Range | null = null;
    if (q && root) {
      const hitKeys = new Set(matches);
      const inCur: Range[] = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const text = fold(n.nodeValue!);
        let i = text.indexOf(q);
        if (i < 0) continue;
        const key = n.parentElement?.closest<HTMLElement>("[data-key]")?.dataset.key;
        if (!key || !hitKeys.has(key)) continue;
        for (; i >= 0; i = text.indexOf(q, i + q.length)) {
          const r = new Range();
          r.setStart(n, i);
          r.setEnd(n, i + q.length);
          (key === currentMatch ? inCur : hits).push(r);
        }
      }
      // 渲染后的处数可能和纯文字不同（Markdown 转换），按序号就近对应
      cur = curOcc && inCur.length ? inCur[Math.min(curOcc.n, inCur.length - 1)] : null;
      hits.push(...inCur.filter((r) => r !== cur));
      const target = curOcc ? `${q}|${search!.index}|${searchOpt.cs}|${searchOpt.mine}` : "";
      if (curOcc && scrolledTo.current !== target) {
        const node = root.querySelector<HTMLElement>(`[data-key="${curOcc.key}"]`);
        if (!node) setReveal(curOcc.key); // 在更早还没渲染的部分：先展开，渲染后本效果再跑
        else {
          scrolledTo.current = target;
          if (cur) {
            // 命中在折叠的思考/工具块里：展开它
            for (let d = cur.startContainer.parentElement?.closest("details"); d; d = d.parentElement?.closest("details")) d.open = true;
            const box = root.getBoundingClientRect();
            root.scrollTop += cur.getBoundingClientRect().top - box.top - root.clientHeight / 2;
          } else node.scrollIntoView({ block: "center" });
        }
      }
    }
    if (!curOcc) scrolledTo.current = "";
    setHighlights(hlId, hits, cur ? [cur] : []);
  }, [search?.q, search?.index, curOcc, matches, shownFrom]);
  useEffect(() => () => setHighlights(hlId, [], []), []);

  /** 把文字以 Markdown 引用插到输入框末尾 */
  const quote = (text: string) => {
    const q = text.split("\n").map((l) => `> ${l}`).join("\n");
    setInput((cur) => `${cur.trimEnd() ? `${cur.trimEnd()}\n\n` : ""}${q}\n\n`);
    inputRef.current?.focus();
  };

  /** 消息上的右键菜单：选中文字 > 链接 > 代码块 > 整条消息 */
  const msgMenu = (e: React.MouseEvent<HTMLElement>, item: Item) => {
    const t = e.target as HTMLElement;
    const sel = selectedText(e.currentTarget);
    if (sel) {
      const short = sel.replace(/\s+/g, " ").slice(0, 16);
      return openMenu(e, [
        { label: "复制", hint: kbd("Ctrl+C"), onClick: () => copyText(sel) },
        { label: "引用到输入框", onClick: () => quote(sel) },
        { label: `在对话中搜索「${short}${sel.length > 16 ? "…" : ""}」`, hint: kbd("Ctrl+F"), onClick: () => setSearch({ q: sel, index: 0 }) },
      ]);
    }
    const href = t.closest("a")?.getAttribute("href");
    if (href && /^https?:\/\//.test(href)) {
      return openMenu(e, [
        { label: "在浏览器打开", onClick: () => openUrl(href) },
        { label: "复制链接", onClick: () => copyText(href) },
      ]);
    }
    const pre = t.closest("pre");
    if (pre) return openMenu(e, [{ label: "复制代码", onClick: () => copyText(pre.innerText) }]);
    const text = itemText(item);
    openMenu(e, [
      { label: "复制这条消息", onClick: () => copyText(text) },
      { label: "引用回复", onClick: () => quote(text) },
      ...(item.kind === "user"
        ? [
            {
              label: "重新编辑",
              onClick: () => {
                setInput(text);
                inputRef.current?.focus();
              },
            },
          ]
        : []),
    ]);
  };

  /** 上一个 / 下一个提问：以当前滚动位置为准；往上找不到已渲染的就去更早未渲染的部分 */
  const jumpAsk = (up: boolean) => {
    const el = scrollRef.current!;
    const top = (key: string) => el.querySelector<HTMLElement>(`[data-key="${key}"]`)?.offsetTop;
    const asks = state.items.flatMap((it, i) => (it.kind === "user" ? [{ key: it.key, i }] : []));
    const y = el.scrollTop;
    const pick = up
      ? [...asks].reverse().find((a) => {
          const t = top(a.key);
          return t === undefined ? a.i < shownFrom : t < y - 16;
        })
      : asks.find((a) => (top(a.key) ?? -1) > y + 16);
    if (!pick) return;
    const node = el.querySelector<HTMLElement>(`[data-key="${pick.key}"]`);
    if (node) node.scrollIntoView({ block: "start" });
    else setReveal(pick.key);
  };

  /** 打开搜索框并选中里面的字；对话里选中了一小段单行文字就拿它当关键词（和浏览器一致） */
  const openSearch = () => {
    const sel = window.getSelection()?.toString().trim() ?? "";
    const pick = sel && sel.length <= 100 && !sel.includes("\n") ? sel : null;
    setSearch((s) => (pick ? { q: pick, index: 0 } : (s ?? { q: "", index: 0 })));
    requestAnimationFrame(() => searchInputRef.current?.select());
  };

  // 对话窗格里的快捷键（尽量和 IDEA 一致）；全局的在 App 里
  const onPaneKeyDown = (e: React.KeyboardEvent | KeyboardEvent) => {
    const mod = modKey(e);
    const k = e.key.toLowerCase();
    const typing = e.target instanceof HTMLElement && /^(INPUT|TEXTAREA)$/.test(e.target.tagName);
    const plain = mod && !e.shiftKey && !e.altKey;
    let run: (() => void) | null = null;
    if (plain && k === "f") run = openSearch;
    else if (e.key === "F3" && search) run = () => stepMatch(e.shiftKey);
    else if (plain && k === "e")
      run = () => {
        setPicker({ q: "", index: 0 });
        if (sessions === null) loadSessions();
      };
    else if (e.altKey && !mod && e.key === "1") run = () => setShowSessions(!showSessions);
    else if (mod && e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) run = () => jumpAsk(e.key === "ArrowUp");
    else if (plain && !typing && e.key === "End") run = toBottom;
    else if (plain && !typing && e.key === "Home" && state.items.length) run = () => setReveal(state.items[0].key);
    else if (mod && e.altKey && k === "n") run = () => switchTo(emptyState, listDir.trim() || "~");
    if (!run) return;
    e.preventDefault();
    run();
  };
  // 点了消息区空白、标签栏之后焦点落到 body，按键到不了窗格：当前聚焦的可见对话窗格在 window 上兜底接住。
  // 焦点在窗格内、终端、别的输入框或弹窗里时不管
  const paneKeysRef = useRef(onPaneKeyDown);
  paneKeysRef.current = onPaneKeyDown;
  useEffect(() => {
    if (!visible || !focused) return;
    const key = (e: KeyboardEvent) => {
      const t = e.target instanceof Element ? e.target : null;
      if (t && t !== document.body && t.closest(".chat-pane, .xterm, input, textarea, select, [role=dialog]")) return;
      // 工作区被切走时是 display:none
      if (paneRef.current?.offsetParent) paneKeysRef.current(e);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [visible, focused]);

  // ---- 输入框：/ 命令与 @ 文件补全 ----

  const updateCompletion = async (value: string, caret: number) => {
    const before = value.slice(0, caret);
    if (/^\/\S*$/.test(before)) {
      const q = before.slice(1).toLowerCase();
      // 本地命令优先，云端同名命令不重复列出
      const all = [...LOCAL_COMMANDS, ...state.slashCommands.filter((c) => !LOCAL_COMMANDS.some((l) => l.name === c.name))];
      const cmds = all.filter((c) => c.name.toLowerCase().startsWith(q)).slice(0, 14);
      return setCompletion(
        cmds.length
          ? { items: cmds.map((c) => c.name), hints: cmds.map((c) => c.description), index: 0, start: 0, prefix: "/" }
          : null,
      );
    }
    const at = before.match(/(^|\s)@([^\s@]*)$/);
    if (!at) return setCompletion(null);
    if (filesRef.current?.cwd !== cwd) {
      const files = await api.chatFiles(host.id, cwd).catch(() => []);
      filesRef.current = { cwd, files };
    }
    const q = at[2].toLowerCase();
    const items = filesRef.current.files.filter((f) => f.toLowerCase().includes(q)).slice(0, 15);
    setCompletion(items.length ? { items, index: 0, start: caret - at[2].length - 1, prefix: "@" } : null);
  };

  const accept = (c: Completion) => {
    const caret = inputRef.current?.selectionStart ?? input.length;
    const insert = `${c.prefix}${c.items[c.index]} `;
    setInput(input.slice(0, c.start) + insert + input.slice(caret));
    setCompletion(null);
    inputRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Shift+Tab 轮换权限模式（和 Claude Code 命令行一样）
    if (e.key === "Tab" && e.shiftKey) {
      e.preventDefault();
      changeMode(nextMode(mode));
      return;
    }
    if (completion) {
      const n = completion.items.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        return setCompletion({ ...completion, index: (completion.index + delta + n) % n });
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        return accept(completion);
      }
      if (e.key === "Escape") return setCompletion(null);
    }
    // 输入框空着、有下一步预测：Tab 填进来再改，Enter 直接发（同 Claude Code 命令行）
    const hint = shownSuggestion();
    if (hint && e.key === "Tab") {
      e.preventDefault();
      setInput(hint);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send(hint ?? input);
    }
    if (e.key === "Escape" && state.running) interrupt();
  };

  // 粘贴截图作为图片输入
  const onPaste = (e: React.ClipboardEvent) => {
    const files = [...e.clipboardData.items].filter((i) => i.type.startsWith("image/")).map((i) => i.getAsFile());
    if (!files.length) return;
    e.preventDefault();
    for (const f of files) {
      if (!f) continue;
      const reader = new FileReader();
      reader.onload = () => setImages((imgs) => [...imgs, reader.result as string]);
      reader.readAsDataURL(f);
    }
  };

  const grouped = useMemo(() => {
    const q = sessionFilter.trim().toLowerCase();
    const map = new Map<string, ChatSession[]>();
    for (const s of sessions ?? []) {
      const title = titles[s.sessionId] ?? s.title;
      if (q && !`${title} ${s.cwd}`.toLowerCase().includes(q)) continue;
      map.set(s.cwd, [...(map.get(s.cwd) ?? []), s]);
    }
    return [...map.entries()];
  }, [sessions, sessionFilter, titles]);

  /** 目录下拉的建议：主机默认目录 + 云端 Claude 最近用过的目录 */
  const dirOptions = useMemo(
    () => [...new Set([host.dir, ...(recentDirs ?? [])].filter((d): d is string => !!d))].map((d) => ({ value: d })),
    [host.dir, recentDirs],
  );

  /** /resume 选择框里的候选：按标题（含本机重命名）和目录过滤，列表本身已按时间倒序 */
  const pickerItems = useMemo(() => {
    if (!picker) return [];
    const q = picker.q.trim().toLowerCase();
    return (sessions ?? [])
      .filter((s) => !q || `${titles[s.sessionId] ?? s.title} ${s.cwd}`.toLowerCase().includes(q))
      .slice(0, 50);
  }, [picker?.q, sessions, titles]);

  const pickSession = (s: ChatSession) => {
    setPicker(null);
    openSession(s, false, false);
    inputRef.current?.focus();
  };

  return (
    <FileLinkContext.Provider value={fileLinks}>
    <div ref={paneRef} className={`chat-pane terminal-pane ${focused ? "focused" : ""}`} onMouseDown={props.onFocus} onKeyDown={onPaneKeyDown}>
      {firstLoad ? (
        <ConnectScreen
          show={booting}
          ok={bootOk.current}
          host={host}
          robot
          label={`正在载入「${(titles[firstLoad.sessionId] ?? firstLoad.title).slice(0, 40)}」`}
          detail={<code>{firstLoad.cwd}</code>}
          progress="读取历史会话"
        />
      ) : (
        <ConnectScreen show={booting} ok={bootOk.current} host={host} robot label="正在唤醒 Claude" detail={<code>{cwd}</code>} progress="启动云端 Claude Code" />
      )}
      {showMcp && (
        <McpPanel
          servers={state.mcpServers}
          tools={state.tools}
          loading={!state.sessionId && state.mcpServers.length === 0}
          pending={mcpPending}
          onReconnect={(n) => mcpAction(n)}
          onToggle={(n, enabled) => mcpAction(n, enabled)}
          onClose={() => setShowMcp(false)}
        />
      )}
      {panel === "usage" && (
        <UsagePanel
          data={state.native.usage}
          tz={tz}
          onRefresh={() => refreshPanel("usage")}
          onSend={(t) => {
            setPanel(null);
            sendText(t);
          }}
          onOpenMcp={() => {
            setPanel(null);
            openMcp();
          }}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === "context" && (
        <ContextPanel
          data={state.native.context}
          running={state.running}
          onRefresh={() => refreshPanel("context")}
          onCompact={() => {
            setPanel(null);
            sendText("/compact");
          }}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === "model" && (
        <ModelPanel
          models={state.models}
          model={model}
          applied={state.native.applied}
          onModel={changeModel}
          onEffort={changeEffort}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === "status" && <StatusPanel state={state} cwd={cwd} mode={mode} mcpServers={state.mcpServers} onClose={() => setPanel(null)} />}
      {panel === "output-style" && (
        <OutputStylePanel
          hostId={host.id}
          cwd={cwd}
          styles={state.native.outputStyles}
          current={state.native.outputStyle}
          onPick={(s) => applyFlag("outputStyle", s)}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === "agents" && (
        <AgentsPanel
          agents={state.native.agents}
          onDraft={(t) => {
            setPanel(null);
            setInput(t);
            inputRef.current?.focus();
          }}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === "config" && <ConfigPanel hostId={host.id} cwd={cwd} onClose={() => setPanel(null)} />}
      {picker && (
        <div className="pane-overlay" onMouseDown={(e) => e.target === e.currentTarget && setPicker(null)}>
          <div className="dialog session-picker">
            <h3>继续哪个会话</h3>
            <input
              autoFocus
              value={picker.q}
              placeholder="按标题或目录过滤（↑↓ 选择，Enter 继续，Esc 关闭）"
              onChange={(e) => setPicker({ q: e.target.value, index: 0 })}
              onKeyDown={(e) => {
                const n = pickerItems.length;
                if (e.key === "Escape") setPicker(null);
                else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n) {
                  e.preventDefault();
                  const delta = e.key === "ArrowDown" ? 1 : -1;
                  setPicker({ ...picker, index: (picker.index + delta + n) % n });
                } else if (e.key === "Enter" && n) {
                  pickSession(pickerItems[picker.index % n]);
                }
              }}
            />
            <div className="picker-list">
              {sessions === null && <Loading text="正在读取历史会话" />}
              {sessions !== null && pickerItems.length === 0 && <p className="muted">没有匹配的会话</p>}
              {pickerItems.map((s, i) => (
                <div
                  key={s.sessionId}
                  className={`menu-item ${i === picker.index % pickerItems.length ? "selected" : ""}`}
                  onMouseEnter={() => setPicker({ ...picker, index: i })}
                  onClick={() => pickSession(s)}
                >
                  <span className="picker-title">{titles[s.sessionId] ?? s.title}</span>
                  <span className="muted menu-hint">
                    {basename(s.cwd)} · {hostDateTime(s.mtime, tz)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      {showSessions && (
        <aside className="chat-sessions">
          <div className="chat-sessions-head">
            <span>历史会话</span>
            <button className="icon" title="收起会话列表，给对话让出空间（工具栏的 ☰ 可再展开）" onClick={() => setShowSessions(false)}>
              «
            </button>
          </div>
          <div className="chat-new">
            <Combo
              value={listDir}
              onChange={(v) => {
                setListDir(v);
                // 从建议里选中就立即切换；手动输入的等失焦再读
                if (dirOptions.some((o) => o.value === v)) showDir(v);
              }}
              onBlur={showDir}
              options={dirOptions}
              loading={recentDirs === null ? "正在读取最近用过的目录" : undefined}
              placeholder="工作目录，如 ~/project"
              title="只显示这个目录的历史会话，「新对话」也在这个目录开始"
            />
            <button
              className="primary"
              onClick={(e) => newChat(e.shiftKey)}
              title={"在左侧的工作目录开始新对话。\n本窗格已有对话时新开一个对话标签，当前对话不受影响；按住 Shift 点击则在本窗格开始（会结束当前对话进程）"}
            >
              新对话
            </button>
          </div>
          <input value={sessionFilter} onChange={(e) => setSessionFilter(e.target.value)} placeholder="搜索会话" />
          <div className="chat-session-list">
            {sessions === null && <Loading text={allDirs ? "正在读取全部历史会话" : "正在读取这个目录的会话"} />}
            {sessions?.length === 0 &&
              (sessionsFailed ? (
                <p className="sessions-failed">
                  <b>✕</b> 会话列表读取失败{" "}
                  <button className="link" onClick={() => loadSessions()}>
                    重试
                  </button>
                </p>
              ) : (
                <p className="muted">{allDirs ? "还没有历史会话" : "这个目录下还没有历史会话"}</p>
              ))}
            {grouped.map(([c, list]) => (
              <div key={c}>
                {allDirs && (
                  <div className="group-head" title={c}>
                    {basename(c)}
                  </div>
                )}
                {list.map((s) => (
                  <div
                    key={s.sessionId}
                    className={`chat-session ${(loadingSession ? s.sessionId === loadingSession.sessionId : s.sessionId === state.sessionId) ? "active" : ""} ${
                      s.sessionId === loadingSession?.sessionId ? "loading" : ""
                    } ${removing.has(s.sessionId) ? "removing" : ""}`}
                    onClick={(e) => openSession(s, e.ctrlKey || e.metaKey)}
                    // 中键：新标签打开（按下时拦掉浏览器的自动滚动）
                    onMouseDown={(e) => e.button === 1 && e.preventDefault()}
                    onAuxClick={(e) => e.button === 1 && openSession(s, true)}
                    onContextMenu={(e) =>
                      openMenu(e, [
                        { label: "打开", onClick: () => openSession(s, false, false) },
                        { label: "在新标签打开", hint: kbd("Ctrl+点击"), onClick: () => openSession(s, true) },
                        { label: "在终端中继续", hint: "claude --resume", onClick: () => resumeInTerminal(s) },
                        { label: "复制恢复命令", onClick: () => copyText(resumeCommand(s), "恢复命令") },
                        "sep",
                        { label: "重命名", onClick: () => setRenaming({ id: s.sessionId, value: titles[s.sessionId] ?? s.title }) },
                        { label: "删除", danger: true, onClick: () => deleteSession(s) },
                      ])
                    }
                    title={`${titles[s.sessionId] ?? s.title}\n${kbd("中键或 Ctrl+点击")}：在新标签打开`}
                  >
                    {renaming?.id === s.sessionId ? (
                      <input
                        autoFocus
                        value={renaming.value}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setRenaming({ ...renaming, value: e.target.value })}
                        onBlur={commitRename}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") commitRename();
                          if (e.key === "Escape") setRenaming(null);
                        }}
                        placeholder="留空恢复原标题（只保存在本机）"
                      />
                    ) : (
                      <div className="chat-session-title">
                        {titles[s.sessionId] ?? s.title}
                        {s.sessionId === loadingSession?.sessionId && <span className="spinner" aria-label="正在载入" />}
                      </div>
                    )}
                    <div className="row chat-session-meta">
                      <span className="muted small-text grow" title={tzLabel(tz)}>
                        {hostDateTime(s.mtime, tz)}
                      </span>
                      <span className="chat-session-actions">
                        <button
                          className="icon"
                          title="在新标签打开"
                          onClick={(e) => {
                            e.stopPropagation();
                            openSession(s, true);
                          }}
                        >
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
                          </svg>
                        </button>
                        <button
                          className="icon"
                          title="在终端中继续（新开终端标签执行 claude --resume）"
                          onClick={(e) => {
                            e.stopPropagation();
                            resumeInTerminal(s);
                          }}
                        >
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M4 5h16v14H4zM7 9l3 3-3 3M12 15h5" />
                          </svg>
                        </button>
                        <button
                          className="icon"
                          title="重命名"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRenaming({ id: s.sessionId, value: titles[s.sessionId] ?? s.title });
                          }}
                        >
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4" />
                          </svg>
                        </button>
                        <button
                          className="icon del"
                          title="删除"
                          onClick={(e) => {
                            e.stopPropagation();
                            deleteSession(s);
                          }}
                        >
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M9 7V4h6v3" />
                          </svg>
                        </button>
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </div>
          <div className="row chat-sessions-foot">
            <RefreshButton className="link" onClick={() => loadSessions()} />
            <div className="grow" />
            {allDirs ? (
              <button className="link" onClick={() => showDir(listDir)}>
                只看当前目录
              </button>
            ) : (
              <button
                className="link"
                title="扫一遍所有目录最近的会话，会慢一些"
                onClick={() => {
                  setAllDirs(true);
                  loadSessions(null);
                }}
              >
                查看全部目录
              </button>
            )}
          </div>
        </aside>
      )}

      <div className="chat-main">
        {loadingSession && !firstLoad && (
          <div className="session-loading">
            <div className="session-loading-card">
              <Loading text={`正在载入「${(titles[loadingSession.sessionId] ?? loadingSession.title).slice(0, 40)}」`} />
            </div>
          </div>
        )}
        <div className="chat-toolbar">
          <button
            className={`icon sessions-toggle ${showSessions ? "" : "off"}`}
            title={kbd(showSessions ? "收起会话列表（Alt+1）" : "展开会话列表（Alt+1），Ctrl+E 快速打开最近会话")}
            aria-pressed={showSessions}
            onClick={() => setShowSessions(!showSessions)}
          >
            ☰
          </button>
          <span className="chat-cwd" title={cwd}>
            {cwd}
          </span>
          <Combo
            className="chat-model"
            value={model}
            placeholder={state.model ?? "默认模型"}
            onChange={setModel}
            onBlur={(v) => changeModel(v.trim())}
            title="模型（留空为默认）"
            options={(state.models.length ? state.models : MODELS.filter(Boolean).map((m) => ({ value: m, label: m }))).map((m) => ({
              value: m.value,
              hint: m.label && m.label !== m.value ? String(m.label) : undefined,
            }))}
          />
          {state.mcpServers.length > 0 && (
            <button
              className={`mcp-badge ${state.mcpServers.some((m) => m.status !== "connected" && m.status !== "disabled") ? "warn" : ""}`}
              title="查看 MCP 服务器（/mcp）"
              onClick={openMcp}
            >
              MCP {state.mcpServers.filter((m) => m.status === "connected").length}/{state.mcpServers.length}
            </button>
          )}
          <div className="menu-anchor">
            <button
              ref={commandsBtn}
              className={`act-btn${showCommands ? " on" : ""}`}
              title="常用命令：压缩上下文、用量、模型、设置等（输入框打 / 也能用）"
              onClick={() => setShowCommands(!showCommands)}
            >
              <i>⌘</i>
              <span>命令</span>
            </button>
            {showCommands && (
              // 挂到 body 上并按窗口边界定位：原来右对齐向左长，说明一长就把左半边顶出窗格被裁掉
              <PopupMenu anchor={commandsBtn} onClose={() => setShowCommands(false)} className="commands-menu">
                <div className="menu-item" onClick={() => sendText("/compact")}>
                  <span>压缩上下文</span>
                  <code className="muted">/compact</code>
                </div>
                <div
                  className="menu-item"
                  onClick={() => {
                    setShowCommands(false);
                    switchTo(emptyState, cwd);
                  }}
                >
                  <span>清空，开新会话</span>
                  <code className="muted">/clear</code>
                </div>
                {PANEL_MENU.map(([name, label]) => (
                  <div
                    key={name}
                    className="menu-item"
                    onClick={() => {
                      setShowCommands(false);
                      openPanel(name);
                    }}
                  >
                    <span>{label}</span>
                    <code className="muted">/{name}</code>
                  </div>
                ))}
                {state.slashCommands
                  .filter((c) => c.name !== "compact" && c.name !== "clear" && !LOCAL_COMMANDS.some((l) => l.name === c.name))
                  .map((c) => (
                    <div
                      key={c.name}
                      className="menu-item"
                      title={c.description}
                      onClick={() => {
                        setShowCommands(false);
                        setInput(`/${c.name} `);
                        inputRef.current?.focus();
                      }}
                    >
                      <code>/{c.name}</code>
                      {c.description && <span className="muted menu-hint">{c.description}</span>}
                    </div>
                  ))}
                {!state.slashCommands.length && <div className="menu-item muted">正在从云端 claude 读取可用命令…</div>}
              </PopupMenu>
            )}
          </div>
          <button
            className={`act-btn${search ? " on" : ""}`}
            title={kbd("搜索对话（Ctrl+F，F3 / Shift+F3 下一个 / 上一个）")}
            onClick={() => setSearch((s) => s ?? { q: "", index: 0 })}
          >
            <i>⌕</i>
            <span>搜索</span>
          </button>
          <button className="act-btn" title="把当前对话导出为 Markdown 文件" disabled={!state.items.length} onClick={exportMarkdown}>
            <i>⇩</i>
            <span>导出</span>
          </button>
          <button
            className="act-btn"
            title={state.sessionId ? "分叉：新开标签，在新会话里接着当前对话聊，原会话不变（会先确认）" : "发过消息后才能分叉"}
            disabled={!state.sessionId}
            onClick={fork}
          >
            <i>⑂</i>
            <span>分叉</span>
          </button>
        </div>
        {search && (
          <div className="chat-search">
            <input
              ref={searchInputRef}
              value={search.q}
              placeholder="搜索对话内容（Enter 下一个，Shift+Enter 上一个，Esc 关闭）"
              onChange={(e) => setSearch({ q: e.target.value, index: 0 })}
              onKeyDown={(e) => {
                if (e.key === "Escape") setSearch(null);
                if (e.key === "Enter") stepMatch(e.shiftKey);
              }}
            />
            <button
              className={`search-opt${searchOpt.cs ? " on" : ""}`}
              title="区分大小写"
              aria-pressed={searchOpt.cs}
              onClick={() => (setSearchOpt((o) => ({ ...o, cs: !o.cs })), setSearch({ ...search, index: 0 }))}
            >
              Aa
            </button>
            <button
              className={`search-opt${searchOpt.mine ? " on" : ""}`}
              title="只搜我的提问"
              aria-pressed={searchOpt.mine}
              onClick={() => (setSearchOpt((o) => ({ ...o, mine: !o.mine })), setSearch({ ...search, index: 0 }))}
            >
              仅提问
            </button>
            <span className="search-count muted small-text" title={matches.length ? `共 ${occ.length} 处，分布在 ${matches.length} 条消息里` : undefined}>
              {occ.length ? `${(search.index % occ.length) + 1} / ${occ.length}` : search.q ? "无结果" : ""}
            </span>
            <button className="icon" title="上一个（Shift+Enter）" disabled={!occ.length} onClick={() => stepMatch(true)}>
              ↑
            </button>
            <button className="icon" title="下一个（Enter）" disabled={!occ.length} onClick={() => stepMatch(false)}>
              ↓
            </button>
            <button className="icon" onClick={() => setSearch(null)}>
              ×
            </button>
          </div>
        )}

        <div
          className={"chat-stage" + (resizing ? " resizing" : "")}
          style={{ "--chat-width": chatWidth ? `${chatWidth}px` : "100%" } as React.CSSProperties}
        >
        <div className="chat-resize left" title="拖动调整对话宽度 · 双击恢复默认" onPointerDown={startResize} onDoubleClick={resetWidth} />
        <div className="chat-resize right" title="拖动调整对话宽度 · 双击恢复默认" onPointerDown={startResize} onDoubleClick={resetWidth} />
        <div
          className="chat-messages"
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            if (nearBottom.current) setBehind(false);
            setAway(el.scrollHeight - el.scrollTop - el.clientHeight > el.clientHeight / 2);
            if (el.scrollTop < 40) loadEarlier();
          }}
        >
          {shownFrom > 0 && (
            <button className="load-earlier" onClick={loadEarlier}>
              ↑ 加载更早的消息（还有 {shownFrom} 条）
            </button>
          )}
          {state.items.length === 0 && !state.running && !linkErr && (() => {
            // 就绪屏：大号霓虹主机名 + 地址目录一行 + 状态一行；侧栏收起时才列最近会话（展开时和侧栏重复）
            const recent = showSessions ? [] : (sessions ?? []).filter((s) => s.cwd === cwd).slice(0, 3);
            const boot = booting ? "wait" : bootOk.current ? "ok" : "idle";
            const home = `/home/${host.user}`;
            const shortCwd = cwd === home || cwd.startsWith(home + "/") ? "~" + cwd.slice(home.length) : cwd;
            return (
              <div className={`chat-ready ${boot}`}>
                <div className="chat-ready-frame">
                  <i />
                  <i />
                  <i />
                  <i />
                  <Logo size={34} className="logo-idle" />
                  <h2 className="chat-ready-host">{host.name}</h2>
                  <div className="chat-ready-where" title={`${host.user}@${host.host}:${cwd}`}>
                    <b>
                      {host.user}@{host.host}
                    </b>{" "}
                    : {shortCwd}
                  </div>
                </div>
                <div className="chat-ready-status">
                  <span className="dot" />
                  {boot === "wait" ? (
                    <span className="st">正在启动 Claude Code…</span>
                  ) : boot === "ok" ? (
                    <>
                      <span className="st">就绪</span>
                      <i>│</i>
                      <span>{model || "默认模型"}</span>
                      <i>│</i>
                      <span>{MODES.find((m) => m.value === mode)?.label}</span>
                    </>
                  ) : (
                    <span>发第一条消息时启动</span>
                  )}
                </div>
                {boot === "ok" && (
                  <div className="chat-ready-prompt">
                    等待指令<span className="chat-cursor" />
                  </div>
                )}
                {recent.length > 0 && (
                  <div className="chat-recent">
                    <h3>
                      接着聊
                      <button className="link" onClick={() => setShowSessions(true)}>
                        全部历史
                      </button>
                    </h3>
                    <ul>
                      {recent.map((s) => (
                        <li key={s.sessionId}>
                          <button onClick={() => openSession(s, false, false)} title={`继续这个会话\n${titles[s.sessionId] ?? s.title}`}>
                            <span className="ar">▸</span>
                            <span className="t">{titles[s.sessionId] ?? s.title}</span>
                            <time title={tzLabel(tz)}>{hostDateTime(s.mtime, tz)}</time>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            );
          })()}
          {state.items.slice(shownFrom).map((item, i) => {
            const idx = shownFrom + i;
            const hit = matches.includes(item.key) ? (item.key === currentMatch ? " search-current" : " search-hit") : "";
            // 连续的多条回复（文字、工具调用…）只在第一条上显示角色标
            const showRole = item.kind !== "system" && state.items[idx - 1]?.kind !== item.kind;
            if (item.kind === "system") {
              return (
                <div key={item.key} data-key={item.key} className={`chat-system ${item.tone}${hit}`}>
                  {item.text}
                </div>
              );
            }
            return (
              <div
                key={item.key}
                data-key={item.key}
                className={`chat-msg ${item.kind}${showRole ? " first" : ""}${hit}`}
                onContextMenu={(e) => msgMenu(e, item)}
              >
                {showRole && (item.kind === "assistant" ? <ClaudeRole /> : <UserRole at={item.at} tz={tz} />)}
                <div className="msg-actions">
                  <button className="icon" title="复制这条消息" onClick={() => copyText(itemText(item))}>
                    ⧉
                  </button>
                </div>
                {item.blocks.map((b, i) => {
                  if (b.type === "text") return item.kind === "user" ? <div key={i} className="user-text">{b.text}</div> : <Markdown key={i} text={b.text} />;
                  if (b.type === "image")
                    return <img key={i} className="chat-image" src={b.src} title="点击查看大图" onClick={() => setViewImage(b.src)} />;
                  if (b.type === "thinking")
                    return (
                      <details key={i} className="thinking">
                        <summary>思考过程</summary>
                        <div className="user-text">{b.text}</div>
                      </details>
                    );
                  return <ToolCard key={i} name={b.name} input={b.input} result={state.results[b.id]} steps={state.subs[b.id]} />;
                })}
                {item.kind === "assistant" && item.done && (
                  <div className="turn-done" title={hostDateTime(item.done.at / 1000, tz)}>
                    ✻ {hostShortTime(item.done.at / 1000, tz, true)} · 耗时 {duration(item.done.ms)}
                  </div>
                )}
              </div>
            );
          })}
          {linkErr && (
            <LinkAlert
              kind={relinking ? "retry" : "fail"}
              hostName={host.name}
              target={`${host.user}@${host.host}:${host.port}`}
              port={host.port}
              failure={linkErr}
              note="会话列表和 Claude 都没启动"
              onRetry={relink}
              onEditHost={props.onEditHost}
            />
          )}
          {state.streaming && (
            <div className={`chat-msg assistant streaming${state.items[state.items.length - 1]?.kind !== "assistant" ? " first" : ""}`}>
              {state.items[state.items.length - 1]?.kind !== "assistant" && <ClaudeRole />}
              <Markdown text={state.streaming} />
            </div>
          )}
          {state.permissions.map((p) =>
            p.toolName === "AskUserQuestion" ? (
              <QuestionCard
                key={p.requestId}
                req={p}
                onSubmit={(answers) => answerQuestion(p, answers)}
                onCancel={() => decide(p, "deny")}
              />
            ) : p.toolName === "ExitPlanMode" ? (
              <PlanCard key={p.requestId} req={p} onApprove={(m) => approvePlan(p, m)} onRevise={(f) => revisePlan(p, f)} />
            ) : (
              <PermissionCard key={p.requestId} req={p} onDecide={(d) => decide(p, d)} />
            ),
          )}
          {state.running && !state.permissions.length && (
            <div className="chat-working">
              <span className="spinner" /> Claude 正在工作…
              {lastUserAt(state.items) && <Elapsed since={lastUserAt(state.items)!} />}
              <button className="link" onClick={interrupt}>
                中断（Esc）
              </button>
            </div>
          )}
        </div>
        <ChatMinimap scrollRef={scrollRef} items={state.items} shownFrom={shownFrom} matches={matches} onJump={setReveal} />
        {behind && (
          <div className="jump-latest-wrap">
            <button className="jump-latest" onClick={toBottom}>
              <span className="jump-arrow" aria-hidden="true">
                ↓
              </span>
              有新内容，跳到最新
            </button>
          </div>
        )}
        {!behind && away && (
          <button className="to-bottom" title="回到底部" onClick={toBottom}>
            ↓
          </button>
        )}
        </div>

        <div className="chat-input">
          {images.length > 0 && (
            <div className="chat-attachments">
              {images.map((src, i) => (
                <div key={i} className="chat-thumb">
                  <img src={src} title="点击查看大图" onClick={() => setViewImage(src)} />
                  <button className="icon" onClick={() => setImages(images.filter((_, j) => j !== i))}>
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          {completion && (
            <div className="menu completion">
              {completion.items.map((c, i) => (
                <div
                  key={c}
                  className={`menu-item ${i === completion.index ? "selected" : ""}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    accept({ ...completion, index: i });
                  }}
                >
                  <span>
                    {completion.prefix}
                    {c}
                  </span>
                  {completion.hints?.[i] && <span className="muted menu-hint">{completion.hints[i]}</span>}
                </div>
              ))}
            </div>
          )}
          {autoWait && (
            <div className="cold-notice auto-wait">
              <div className="cold-text">
                额度已用完，将在 <b title={tzLabel(tz)}>{hostShortTime(autoWait.reset, tz)}</b> 重置后自动继续
                {queue.length ? `（先发排队的 ${queue.length} 条）` : "（发送「继续」）"}，约 {idleText(Math.max(60_000, autoWait.at * 1000 - Date.now()))}后。
                期间手动发消息会取消自动继续；那时缓存已过期，这一轮会按完整上下文重新计费。
              </div>
              <div className="cold-actions">
                <button onClick={() => autoGoRef.current()}>立即重试</button>
                <button className="link" onClick={() => setAutoWait(null)}>
                  取消
                </button>
              </div>
            </div>
          )}
          {!autoWait && coldTokens() !== null && (
            <div className={`cold-notice${coldArmed ? " armed" : ""}${coldTokens()! >= COLD_HEAVY_TOKENS ? " heavy" : ""}`}>
              <div className="cold-text">
                {coldTokens()! >= COLD_HEAVY_TOKENS && <div className="cold-head">⚠ 大会话冷启动：下一条消息会把整段上下文重新写入缓存</div>}
                此会话上下文约 <b>{Math.round(coldTokens()! / 1000)}k</b> tokens，已闲置 {idleText(Date.now() - state.lastActive!)}，缓存已过期
                {(() => {
                  const est = coldEstimate(coldTokens()!, priceModel);
                  return (
                    <span
                      title={
                        est.measured >= 2
                          ? `按此前 ${est.measured} 次冷启动实测的中位数，只算第一次调用重建缓存；之后每次工具调用按缓存读另计`
                          : "按默认系数估算（Opus 约每 10 万 token 3.5%），只算第一次调用重建缓存。实测几次冷启动后会更准"
                      }
                    >
                      （重新激活预计约消耗 5 小时额度的 <b>{pctText(est.pct)}</b>，之后按任务正常消耗）
                    </span>
                  );
                })()}
                。发送消息或执行 /compact 都会按完整上下文重新计费一次。只是追问一两句就直接发；还要继续很多轮，先 /compact
                更省；不需要旧上下文的话，新开会话不消耗额度。
                {coldArmed && <div className="cold-armed">⚠ 消息还没发出。再按一次发送（Enter）就按冷启动计费发出去。</div>}
              </div>
              <div className="cold-actions">
                <button onClick={() => sendText("/compact")}>/compact</button>
                <button onClick={() => switchTo(emptyState, cwd)}>新开会话</button>
                <button
                  className="link"
                  onClick={() => {
                    setColdAck(state.lastActive);
                    setColdArmed(false);
                  }}
                >
                  知道了
                </button>
              </div>
            </div>
          )}
          {queue.length > 0 && (
            <ChatQueue
              items={queue}
              paused={queuePaused}
              onChange={setQueue}
              onEditing={setQueueEditing}
              onSendNow={sendNow}
              onResume={() => setQueuePaused(false)}
            />
          )}
          <ChatStatus
            mode={mode}
            onMode={changeMode}
            usage={state.usage}
            rateLimits={state.rateLimits}
            tz={tz}
            baseContext={baseContext}
            model={priceModel}
            onOpen={openPanel}
            onHotCompact={
              !state.running &&
              (state.usage.contextUsed ?? 0) > HOT_COMPACT_TOKENS &&
              state.lastActive &&
              Date.now() - state.lastActive < CACHE_TTL_MS
                ? () => sendText("/compact")
                : undefined
            }
          />
          <textarea
            ref={inputRef}
            value={input}
            rows={2}
            className={shownSuggestion() ? "has-suggestion" : undefined}
            placeholder={
              state.running
                ? "Claude 正在工作，继续发送的消息会进入候补，本轮结束后依次发出"
                : (shownSuggestion() ?? "给 Claude 发消息（Enter 发送，Shift+Enter 换行，/ 命令，@ 文件）")
            }
            title={shownSuggestion() ? "预测的下一步：Tab 填入后可修改，Enter 直接发送；打字时隐藏，删空后会再出现" : undefined}
            onChange={(e) => {
              // 打字时预测只是隐藏（shownSuggestion 要求输入框为空）；删空后静默一会儿再出现
              if (!e.target.value && input) quietSuggestion();
              setInput(e.target.value);
              updateCompletion(e.target.value, e.target.selectionStart);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
          <div className="chat-input-actions">
            <button title="从本机选择文件，上传到云主机后把路径插入输入框" disabled={uploading} onClick={attachFiles}>
              {uploading ? "上传中…" : "⊕ 附件"}
            </button>
            <button className="primary" disabled={!input.trim() && !images.length} onClick={() => send()}>
              发送
            </button>
          </div>
        </div>
      </div>
      {preview && (
        <FilePreview
          hostId={host.id}
          cwd={cwd}
          target={preview}
          onClose={() => setPreview(null)}
          onOpenTerminal={(dir) => props.onRunInTerminal(`cd '${dir.replace(/'/g, `'\\''`)}'`)}
        />
      )}
      {viewImage && <ImageViewer src={viewImage} onClose={closeImage} />}
    </div>
    </FileLinkContext.Provider>
  );
}
