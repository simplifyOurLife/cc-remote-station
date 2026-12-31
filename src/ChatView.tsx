import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Glyph, LineIcon } from "./LineIcon";
import { ImageViewer } from "./ImageViewer";
import { FilePreview } from "./FilePreview";
import { SelectionQuote } from "./SelectionQuote";
import { ReviewPanel } from "./ReviewPanel";
import { AgentBar, SubAgentContext, SubAgentPanel } from "./SubAgentPanel";
import { NoteDrafts, ReviewNote, TurnChanges, turnChanges } from "./review";
import { FileLinkContext, PreviewTarget } from "./fileLinks";
import { Loading } from "./Loading";
import { ConnectScreen } from "./ConnectScreen";
import { LinkAlert, LinkFailure } from "./LinkAlert";
import { useHostTz } from "./hostTime";
import { AutoWaitNotice, ClaudeRole, ColdNotice, Elapsed, LimitAskCard, ReadyScreen } from "./ChatParts";
import { SessionPicker, SessionSidebar } from "./SessionSidebar";
import { newDraftKey, releaseDrafts } from "./draftSlots";
import { basename, draftKey, switchTarget, loadTitles, loadUsage, readImage, rememberSessionPrefs, saveUsage, sessionPrefs, withSavedUsage } from "./chatShared";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import { ask, choose, message } from "./modal";
import { PlanCard, QuestionCard } from "./InteractiveCards";
import { api, BUILTIN_NAME, ChatSession, commandModeLabel, ConnState, errorText, Host, PermissionMode, SkillFile } from "./api";
import { buildCatalog, cachedSkillNames, cacheSkillNames, SKILL_ICON, SkillContext, SkillLinks, SkillPicker } from "./Skills";
import {
  addSteer,
  addLocalUser,
  addAutoResume,
  ChatState,
  collapsePastes,
  contextRequest,
  controlRequest,
  emptyState,
  fromHistory,
  isLongPaste,
  isCompacting,
  Item,
  itemText,
  lastUserAt,
  PermissionRequest,
  splitPastes,
  unwrapPastes,
  withFiles,
  withPastes,
  withQuotes,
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
import { ChatMinimap } from "./ChatMinimap";
import { ChatQueue, queued } from "./ChatQueue";
import { openMenu, selectedText } from "./ContextMenu";
import { copyText } from "./copy";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ChatStatus, MODES, nextMode } from "./ChatStatus";
import { PermissionCard } from "./ToolCard";
import { kbd, modKey } from "./platform";
import { coldCompactPct, coldEstimate, observeQuota } from "./quota";
import { isSendKey, isSteerKey, promptSuggestionsOn, sendKeyLabels, setColdNotice } from "./prefs";
import { CACHE_TTL_MS, ChatFork, COLD_HEAVY_TOKENS, HOT_COMPACT_TOKENS, LOCAL_COMMANDS, NO_SKILL_FILES, PAGE, sameLines, STALE } from "./chatConfig";
import { useChatWidth } from "./useChatWidth";
import { useFileLinks } from "./useFileLinks";
import { ChatSearchBar, useChatSearch } from "./ChatSearch";
import { CompletionMenu, useCompletion } from "./ChatInputParts";
import { Attached, attachedBy, FailedFile, InputAttachments, NO_ATTACHED } from "./InputAttachments";
import type { PaneControl } from "./TerminalView";
import { CommandsMenu } from "./CommandsMenu";
import { ChatItemList } from "./ChatItemList";
import { useChatProcess } from "./useChatProcess";
import { ChatPanels, useChatPanels } from "./ChatPanels";
import { useTurnQueue } from "./useTurnQueue";
import { useColdStart, useSuggestion } from "./useColdStart";
import { useChatScroll, useTrimOld } from "./useChatScroll";
import { StreamingText, useFreshFade, WorkStar } from "./streamFx";
import { sessionDeleted, useSessionList } from "./useSessionList";
import { useFileDrop } from "./useFileDrop";
import { ChatToolbar, ModelButton } from "./ChatToolbar";
import { useMinimal } from "./theme";

interface Props {
  host: Host;
  visible: boolean;
  focused: boolean;
  onFocus: () => void;
  /** 简约主题：会话列表画到左侧导航的这个位置；不归本窗格时为 null */
  sideSlot: HTMLElement | null;
  /** 简约主题：额度画到左下角的这个位置；不归本窗格时为 null */
  quotaSlot: HTMLElement | null;
  /** 简约主题：收起 / 展开左侧导航（会话列表在里面） */
  onToggleRail: () => void;
  /** 在会话列表里点了会话或新对话：回到工作区（列表在别的页面也看得到） */
  onReveal: () => void;
  /** 窗格标题（会话还不在列表里时用） */
  title?: string;
  onTitle: (title: string) => void;
  onAttention: () => void;
  /** 本轮开始/结束运行，顶部标签据此显示运行特效 */
  onRunning: (running: boolean) => void;
  /** 在等你处理（权限确认、提问卡片、额度用完选怎么办）；处理完或窗格关掉时报 false */
  onNeeds: (needs: boolean) => void;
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
  onSession: (sessionId: string | null, session: ChatSession | null) => void;
  /** 还没发出的候补条数 */
  onQueued: (n: number) => void;
  /** 快捷命令填进输入框 */
  onControl: (ctl: PaneControl | null) => void;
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

/**
 * 对话窗格的组合层：各块状态在 use* hook 里（进程 useChatProcess、面板 useChatPanels、候补与额度 useTurnQueue、
 * 冷启动 useColdStart、滚动 useChatScroll、会话列表 useSessionList），这里负责会话载入/切换、发送和事件分发。
 * 注意 hook 的调用位置决定 effect 执行顺序，挪动前看各 hook 的说明
 */
export function ChatView(props: Props) {
  const { host, visible, focused } = props;
  const minimal = useMinimal();
  const propsRef = useRef(props);
  propsRef.current = props;
  // 额度和上下文窗口先用上次在这台主机上记下的，新对话一打开就有数
  const [state, setState] = useState<ChatState>(() => withSavedUsage(emptyState, loadUsage(host.id)));
  const [baseContext, setBaseContext] = useState(() => loadUsage(host.id).baseContext);
  /** 当前是全新会话、还没拿到过上下文大小 */
  const freshRef = useRef(true);
  /** 云主机时区：历史会话、额度重置等时间按 Claude 运行的地方显示 */
  const tz = useHostTz(host.id);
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
  /** 云端实际生效的权限模式，和已发出还没回执的切换（请求 id → 模式） */
  const liveMode = useRef<PermissionMode>(mode);
  const modeSent = useRef(new Map<string, PermissionMode>());
  modelRef.current = model;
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
  const list = useSessionList({
    hostId: host.id,
    hostDir: host.dir,
    startDir,
    sessionId: state.sessionId,
    sessionIdRef,
    cwd,
    onTitle: (t) => propsRef.current.onTitle(t),
    onError: (e) => {
      // 还没连上：和启动失败合成一张卡片（是否重连完毕以启动结果为准）
      if (!bootOk.current) linkFailed(e, false);
      else setState((s) => system(s, `读取历史会话失败：${errorText(e)}`, "error"));
    },
  });
  const { sessions, titles, loadSessions, showSessions, setShowSessions } = list;
  const toggleSessions = () => (minimal ? propsRef.current.onToggleRail() : setShowSessions(!showSessions));
  const [input, setInput] = useState("");
  const [images, setImages] = useState<string[]>([]);
  /** 粘贴的大段文字，显示成卡片，发送时拼进消息 */
  const [pastes, setPastes] = useState<string[]>([]);
  /** 引用：输入框上方的卡片，发送时放在你的话前面 */
  const [quotes, setQuotes] = useState<string[]>([]);
  /** 技能选择器里选中的技能：输入框上方显示标签，发送时变成「/技能名 内容」 */
  const [skill, setSkill] = useState<string | null>(null);
  const [showSkills, setShowSkills] = useState(false);
  const skillsBtn = useRef<HTMLButtonElement>(null);
  const modelBtn = useRef<HTMLButtonElement>(null);
  /** 扫到的 SKILL.md（来源分组和说明预览用），按工作目录缓存 */
  const [skillFiles, setSkillFiles] = useState<{ cwd: string; files: SkillFile[]; error?: string } | null>(null);
  /** 技能扫描序号：只有最后发起的一次能写 skillFiles */
  const skillScan = useRef(0);
  const proc = useChatProcess({
    hostId: host.id,
    args: () => ({ cwd: cwdRef.current, resume: sessionIdRef.current, model: modelRef.current, mode: modeRef.current }),
    onEvent: (e) => onEvent(e),
    onConn: (st) => propsRef.current.onConn(st),
    onStarted: (started, early) => {
      liveMode.current = started;
      // 启动途中切了模式：那时发不出去，现在补上
      if (!early && modeRef.current !== started) sendMode(modeRef.current);
    },
    onWriteError: (message) => setState((s) => system(s, message, "error")),
  });
  const { chatIdRef, early, genRef, startingRef, forkRef, ensureStarted, stopChat, write } = proc;
  const paneRef = useRef<HTMLDivElement>(null);
  const [showCommands, setShowCommands] = useState(false);
  // 已传到云主机、随下一条消息发出的附件（远端路径）
  const [files, setFiles] = useState<string[]>([]);
  /** 还没传完、没读完的附件，一批一项，记着属于哪个会话（key 同 attachKey）：切走再切回来照样算没传完 */
  const [attachJobs, setAttachJobs] = useState<{ key: string }[]>([]);
  /** 没传上去的文件（本机路径），附件行里标红，可重试 */
  const [failedFiles, setFailedFiles] = useState<FailedFile[]>([]);
  /** 审查意见：跨轮攒着，放进输入框后清空 */
  const [notes, setNotes] = useState<ReviewNote[]>([]);
  /** 写了一半、还没保存的审查意见 */
  const [noteDrafts, setNoteDrafts] = useState<NoteDrafts>({});
  /** 远端路径 → 本机路径，用来认出重复上传的同一个文件 */
  const uploadedFrom = useRef<Record<string, string>>({});
  const panels = useChatPanels({ proc, native: state.native, setState, startFailed });
  const { openPanel, refreshPanel, cancelPanels, applyFlag, changeEffort, openMcp } = panels;

  // 会话有了 id 后，把当前权限模式和模型记到这个会话上（下次继续时恢复）
  useEffect(() => {
    // 分叉出来还没拿到新 id 时，state 里是原会话的 id，不记到原会话上
    if (state.sessionId && state.sessionId !== forkRef.current) rememberSessionPrefs(host.id, state.sessionId, { mode, model });
  }, [state.sessionId, mode, model]);
  const { chatWidth, resizing, startResize, resetWidth } = useChatWidth();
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
    loadSessions(list.listQuery.current.dir);
    const f = props.initialFork;
    if (f) {
      // 分叉标签：沿用原会话的消息和设置，第一次启动带 --fork-session，之后发的消息都进新会话
      setMode(f.mode);
      setModel(f.model);
      modeRef.current = f.mode;
      modelRef.current = f.model;
      lastModel.current = f.model;
      nearBottom.current = true;
      switchTo({ ...emptyState, sessionId: f.sessionId, items: f.items, results: f.results, subs: f.subs, tasks: f.tasks }, f.cwd, f.sessionId);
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
      // 文字草稿留在本机，下次在这个目录开新对话还在；附件随窗格丢掉，不带进别的新对话
      closedDrafts.current = releaseDrafts(draftOwner);
      closedDrafts.current.forEach((k) => attachedBy.delete(k));
    };
  }, []);

  useEffect(() => {
    const id = state.sessionId === forkRef.current ? null : state.sessionId; // 分叉还没拿到新 id：不算开着原会话
    const file = cacheFile.current;
    propsRef.current.onSession(id, id && file ? { file, sessionId: id, cwd, title: basename(cwd), mtime: Math.floor(Date.now() / 1000) } : null);
  }, [state.sessionId]);
  useEffect(() => {
    propsRef.current.onControl({
      // 只填不发：快捷命令多是给 shell 写的，末尾的回车去掉
      send: (text) => setInput((v) => `${v}${v && !/\s$/.test(v) ? " " : ""}${text.replace(/\r$/, "")}`),
      focus: () => inputRef.current?.focus(),
    });
    return () => propsRef.current.onControl(null);
  }, []);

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

  // 没发出的文字和附件按会话存，切会话时换成那个会话的；还没有会话 id 的新对话按「目录 + 窗格」，同目录的几个新对话互不影响
  const draftOwner = useRef({}).current;
  /** 关窗格时让出的草稿 key：可能已被别的新对话占用，迟到的附件不能再写进去 */
  const closedDrafts = useRef<string[]>([]);
  /** 「新标签打开」的历史会话：载入完之前就用它的 key，不占新对话的 */
  const opening = useRef(props.initialSession?.sessionId ?? null);
  const draftKeyOf = (sessionId: string | null, dir: string) => {
    // 分叉出来、还没拿到新会话 id：state 里暂时是原会话的 id，不能动原会话的草稿
    const id = sessionId === forkRef.current ? null : sessionId;
    const known = id ?? opening.current;
    return known ? draftKey(host.id, known) : newDraftKey(draftOwner, host.id, dir);
  };
  const loadDraft = (key: string) => {
    try {
      return localStorage.getItem(key) ?? "";
    } catch {
      return ""; // 存储不可用时只是没有草稿
    }
  };
  const saveDraft = (key: string, text: string) => {
    try {
      if (text) localStorage.setItem(key, text);
      else localStorage.removeItem(key);
    } catch {
      // 同上
    }
  };
  const attachKey = draftKeyOf(state.sessionId, cwd);
  const attachKeyRef = useRef(attachKey);
  attachKeyRef.current = attachKey;
  const preset = useRef(props.initialInput);
  useEffect(() => {
    setInput(preset.current ?? loadDraft(attachKeyRef.current));
    preset.current = undefined;
  }, []);
  /** 刚打开时输入框还是空的，这一次不能存：会把上面正要取的草稿清掉 */
  const draftReady = useRef(false);
  useEffect(() => {
    if (draftReady.current) saveDraft(attachKey, input);
    draftReady.current = true;
  }, [input]);

  // 没发出的附件切走再切回来还在（switchTo 里取）
  /** 这个会话有附件没传完：先不能发 */
  const uploading = attachJobs.some((j) => j.key === attachKey);
  const attachSaved = useRef<{ key: string; gen: number } | null>(null);
  useEffect(() => {
    const prev = attachSaved.current;
    attachSaved.current = { key: attachKey, gen: viewGen.current };
    if (!prev) return; // 刚打开，还没有附件
    // 没换会话而 key 变了：新对话拿到了会话 id，旧 key 下的那份作废
    if (prev.key !== attachKey && prev.gen === viewGen.current) {
      attachedBy.delete(prev.key);
      saveDraft(prev.key, "");
      saveDraft(attachKey, input);
      releaseDrafts(draftOwner, prev.key);
      // 没传完的跟着改归属：直接改任务自己的 key，传完时才找得到新 key
      setAttachJobs((l) => l.map((j) => (j.key === prev.key ? Object.assign(j, { key: attachKey }) : j)));
    }
    if (skill || [images, pastes, files, quotes, failedFiles, notes, Object.keys(noteDrafts)].some((l) => l.length))
      attachedBy.set(attachKey, { skill, images, pastes, files, quotes, failed: failedFiles, notes, noteDrafts });
    else attachedBy.delete(attachKey);
  }, [attachKey, skill, images, pastes, files, quotes, failedFiles, notes, noteDrafts]);

  const scroll = useChatScroll({ running: state.running, permissionCount: state.permissions.length, visible });
  const { scrollRef, nearBottom, toBottom, shownFrom, setShownFrom } = scroll;
  useFreshFade(scrollRef, state.items, state.running);

  useEffect(() => {
    if (visible && focused) inputRef.current?.focus();
  }, [visible, focused]);

  // 连接状态报给主机页（启动云端 claude 时连接中，收到第一个响应算连上，见 useChatProcess / onEvent）；关窗格时撤掉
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
    if (e.type === "control_response" && modeReply(e.response ?? {})) return;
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
      const listed = list.sessionsRef.current;
      if (sid && listed && list.listedFor.current !== sid && !listed.some((s) => s.sessionId === sid)) {
        list.listedFor.current = sid;
        loadSessions();
      }
    }
    if (e.type === "control_request" && e.request?.subtype === "can_use_tool") notify(`Claude 等待审批：${e.request.tool_name}`);
    // MCP 操作回执、面板刷新回执、思考强度设置回执
    panels.onEvent(e);
    // 下一步预测：本轮结束后两三秒才到；中途关了开关就不再显示
    if (e.type === "prompt_suggestion" && typeof e.suggestion === "string" && promptSuggestionsOn()) setSuggestion(e.suggestion.trim() || null);
    // 压缩完没有新回复，上下文大小要主动查（reduce 已把旧值清空，回执会填上）
    if (e.type === "system" && e.subtype === "compact_boundary") write(contextRequest());
    // 冷启动的第一次调用刚结束：马上查一次额度，作为实测的「重建缓存之后」
    if (observeQuota(e, chatIdRef.current, propsRef.current.host.id)) write(usageRequest());
    setState((s) => reduce(s, e));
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

  /** 本地命令在这里执行，返回 true 表示已处理、不再发给云端 */
  const runLocalCommand = (text: string): boolean => {
    const m = text.trim().match(/^\/([\w-]+)\s*([\s\S]*)$/);
    if (!m || !LOCAL_COMMANDS.some((c) => c.name === m[1])) return false;
    const arg = m[2].trim();
    // 带参数的 /agents（让 Claude 新建子代理）和 /config key=value 交给云端原样执行
    if (arg && (m[1] === "agents" || m[1] === "config")) return false;
    if (m[1] === "resume") {
      list.openPicker(arg);
    } else if (m[1] === "continue") {
      // 优先当前目录最近的会话，没有就取全部里最近的（列表已按时间倒序）
      const latest = sessions?.find((s) => s.cwd === cwd) ?? sessions?.[0];
      if (latest) openSession(latest, false, false);
      else setState((s) => system(s, "没有可以继续的历史会话"));
    } else if (m[1] === "clear") {
      startNew(cwd);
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

  // 候补 + 额度用完后的处理：内部 effect 顺序有依赖，调用位置别挪
  const q = useTurnQueue({
    running: state.running,
    permissionCount: state.permissions.length,
    rateLimits: state.rateLimits,
    tz,
    early,
    setState,
    write,
    dispatch: (text, imgs) => dispatch(text, imgs),
    steerIn: (text, imgs) => steerIn(text, imgs),
    resumeNow: (prompt, note) => resumeNow(prompt, note),
    changeModel: (m) => changeModel(m),
    notify,
    onNeeds: (needs) => propsRef.current.onNeeds(needs),
    coldTokens: () => coldTokens(),
    ackCold: () => ackCold(),
  });
  const { queue, setQueue, setQueuePaused, lastResult, cancelWait } = q;
  useEffect(() => {
    propsRef.current.onQueued(queue.length);
    return () => propsRef.current.onQueued(0);
  }, [queue.length]);

  /** text 缺省为输入框内容；输入框为空时按 Enter 发预测，就传预测文字。steer：回答进行中插进当前这一轮（不中断） */
  const send = async (typed = input, steer = false) => {
    const imgs = images;
    // 附件还在传：先不发，免得消息出去了文件没带上
    if (uploading) return;
    const body = withQuotes(withFiles(withPastes(typed, pastes), files), quotes);
    // 选了技能：按「/技能名 内容」发，CLI 直接加载这个技能，不用 Claude 再去找
    const text = skill ? `/${skill}${body.trim() ? ` ${body}` : ""}` : body;
    if (!text.trim() && !imgs.length) return;
    if (!skill && !imgs.length && !pastes.length && !files.length && !quotes.length && runLocalCommand(text)) {
      setInput("");
      setCompletion(null);
      return;
    }
    // 等额度期间手动发消息：取消自动继续、收起选项卡，按用户的来
    cancelWait();
    // 缓存冷了：第一次按发送只拦下提醒（消息留在输入框），再按一次才真发
    if (coldTokens() !== null) {
      if (!coldArmed) return setColdArmed(true);
      ackCold();
    }
    setColdArmed(false);
    setInput("");
    setImages([]);
    setPastes([]);
    setFiles([]);
    setQuotes([]);
    setSkill(null);
    setCompletion(null);
    if (steer && state.running) return steerIn(text, imgs);
    if (state.running || queue.length) {
      setQueue((ql) => [...ql, queued(text, imgs)]);
      // 中断暂停后空闲时再发一条：排到队尾，并恢复发送
      if (!state.running) setQueuePaused(false);
      return;
    }
    dispatch(text, imgs);
  };

  /** 插话：直接写给正在回答的进程，不中断；CLI 在下一次工具调用前后把它交给 Claude */
  const steerIn = (text: string, imgs: string[]) => {
    nearBottom.current = true;
    setState((s) => addSteer(s, text, imgs));
    post(text, imgs);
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

  /** 正在提交答复的审批、问答、计划卡片：等结果期间再点不算 */
  const replying = useRef(new Set<string>());
  /** 答复一张卡片，返回是否送到了。没发出去的卡片（连同填的内容）留着可以再点；进程已经不在的作废收起 */
  const reply = async (req: PermissionRequest, message: unknown) => {
    if (replying.current.has(req.requestId)) return false;
    replying.current.add(req.requestId);
    const gen = viewGen.current;
    const r = await write(message);
    replying.current.delete(req.requestId);
    if (r === "failed" || gen !== viewGen.current) return false;
    setState((s) => {
      const next = { ...s, permissions: s.permissions.filter((p) => p.requestId !== req.requestId) };
      return r === "gone" ? system(next, `「${req.toolName}」的答复没有发出：等它的 Claude 进程已经结束`, "error") : next;
    });
    return r === "sent";
  };
  const decide = (req: PermissionRequest, decision: "allow" | "always" | "deny") => reply(req, permissionReply(req, decision));

  /** 最近一次切换权限模式的请求；它没成功时为 null，界面跟着实际模式走 */
  const lastMode = useRef<string | null>("");
  const sendMode = async (m: PermissionMode) => {
    const req = controlRequest({ subtype: "set_permission_mode", mode: m });
    modeSent.current.set(req.request_id, m);
    lastMode.current = req.request_id;
    const r = await write(req);
    if (r === "sent") return;
    modeSent.current.delete(req.request_id);
    // gone：没有进程，选的模式留到下次启动时用
    if (r === "failed") modeFailed(req.request_id, m, "请求没有发出去");
  };
  /** 没切成：最近一次就是它时退回实际生效的模式（后来又切过的不动），并说明原因 */
  const modeFailed = (id: string, m: PermissionMode, why: string) => {
    if (lastMode.current === id) {
      lastMode.current = null;
      modeRef.current = liveMode.current;
      setMode(liveMode.current);
    }
    const label = (v: PermissionMode) => MODES.find((x) => x.value === v)?.label;
    setState((s) => system(s, `没能切到「${label(m)}」，现在是「${label(modeRef.current)}」：${why}`, "error"));
  };
  const changeMode = (m: PermissionMode) => {
    modeRef.current = m;
    setMode(m);
    sendMode(m);
  };
  /** 切换权限模式的回执。返回是否已处理 */
  const modeReply = (r: Record<string, any>) => {
    const m = modeSent.current.get(r.request_id);
    if (!m) return false;
    modeSent.current.delete(r.request_id);
    if (r.subtype !== "error") {
      liveMode.current = m;
      // 后一次切换已经失败退回过，这一次才生效：界面跟上
      if (lastMode.current === null) {
        modeRef.current = m;
        setMode(m);
      }
      return true;
    }
    modeFailed(r.request_id, m, r.error_code === "bypass_not_launched" ? "Claude Code 不允许 root 用户跳过权限，要用普通用户登录这台主机" : r.error);
    return true;
  };

  /** 选了模型立即生效；进程未启动时只记下，启动时作为 --model 传入 */
  const lastModel = useRef("");
  const changeModel = (m: string) => {
    if (m === lastModel.current) return;
    lastModel.current = m;
    setModel(m);
    // CLI 的 default 是官方默认，不看云端设置；切回默认时发设置里配的，和重新打开对话时一致
    write(controlRequest({ subtype: "set_model", model: m || state.native.configuredModel || "default" }));
    write(settingsRequest());
  };

  /** 切换到另一个会话：结束当前进程，按新会话（或 --resume）立刻重新预热。forkFrom：打开分叉时为原会话 id */
  const switchTo = (next: ChatState, nextCwd: string, forkFrom: string | null = null) => {
    // 还在读的历史作废（新建对话、切到别的会话后，迟到的结果不再覆盖）；resume 自己调用时切完再认领新序号
    resumeSeq.current++;
    viewGen.current++;
    opening.current = null;
    forkRef.current = forkFrom;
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
    // 上个会话的文件补全、↑↓ 正在翻的历史提问都不带过来
    filesRef.current = null;
    setCompletion(null);
    recall.current = null;
    cacheFile.current = null;
    // 右侧抽屉都是上个会话的；文件预览的相对路径换了目录会读成另一个项目的同名文件
    setPreview(null);
    setAgentView(null);
    setReview(null);
    sessionIdRef.current = next.sessionId;
    cwdRef.current = nextCwd;
    freshRef.current = !next.sessionId && !next.items.length;
    setShownFrom(0);
    setColdArmed(false);
    setSuggestion(null);
    // 输入框和附件换成新会话自己没发出的那份
    attachKeyRef.current = draftKeyOf(next.sessionId, nextCwd);
    setInput(loadDraft(attachKeyRef.current));
    const a = attachedBy.get(attachKeyRef.current) ?? NO_ATTACHED;
    setImages(a.images);
    setPastes(a.pastes);
    setFiles(a.files);
    setFailedFiles(a.failed);
    setNotes(a.notes);
    setNoteDrafts(a.noteDrafts);
    setQuotes(a.quotes);
    setSkill(a.skill);
    setQueue([]);
    setQueuePaused(false);
    q.setQueueEditing(null);
    cancelWait();
    lastResult.current = null;
    // 额度是账号级的、窗口大小跟模型走，换会话都不清空
    setState((s) => withSavedUsage(next, { rateLimits: s.rateLimits, contextWindow: s.usage.contextWindow }));
    setCwd(nextCwd);
    propsRef.current.onTitle(basename(nextCwd));
    if (pre) pre.events.forEach(onEvent);
    else warm();
    // 用量、上下文面板还开着：上面清掉了它在等的请求，按新会话重新取，免得一直转
    const p = panels.panelRef.current;
    if (p === "usage" || p === "context") refreshPanel(p);
  };

  /** 没缓存要等云端读历史：同时就按这个会话把进程起起来（claude --resume 启动要好几秒） */
  const startEarly = (s: ChatSession, prefs: { mode: PermissionMode; model: string }) => {
    // 要离开当前会话了：它的自动继续取消、候补暂停，免得发给正在为新会话预热的进程
    cancelWait();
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
  const { coldArmed, setColdArmed, setColdAck, coldTokens, ackCold, priceModel } = useColdStart({ hostId: host.id, state, model, write });
  const { suggestion, setSuggestion, suggestQuiet, quietSuggestion } = useSuggestion();
  /** 只在输入框空着、没在回复、没弹补全、没选技能时显示（预测不是给选中的技能写的，Tab、Enter 都不接） */
  const shownSuggestion = () =>
    suggestion && !suggestQuiet && !skill && !input && !images.length && !pastes.length && !files.length && !quotes.length && !state.running && !completion ? suggestion : null;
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
    cacheSync.current = cacheSync.current.then(() => api.chatHistorySync(host.id, file).catch(() => {}));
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
            ? { ...st, items: h.items, results: h.results, subs: h.subs, tasks: h.tasks, lastActive: h.lastActive, usage: { ...st.usage, contextUsed: h.usage.contextUsed } }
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
    const saved = sessionPrefs(host.id, s.sessionId);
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
      // 队列只留「做完了」，不留结果：否则整份历史一直占着内存，到下一轮同步才放。失败由 refreshFromCloud 提示
      cacheSync.current = remote.then(
        () => {},
        () => {},
      );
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
    const loss = leaveLoss();
    if (loss || (careful && busy)) {
      const name = titles[s.sessionId] ?? s.title;
      const r = await choose(
        loss
          ? `在这个标签里打开「${name}」的话：\n${loss}\n\n可以改为在新标签里打开，当前对话不受影响。`
          : `在这个标签里换成「${name}」？当前对话不会丢，之后可以从左侧列表再打开。\n\n提示：Ctrl+点击或中键点击会直接在新标签打开，不弹这个提示。`,
        loss
          ? { title: "切换会话", kind: "warning", okLabel: "仍然切换", altLabel: "新标签打开" }
          : { title: "切换会话", okLabel: "在这里打开", altLabel: "新标签打开" },
      );
      if (r === "alt") propsRef.current.onOpenSession(s, true);
      if (r !== "ok") return;
    }
    resume(s);
  };

  /** 现在离开当前对话会丢什么，没有为空串 */
  const leaveLoss = () =>
    [
      state.running && "· 正在进行的回答会中断（已经保存的部分不会丢）",
      queue.length > 0 && `· ${queue.length} 条还没发出的候补消息会丢掉`,
    ]
      .filter(Boolean)
      .join("\n");

  /** 在本窗格换成新对话；会中断回答、丢候补时先问 */
  const startNew = async (dir: string) => {
    const loss = leaveLoss();
    if (loss && !(await ask(`在这个标签里开始新对话的话：\n${loss}`, { title: "新对话", kind: "warning", okLabel: "仍然开始" }))) return;
    switchTo(emptyState, dir);
  };

  /** 「新对话」按钮：本窗格还空着（没发过消息）或 inPlace（Shift+点击）就在这里开始，否则新开标签，免得打断当前对话 */
  const newChat = (inPlace: boolean) => {
    const dir = list.listDir.trim() || "~";
    const empty = !state.sessionId && !state.running && !state.items.some((i) => i.kind === "user");
    if (inPlace || empty) startNew(dir);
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

  const answerQuestion = (req: PermissionRequest, answers: Record<string, string>) => reply(req, permissionAllow(req, { ...req.input, answers }));

  /** 批准计划：先放行 ExitPlanMode（CLI 随之退出计划模式），送到了再切到所选的执行模式 */
  const approvePlan = async (req: PermissionRequest, next: "acceptEdits" | "default") => {
    if (await reply(req, permissionAllow(req, req.input))) changeMode(next);
  };

  const revisePlan = (req: PermissionRequest, feedback: string) => reply(req, permissionDeny(req, `用户希望修改计划：${feedback}`));

  /** 直接发一条文字消息（常用命令按钮用，不动输入框） */
  const sendText = async (text: string) => {
    setShowCommands(false);
    cancelWait();
    lastResult.current = null;
    // 直接点的命令（如提醒卡上的 /compact）算用户已知情；压缩按基础价计费，不记进冷启动实测（会拉低系数）
    if (coldTokens() !== null) text === "/compact" ? setColdAck(state.lastActive) : ackCold();
    setColdArmed(false);
    setSuggestion(null);
    nearBottom.current = true;
    setState((s) => addLocalUser(s, text, []));
    await post(text, []);
  };

  /** 缓存冷了先压缩（同官方「按摘要恢复」）：输入框里的内容排进候补，压完自动发出 */
  const compactCold = () => {
    if (uploading) return;
    const body = withQuotes(withFiles(withPastes(input, pastes), files), quotes);
    const text = skill ? `/${skill}${body.trim() ? ` ${body}` : ""}` : body;
    if (text.trim() || images.length) {
      setQueue((ql) => [...ql, queued(text, images)]);
      setQueuePaused(false);
      setInput("");
      setImages([]);
      setPastes([]);
      setFiles([]);
      setQuotes([]);
      setSkill(null);
      setCompletion(null);
    }
    sendText("/compact");
  };

  /** 从本机选文件传到云主机，作为附件卡片挂在输入框上方，发送时带远端路径让 Claude 用 Read 读取（支持图片、PDF、文本等） */
  const attachFiles = async () => {
    // 归属从点按钮那一刻算：选文件期间换了会话，选完也不传进新会话
    const gen = viewGen.current;
    const picked = await open({ multiple: true });
    if (gen === viewGen.current) uploadPaths(Array.isArray(picked) ? picked : picked ? [picked] : []);
  };
  /**
   * 添加一批附件（传文件、读截图）：归发起时的会话，没完成前那个会话不能发送。
   * 期间换了会话或关了窗格，结果记到原会话名下，再打开能看到；还没有会话 id 的新对话随窗格丢掉
   */
  const attach = async (run: (put: (change: (a: Attached) => Partial<Attached>) => void) => Promise<void>) => {
    const gen = viewGen.current;
    const job = { key: attachKeyRef.current };
    const here = () => !closedRef.current && (gen === viewGen.current || job.key === attachKeyRef.current);
    setAttachJobs((l) => [...l, job]);
    try {
      await run((change) => {
        if (!here()) {
          if (closedDrafts.current.includes(job.key)) return;
          const a = attachedBy.get(job.key) ?? NO_ATTACHED;
          return void attachedBy.set(job.key, { ...a, ...change(a) });
        }
        setImages((images) => change({ ...NO_ATTACHED, images }).images ?? images);
        setFiles((files) => change({ ...NO_ATTACHED, files }).files ?? files);
        setFailedFiles((failed) => change({ ...NO_ATTACHED, failed }).failed ?? failed);
      });
    } finally {
      setAttachJobs((l) => l.filter((j) => j !== job));
      if (here()) inputRef.current?.focus();
    }
  };
  type Put = Parameters<Parameters<typeof attach>[0]>[0];
  const uploadPaths = async (paths: string[]) => {
    if (paths.length) await attach((put) => uploadAll(paths, put));
  };
  const uploadAll = async (paths: string[], put: Put) => {
    put((a) => ({ failed: a.failed.filter((x) => !paths.includes(x.path)) }));
    // 逐个传、传好一个显示一个；失败的单独标出来可重试，不影响其他的
    for (const p of paths) {
      try {
        const r = await api.chatUpload(host.id, p);
        uploadedFrom.current[r] = p;
        // 同一个本机文件又传了一次：换成新传的，不重复列
        put((a) => ({ files: [...a.files.filter((old) => uploadedFrom.current[old] !== p), r] }));
      } catch (e) {
        put((a) => ({ failed: [...a.failed.filter((x) => x.path !== p), { path: p, error: errorText(e) }] }));
      }
    }
  };
  const dropHover = useFileDrop(paneRef, (paths) => uploadPaths(paths));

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
      tasks: state.tasks,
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
    // 右侧只放一个抽屉：开预览就收起审查和子代理
    if (t) {
      setReview(null);
      setAgentView(null);
    }
  }, []);
  /** 「本轮改动」审查抽屉：哪一轮的文件；和文件预览共用右侧，开一个收另一个 */
  const [review, setReview] = useState<TurnChanges | null>(null);
  /** 子代理抽屉：看的是哪次 Agent 调用 */
  const [agentView, setAgentView] = useState<string | null>(null);
  const openAgent = useCallback((id: string) => {
    previewReq.current++;
    setPreviewState(null);
    setReview(null);
    setAgentView(id);
  }, []);
  /** 每一轮（按这轮最后一条回复的 key）改了哪些文件 */
  const changesByTurn = useMemo(() => {
    const m = new Map<string, TurnChanges>();
    state.items.forEach((it, i) => {
      if (it.kind === "assistant" && it.done) {
        const c = turnChanges(state.items, i, { results: state.results, subs: state.subs });
        if (c.files.length) m.set(it.key, c);
      }
    });
    return m;
  }, [state.items, state.results, state.subs]);
  const fileLinks = useFileLinks(host.id, cwd, setPreview);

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

  const deleteSession = async (s: ChatSession) => {
    const ok = await ask(`删除云端会话「${titles[s.sessionId] ?? s.title}」？\n会删除云主机上的会话文件，终端里也无法再 --resume，不可恢复。`, {
      title: "删除会话",
      kind: "warning",
      okLabel: "删除",
    });
    if (!ok) return;
    // 本地直接收起这一行，不重扫列表（重扫要把上百个会话文件再读一遍，很慢还会闪）
    list.setRemoving((r) => new Set(r).add(s.sessionId));
    const anim = new Promise((r) => setTimeout(r, 260));
    try {
      await api.chatDelete(host.id, s.file);
    } catch (e) {
      list.setRemoving((r) => {
        const n = new Set(r);
        n.delete(s.sessionId);
        return n;
      });
      setState((st) => system(st, `删除失败：${errorText(e)}`, "error"));
      return;
    }
    sessionDeleted(host.id, s.sessionId);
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
    list.dropSession(s.sessionId);
  };
  /** 新标签打开历史会话时的首次载入：并进唤醒屏（先读历史、再唤醒），不再叠一层载入遮罩 */
  const firstLoad = loadingSession && loadingSession === props.initialSession ? loadingSession : null;

  // ---- 对话内搜索 ----
  const srch = useChatSearch(state.items, scrollRef, shownFrom, setShownFrom);
  const { search, setSearch, matches, currentMatch, stepMatch, openSearch, setReveal } = srch;
  useTrimOld(scroll, state.items, visible && !search);

  /** 一段内容（引用、代码片段）接到输入框末尾，前后空一行，光标放到最后接着写 */
  const appendInput = (block: string) => {
    setInput((cur) => `${cur.trimEnd() ? `${cur.trimEnd()}\n\n` : ""}${block}\n\n`);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      el.scrollTop = el.scrollHeight;
    });
  };
  /** 引用：加一张引用卡片（不往输入框里塞文字），光标回到输入框接着写 */
  const quote = (text: string) => {
    if (!text.trim()) return;
    setQuotes((q) => [...q, text.trim()]);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  /** 消息上的右键菜单：选中文字 > 链接 > 代码块 > 整条消息 */
  const msgMenu = (e: React.MouseEvent<HTMLElement>, item: Item) => {
    const t = e.target as HTMLElement;
    const sel = selectedText(e.currentTarget);
    if (sel) {
      const short = sel.replace(/\s+/g, " ").slice(0, 16);
      return openMenu(e, [
        { label: "复制", hint: kbd("Ctrl+C"), onClick: () => copyText(sel) },
        { label: "引用", onClick: () => quote(sel) },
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
              onClick: async () => {
                const dirty = input.trim() || skill || [images, pastes, files, quotes].some((l) => l.length);
                if (dirty && !(await ask("输入框里还有没发出的内容，换成这条消息会覆盖掉。", { title: "重新编辑", okLabel: "覆盖" }))) return;
                const s = splitPastes(text);
                setInput(s.text);
                setSkill(null);
                setImages(item.blocks.flatMap((b) => (b.type === "image" ? [b.src] : [])));
                setPastes(s.pastes.map((p) => p.body));
                setFiles(s.files);
                setQuotes(s.quotes);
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

  /** Alt+Y / A / N 作用的那个权限确认：最早的一个（提问和计划卡片要看内容，不给快捷键） */
  const keyPermission = state.permissions.find((p) => p.toolName !== "AskUserQuestion" && p.toolName !== "ExitPlanMode");
  // 对话窗格里的快捷键（尽量和 IDEA 一致）；全局的在 App 里
  const onPaneKeyDown = (e: React.KeyboardEvent | KeyboardEvent) => {
    const mod = modKey(e);
    const k = e.key.toLowerCase();
    const typing = e.target instanceof HTMLElement && /^(INPUT|TEXTAREA)$/.test(e.target.tagName);
    const plain = mod && !e.shiftKey && !e.altKey;
    let run: (() => void) | null = null;
    if (plain && k === "f") run = openSearch;
    else if (e.key === "F3" && search) run = () => stepMatch(e.shiftKey);
    else if (plain && k === "e") run = () => list.openPicker("");
    else if (e.altKey && !mod && e.key === "1") run = toggleSessions;
    else if (mod && e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) run = () => jumpAsk(e.key === "ArrowUp");
    else if (plain && !typing && e.key === "End") run = toBottom;
    else if (plain && !typing && e.key === "Home" && state.items.length) run = () => setReveal(state.items[0].key);
    else if (mod && e.altKey && k === "n") run = () => startNew(list.listDir.trim() || "~");
    else if (keyPermission && e.altKey && !mod && !e.shiftKey && !e.repeat) {
      // 按住不放的连发不算，免得把接着弹出的下一个也批了
      if (e.code === "KeyY") run = () => decide(keyPermission, "allow");
      else if (e.code === "KeyN") run = () => decide(keyPermission, "deny");
      else if (e.code === "KeyA" && keyPermission.suggestions?.length) run = () => decide(keyPermission, "always");
    }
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
  const { completion, setCompletion, updateCompletion, accept, filesRef } = useCompletion({
    hostId: host.id,
    cwd,
    slashCommands: state.slashCommands,
    skillNames: skillLinks.names,
    inputRef,
    input,
    setInput,
    viewGen,
  });

  /** 正在用 ↑↓ 翻的历史提问；text 是填进输入框的那条，改过就不再翻 */
  const recall = useRef<{ list: string[]; i: number; text: string } | null>(null);
  /** 输入框空着按 ↑ 调出这个对话里发过的话，接着按 ↑↓ 前后翻，翻过最新的一条回到空。返回是否处理了 */
  const recallAsk = (e: React.KeyboardEvent) => {
    if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return false;
    const up = e.key === "ArrowUp";
    const cur = input && recall.current?.text === input ? recall.current : null;
    if (!cur && (input || !up)) return false;
    // 光标在中间时方向键照常移动光标
    const el = inputRef.current!;
    if (el.selectionStart !== el.selectionEnd || (el.selectionStart !== 0 && el.selectionStart !== input.length)) return false;
    const list =
      cur?.list ??
      state.items
        .flatMap((it) => (it.kind === "user" ? [splitPastes(itemText(it)).text] : []))
        .filter((t, i, all) => t && t !== all[i - 1]);
    const i = (cur?.i ?? list.length) + (up ? -1 : 1);
    if (i < 0) return !!cur;
    recall.current = i < list.length ? { list, i, text: list[i] } : null;
    setInput(list[i] ?? "");
    return true;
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
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && recallAsk(e)) return e.preventDefault();
    // 回答进行中按插话键：插进当前这一轮，不排队、不中断
    if (state.running && isSteerKey(e)) {
      e.preventDefault();
      send(input, true);
      return;
    }
    // 发送键按设置：Enter 发送（Shift+Enter 换行，Ctrl+Enter 也发），或只有 Ctrl+Enter 发送（Enter 换行）
    if (isSendKey(e)) {
      e.preventDefault();
      send(hint ?? input);
    }
    if (e.key === "Escape" && state.running) q.interrupt();
  };

  // 复制的文件上传成附件；截图作为图片输入；大段文字折叠成卡片
  const onPaste = async (e: React.ClipboardEvent) => {
    const items = [...e.clipboardData.items];
    const text = e.clipboardData.getData("text/plain");
    if (text && !items.some((i) => i.kind === "file")) {
      if (!isLongPaste(text)) return;
      e.preventDefault();
      setPastes((ps) => [...ps, text]);
      return;
    }
    e.preventDefault();
    // 事件里的内容过了这一拍就取不到，先拿出来
    const shots = items.filter((i) => i.type.startsWith("image/")).flatMap((i) => i.getAsFile() ?? []);
    await attach(async (put) => {
      // 网页拿不到本机路径：让后端看剪贴板里是不是复制的文件
      const paths = await api.clipboardFiles().catch(() => []);
      if (paths.length) return uploadAll(paths, put);
      const read = await Promise.all(shots.map(readImage));
      put((a) => ({ images: [...a.images, ...read] }));
    }).catch((err) => message(errorText(err), { title: "图片读取失败", kind: "error" }));
  };

  const pickSession = (s: ChatSession) => {
    list.setPicker(null);
    openSession(s, false, false);
    inputRef.current?.focus();
  };

  const keys = sendKeyLabels();
  /** 会话列表：霓虹在窗格左侧，简约画进左侧导航 */
  const inSidebar = (el: React.ReactNode) => (minimal ? props.sideSlot && createPortal(el, props.sideSlot) : showSessions && el);
  const title = titles[state.sessionId ?? ""] ?? sessions?.find((s) => s.sessionId === state.sessionId)?.title ?? props.title ?? "";
  const nothingToSend = !input.trim() && !images.length && !pastes.length && !files.length && !quotes.length && !skill;
  const modelProps = {
    model,
    // applied 在进程启动、换模型后就查；state.model 要等发出消息才更新，云端 CLI 升级后会停在旧的默认模型
    activeModel: state.native.applied?.model ?? state.model,
    models: state.models,
    // 简约是按钮上的小菜单，再点一次收起
    onOpenModel: () => (panels.panel === "model" ? panels.setPanel(null) : openPanel("model")),
  };
  /** 随下一条消息发出的内容：霓虹在输入框上方，简约在输入框里面 */
  const attachments = (
    <InputAttachments
      skill={skill}
      onRemoveSkill={() => setSkill(null)}
      quotes={quotes}
      onQuotes={setQuotes}
      pastes={pastes}
      onPastes={setPastes}
      onEditPaste={(p) => {
        setInput((v) => (v ? `${v}\n${p}` : p));
        inputRef.current?.focus();
      }}
      images={images}
      onImages={setImages}
      onViewImage={(src) => setViewImage({ src, list: images })}
      files={files}
      onFiles={setFiles}
      uploading={uploading}
      failed={failedFiles}
      onFailed={setFailedFiles}
      onRetry={(path) => uploadPaths([path])}
    />
  );
  const statusProps = {
    mode,
    onMode: changeMode,
    usage: state.usage,
    rateLimits: state.rateLimits,
    tz,
    baseContext,
    model: priceModel,
    onOpen: openPanel,
    onHotCompact:
      !state.running &&
      (state.usage.contextUsed ?? 0) > HOT_COMPACT_TOKENS &&
      state.lastActive &&
      Date.now() - state.lastActive < CACHE_TTL_MS
        ? () => sendText("/compact")
        : undefined,
  };

  return (
    <FileLinkContext.Provider value={fileLinks}>
    <SkillContext.Provider value={skillLinks}>
    <SubAgentContext.Provider value={openAgent}>
    <div ref={paneRef} className={`chat-pane terminal-pane ${focused ? "focused" : ""}`} onMouseDown={props.onFocus} onKeyDown={onPaneKeyDown}>
      {dropHover && <div className="chat-drop">松开上传到云主机，作为附件</div>}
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
      <ChatPanels
        p={panels}
        state={state}
        hostId={host.id}
        cwd={cwd}
        mode={mode}
        model={model}
        tz={tz}
        modelAnchor={minimal ? modelBtn : undefined}
        onSendText={sendText}
        onChangeModel={changeModel}
        onDraft={(t) => {
          setInput(t);
          inputRef.current?.focus();
        }}
      />
      {list.picker && (
        <SessionPicker
          q={list.picker.q}
          index={list.picker.index}
          onChange={list.setPicker}
          items={list.pickerItems}
          loading={sessions === null}
          titles={titles}
          tz={tz}
          onPick={pickSession}
          onClose={() => list.setPicker(null)}
        />
      )}
      {inSidebar(
        <SessionSidebar
          listDir={list.listDir}
          onListDir={list.setListDir}
          dirOptions={list.dirOptions}
          dirsLoading={list.recentDirs === null}
          onShowDir={list.showDir}
          onNewChat={(inPlace) => {
            props.onReveal();
            newChat(inPlace);
          }}
          filter={list.sessionFilter}
          onFilter={list.setSessionFilter}
          sessions={sessions}
          failed={list.sessionsFailed}
          allDirs={list.allDirs}
          grouped={list.grouped}
          activeId={loadingSession ? loadingSession.sessionId : state.sessionId}
          loadingId={loadingSession?.sessionId ?? null}
          removing={list.removing}
          titles={titles}
          tz={tz}
          onOpen={(s, newTab, careful) => {
            props.onReveal();
            openSession(s, newTab, careful);
          }}
          onResumeInTerminal={resumeInTerminal}
          onRename={list.renameSession}
          onDelete={deleteSession}
          onRefresh={() => loadSessions()}
          onAllDirs={() => {
            list.setAllDirs(true);
            loadSessions(null);
          }}
          onClose={toggleSessions}
        />,
      )}

      {/* 对话列宽度写在这一层：消息和输入框一起跟着变 */}
      <div className="chat-main" style={{ "--chat-width": chatWidth ? `${chatWidth}px` : "100%" } as React.CSSProperties}>
        {loadingSession && !firstLoad && (
          <div className="session-loading">
            <div className="session-loading-card">
              <Loading text={`正在载入「${(titles[loadingSession.sessionId] ?? loadingSession.title).slice(0, 40)}」`} />
            </div>
          </div>
        )}
        <ChatToolbar
          showSessions={showSessions}
          onToggleSessions={toggleSessions}
          title={title}
          cwd={cwd}
          {...modelProps}
          mcpServers={state.mcpServers}
          onOpenMcp={openMcp}
          searching={!!search}
          onSearch={() => setSearch((s) => s ?? { q: "", index: 0 })}
          canExport={state.items.length > 0}
          onExport={exportMarkdown}
          canFork={!!state.sessionId}
          onFork={fork}
        >
          <CommandsMenu
            open={showCommands}
            onOpen={setShowCommands}
            slashCommands={state.slashCommands}
            skillCount={catalog.length}
            skillNames={skillLinks.names}
            onCompact={() => sendText("/compact")}
            onClear={() => startNew(cwd)}
            onPanel={openPanel}
            onSkills={() => {
              setShowSkills(true);
              loadSkillFiles(true);
            }}
            onCommand={(name) => {
              setInput(`/${name} `);
              inputRef.current?.focus();
            }}
            extra={
              minimal
                ? [
                    {
                      label: "MCP 服务器",
                      hint: `${state.mcpServers.filter((m) => m.status === "connected").length}/${state.mcpServers.length} 已连接`,
                      onClick: openMcp,
                    },
                    { label: "导出对话", hint: "存成 Markdown 文件", disabled: !state.items.length, onClick: exportMarkdown },
                    { label: "分叉", hint: state.sessionId ? "新标签里接着聊，原会话不变" : "发过消息后才能分叉", disabled: !state.sessionId, onClick: fork },
                  ]
                : undefined
            }
          />
        </ChatToolbar>
        <ChatSearchBar s={srch} />

        <div className={"chat-stage" + (resizing ? " resizing" : "")}>
        <div className="chat-resize left" title="拖动调整对话宽度 · 双击恢复默认" onPointerDown={startResize} onDoubleClick={resetWidth} />
        <div className="chat-resize right" title="拖动调整对话宽度 · 双击恢复默认" onPointerDown={startResize} onDoubleClick={resetWidth} />
        <div className="chat-messages" ref={scrollRef} onScroll={scroll.onScroll}>
          {shownFrom > 0 && (
            <button className="load-earlier" onClick={scroll.loadEarlier}>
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
              recent={(minimal ? props.sideSlot : showSessions) ? [] : (sessions ?? []).filter((s) => s.cwd === cwd).slice(0, 3)}
              titles={titles}
              tz={tz}
              onAllHistory={minimal ? props.onToggleRail : () => setShowSessions(true)}
              onOpen={(s) => openSession(s, false, false)}
              local={local}
              onExample={(t) => {
                setInput(t);
                inputRef.current?.focus();
              }}
            />
          )}
          <ChatItemList
            state={state}
            shownFrom={shownFrom}
            tz={tz}
            matches={matches}
            currentMatch={currentMatch}
            changesByTurn={changesByTurn}
            onMenu={msgMenu}
            onImage={(src, list) => setViewImage({ src, list })}
            onReview={(changes) => {
              setPreview(null);
              setAgentView(null);
              setReview(changes);
            }}
          />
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
              <StreamingText text={state.streaming} />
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
              <PermissionCard key={p.requestId} req={p} keys={p === keyPermission} onDecide={(d) => decide(p, d)} />
            ),
          )}
          {state.running && !state.permissions.length && (
            <div className="chat-working">
              {minimal ? <WorkStar /> : <span className="spinner" />} <span className="work-text">{isCompacting(state) ? "正在压缩上下文…" : "Claude 正在工作…"}</span>
              {lastUserAt(state.items) && <Elapsed since={lastUserAt(state.items)!} />}
              <button className="link" onClick={q.interrupt}>
                中断（Esc）
              </button>
            </div>
          )}
        </div>
        <ChatMinimap scrollRef={scrollRef} items={state.items} shownFrom={shownFrom} matches={matches} onJump={setReveal} />
        {scroll.behind && (
          <div className="jump-latest-wrap">
            <button className="jump-latest" onClick={toBottom}>
              <span className="jump-arrow" aria-hidden="true">
                <Glyph c="↓" />
              </span>
              有新内容，跳到最新
            </button>
          </div>
        )}
        {!scroll.behind && scroll.away && (
          <button className="to-bottom" title="回到底部" onClick={toBottom}>
            <Glyph c="↓" />
          </button>
        )}
        </div>

        <div className="chat-input">
          {!minimal && attachments}
          {completion && <CompletionMenu completion={completion} onAccept={accept} />}
          {q.limitAsk && !state.running && (
            <LimitAskCard
              reset={q.limitAsk.reset}
              windows={q.limitAsk.windows}
              switchTo={switchTarget(q.limitAsk.windows)}
              queued={queue.length}
              tz={tz}
              onChoose={q.chooseAtLimit}
            />
          )}
          {q.autoWait && (
            <AutoWaitNotice
              reset={q.autoWait.reset}
              at={q.autoWait.at}
              queued={queue.length}
              tz={tz}
              onRetry={() => q.autoGoRef.current()}
              onCancel={q.stopWait}
            />
          )}
          {!q.autoWait && coldTokens() !== null && (
            <ColdNotice
              tokens={coldTokens()!}
              idleMs={Date.now() - state.lastActive!}
              heavy={coldTokens()! >= COLD_HEAVY_TOKENS}
              armed={coldArmed}
              est={coldEstimate(coldTokens()!, priceModel)}
              compactPct={coldCompactPct(coldTokens()!, priceModel)}
              hasDraft={!!(input.trim() || images.length || pastes.length || files.length || quotes.length || skill)}
              onCompact={compactCold}
              onNew={() => startNew(cwd)}
              onAck={() => {
                setColdAck(state.lastActive);
                setColdArmed(false);
              }}
              onNever={() => {
                setColdNotice(false);
                setColdAck(state.lastActive);
                setColdArmed(false);
              }}
            />
          )}
          <AgentBar state={state} onOpen={openAgent} />
          {queue.length > 0 && (
            <ChatQueue
              items={queue}
              paused={q.queuePaused}
              onChange={setQueue}
              running={state.running}
              onEditing={q.setQueueEditing}
              onSteer={q.steerQueued}
              onSendNow={q.sendNow}
              onResume={() => {
                // 用户手动恢复：不再按上一轮的额度用完拦（自己判断额度已恢复）
                lastResult.current = null;
                setQueuePaused(false);
              }}
            />
          )}
          {!minimal && <ChatStatus {...statusProps} />}
          {/* 简约主题里是一个圆角框，输入和按钮都在里面；霓虹主题这层不参与布局 */}
          <div className="chat-box">
          {minimal && attachments}
          <textarea
            ref={inputRef}
            value={input}
            rows={2}
            className={shownSuggestion() ? "has-suggestion" : undefined}
            placeholder={
              state.running
                ? `Claude 正在工作：${keys.send} 进入候补（本轮结束后发），${keys.steer} 插话（不中断，插进这一轮）`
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
              <Glyph c={SKILL_ICON} />
              <span className="btn-text"> 技能</span>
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
            <button
              className="attach-btn"
              title="从本机选择文件，上传到云主机作为附件（也可以拖进来或直接粘贴）"
              disabled={uploading}
              onClick={attachFiles}
            >
              {uploading ? (
                "上传中…"
              ) : (
                <>
                  <Glyph c="⊕" icon="plus" size={18} />
                  <span className="btn-text"> 附件</span>
                </>
              )}
            </button>
            {minimal && (
              <>
                <ChatStatus part="mode" {...statusProps} />
                <span className="grow" />
                <ModelButton {...modelProps} anchor={modelBtn} open={panels.panel === "model"} />
                <ChatStatus part="context" {...statusProps} />
              </>
            )}
            {state.running && (
              <button
                title={`插话（${keys.steer}）：不中断，插进正在进行的这一轮，Claude 在下一次工具调用前后看到`}
                disabled={uploading || nothingToSend}
                onClick={() => send(input, true)}
              >
                <Glyph c="↪" size={14} /> 插话
              </button>
            )}
            <button className="primary" title={minimal ? `发送（${keys.send}）` : undefined} disabled={uploading || nothingToSend} onClick={() => send()}>
              {state.running ? "候补" : minimal ? <LineIcon name="up" /> : "发送"}
            </button>
          </div>
          </div>
          {minimal &&
            props.quotaSlot &&
            createPortal(
              // 在别的页面也看得到：点了先回到工作区再开面板
              <ChatStatus part="quota" {...statusProps} onOpen={(panel) => (props.onReveal(), openPanel(panel))} />,
              props.quotaSlot,
            )}
        </div>
      </div>
      {preview && (
        <FilePreview
          hostId={host.id}
          cwd={cwd}
          target={preview}
          onClose={() => setPreview(null)}
          onOpenTerminal={(dir) => props.onRunInTerminal(`cd '${dir.replace(/'/g, `'\\''`)}'`)}
          onQuote={quote}
        />
      )}
      {review && (
        <ReviewPanel
          hostId={host.id}
          cwd={cwd}
          changes={review}
          notes={notes}
          onNotes={setNotes}
          drafts={noteDrafts}
          onDrafts={setNoteDrafts}
          onClose={() => setReview(null)}
          onSend={appendInput}
          onOpenFile={(path) => setPreview({ path, edits: review.files.find((f) => !f.local && f.path === path)?.edits })}
        />
      )}
      {agentView && (
        <SubAgentPanel
          hostId={host.id}
          file={cacheFile.current}
          id={agentView}
          state={state}
          tz={tz}
          onClose={() => setAgentView(null)}
          onImage={(src) => setViewImage({ src, list: [src] })}
        />
      )}
      <SelectionQuote root={scrollRef} pick={(sel) => sel.toString().trim() || null} onQuote={quote} />
      {viewImage && <ImageViewer src={viewImage.src} list={viewImage.list} onClose={closeImage} />}
    </div>
    </SubAgentContext.Provider>
    </SkillContext.Provider>
    </FileLinkContext.Provider>
  );
}
