import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ImageViewer } from "./ImageViewer";
import { FilePreview } from "./FilePreview";
import { FileLinkContext, FileLinks, PreviewTarget } from "./fileLinks";
import { Loading } from "./Loading";
import { ConnectScreen } from "./ConnectScreen";
import { LinkAlert, LinkFailure } from "./LinkAlert";
import { hostShortTime, useHostTz } from "./hostTime";
import { AutoWaitNotice, ChatMessage, ClaudeRole, ColdNotice, Elapsed, isToolOnly, LimitAskCard, LimitChoice, ReadyScreen, ToolGroup } from "./ChatParts";
import { SessionPicker, SessionSidebar } from "./SessionSidebar";
import {
  basename,
  cacheSessions,
  cachedSessions,
  CHAT_WIDTH_DEFAULT,
  CHAT_WIDTH_KEY,
  CHAT_WIDTH_MIN,
  draftKey,
  limitResetAt,
  rejectedWindows,
  switchTarget,
  loadTitles,
  loadUsage,
  rememberSessionPrefs,
  savedChatWidth,
  saveUsage,
  sessionPrefs,
  TITLES_EVENT,
  TITLES_KEY,
  withSavedUsage,
} from "./chatShared";
import { Channel } from "@tauri-apps/api/core";

/** 启动途中切了会话或关了窗格：这次启动作废，调用方不用报错 */
const STALE = new Error("stale chat start");
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open, save } from "@tauri-apps/plugin-dialog";
import { ask, choose } from "./modal";
import { PlanCard, QuestionCard } from "./InteractiveCards";
import { api, BUILTIN_NAME, ChatSession, commandModeLabel, ConnState, errorText, Host, PermissionMode, SkillFile } from "./api";
import { buildCatalog, cachedSkillNames, cacheSkillNames, SKILL_ICON, SkillChip, SkillContext, SkillLinks, SkillPicker } from "./Skills";
import {
  addAutoResume,
  addLocalUser,
  AUTO_RESUME_NOTE,
  AUTO_RESUME_PROMPT,
  MODEL_SWITCH_PROMPT,
  ChatState,
  collapsePastes,
  contextRequest,
  controlRequest,
  emptyState,
  FLAGS_PREFIX,
  flagsRequest,
  fromHistory,
  initializeRequest,
  isLongPaste,
  Item,
  itemText,
  lastUserAt,
  lineCount,
  MCP_ACTION_PREFIX,
  mcpActionRequest,
  mcpStatusRequest,
  PermissionRequest,
  pasteName,
  SlashCommand,
  splitPastes,
  unwrapPastes,
  withPastes,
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
import { McpPanel } from "./McpPanel";
import { Combo } from "./Select";
import { PopupMenu } from "./PopupMenu";
import { ChatMinimap } from "./ChatMinimap";
import { ChatQueue, Queued, queued } from "./ChatQueue";
import { openMenu, selectedText } from "./ContextMenu";
import { copyText } from "./copy";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ChatStatus, nextMode } from "./ChatStatus";
import { PermissionCard } from "./ToolCard";
import { kbd, modKey } from "./platform";
import { coldEstimate, observeQuota, startCold } from "./quota";
import { isSendKey, limitAction, promptSuggestionsOn, sendKeyLabels, setLimitAction } from "./prefs";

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

/** 还没扫到技能文件时用的空列表（固定引用，技能目录不必每次渲染都重算） */
const NO_SKILL_FILES: SkillFile[] = [];
/** 两份会话记录逐行内容相同（先比长度和 uuid，都对上再比全文） */
function sameLines(a: Record<string, any>[], b: Record<string, any>[]) {
  return a.length === b.length && a.every((l, i) => l.uuid === b[i].uuid) && a.every((l, i) => JSON.stringify(l) === JSON.stringify(b[i]));
}
/** 把要显示的消息切成段：连续两条及以上只含工具调用的回复成一段（折叠显示），其余每条一段 */
function groupToolRuns(items: Item[], from: number) {
  const runs: { item: Item; idx: number }[][] = [];
  for (let i = from; i < items.length; i++) {
    const last = runs[runs.length - 1];
    if (isToolOnly(items[i]) && last && isToolOnly(last[last.length - 1].item)) last.push({ item: items[i], idx: i });
    else runs.push([{ item: items[i], idx: i }]);
  }
  return runs;
}
/** 一次查路径是否存在最多带几个（和后端 preview::exists 的上限一致） */
const EXISTS_BATCH = 200;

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
  /** 输入框里预填的话，只在打开时用一次（优先于草稿） */
  initialInput?: string;
  /** 分叉：新开标签接着聊，本窗格的会话不动 */
  onFork: (fork: ChatFork) => void;
  /** 当前会话 id 变了：上报给标签页，用来发现同一会话已在别处打开 */
  onSession: (sessionId: string | null) => void;
  /** 正在载入（含还在读本机缓存的）、预热进程的历史会话（界面还在原会话）：上报给标签页，在终端中继续时一并检查 */
  onWarming: (sessionIds: string[]) => void;
  /** 打开历史会话：已在别的窗格打开就切过去、newTab 时开新标签，这两种返回 true；返回 false 则在本窗格继续 */
  onOpenSession: (s: ChatSession, newTab: boolean) => Promise<boolean>;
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
  /** 建议是按这段查询（[start, caret) 的文字）算的；接受时这一段得还是它 */
  typed: string;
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
  // 事件回调是启动进程时的闭包，读列表要走 ref
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const listedFor = useRef<string | null>(null);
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
    if (e === STALE) return;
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
  /** 粘贴的大段文字，显示成卡片，发送时拼进消息 */
  const [pastes, setPastes] = useState<string[]>([]);
  /** 技能选择器里选中的技能：输入框上方显示标签，发送时变成「/技能名 内容」 */
  const [skill, setSkill] = useState<string | null>(null);
  const [showSkills, setShowSkills] = useState(false);
  const skillsBtn = useRef<HTMLButtonElement>(null);
  /** 扫到的 SKILL.md（来源分组和说明预览用），按工作目录缓存 */
  const [skillFiles, setSkillFiles] = useState<{ cwd: string; files: SkillFile[]; error?: string } | null>(null);
  /** 技能扫描序号：只有最后发起的一次能写 skillFiles */
  const skillScan = useRef(0);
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
   * 启动参数存在这里，不读 ref：预热期间界面还是原会话，重新渲染会把 ref 写回原会话的值。
   * id：按它起来的进程，切过去时只复用这个进程
   */
  const early = useRef<{
    sessionId: string;
    cwd: string;
    mode: PermissionMode;
    model: string;
    events: Record<string, any>[];
    id?: string;
  } | null>(null);
  /** 第几代进程：切会话、关窗格时加一，迟到的启动结果和旧进程的事件按代丢掉 */
  const genRef = useRef(0);
  /** 正在进行的启动 */
  const startingRef = useRef<Promise<string> | null>(null);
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
  const panelRef = useRef(panel);
  panelRef.current = panel;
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
    // 关窗格时还在读的历史作废：读完了也不会再切过去、起进程
    return () => {
      closedRef.current = true;
      resumeSeq.current++;
      cancelPanels();
      stopChat();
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
  // 就绪屏上的本机能力状态：打开时读一次设置（开放目录数、命令模式），主机是否转发内置能力看主机配置
  const [local, setLocal] = useState<{ on: boolean; roots: number; cmd: string } | null>(null);
  useEffect(() => {
    api
      .settingsGet()
      .then((s) =>
        setLocal({
          on: host.mcp && (!host.tools || host.tools.some((t) => t.name === BUILTIN_NAME)),
          roots: s.roots.length,
          cmd: commandModeLabel(host.commandMode ?? s.commandMode),
        }),
      )
      .catch(() => {});
  }, [host]);

  /** 草稿按会话存（还没有会话 id 的新对话按目录），切会话时换成那个会话的草稿 */
  const loadDraft = (sessionId: string | null, dir: string) => {
    try {
      return localStorage.getItem(draftKey(host.id, sessionId ?? dir)) ?? "";
    } catch {
      return ""; // 存储不可用时只是没有草稿
    }
  };
  const preset = useRef(props.initialInput);
  useEffect(() => {
    setInput(preset.current ?? loadDraft(null, cwd));
    preset.current = undefined;
  }, []);
  useEffect(() => {
    try {
      const key = draftKey(host.id, state.sessionId ?? cwd);
      if (input) localStorage.setItem(key, input);
      else localStorage.removeItem(key);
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
      // 新对话第一轮结束时云端才有会话文件：左侧列表里还没有就重读一次（每个会话只补一次）
      const sid = e.session_id;
      const list = sessionsRef.current;
      if (sid && list && listedFor.current !== sid && !list.some((s) => s.sessionId === sid)) {
        listedFor.current = sid;
        loadSessions();
      }
    }
    if (e.type === "control_request" && e.request?.subtype === "can_use_tool") notify(`Claude 等待审批：${e.request.tool_name}`);
    // MCP 重连/启停有了结果：成功就重新查状态，失败由 reduce 在对话里提示
    if (e.type === "control_response" && String(e.response?.request_id ?? "").startsWith(MCP_ACTION_PREFIX)) {
      setMcpPending(null);
      if (e.response.subtype !== "error") write(mcpStatusRequest());
    }
    // 面板刷新等的那次回执到了：不再算超时
    if (e.type === "control_response") {
      const rid = String(e.response?.request_id ?? "");
      for (const [p, id] of Object.entries(panelReq.current)) {
        if (id !== rid) continue;
        delete panelReq.current[p];
        clearTimeout(panelTimers.current[p]);
        setWaiting({ ...panelReq.current });
      }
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

  /** 拿当前进程；还没有就启动，启动中（预热时就发消息）共用同一次，不重复起进程。
   * 拿到 id 后还要发完初始化控制消息才算好：这期间 chatIdRef 已有值（停止要用），但仍等启动的 Promise */
  const ensureStarted = (): Promise<string> => {
    if (startingRef.current) return startingRef.current;
    if (chatIdRef.current) return Promise.resolve(chatIdRef.current);
    const p: Promise<string> = startChat(genRef.current).finally(() => {
      if (startingRef.current === p) startingRef.current = null;
    });
    startingRef.current = p;
    return p;
  };

  /** 起一个进程；gen 是发起时的代，期间切了会话或关了窗格就作废：迟到的进程关掉，它的事件不再分发 */
  const startChat = async (gen: number) => {
    const stale = () => genRef.current !== gen;
    propsRef.current.onConn("wait");
    const channel = new Channel<Record<string, any>>();
    const buf = early.current;
    channel.onmessage = (e) => {
      if (stale()) return;
      if (buf && early.current === buf) buf.events.push(e);
      else onEvent(e);
    };
    const fork = forkRef.current;
    forkRef.current = false;
    const args = buf
      ? { cwd: buf.cwd, resume: buf.sessionId, model: buf.model, mode: buf.mode }
      : { cwd: cwdRef.current, resume: sessionIdRef.current, model: modelRef.current, mode: modeRef.current };
    const id = await api
      .chatStart(
        {
          hostId: host.id,
          cwd: args.cwd,
          resume: args.resume,
          fork,
          model: args.model || null,
          permissionMode: args.mode,
          promptSuggestions: promptSuggestionsOn(),
        },
        channel,
      )
      .catch((e) => {
        if (stale()) throw STALE;
        propsRef.current.onConn("error");
        throw e;
      });
    if (stale()) {
      api.chatStop(id);
      throw STALE;
    }
    chatIdRef.current = id;
    if (buf) buf.id = id;
    try {
      // 和 Agent SDK 一样先发 initialize：不用等第一条消息就能拿到命令列表和可选模型
      await api.chatSend(id, initializeRequest());
      // 额度不用等第一次回复：启动就查一次（不进对话、不耗 token）；再读实际生效的模型和思考强度
      if (Object.keys(flagsRef.current).length) await api.chatSend(id, flagsRequest(flagsRef.current));
      await api.chatSend(id, usageRequest());
      await api.chatSend(id, settingsRequest());
      // 继续的会话最后是压缩点时记录里没有压缩后的用量：查一次补上（只在 contextUsed 为空时生效）
      if (args.resume) await api.chatSend(id, contextRequest());
    } catch (e) {
      throw stale() ? STALE : e;
    }
    // 最后一条初始化消息发完时已经切走了：这个进程 stopChat 已经关掉，别当成可用的返回
    if (stale()) throw STALE;
    return id;
  };

  /** 结束当前进程，正在进行的启动作废（起来就关掉），旧进程的事件不再进来 */
  const stopChat = () => {
    genRef.current++;
    startingRef.current = null;
    if (chatIdRef.current) api.chatStop(chatIdRef.current);
    chatIdRef.current = null;
  };

  /** 预热：后台启动进程。启动钩子提前跑完，第一条消息不用再等冷启动 */
  const warm = () =>
    ensureStarted().catch((e) => {
      if (e === STALE) return;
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
    // 正在为另一个历史会话预热：进程已是那个会话的，界面上原会话的权限、模型等操作不能发给它
    if (!id || early.current) return;
    // 失败时已经换了进程（切了会话）就不提示，免得旧进程的错误写进新会话
    await api.chatSend(id, message).catch((e) => chatIdRef.current === id && setState((s) => system(s, errorText(e), "error")));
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
    if (p === "usage" || p === "context") return refreshPanel(p);
    ensureStarted()
      .then(() => write(settingsRequest()))
      .catch((e) => startFailed(e));
  };
  /**
   * 重新取用量 / 上下文：上次的结果标 stale 照常显示（面板变淡、刷新按钮转），新回执到了整体替换；上次失败的直接清空。
   * 在等哪次请求另记在 panelReq / waiting 里：面板原来没数据、别的回执（如启动时顺带查的）先到了，也照样等自己那次。
   * 发不出去或 20 秒没回执就换成错误，刷新按钮恢复可点
   */
  const refreshPanel = (p: "usage" | "context") => {
    // 正在为另一个会话预热：不发给它，切过去时 switchTo 会为开着的面板重新取
    if (early.current) return;
    const req = p === "usage" ? usageRequest() : contextRequest();
    const id = req.request_id;
    setState((s) => {
      const old = s.native[p];
      return { ...s, native: { ...s.native, [p]: old && !old.error ? { ...old, stale: id } : null } };
    });
    panelReq.current[p] = id;
    setWaiting({ ...panelReq.current });
    const fail = (error: string) => {
      if (panelReq.current[p] !== id) return; // 已有回执、又刷新了一次，或切了会话
      delete panelReq.current[p];
      setWaiting({ ...panelReq.current });
      setState((s) => ({ ...s, native: { ...s.native, [p]: { error } } }));
    };
    clearTimeout(panelTimers.current[p]);
    panelTimers.current[p] = window.setTimeout(() => fail("云端 20 秒没有回应"), 20000);
    ensureStarted()
      .then((chat) => (panelReq.current[p] === id ? api.chatSend(chat, req) : undefined))
      .catch((e) => e !== STALE && fail(errorText(e)));
  };
  /** 面板刷新在等的请求 id 和超时计时；回执到了、切会话、关窗格时清掉 */
  const panelReq = useRef<Record<string, string>>({});
  const [waiting, setWaiting] = useState<Record<string, string>>({});
  const panelTimers = useRef<Record<string, number>>({});
  const cancelPanels = () => {
    Object.values(panelTimers.current).forEach(clearTimeout);
    panelTimers.current = {};
    panelReq.current = {};
    setWaiting({});
  };
  /** 给面板的数据：还在等自己那次回执时，已有的数据（可能是别的回执带来的）标成 stale，刷新按钮接着转 */
  const panelData = (p: "usage" | "context") => {
    const d = state.native[p];
    return d && waiting[p] && !d.stale ? { ...d, stale: waiting[p] } : d;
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
  /** 额度用完、设置为「每次询问」：弹选项卡等用户选。windows 是被拒的额度窗口，决定能不能换模型继续 */
  const [limitAsk, setLimitAsk] = useState<{ reset: number; windows: string[] } | null>(null);
  /** 最近一轮的 result：额度事件可能晚于它到，到了再判断一次；发下一条时清掉 */
  const lastResult = useRef<Record<string, any> | null>(null);

  /** text 缺省为输入框内容；输入框为空时按 Enter 发预测，就传预测文字 */
  const send = async (typed = input) => {
    const imgs = images;
    const body = withPastes(typed, pastes);
    // 选了技能：按「/技能名 内容」发，CLI 直接加载这个技能，不用 Claude 再去找
    const text = skill ? `/${skill}${body.trim() ? ` ${body}` : ""}` : body;
    if (!text.trim() && !imgs.length) return;
    if (!skill && !imgs.length && !pastes.length && runLocalCommand(text)) {
      setInput("");
      setCompletion(null);
      return;
    }
    // 等额度期间手动发消息：取消自动继续、收起选项卡，按用户的来
    setAutoWait(null);
    setLimitAsk(null);
    // 缓存冷了：第一次按发送只拦下提醒（消息留在输入框），再按一次才真发
    if (coldTokens() !== null) {
      if (!coldArmed) return setColdArmed(true);
      ackCold();
    }
    setColdArmed(false);
    setInput("");
    setImages([]);
    setPastes([]);
    setSkill(null);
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
    if (!state.items.length) propsRef.current.onTitle(collapsePastes(text).trim().slice(0, 30) || basename(cwd));
    setState((s) => addLocalUser(s, text, imgs));
    await post(text, imgs);
  };

  /**
   * 把用户消息发给当前会话的进程。发送前和失败后都核对代次和实际发送的进程 id：途中切了会话、
   * 或旧进程退出后同一代里又起了新进程，就不发给新进程，失败也不算到新进程头上。
   * 正在为另一个历史会话预热（界面还是旧会话、进程已换成新的）时不发
   */
  const post = async (text: string, imgs: string[]) => {
    if (early.current) {
      setState((s) => system({ ...s, running: false }, "正在打开另一个会话，这条消息没有发出", "error"));
      return;
    }
    const gen = genRef.current;
    let id: string | null = null;
    try {
      id = await ensureStarted();
      if (genRef.current !== gen || chatIdRef.current !== id) return;
      await api.chatSend(id, userMessage(text, imgs, sessionIdRef.current));
    } catch (e) {
      // 启动失败（还没拿到 id）按本代算；发送失败只在那个进程还是当前进程时算（退出了由退出事件收尾）
      if (genRef.current === gen && (id === null || chatIdRef.current === id)) startFailed(e, "发送失败", { running: false });
    }
  };

  // 一轮结束就发下一条候补；等额度恢复、等用户选怎么办期间先不发（发了也是立刻被拒）；正在为别的会话预热时也不发
  useEffect(() => {
    if (state.running || queuePaused || queueEditing !== null || !queue.length || autoWait || limitAsk || early.current) return;
    // 这一轮刚因额度用完被拒、重置时间还没到：先不出队，交给下面的 effect 按设置等待 / 停下 / 弹选项
    // （这个 effect 先于下面的执行，不能抢先清掉 lastResult）
    if (lastResult.current && limitResetAt(lastResult.current, state.rateLimits)) return;
    const [next, ...rest] = queue;
    setQueue(rest);
    dispatch(next.text, next.images);
  }, [state.running, queuePaused, queueEditing, queue, autoWait, limitAsk]);

  useEffect(() => {
    const e = lastResult.current;
    if (state.running || !e || autoWait || limitAsk) return;
    const reset = limitResetAt(e, state.rateLimits);
    if (!reset) return;
    lastResult.current = null;
    const action = limitAction();
    if (action === "wait") return startAutoWait(reset);
    if (action === "stop") return stopAtLimit(reset);
    setLimitAsk({ reset, windows: rejectedWindows(state.rateLimits) });
  }, [state.running, state.rateLimits]);

  /** 重置后多等 1 分钟，再随机错开几秒：多个标签同时用完时不会一起发 */
  const startAutoWait = (reset: number) => setAutoWait({ reset, at: reset + 60 + Math.floor(Math.random() * 20) });
  const stopAtLimit = (reset: number) => {
    if (queue.length) setQueuePaused(true);
    setState((s) => system(s, `额度已用完，${hostShortTime(reset, tz)} 重置${queue.length ? "；候补消息先暂停，恢复后点「继续发送」" : "，到时发消息即可继续"}`));
  };
  /** 额度用完时的选项卡上选了一项；remember：以后都这样（改设置，换模型不记） */
  const chooseAtLimit = (choice: LimitChoice, remember: boolean) => {
    const ask = limitAsk;
    setLimitAsk(null);
    if (!ask) return;
    if (remember && choice !== "switch") setLimitAction(choice);
    if (choice === "wait") return startAutoWait(ask.reset);
    if (choice === "stop") return stopAtLimit(ask.reset);
    const to = switchTarget(ask.windows);
    if (!to) return;
    changeModel(to);
    resumeNow(MODEL_SWITCH_PROMPT, `已换成 ${to}，从中断处继续`);
  };
  /**
   * 到点（或点「立即重试」）：有排队的消息就放行队列，否则像 CLI 一样发续跑指令（不显示成用户消息），
   * 让 Claude 从中断处接着做。直接发算用户事先同意冷启动
   */
  const autoGo = () => {
    setAutoWait(null);
    if (state.running || early.current) return;
    if (coldTokens() !== null) ackCold();
    if (queue.length) {
      setQueuePaused(false);
      return;
    }
    resumeNow(AUTO_RESUME_PROMPT, AUTO_RESUME_NOTE);
  };
  /** 发续跑指令：发给 Claude，界面上只显示一行提示 */
  const resumeNow = (prompt: string, note: string) => {
    if (coldTokens() !== null) ackCold();
    lastResult.current = null;
    setColdArmed(false);
    setSuggestion(null);
    nearBottom.current = true;
    setState((s) => addAutoResume(s, note));
    post(prompt, []);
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
    // 还在读的历史作废（新建对话、切到别的会话后，迟到的结果不再覆盖）；resume 自己调用时切完再认领新序号
    resumeSeq.current++;
    viewGen.current++;
    deletedShown.current = null;
    setLoadingSession(null);
    cancelPanels();
    // 读历史时已为这个会话提前启动的进程：接着用，不重启。只认按这份预热参数起来的（或还在起的），
    // 当前进程不是它起的（预热失败、进程已退出又换了）就重来
    const buf = early.current;
    const pre = next.sessionId && buf?.sessionId === next.sessionId && (chatIdRef.current ? chatIdRef.current === buf.id : !!startingRef.current) ? buf : null;
    early.current = null;
    propsRef.current.onWarming([]);
    if (!pre) stopChat();
    filesRef.current = null;
    cacheFile.current = null;
    sessionIdRef.current = next.sessionId;
    cwdRef.current = nextCwd;
    freshRef.current = !next.sessionId && !next.items.length;
    setShownFrom(0);
    setColdArmed(false);
    setSuggestion(null);
    // 输入框换成新会话的草稿；附带的图片、粘贴卡片和选中的技能不跟过去
    setInput(loadDraft(next.sessionId, nextCwd));
    setImages([]);
    setPastes([]);
    setSkill(null);
    setQueue([]);
    setQueuePaused(false);
    setQueueEditing(null);
    setAutoWait(null);
    setLimitAsk(null);
    lastResult.current = null;
    // 额度是账号级的、窗口大小跟模型走，换会话都不清空
    setState((s) => withSavedUsage(next, { rateLimits: s.rateLimits, contextWindow: s.usage.contextWindow }));
    setCwd(nextCwd);
    propsRef.current.onTitle(basename(nextCwd));
    if (pre) pre.events.forEach(onEvent);
    else warm();
    // 用量、上下文面板还开着：上面清掉了它在等的请求，按新会话重新取，免得一直转
    const p = panelRef.current;
    if (p === "usage" || p === "context") refreshPanel(p);
  };

  /** 没缓存要等云端读历史：同时就按这个会话把进程起起来（claude --resume 启动要好几秒） */
  const startEarly = (s: ChatSession, prefs: { mode: PermissionMode; model: string }) => {
    // 要离开当前会话了：它的自动继续取消、候补暂停，免得发给正在为新会话预热的进程
    setAutoWait(null);
    setLimitAsk(null);
    setQueuePaused(true);
    stopChat();
    early.current = { sessionId: s.sessionId, cwd: s.cwd, mode: prefs.mode, model: prefs.model, events: [] };
    reportWarming(s.sessionId);
    warm();
  };

  /** 正在载入的历史会话（显示载入动画）；序号用来丢掉被后一次点击取代的结果 */
  const [loadingSession, setLoadingSession] = useState<ChatSession | null>(null);
  const loadingIdRef = useRef<string | null>(null);
  loadingIdRef.current = loadingSession?.sessionId ?? null;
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
  /** 只在输入框空着、没在回复、没弹补全、没选技能时显示（预测不是给选中的技能写的，Tab、Enter 都不接） */
  const shownSuggestion = () =>
    suggestion && !suggestQuiet && !skill && !input && !images.length && !pastes.length && !state.running && !completion ? suggestion : null;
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
  /** 窗格已关闭：迟到的回执不再切会话、起进程 */
  const closedRef = useRef(false);
  /** 还显示着、但已从云端删除的会话（删除时窗格正在载入别的会话接管，见 deleteSession） */
  const deletedShown = useRef<string | null>(null);
  /** 窗格每换一次会话（switchTo）加一：上传、文件补全等异步回执按它认归属，换过就丢掉 */
  const viewGen = useRef(0);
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
  const refreshFromCloud = (seq: number, remote: Promise<Record<string, any>[]>, shown: ChatState, shownLines: Record<string, any>[], partial: boolean) =>
    remote.then(
      (lines) => {
        // 和先显示的完全一样才跳过：只比行数的话，别处换掉一段历史（行数没变）会一直停在旧内容
        if (seq !== resumeSeq.current || sameLines(lines, shownLines)) return;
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
    let seq = ++resumeSeq.current;
    setLoadingSession(s);
    // 还在读本机缓存、没起预热进程时也报给上层：别的窗格把它交给终端会先关掉这个窗格（作废载入），
    // 不然缓存回来后这里又起一个进程写同一个会话。之前点的会话的预热进程可能还在，一起报
    reportWarming(s.sessionId);
    // 这个会话上次的权限模式和模型：预热按它们启动（存在 early 里）；界面上的要等切过去时
    // 和会话一起换（applyPrefs），不然读历史期间界面还是原会话，偏好会被记到原会话上
    // 本机没记过的（别处建的、记录被清了）用默认值，不沿用原会话的：原会话开了宽松权限也不能带过去
    const saved = sessionPrefs()[s.sessionId] ?? { mode: "default" as PermissionMode, model: "" };
    const applyPrefs = () => {
      modeRef.current = saved.mode;
      modelRef.current = saved.model;
      setMode(saved.mode);
      setModel(saved.model);
      lastModel.current = saved.model;
    };
    try {
      const t0 = performance.now();
      // 有本机缓存就先用它立即显示，云端只补新增的部分（下面 refresh）
      const cached = await api.chatHistoryCached(host.id, s.file).catch(() => null);
      if (seq !== resumeSeq.current) return;
      let lines = cached;
      if (!lines) {
        // 没缓存：进程和读历史同时进行；先读最后 1MB 尽快显示，完整的（最后 3MB，写入缓存）随后补上
        startEarly(s, saved);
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
      applyPrefs();
      switchTo({ ...hist, sessionId: s.sessionId }, s.cwd);
      seq = resumeSeq.current;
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
      refreshFromCloud(seq, remote, hist, lines, !cached);
    } catch (e) {
      if (seq === resumeSeq.current) {
        // 已为它提前启动了进程：照样切过去（claude 那边有完整上下文，能接着聊），只是界面上没有历史
        if (early.current?.sessionId === s.sessionId) {
          applyPrefs();
          switchTo({ ...emptyState, sessionId: s.sessionId }, s.cwd);
          seq = resumeSeq.current;
        } else if (leaveDeleted()) seq = resumeSeq.current;
        setState((st) => system(st, `读取会话失败：${errorText(e)}`, "error"));
      }
      // 新标签首次载入失败就不会再唤醒，收掉唤醒屏让人看到报错
      if (s === props.initialSession) setBooting(false);
    } finally {
      if (seq === resumeSeq.current) {
        setLoadingSession(null);
        // 载入结束（切过去了、或失败留在原处）：上报的只剩还在跑的预热
        reportWarming(null);
      }
    }
  };

  /**
   * 同一会话不能两个进程同时写：已在别处打开就切过去，否则按 newTab 开新标签或在本窗格继续。
   * 本窗格已有对话时先问，防误点；正在回答时说明会中断。careful = false：用户明确要切（/continue、Ctrl+E 选择框），空闲时不问
   */
  const openSession = async (s: ChatSession, newTab: boolean, careful = true) => {
    // 点的就是本窗格当前、正在载入或预热的会话：新标签也不开（两个进程会同时写它），留在这里
    if (s.sessionId === state.sessionId || s.sessionId === loadingIdRef.current || s.sessionId === early.current?.sessionId) return;
    if (await propsRef.current.onOpenSession(s, newTab)) return;
    // 等待期间（上层在等关掉的终端回报）本窗格可能已开始载入、预热它：再核对一次
    if (s.sessionId === loadingIdRef.current || s.sessionId === early.current?.sessionId) return;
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

  /** 在终端中继续：本窗格正开着这个会话就先切到新对话、结束进程，免得两个进程同时写一个会话。
   *  正在为它载入、预热（界面还在原会话）的：载入作废、预热进程结束，界面留在原会话 */
  const resumeInTerminal = (s: ChatSession) => {
    if (s.sessionId === state.sessionId) switchTo(emptyState, cwd);
    else abandonLoad(s.sessionId);
    // 上层等写这个会话的进程都退出了才开终端
    propsRef.current.onResumeInTerminal(s);
  };

  /** 正在为这个会话载入、预热（界面还在原会话）：载入作废，界面留在原会话。返回是否命中。
   *  载入和预热分开认：预热的是它、正在载入的却是后来点的别的会话（还在等缓存）时，只结束预热进程，那次载入照常 */
  const abandonLoad = (sessionId: string) => {
    const loading = loadingIdRef.current === sessionId;
    const warming = early.current?.sessionId === sessionId;
    if (!loading && !warming) return false;
    if (loading) {
      resumeSeq.current++;
      setLoadingSession(null);
      loadingIdRef.current = null;
    }
    // 有预热进程才结束：startEarly 时原会话的进程已经停了，它的退出事件不会再进来，
    // 运行中状态在这里清掉，候补也不再暂停（下条消息给原会话起新进程）。走缓存没预热的，原会话进程照常
    if (warming) {
      early.current = null;
      stopChat();
      // 和进程退出事件一样收尾：没回完的流式内容、没答的审批卡片都属于已停的进程，答了也没人收
      setState((st) => ({ ...st, running: false, streaming: "", permissions: [] }));
      setQueuePaused(false);
    }
    reportWarming();
    // 还有别的会话在载入接管：界面交给它换，不在这里切走（会打断那次载入）
    if (!loadingIdRef.current) leaveDeleted();
    return true;
  };

  /** 上报正在载入、预热的会话（loading 默认取当前载入的；loadingSession 是异步状态，刚设或刚清时显式传） */
  const reportWarming = (loading: string | null = loadingIdRef.current) =>
    propsRef.current.onWarming([...new Set([loading, early.current?.sessionId].filter((x): x is string => !!x))]);

  /** 界面还停在已删除的会话（删除时正有别的会话在接管，没打断它）而接管没成：切到新对话。返回是否切了 */
  const leaveDeleted = () => {
    if (!deletedShown.current || deletedShown.current !== sessionIdRef.current) return false;
    switchTo(emptyState, cwdRef.current);
    return true;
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
    setLimitAsk(null);
    lastResult.current = null;
    // 直接点的命令（如提醒卡上的 /compact）算用户已知情
    if (coldTokens() !== null) ackCold();
    setColdArmed(false);
    setSuggestion(null);
    nearBottom.current = true;
    setState((s) => addLocalUser(s, text, []));
    await post(text, []);
  };

  /** 从本机选文件传到云主机，把远端路径插进输入框，由 Claude 用 Read 读取（支持图片、PDF、文本等） */
  const attachFiles = async () => {
    // 归属从点按钮那一刻算：选文件期间换了会话，选完也不传进新会话
    const gen = viewGen.current;
    const picked = await open({ multiple: true });
    uploadPaths(Array.isArray(picked) ? picked : picked ? [picked] : [], gen);
  };
  /** gen：发起时的会话代次；上传期间（或选文件期间）换了会话，路径不写进新会话的草稿，也不抢焦点、不报错到新会话 */
  const uploadPaths = async (paths: string[], gen = viewGen.current) => {
    if (!paths.length || gen !== viewGen.current) return;
    setUploading(true);
    try {
      const remote: string[] = [];
      for (const p of paths) remote.push(await api.chatUpload(host.id, p));
      if (gen !== viewGen.current) return;
      setInput((v) => `${v}${v && !v.endsWith(" ") ? " " : ""}${remote.join(" ")} `);
      inputRef.current?.focus();
    } catch (e) {
      if (gen === viewGen.current) setState((s) => system(s, `上传附件失败：${errorText(e)}`, "error"));
    } finally {
      setUploading(false);
    }
  };

  // 从资源管理器拖文件进来：Tauri 拦截系统拖放并给出本机路径，落在哪个对话窗格就传给哪个
  const [dropHover, setDropHover] = useState(false);
  const uploadRef = useRef(uploadPaths);
  uploadRef.current = uploadPaths;
  useEffect(() => {
    const inPane = (p: { x: number; y: number }) => {
      const el = document.elementFromPoint(p.x / devicePixelRatio, p.y / devicePixelRatio);
      return !!el && !!paneRef.current?.contains(el);
    };
    const un = getCurrentWebview().onDragDropEvent(({ payload: d }) => {
      if (d.type === "leave") return setDropHover(false);
      const hit = inPane(d.position);
      setDropHover(d.type !== "drop" && hit);
      if (d.type === "drop" && hit) uploadRef.current(d.paths);
    });
    return () => {
      un.then((f) => f());
    };
  }, []);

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

  /** 正在全屏查看的图片 */
  const [viewImage, setViewImage] = useState<{ src: string; list: string[] } | null>(null);
  const closeImage = useCallback(() => setViewImage(null), []);
  /** 右侧预览抽屉里的文件 */
  const [preview, setPreviewState] = useState<PreviewTarget | null>(null);
  /** 预览的操作序号：每次打开、换文件、关闭都加一。要先异步查找再打开的（技能说明）发起时记下，
   *  查完序号变了（期间又点了别的技能、文件或关了抽屉）就作废，不覆盖后来的选择 */
  const previewReq = useRef(0);
  const setPreview = useCallback((t: PreviewTarget | null) => {
    previewReq.current++;
    setPreviewState(t);
  }, []);
  // 正文里像路径的行内代码要远端确认存在：结果按「主机+目录+路径」缓存，同一时刻的查询攒起来，
  // 按主机和目录分组（相对路径要按各自的目录解析）、每组按后端上限分批，一批一次 SSH 调用
  const existCache = useRef(new Map<string, Promise<boolean>>());
  const existQueue = useRef<{ key: string; hostId: string; dir: string; path: string; resolve: (ok: boolean) => void }[]>([]);
  const fileLinks = useMemo<FileLinks>(() => {
    const flush = () => {
      const groups = new Map<string, typeof existQueue.current>();
      for (const x of existQueue.current) {
        const g = `${x.hostId}\0${x.dir}`;
        groups.set(g, [...(groups.get(g) ?? []), x]);
      }
      existQueue.current = [];
      /** 没查到结果的（没连上、后端没返回这一项）不算「不存在」，不留缓存，下次再查 */
      const unknown = (x: { key: string; resolve: (ok: boolean) => void }) => {
        existCache.current.delete(x.key);
        x.resolve(false);
      };
      for (const list of groups.values())
        for (let i = 0; i < list.length; i += EXISTS_BATCH) {
          const q = list.slice(i, i + EXISTS_BATCH);
          api.filesExist(q[0].hostId, q[0].dir, q.map((x) => x.path)).then(
            (r) => q.forEach((x, j) => (j < r.length ? x.resolve(r[j]) : unknown(x))),
            () => q.forEach(unknown),
          );
        }
    };
    return {
      open: setPreview,
      exists: (path) => {
        const key = `${host.id}\0${cwd}\0${path}`;
        let p = existCache.current.get(key);
        if (!p) {
          p = new Promise((resolve) => {
            if (!existQueue.current.length) setTimeout(flush, 80);
            existQueue.current.push({ key, hostId: host.id, dir: cwd, path, resolve });
          });
          existCache.current.set(key, p);
        }
        return p;
      },
    };
  }, [host.id, cwd]);

  // ---- 技能：CLI 报的名单记到本机，新会话第一轮前也能认出技能 ----
  // 只跟 skills 变化走：切会话时目录先变、名单后到，不把上个会话的名单记到新目录下
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => cacheSkillNames(host.id, cwd, state.skills), [host.id, state.skills]);
  /**
   * 扫一遍工作目录对应的 SKILL.md；返回 null 表示失败。同一目录扫成功过就复用（看说明时），
   * fresh（打开选择器时）则照样重扫：技能文件可能增删、移动过；新结果回来前先显示上一份，扫描失败也保留上一份并显示原因。
   * 扫描失败的不当缓存，下次重扫
   */
  const loadSkillFiles = async (fresh = false): Promise<SkillFile[] | null> => {
    if (!fresh && skillFiles?.cwd === cwd && !skillFiles.error) return skillFiles.files;
    const dir = cwd;
    // 只认最后发起的那次扫描写缓存：并发的两次里先发的迟到（尤其是迟到的失败），不会盖掉后发的结果
    const my = ++skillScan.current;
    // 只有上一份是失败的才清掉（显示加载中、重试）；成功的上一份留着，等新结果
    if (skillFiles?.cwd === dir && skillFiles.error) setSkillFiles(null);
    try {
      const files = await api.chatSkills(host.id, dir);
      if (my === skillScan.current) setSkillFiles({ cwd: dir, files });
      return files;
    } catch (e) {
      if (my === skillScan.current)
        setSkillFiles((prev) => ({ cwd: dir, files: prev?.cwd === dir ? prev.files : [], error: errorText(e) }));
      return null;
    }
  };
  const shownFiles = skillFiles?.cwd === cwd ? skillFiles.files : NO_SKILL_FILES;
  const catalog = useMemo(
    () => buildCatalog(state.skills, cachedSkillNames(host.id, cwd), state.slashCommands, shownFiles),
    [host.id, cwd, state.skills, state.slashCommands, shownFiles],
  );
  const openSkill = async (name: string) => {
    // 查找期间换了会话（或工作目录）：结果属于上一个会话，不在新会话里打开预览。
    // 同一会话里先后点了两个技能：只认最后一次，先点的迟到（成功或失败）都不再打开预览或提示
    const gen = viewGen.current;
    const my = ++previewReq.current;
    const files = await loadSkillFiles();
    if (gen !== viewGen.current || my !== previewReq.current) return;
    if (!files) return setState((s) => system(s, `读取云端技能失败，暂时打不开「${name}」的说明，可稍后再试`, "error"));
    const path = buildCatalog([name], [], state.slashCommands, files)[0].path;
    if (path) setPreview({ path });
    else setState((s) => system(s, `「${name}」是内置技能，没有可预览的 SKILL.md`));
  };
  const openSkillRef = useRef(openSkill);
  openSkillRef.current = openSkill;
  const skillLinks = useMemo<SkillLinks>(
    () => ({ names: new Set(catalog.flatMap((s) => [s.name, ...s.aliases])), open: (n) => openSkillRef.current(n) }),
    [catalog],
  );

  /** 会话列表里就地重命名：value 为空恢复原标题 */
  const renameSession = (id: string, value: string) => {
    const title = value.trim();
    // 以本机存的最新一份为准：其他窗格可能改过别的会话，不能用本窗格的旧副本覆盖
    const next = { ...loadTitles() };
    if (title) next[id] = title;
    else delete next[id];
    setTitles(next);
    // 改的是当前打开的会话：标签名跟着变
    if (id === state.sessionId) propsRef.current.onTitle(title || basename(cwd));
    try {
      localStorage.setItem(TITLES_KEY, JSON.stringify(next));
    } catch {
      // 存不下就只在本次运行里生效
    }
    // 通知其他对话窗格（同主机、别的主机都一样，标题按会话 id 存）
    window.dispatchEvent(new CustomEvent(TITLES_EVENT, { detail: { id, title, titles: next } }));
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
    // 删除等待期间窗格关了：不再切会话、起进程（列表是这个窗格的，也不用更新）
    if (closedRef.current) return;
    // 按此刻窗格里的会话判断（等待期间可能已切走）；正在为它载入（含还在读本机缓存的）、预热的只作废载入，界面留在原会话。
    // 删的是还显示着的会话、但窗格正在载入别的会话接管：不打断那次载入（它切过去时自然换掉），只记下来，
    // 载入失败或被放弃、界面还停在被删的会话时再切到新对话
    if (s.sessionId === sessionIdRef.current) {
      const taking = loadingIdRef.current ?? early.current?.sessionId;
      if (taking && taking !== s.sessionId) deletedShown.current = s.sessionId;
      else switchTo(emptyState, cwdRef.current);
    } else abandonLoad(s.sessionId);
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
      { label: "复制这条消息", onClick: () => copyText(unwrapPastes(text)) },
      { label: "引用回复", onClick: () => quote(collapsePastes(text)) },
      ...(item.kind === "user"
        ? [
            {
              label: "重新编辑",
              onClick: () => {
                const s = splitPastes(text);
                setInput(s.text);
                setPastes(s.pastes.map((p) => p.body));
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
          ? {
              items: cmds.map((c) => c.name),
              hints: cmds.map((c) => (skillLinks.names.has(c.name) ? `${SKILL_ICON} 技能 · ${c.description ?? ""}` : c.description)),
              index: 0,
              start: 0,
              prefix: "/",
              typed: before,
            }
          : null,
      );
    }
    const at = before.match(/(^|\s)@([^\s@]*)$/);
    if (!at) return setCompletion(null);
    if (filesRef.current?.cwd !== cwd) {
      const gen = viewGen.current;
      const files = await api.chatFiles(host.id, cwd).catch(() => []);
      if (gen !== viewGen.current) return;
      filesRef.current = { cwd, files };
      // 等列表期间输入或光标变了（删了 @、接着打字、换了会话）：这次的建议作废，由最新的那次输入决定
      const el = inputRef.current;
      if (!el || el.value !== value || el.selectionStart !== caret) return;
    }
    const q = at[2].toLowerCase();
    const items = filesRef.current.files.filter((f) => f.toLowerCase().includes(q)).slice(0, 15);
    setCompletion(items.length ? { items, index: 0, start: caret - at[2].length - 1, prefix: "@", typed: `@${at[2]}` } : null);
  };

  const accept = (c: Completion) => {
    const caret = inputRef.current?.selectionStart ?? input.length;
    // 起点到光标得还是算建议时的那段查询（光标挪进词中间、改过文字都算过时），否则不替换
    if (input.slice(c.start, caret) !== c.typed) return setCompletion(null);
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
    // 发送键按设置：Enter 发送（Shift+Enter 换行，Ctrl+Enter 也发），或只有 Ctrl+Enter 发送（Enter 换行）
    if (isSendKey(e)) {
      e.preventDefault();
      send(hint ?? input);
    }
    if (e.key === "Escape" && state.running) interrupt();
  };

  // 粘贴截图作为图片输入；大段文字折叠成卡片
  const onPaste = (e: React.ClipboardEvent) => {
    const files = [...e.clipboardData.items].filter((i) => i.type.startsWith("image/")).map((i) => i.getAsFile());
    if (!files.length) {
      const text = e.clipboardData.getData("text/plain");
      if (!isLongPaste(text)) return;
      e.preventDefault();
      setPastes((ps) => [...ps, text]);
      return;
    }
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

  const keys = sendKeyLabels();

  /** 一条消息：系统提示行，或你的消息 / Claude 的回复 */
  const renderItem = (item: Item, showRole: boolean) => {
    const hit = matches.includes(item.key) ? (item.key === currentMatch ? " search-current" : " search-hit") : "";
    if (item.kind === "system") {
      return (
        <div key={item.key} data-key={item.key} className={`chat-system ${item.tone}${hit}`}>
          {item.text}
        </div>
      );
    }
    return (
      <ChatMessage
        key={item.key}
        item={item}
        showRole={showRole}
        hit={hit}
        tz={tz}
        results={state.results}
        subs={state.subs}
        onMenu={(e) => msgMenu(e, item)}
        onCopy={() => copyText(itemText(item))}
        onImage={(src) =>
          // 左右切换范围：整段对话里的图
          setViewImage({ src, list: state.items.flatMap((it) => (it.kind === "system" ? [] : it.blocks.flatMap((b) => (b.type === "image" ? [b.src] : [])))) })
        }
      />
    );
  };

  return (
    <FileLinkContext.Provider value={fileLinks}>
    <SkillContext.Provider value={skillLinks}>
    <div ref={paneRef} className={`chat-pane terminal-pane ${focused ? "focused" : ""}`} onMouseDown={props.onFocus} onKeyDown={onPaneKeyDown}>
      {dropHover && <div className="chat-drop">松开上传到云主机，路径插入输入框</div>}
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
          data={panelData("usage")}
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
          data={panelData("context")}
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
        <SessionPicker
          q={picker.q}
          index={picker.index}
          onChange={setPicker}
          items={pickerItems}
          loading={sessions === null}
          titles={titles}
          tz={tz}
          onPick={pickSession}
          onClose={() => setPicker(null)}
        />
      )}
      {showSessions && (
        <SessionSidebar
          listDir={listDir}
          onListDir={setListDir}
          dirOptions={dirOptions}
          dirsLoading={recentDirs === null}
          onShowDir={showDir}
          onNewChat={newChat}
          filter={sessionFilter}
          onFilter={setSessionFilter}
          sessions={sessions}
          failed={sessionsFailed}
          allDirs={allDirs}
          grouped={grouped}
          activeId={loadingSession ? loadingSession.sessionId : state.sessionId}
          loadingId={loadingSession?.sessionId ?? null}
          removing={removing}
          titles={titles}
          tz={tz}
          onOpen={openSession}
          onResumeInTerminal={resumeInTerminal}
          onRename={renameSession}
          onDelete={deleteSession}
          onRefresh={() => loadSessions()}
          onAllDirs={() => {
            setAllDirs(true);
            loadSessions(null);
          }}
          onClose={() => setShowSessions(false)}
        />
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
                {catalog.length > 0 && (
                  <div
                    className="menu-item"
                    onClick={() => {
                      setShowCommands(false);
                      setShowSkills(true);
                      loadSkillFiles(true);
                    }}
                  >
                    <span>
                      {SKILL_ICON} 选择技能…
                    </span>
                    <span className="muted menu-hint">共 {catalog.length} 个，技能不在下面的命令里重复列出</span>
                  </div>
                )}
                {state.slashCommands
                  .filter((c) => c.name !== "compact" && c.name !== "clear" && !LOCAL_COMMANDS.some((l) => l.name === c.name) && !skillLinks.names.has(c.name))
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
          {state.items.length === 0 && !state.running && !linkErr && (
            <ReadyScreen
              host={host}
              cwd={cwd}
              boot={booting ? "wait" : bootOk.current ? "ok" : "idle"}
              model={model}
              mode={mode}
              // 侧栏收起时才列最近会话（展开时和侧栏重复）
              recent={showSessions ? [] : (sessions ?? []).filter((s) => s.cwd === cwd).slice(0, 3)}
              titles={titles}
              tz={tz}
              onAllHistory={() => setShowSessions(true)}
              onOpen={(s) => openSession(s, false, false)}
              local={local}
              onExample={(t) => {
                setInput(t);
                inputRef.current?.focus();
              }}
            />
          )}
          {groupToolRuns(state.items, shownFrom).map((run) => {
            if (run.length > 1) {
              const first = run[0].item;
              return (
                <ToolGroup
                  key={first.key}
                  items={run.map((r) => r.item as Extract<Item, { kind: "assistant" }>)}
                  showRole={state.items[run[0].idx - 1]?.kind !== "assistant"}
                  results={state.results}
                  forceOpen={run.some((r) => r.item.key === currentMatch)}
                >
                  {run.map((r) => renderItem(r.item, false))}
                </ToolGroup>
              );
            }
            const { item, idx } = run[0];
            // 连续的多条回复（文字、工具调用…）只在第一条上显示角色标
            return renderItem(item, state.items[idx - 1]?.kind !== item.kind);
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
          {(images.length > 0 || pastes.length > 0 || skill) && (
            <div className="chat-attachments">
              {skill && <SkillChip name={skill} onRemove={() => setSkill(null)} />}
              {pastes.map((p, i) => (
                <div key={`p${i}`} className="paste-chip">
                  <span
                    title={`${p.slice(0, 600)}${p.length > 600 ? "\n…" : ""}\n\n点击放回输入框编辑`}
                    onClick={() => {
                      setInput((v) => (v ? `${v}\n${p}` : p));
                      setPastes(pastes.filter((_, j) => j !== i));
                      inputRef.current?.focus();
                    }}
                  >
                    📄 {pasteName(i)} <span className="muted">· {lineCount(p)} 行</span>
                  </span>
                  <button className="icon" title="移除" onClick={() => setPastes(pastes.filter((_, j) => j !== i))}>
                    ×
                  </button>
                </div>
              ))}
              {images.map((src, i) => (
                <div key={i} className="chat-thumb">
                  <img src={src} title="点击查看大图" onClick={() => setViewImage({ src, list: images })} />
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
          {limitAsk && !state.running && (
            <LimitAskCard
              reset={limitAsk.reset}
              windows={limitAsk.windows}
              switchTo={switchTarget(limitAsk.windows)}
              queued={queue.length}
              tz={tz}
              onChoose={chooseAtLimit}
            />
          )}
          {autoWait && (
            <AutoWaitNotice
              reset={autoWait.reset}
              at={autoWait.at}
              queued={queue.length}
              tz={tz}
              onRetry={() => autoGoRef.current()}
              onCancel={() => setAutoWait(null)}
            />
          )}
          {!autoWait && coldTokens() !== null && (
            <ColdNotice
              tokens={coldTokens()!}
              idleMs={Date.now() - state.lastActive!}
              heavy={coldTokens()! >= COLD_HEAVY_TOKENS}
              armed={coldArmed}
              est={coldEstimate(coldTokens()!, priceModel)}
              onCompact={() => sendText("/compact")}
              onNew={() => switchTo(emptyState, cwd)}
              onAck={() => {
                setColdAck(state.lastActive);
                setColdArmed(false);
              }}
            />
          )}
          {queue.length > 0 && (
            <ChatQueue
              items={queue}
              paused={queuePaused}
              onChange={setQueue}
              onEditing={setQueueEditing}
              onSendNow={sendNow}
              onResume={() => {
                // 用户手动恢复：不再按上一轮的额度用完拦（自己判断额度已恢复）
                lastResult.current = null;
                setQueuePaused(false);
              }}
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
                : (shownSuggestion() ?? `给 Claude 发消息（${keys.send} 发送，${keys.newline} 换行，/ 命令，@ 文件）`)
            }
            title={shownSuggestion() ? `预测的下一步：Tab 填入后可修改，${keys.send} 直接发送；打字时隐藏，删空后会再出现` : undefined}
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
            <button
              ref={skillsBtn}
              className={showSkills ? "on" : undefined}
              title="选一个技能，发送时让 Claude 直接按这个技能来做"
              onClick={() => {
                setShowSkills(!showSkills);
                if (!showSkills) loadSkillFiles(true);
              }}
            >
              {SKILL_ICON} 技能
            </button>
            {showSkills && (
              <SkillPicker
                anchor={skillsBtn}
                catalog={catalog}
                loading={skillFiles?.cwd !== cwd}
                error={skillFiles?.cwd === cwd ? skillFiles.error : undefined}
                onRetry={() => loadSkillFiles(true)}
                onPick={(n) => {
                  setSkill(n);
                  inputRef.current?.focus();
                }}
                onDetail={(s) => s.path && setPreview({ path: s.path })}
                onClose={() => setShowSkills(false)}
              />
            )}
            <button title="从本机选择文件，上传到云主机后把路径插入输入框" disabled={uploading} onClick={attachFiles}>
              {uploading ? "上传中…" : "⊕ 附件"}
            </button>
            <button className="primary" disabled={!input.trim() && !images.length && !pastes.length && !skill} onClick={() => send()}>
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
      {viewImage && <ImageViewer src={viewImage.src} list={viewImage.list} onClose={closeImage} />}
    </div>
    </SkillContext.Provider>
    </FileLinkContext.Provider>
  );
}
