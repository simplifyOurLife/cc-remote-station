import { useEffect, useMemo, useRef, useState } from "react";
import { ask, message, ModalHost } from "./modal";
import { SettingsGroup, SettingsPage } from "./SettingsPage";
import { listen } from "@tauri-apps/api/event";
import { Entry, fileChangeAlert } from "./ActivityPanel";
import { McpGroup, McpPage } from "./McpPage";
import { ChatView } from "./ChatView";
import { DesktopIcon } from "./DesktopIcon";
import { DesktopView } from "./DesktopView";
import { ChatFork } from "./chatConfig";
import { api, ChatSession, ConnState, errorText, forwardState, Host, hostToolbox, McpHostStatus, resumeCommand, Settings } from "./api";
import { HostForm } from "./HostForm";
import { HostsPage } from "./HostsPage";
import { HostMcpDialog, McpTab } from "./HostMcpDialog";
import { ImportDialog } from "./ImportDialog";
import { ChatIcon, Glyph, LineIcon } from "./LineIcon";
import { Logo } from "./Logo";
import { defaultPrefs, mergePrefs, UiPrefs } from "./prefs";
import { PaneControl, TerminalView, tmuxSession } from "./TerminalView";
import { TmuxDialog } from "./TmuxDialog";
import { TooltipLayer } from "./Tooltip";
import { TerminalIcon } from "./TerminalIcon";
import { useMinimal } from "./theme";
import { TitleBar } from "./TitleBar";
import { PopupMenu } from "./PopupMenu";
import { SshPromptHost } from "./SshPrompt";
import { CommandConfirmHost } from "./CommandConfirm";
import { Launchpad } from "./Launchpad";
import { TRY_LOCAL_PROMPT, useOnboarding } from "./onboarding";
import { UpdateDialog, UpdateToast, useUpdater } from "./Update";
import { kbd, modKey } from "./platform";
import { ShortcutsPanel } from "./ShortcutsPanel";
import { ContextMenuHost, MenuItem, openMenu } from "./ContextMenu";
import { PaneDividers, usePaneDrag } from "./PaneArrange";
import { gridOf, insertPane, Layout, measure, movePane, rectStyle, removePane, restoreLayout, setRatio, SplitDir } from "./paneLayout";
import "./styles/index.css";

type PaneKind = "chat" | "desktop";
const kindName = (kind?: PaneKind) => (kind === "chat" ? "对话" : kind === "desktop" ? "远程桌面" : "终端");

interface Pane {
  key: string;
  /** 图形对话、远程桌面窗格；缺省为终端 */
  kind?: PaneKind;
  /** 接回已有 tmux 会话时的会话名 */
  session?: string;
  /** 终端窗格：连上后自动执行的命令 */
  command?: string;
  /** 对话窗格：打开时要继续的历史会话 */
  chatSession?: ChatSession;
  /** 对话窗格：新对话的工作目录（从已有对话里点「新对话」时带过来） */
  chatDir?: string;
  /** 对话窗格：从别的对话分叉过来 */
  chatFork?: ChatFork;
  /** 新对话输入框里预填的话（上手清单「试一试」） */
  chatPrompt?: string;
  /** 对话窗格当前的会话 id（同一会话只允许开一处） */
  chatId?: string | null;
  /** 当前会话的完整信息，恢复关掉的标签时按它重新打开；新对话还没发过消息时没有 */
  chatLast?: ChatSession | null;
  /** 已打开过会话（chatSession 不再作数，用户可能已换成新对话） */
  opened?: boolean;
  /** 这个窗格自己的标题（标签标题只跟当前窗格） */
  title?: string;
  /** 对话窗格正在预热的历史会话 id（界面还在原会话） */
  warmIds?: string[];
  /** 终端窗格：由「在终端中继续」接管的会话 id，窗格关掉前这个会话不能再在别处打开 */
  resumedId?: string;
}

interface Tab {
  key: string;
  host: Host;
  /** 远端程序通过 OSC 0/2 设置的标题（取当前窗格的） */
  title: string;
  /** 后台响铃/通知过，切过去后清除 */
  attention: boolean;
  /** 窗格怎么排 */
  layout: Layout;
  /** 当前窗格临时放大占满标签，其他的藏在后面继续跑 */
  zoomed?: boolean;
  panes: Pane[];
  activePane: string;
  /** 重启后恢复的、还没点开过：不挂载窗格、不连接 */
  dormant?: boolean;
}

/** 窗格恢复时要打开的会话：当前的；还没载入成功过的取原本要打开的那个 */
const paneSession = (p: Pane): ChatSession | null => {
  const s = p.chatLast ?? (p.opened ? null : p.chatSession);
  return s ? { ...s, title: p.title || s.title } : null;
};

const TABS_KEY = "ccws.tabs";
type SavedTab = Pick<Tab, "title"> & { hostId: string; panes: Pane[]; layout?: Layout };

/** 记下打开着的标签，下次启动恢复。没发过消息的新对话不记（文字草稿另存） */
function saveTabs(tabs: Tab[]) {
  const list: SavedTab[] = tabs
    .map((t) => ({
      hostId: t.host.id,
      title: t.title,
      layout: t.layout,
      panes: t.panes.flatMap((p): Pane[] => {
        if (p.kind === "chat") {
          const s = paneSession(p);
          return s ? [{ key: p.key, kind: "chat", chatSession: s, chatId: s.sessionId }] : [];
        }
        if (p.kind === "desktop") return [{ key: p.key, kind: p.kind }];
        // 接管会话的终端：tmux 里的 claude 重启后还在跑，占用要接着记；普通终端已随连接结束
        return [{ key: p.key, session: p.session, resumedId: t.host.tmux || p.session ? p.resumedId : undefined }];
      }),
    }))
    .filter((t) => t.panes.length);
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify(list));
  } catch {
    // 存不下只是下次不恢复
  }
}

function loadTabs(hosts: Host[]): Tab[] {
  try {
    const list: SavedTab[] = JSON.parse(localStorage.getItem(TABS_KEY) ?? "[]");
    return list.flatMap(({ hostId, title, layout, panes }) => {
      const host = hosts.find((h) => h.id === hostId);
      if (!host) return [];
      const restored = restoreLayout(layout, panes.map((p) => p.key));
      return [{ key: newKey(), host, title, layout: restored, panes, attention: false, activePane: panes[0].key, dormant: true }];
    });
  } catch {
    return [];
  }
}

/** 左侧导航的四个页面：每页只放一类事 */
type Page = "hosts" | "workspace" | "toolbox" | "settings";
/** 线条图标，轮廓各不相同：两层服务器、终端窗口、带提手的工具箱、调节滑杆 */
const NAV_ICONS: Record<Page, string> = {
  hosts: "M4 4h16v7H4zM4 13h16v7H4zM7.5 7.5h.01M7.5 16.5h.01M12 7.5h5M12 16.5h5",
  workspace: "M3 4.5h18v15H3zM7 9l3.5 3L7 15M13 15h4.5",
  toolbox: "M3 8h18v12H3zM8.5 8V4.5h7V8M3 13h7M14 13h7M10 11.5h4v3h-4z",
  settings: "M4 7h9M17 7h3M17 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM4 17h3M11 17h9M11 17a2 2 0 1 1-4 0 2 2 0 0 1 4 0z",
};

type Dialog =
  | { kind: "host"; host: Host | null }
  | { kind: "import" }
  | { kind: "tmux"; host: Host }
  /** 主机的 MCP 弹窗：端口转发 / Claude 注册两个标签页 */
  | { kind: "mcp"; host: Host; tab: McpTab };

const newKey = () => crypto.randomUUID().replace(/-/g, "");
const handoffKey = (hostId: string, sessionId: string) => `${hostId}\n${sessionId}`;
const OPENED_KEY = "ccws.hasOpened";
const RAIL_KEY = "ccws.railCollapsed";

function loadOpened() {
  try {
    return localStorage.getItem(OPENED_KEY) === "1";
  } catch {
    return false;
  }
}

/** 集合里加上或去掉 key；没变化返回原集合（不触发重渲染） */
function toggled(s: ReadonlySet<string>, key: string, on: boolean): ReadonlySet<string> {
  if (s.has(key) === on) return s;
  const next = new Set(s);
  if (on) next.add(key);
  else next.delete(key);
  return next;
}

export default function App() {
  const [page, setPage] = useState<Page>("hosts");
  const [settingsGroup, setSettingsGroup] = useState<SettingsGroup>("appearance");
  const minimal = useMinimal();
  /** 简约主题：左侧导航里放会话列表的位置，由当前对话窗格画进来 */
  const [sideSlot, setSideSlot] = useState<HTMLElement | null>(null);
  /** 简约主题：左下角放额度的位置，同样由当前对话窗格画进来（导航收起时也在） */
  const [quotaSlot, setQuotaSlot] = useState<HTMLElement | null>(null);
  const [mcpGroup, setMcpGroup] = useState<McpGroup>("builtin");
  const [hosts, setHosts] = useState<Host[]>([]);
  const [tabs, setTabs] = useState<Tab[]>([]);
  /** 最新的标签状态：异步等待（确认弹窗）之后按它核对，不用等待前的旧快照 */
  const tabsRef = useRef(tabs);
  /** 正在交给终端继续的会话（主机 id + 会话 id），见 resumeInTerminal */
  const handoffs = useRef(new Set<string>());
  /** 接管过会话、已关掉的终端窗格（主机 id + 会话 id）→ 远端是否确认已结束。确认前、或没确认的，会话仍算占着，见 closedTerminalGate */
  const closingResumed = useRef(new Map<string, Promise<boolean>>());
  tabsRef.current = tabs;
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;
  /** 标签的使用顺序，最近用的在最后：关掉当前标签后回到上一个用过的 */
  const recentTabs = useRef<string[]>([]);
  if (activeKey && recentTabs.current[recentTabs.current.length - 1] !== activeKey)
    recentTabs.current = [...recentTabs.current.filter((k) => k !== activeKey), activeKey];
  /** 关掉的标签 / 窗格，Ctrl+Shift+T 从最后一个开始恢复 */
  const closedTabs = useRef<{ hostId: string; panes: Pane[] }[]>([]);
  /** 各对话窗格里还没发出的候补条数，关标签前据此提醒 */
  const queuedPanes = useRef(new Map<string, number>());
  const [showKeys, setShowKeys] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [error, setError] = useState("");
  const [prefs, setPrefs] = useState<UiPrefs>(defaultPrefs);
  const [access, setAccess] = useState<Settings | null>(null);
  const [hasOpened, setHasOpened] = useState(loadOpened);
  const [showSnippets, setShowSnippets] = useState(false);
  /** 标签栏右侧给远程桌面放按钮的位置 */
  const [deskTools, setDeskTools] = useState<HTMLElement | null>(null);
  const [showNewTab, setShowNewTab] = useState(false);
  const newTabBtn = useRef<HTMLButtonElement>(null);
  const tabStrip = useRef<HTMLDivElement>(null);
  const snippetsBtn = useRef<HTMLButtonElement>(null);
  /** 左侧导航收起成只有图标的窄条（记在本机） */
  const [railCollapsed, setRailCollapsed] = useState(() => {
    try {
      return localStorage.getItem(RAIL_KEY) === "1";
    } catch {
      return false;
    }
  });
  /** 各窗格的控制句柄，快捷命令发到当前窗格 */
  const controls = useRef(new Map<string, PaneControl>());
  /** 各主机 MCP 反向转发状态（只含已连接且开启的） */
  const [mcpStatus, setMcpStatus] = useState<Map<string, McpHostStatus>>(new Map());
  /** 各窗格的连接状态（主机页状态灯用）：窗格 key → 主机 + 状态 */
  const [paneConn, setPaneConn] = useState<Record<string, { hostId: string; st: ConnState }>>({});
  const setConn = (key: string, hostId: string, st: ConnState | null) =>
    setPaneConn((m) => {
      if (st ? m[key]?.st === st && m[key]?.hostId === hostId : !(key in m)) return m;
      const next = { ...m };
      if (st) next[key] = { hostId, st };
      else delete next[key];
      return next;
    });
  /** 按主机汇总：有一个窗格连上就算连上，其次连接中，再次断线 */
  const hostConn = useMemo(() => {
    const rank = { ok: 3, wait: 2, error: 1 } as const;
    const m = new Map<string, ConnState>();
    for (const { hostId, st } of Object.values(paneConn)) {
      const cur = m.get(hostId);
      if (!cur || rank[st] > rank[cur]) m.set(hostId, st);
    }
    return m;
  }, [paneConn]);
  /** 正在运行（Claude 还在回答）的对话窗格 */
  const [runningPanes, setRunningPanes] = useState<ReadonlySet<string>>(new Set());
  const setPaneRunning = (key: string, on: boolean) => setRunningPanes((s) => toggled(s, key, on));
  /** 在等你处理（权限确认、提问卡片、额度用完选怎么办）的对话窗格：标签上醒目标出，处理完自动消失 */
  const [needsPanes, setNeedsPanes] = useState<ReadonlySet<string>>(new Set());
  const setPaneNeeds = (key: string, on: boolean) => setNeedsPanes((s) => toggled(s, key, on));
  /** 云端最近一次调用本机 MCP 的时间，变了就刷新操作记录 */
  const [activityKey, setActivityKey] = useState("");

  /** 主机列表的版本：只有最新一次读取的结果生效，本地合入新记录（见 addHosts）也会让之前发出的读取作废，
   *  迟到的旧列表不会把刚合入的记录冲掉 */
  const hostsSeq = useRef(0);
  const reload = () => {
    const seq = ++hostsSeq.current;
    return api
      .hostsList()
      .then((list) => {
        if (seq !== hostsSeq.current) return;
        setHosts(list);
        // 第一次读到主机后恢复上次的标签；没读到之前不能存，免得把记录冲掉
        if (tabsRestored.current) return;
        tabsRestored.current = true;
        const saved = loadTabs(list);
        if (!saved.length) return;
        setTabs((ts) => [...saved, ...ts]);
        setPage((p) => (p === "hosts" ? "workspace" : p));
      })
      .catch((e) => setError(errorText(e)));
  };
  const tabsRestored = useRef(false);
  useEffect(() => {
    if (tabsRestored.current) saveTabs(tabs);
  }, [tabs]);
  /** 后端已提交的新主机先同步合进列表（如导入）：重开导入弹窗时按它判断已存在，不必等刷新回来 */
  const addHosts = (added: Host[]) => {
    hostsSeq.current++;
    setHosts((cur) => [...cur, ...added.filter((h) => !cur.some((c) => c.id === h.id))]);
  };
  useEffect(() => {
    reload();
    loadPrefs();
    api.settingsGet().then(setAccess);
    const unlisten = listen<Entry>("mcp-activity", (e) => {
      setActivityKey(e.payload.ts);
      fileChangeAlert(e.payload);
    });
    // 连接建立/断开没有事件，轮询一下转发状态即可（本地调用，开销可忽略）
    const poll = () => api.mcpStatus().then((list) => setMcpStatus(new Map(list.map((s) => [s.hostId, s]))));
    poll();
    const timer = setInterval(poll, 5000);
    return () => {
      clearInterval(timer);
      unlisten.then((f) => f());
    };
  }, []);

  /** 界面偏好读没读到：null 是读到了，否则是还在读（空串）或失败原因。没读到之前显示的是默认值，不能存，会盖掉文件里原来的设置 */
  const [prefsError, setPrefsError] = useState<string | null>("");
  const loadPrefs = () =>
    api
      .uiPrefsGet()
      .then((raw) => {
        setPrefs(mergePrefs(raw));
        setPrefsError(null);
      })
      .catch((e) => {
        setPrefsError(errorText(e));
        setError(`界面设置读取失败，暂时用默认值，可在「设置」里重新读取：${errorText(e)}`);
      });
  /** 已经生效、但没写进文件的原因；重试就是把现在的整份再存一次 */
  const [prefsUnsaved, setPrefsUnsaved] = useState<string | null>(null);
  const prefsSeq = useRef(0);
  /** 返回这一次存成了没有；连着存几次时只有最后一次的结果算数 */
  const savePrefs = async (p: UiPrefs) => {
    if (prefsError !== null) return false;
    setPrefs(p);
    const seq = ++prefsSeq.current;
    const err = await api.uiPrefsSet(p).then(() => null, errorText);
    if (seq !== prefsSeq.current) return false;
    setPrefsUnsaved(err);
    if (err !== null) setError(`设置没有存进文件，重启后会丢，可在「设置」里重试：${err}`);
    return err === null;
  };

  const patchTab = (key: string, patch: Partial<Tab> | ((t: Tab) => Partial<Tab>)) =>
    setTabs((ts) => ts.map((t) => (t.key === key ? { ...t, ...(typeof patch === "function" ? patch(t) : patch) } : t)));

  const activate = (key: string) => {
    setActiveKey(key);
    patchTab(key, { attention: false, dormant: false });
  };

  const setPaneChatId = (tabKey: string, paneKey: string, chatId: string | null, chatLast: ChatSession | null) =>
    patchTab(tabKey, (t) => ({ panes: t.panes.map((p) => (p.key === paneKey ? { ...p, chatId, chatLast, opened: p.opened || !!chatLast } : p)) }));

  /** 这台主机上占着这个会话的对话窗格（除 paneKey 外）：已显示它的，或正在载入（含读本机缓存）、预热它的。
   *  图形打开和终端交接共用，两边对「已在别处打开」的判断一致 */
  const chatHolders = (hostId: string, sessionId: string, paneKey: string) =>
    tabsRef.current.flatMap((t) =>
      t.host.id !== hostId
        ? []
        : t.panes
            .filter((x) => x.kind === "chat" && x.key !== paneKey && (x.chatId === sessionId || x.warmIds?.includes(sessionId)))
            .map((p) => ({ t, p })),
    );

  /** 这个会话已由「在终端中继续」交给某个终端窗格（窗格还开着）：切过去并说明，返回 true。
   *  终端里的 claude 何时退出前端看不到，按窗格是否还开着认，关掉终端窗格才释放 */
  const focusResumedTerminal = (hostId: string, sessionId: string) => {
    for (const t of tabsRef.current) {
      const p = t.host.id === hostId ? t.panes.find((x) => x.kind !== "chat" && x.resumedId === sessionId) : undefined;
      if (!p) continue;
      activate(t.key);
      patchTab(t.key, { activePane: p.key });
      message("这个会话已在这个终端里继续，两个进程同时写会弄乱记录。关掉这个终端窗格后才能在别处再打开它。", { title: "打开会话" });
      return true;
    }
    return false;
  };

  /** 接管这个会话的终端窗格刚关掉：等后端回报远端是否已结束（最多几秒）。确认了就放行；
   *  没确认（远端没报退出、tmux 会话没杀掉、关闭时没连着）沿用交接的提示，用户选仍然打开才放行并清掉记录 */
  const closedTerminalGate = async (hostId: string, sessionId: string) => {
    const hk = handoffKey(hostId, sessionId);
    const done = closingResumed.current.get(hk);
    if (!done) return true;
    if (!(await done)) {
      const go = await ask(
        "接管这个会话的终端已关闭，但没能确认里面的 claude 已退出（远端没报退出，或 tmux 会话没能结束），现在打开可能两边同时写记录。仍然打开？",
        { title: "打开会话", okLabel: "仍然打开" },
      );
      if (!go) return false;
    }
    // 期间又有终端接管、关闭的，记录已换成新的，不删
    if (closingResumed.current.get(hk) === done) closingResumed.current.delete(hk);
    return true;
  };

  /** 关掉接管过会话的终端窗格前先登记「关闭中」：窗格一移除，占用就由这条记录接上，直到窗格卸载交来远端是否确认结束
   *  （见 terminalClosed、closedTerminalGate）。在移除之前登记，中间没有会话无人占着的空档 */
  const closingWaiters = useRef(new Map<string, (done: Promise<boolean>) => void>());
  const markClosing = (closing: Tab[], paneKey?: string) => {
    for (const t of closing)
      for (const p of t.panes) {
        if (p.kind || (paneKey && p.key !== paneKey)) continue;
        if (t.dormant) {
          // 恢复后没点开过的终端没有窗格可卸载：直接结束远端的 tmux 会话
          const name = tmuxSession(t.host, { session: p.session, paneKey: p.key });
          const done = name ? api.tmuxKill(t.host.id, name).then(() => true, () => false) : Promise.resolve(true);
          if (p.resumedId) closingResumed.current.set(handoffKey(t.host.id, p.resumedId), done);
          continue;
        }
        if (!p.resumedId) continue;
        const hk = handoffKey(t.host.id, p.resumedId);
        closingResumed.current.set(
          hk,
          new Promise<boolean>((resolve) => closingWaiters.current.set(hk, (done) => done.then(resolve, () => resolve(false)))),
        );
      }
  };
  /** 接管会话的终端窗格卸载了，done 为远端是否确认结束 */
  const terminalClosed = (hostId: string, sessionId: string, done: Promise<boolean>) => {
    const hk = handoffKey(hostId, sessionId);
    const settle = closingWaiters.current.get(hk);
    if (settle) {
      closingWaiters.current.delete(hk);
      settle(done);
    } else closingResumed.current.set(hk, done);
  };

  /** 打开历史会话（对话窗格的历史列表、启动页的最近会话都走这里）：同一主机上别的窗格已开着（含正在载入、预热）就切过去；
   *  newTab 时开新标签；否则交回原窗格自己继续。paneKey 为发起的窗格，不是从窗格发起的传空串 */
  const openChatSession = async (host: Host, paneKey: string, s: ChatSession, newTab: boolean): Promise<boolean> => {
    const hk = handoffKey(host.id, s.sessionId);
    // 正交给终端的会话：图形窗格不再载入它（返回 true，本窗格也不继续），免得和即将启动的终端进程同时写
    if (handoffs.current.has(hk)) {
      message("这个会话正在交给终端继续，图形窗格暂时不能打开它。", { title: "打开会话" });
      return true;
    }
    if (focusResumedTerminal(host.id, s.sessionId)) return true;
    // 接管它的终端刚关、远端还没确认结束：等回报（期间按交接中挡住别的打开），没确认的先问
    if (closingResumed.current.has(hk)) {
      handoffs.current.add(hk);
      try {
        if (!(await closedTerminalGate(host.id, s.sessionId))) return true;
      } finally {
        handoffs.current.delete(hk);
      }
    }
    const [held] = chatHolders(host.id, s.sessionId, paneKey);
    if (held) {
      activate(held.t.key);
      patchTab(held.t.key, { activePane: held.p.key });
      return true;
    }
    if (!newTab) return false;
    openTab(host, undefined, "chat", s);
    return true;
  };

  /**
   * 在终端里用 claude --resume 接着聊对话里的会话（-p 跑出的会话不出现在 claude --resume 的列表里，只能按 id 恢复）。
   * 同一会话不能两个进程同时写：别的对话窗格开着它就先确认、关掉那个窗格；本窗格开着的由 ChatView 自己先放开
   */
  const resumeInTerminal = async (from: Tab, paneKey: string, s: ChatSession) => {
    const hk = handoffKey(from.host.id, s.sessionId);
    if (handoffs.current.has(hk)) return; // 同一会话已在交接中
    // 已交给一个终端、那个窗格还开着：不再开第二个终端
    if (focusResumedTerminal(from.host.id, s.sessionId)) return;
    // 交接期间（确认、等进程退出）挡住图形窗格再载入它，见 openChatSession
    handoffs.current.add(hk);
    try {
      // 之前接管它的终端刚关、远端没确认结束的，先等回报 / 问过再继续
      if (!(await closedTerminalGate(from.host.id, s.sessionId))) return;
      // 等待期间仍可能有窗格开始载入它（交接开始前已在走的打开流程）：等完再查一遍，有就重新确认、关掉、再等，直到没人占着
      for (;;) {
        // 正在为它载入、预热的窗格也算开着：预热进程同样会写这个会话。
        // 每次都按最新状态找：确认期间窗格可能已切到别的会话（不能再关它），也可能有别的窗格开始载入它
        const handled = new Set<string>();
        const next = () => chatHolders(from.host.id, s.sessionId, paneKey).find((x) => !handled.has(x.p.key));
        for (let held = next(); held; held = next()) {
          if (!(await ask("这个会话正在另一个对话窗格中打开，两边同时写会弄乱记录。关掉那个窗格并在终端中继续？", { title: "在终端中继续", okLabel: "关掉并继续" })))
            return;
          const key = held.p.key;
          handled.add(key);
          // 确认后再核对一次：这个窗格仍占着目标会话才关
          const cur = chatHolders(from.host.id, s.sessionId, paneKey).find((x) => x.p.key === key);
          if (cur) closePane(cur.t, key);
        }
        // 等图形窗格里写这个会话的进程（含关掉的窗格、还在启动的预热）都退出了再开终端。
        // 没确认退出的记录一直留着（后端），用户明确选了仍然打开才清掉
        if (!(await api.chatWaitSession(from.host.id, s.sessionId).catch(() => false))) {
          const go = await ask(
            "图形窗格里这个会话的对话进程没能确认已退出（15 秒内没结束，或连接断开、远端没报退出），现在开终端可能两边同时写记录。仍然打开终端？",
            { title: "在终端中继续", okLabel: "仍然打开" },
          );
          if (!go) return;
          api.chatAckSession(from.host.id, s.sessionId).catch(() => {});
        }
        if (!chatHolders(from.host.id, s.sessionId, paneKey).length) break;
      }
      // 终端窗格记下接管的会话：占用从交接一直延续到窗格关闭，期间图形打开、再次交接都切到这个终端
      openTab(from.host, undefined, undefined, undefined, resumeCommand(s), undefined, undefined, undefined, s.sessionId);
    } finally {
      handoffs.current.delete(hk);
    }
  };

  /** 新开标签并切到工作区；第一次打开时记下，引导第 2 步打勾 */
  const openTab = (
    host: Host,
    session?: string,
    kind?: PaneKind,
    chatSession?: ChatSession,
    command?: string,
    chatDir?: string,
    chatFork?: ChatFork,
    chatPrompt?: string,
    resumedId?: string,
  ) => {
    const pane: Pane = { key: newKey(), session, kind, chatSession, command, chatDir, chatFork, chatPrompt, resumedId };
    const tab: Tab = {
      key: newKey(),
      host,
      title: "",
      attention: false,
      layout: pane.key,
      panes: [pane],
      activePane: pane.key,
    };
    setTabs((t) => [...t, tab]);
    setActiveKey(tab.key);
    setPage("workspace");
    setShowNewTab(false);
    if (!hasOpened) {
      setHasOpened(true);
      try {
        localStorage.setItem(OPENED_KEY, "1");
      } catch {
        // 存不下只是引导下次还显示这一步
      }
    }
  };

  /** 拖动标签排序：按下后横移超过 5px 才算拖动，松开时若拖过就吞掉这次点击 */
  const drag = useRef<{ key: string; x: number; moved: boolean } | null>(null);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const dragMove = (e: PointerEvent) => {
    const d = drag.current;
    const strip = tabStrip.current;
    if (!d || !strip) return;
    if (!d.moved) {
      if (Math.abs(e.clientX - d.x) < 5) return;
      d.moved = true;
      setDragKey(d.key);
    }
    // 拖到边上自动滚动
    const box = strip.getBoundingClientRect();
    if (e.clientX < box.left + 24) strip.scrollLeft -= 12;
    else if (e.clientX > box.right - 24) strip.scrollLeft += 12;
    // 新位置 = 中点在指针左边的其他标签个数
    const mids = new Map<string, number>();
    strip.querySelectorAll<HTMLElement>(".tab[data-key]").forEach((el) => {
      const r = el.getBoundingClientRect();
      mids.set(el.dataset.key!, r.left + r.width / 2);
    });
    setTabs((ts) => {
      const from = ts.findIndex((t) => t.key === d.key);
      const others = ts.filter((t) => t.key !== d.key);
      const to = others.filter((t) => (mids.get(t.key) ?? 0) < e.clientX).length;
      if (from < 0 || to === from) return ts;
      others.splice(to, 0, ts[from]);
      return others;
    });
  };
  const dragEnd = () => {
    if (drag.current?.moved) setDragKey(null);
    else drag.current = null;
  };
  // 窗格按打开顺序挂载、不随标签排序移动：DOM 节点被挪动会丢滚动位置、终端要重绘
  const bodyOrder = useRef<string[]>([]);
  bodyOrder.current = [
    ...bodyOrder.current.filter((k) => tabs.some((t) => t.key === k)),
    ...tabs.filter((t) => !bodyOrder.current.includes(t.key)).map((t) => t.key),
  ];
  const bodies = bodyOrder.current.map((k) => tabs.find((t) => t.key === k)!);

  const rememberClosed = (t: Tab, panes: Pane[]) => {
    closedTabs.current = [...closedTabs.current, { hostId: t.host.id, panes }].slice(-20);
  };

  /** 直接关掉这些标签。当前标签在内就切到 fallback，没给则回到上一个用过的，再没有就到相邻的 */
  const dropTabs = (keys: string[], fallback?: string) => {
    const cur = tabsRef.current;
    const gone = cur.filter((t) => keys.includes(t.key));
    markClosing(gone);
    gone.forEach((t) => rememberClosed(t, t.panes));
    const active = activeKeyRef.current;
    if (active && keys.includes(active)) {
      const rest = cur.filter((t) => !keys.includes(t.key));
      const at = cur.slice(0, cur.findIndex((t) => t.key === active)).filter((t) => !keys.includes(t.key)).length;
      // 相邻的里跳过还没点开过的，免得关个标签就连上别的
      const near = [...rest.slice(at), ...rest.slice(0, at).reverse()].find((t) => !t.dormant);
      const next = fallback ?? [...recentTabs.current].reverse().find((k) => rest.some((t) => t.key === k)) ?? near?.key;
      if (next) activate(next);
      else setActiveKey(null);
    }
    setTabs((ts) => ts.filter((t) => !keys.includes(t.key)));
  };

  /** 要关的窗格里有正在回答的、或还有候补没发的，先问一句；都没有就直接放行 */
  const askingClose = useRef(false);
  const confirmClose = async (panes: Pane[]) => {
    const running = panes.filter((p) => runningPanes.has(p.key)).length;
    const waiting = panes.reduce((n, p) => n + (queuedPanes.current.get(p.key) ?? 0), 0);
    if (!running && !waiting) return true;
    if (askingClose.current) return false; // 确认框还开着又按了一次
    askingClose.current = true;
    const lines = [
      running && `${running > 1 ? `${running} 个对话` : "Claude"} 正在回答，关掉会中断（已经保存的部分不会丢）。`,
      waiting && `还有 ${waiting} 条候补消息没发出，关掉就没了。`,
    ].filter(Boolean);
    const ok = await ask(lines.join("\n"), { title: "关闭对话", kind: "warning", okLabel: "仍然关闭" });
    askingClose.current = false;
    return ok;
  };

  const closeTabs = async (list: Tab[], fallback?: string) => {
    if (await confirmClose(list.flatMap((t) => t.panes))) dropTabs(list.map((t) => t.key), fallback);
  };
  const closeTab = (key: string) => closeTabs(tabsRef.current.filter((t) => t.key === key));

  /** 恢复最近关掉的标签：对话接回原会话，终端重新连一个（tmux 会话接回去） */
  const reopenTab = async () => {
    const c = closedTabs.current.pop();
    const host = c && hosts.find((h) => h.id === c.hostId);
    if (!host) return;
    for (const p of c.panes) {
      const s = paneSession(p);
      if (!s) {
        openTab(host, p.session, p.kind, undefined, undefined, p.chatDir);
        continue;
      }
      // 刚关掉的进程可能还在收尾，等它退出再接着写同一个会话。chatWaitSession 会停掉写这个会话的进程，
      // 已经在别处重新打开的不能调，直接交给 openChatSession 切过去
      if (
        !chatHolders(host.id, s.sessionId, "").length &&
        !(await api.chatWaitSession(host.id, s.sessionId).catch(() => false)) &&
        !(await ask("这个会话之前的对话进程没能确认已退出，现在打开可能两边同时写记录。仍然打开？", { title: "恢复标签", okLabel: "仍然打开" }))
      )
        continue;
      await openChatSession(host, "", s, true);
    }
  };

  /** 跳到在等你处理的标签和窗格；有多个就轮流 */
  const jumpNeeds = () => {
    const list = tabs.filter((t) => t.panes.some((p) => needsPanes.has(p.key)));
    const t = list[(list.findIndex((x) => page === "workspace" && x.key === activeKey) + 1) % list.length];
    if (!t) return;
    activate(t.key);
    if (!needsPanes.has(t.activePane)) patchTab(t.key, { activePane: t.panes.find((p) => needsPanes.has(p.key))!.key });
    setPage("workspace");
  };

  const tabMenu = (e: React.MouseEvent, t: Tab) => {
    const idx = tabs.findIndex((x) => x.key === t.key);
    openMenu(e, [
      { label: "关闭", hint: kbd("Ctrl+F4"), onClick: () => closeTab(t.key) },
      { label: "关闭其他标签", disabled: tabs.length < 2, onClick: () => closeTabs(tabs.filter((x) => x.key !== t.key), t.key) },
      { label: "关闭右侧标签", disabled: idx === tabs.length - 1, onClick: () => closeTabs(tabs.slice(idx + 1), t.key) },
      { label: "恢复关掉的标签", hint: kbd("Ctrl+Shift+T"), disabled: !closedTabs.current.length, onClick: reopenTab },
      "sep",
      {
        label: `同主机再开一个${kindName(t.panes[0].kind)}`,
        hint: t.panes[0].kind === "desktop" ? undefined : t.panes[0].kind === "chat" ? kbd("Ctrl+Alt+N") : kbd("Alt+F12"),
        onClick: () => openTab(t.host, undefined, t.panes[0].kind),
      },
    ]);
  };

  /** 把 target 窗格（缺省为当前窗格）切一半给新窗格，其他窗格不动 */
  const splitPane = (tabKey: string, dir: SplitDir, kind?: PaneKind, target?: string) => {
    const pane: Pane = { key: newKey(), kind };
    patchTab(tabKey, (t) => ({
      layout: insertPane(t.layout, target ?? t.activePane, pane.key, dir === "row" ? "right" : "bottom"),
      panes: [...t.panes, pane],
      activePane: pane.key,
      zoomed: false,
    }));
  };
  const toggleZoom = (tabKey: string, paneKey: string) =>
    patchTab(tabKey, (t) => ({ activePane: paneKey, zoomed: t.panes.length > 1 && !t.zoomed }));
  const paneDrag = usePaneDrag((tabKey, key, target, side) => patchTab(tabKey, (t) => ({ layout: movePane(t.layout, key, target, side) })));

  /** 分屏菜单：标签栏的按钮、窗格标题栏的按钮和右键共用 */
  const splitMenu = (e: React.MouseEvent, t: Tab, paneKey: string) => {
    const multi = t.panes.length > 1;
    openMenu(e, [
      { label: "右侧开终端", hint: kbd("Ctrl+Shift+D"), onClick: () => splitPane(t.key, "row", undefined, paneKey) },
      { label: "下方开终端", hint: kbd("Ctrl+Shift+E"), onClick: () => splitPane(t.key, "col", undefined, paneKey) },
      ...(t.host.claude
        ? ([
            { label: "右侧开对话", onClick: () => splitPane(t.key, "row", "chat", paneKey) },
            { label: "下方开对话", onClick: () => splitPane(t.key, "col", "chat", paneKey) },
          ] satisfies MenuItem[])
        : []),
      "sep",
      { label: "排成均匀网格", hint: "4 个即四宫格", disabled: !multi, onClick: () => patchTab(t.key, (x) => ({ layout: gridOf(x.layout), zoomed: false })) },
      { label: t.zoomed ? "还原窗格" : "放大这个窗格", hint: "双击标题栏", disabled: !multi, onClick: () => toggleZoom(t.key, paneKey) },
    ]);
  };

  /** 直接关窗格，不问（已确认过，或终端自己退出） */
  const closePane = ({ key }: Tab, paneKey: string) => {
    const tab = tabsRef.current.find((t) => t.key === key);
    const pane = tab?.panes.find((p) => p.key === paneKey);
    if (!tab || !pane) return;
    if (tab.panes.length === 1) return dropTabs([key]);
    markClosing([tab], paneKey);
    rememberClosed(tab, [pane]);
    const rest = tab.panes.filter((p) => p.key !== paneKey);
    patchTab(key, (t) => ({
      layout: removePane(t.layout, paneKey) ?? rest[0].key,
      panes: rest,
      activePane: tab.activePane === paneKey ? rest[rest.length - 1].key : tab.activePane,
      zoomed: false,
    }));
  };
  const askClosePane = async (tab: Tab, pane: Pane) => {
    if (await confirmClose([pane])) closePane(tab, pane.key);
  };

  const sendSnippet = (command: string, run: boolean) => {
    setShowSnippets(false);
    const tab = tabs.find((t) => t.key === activeKey);
    const ctl = tab && controls.current.get(tab.activePane);
    if (!ctl) return;
    ctl.send(run ? command + "\r" : command);
    ctl.focus();
  };

  /** 打开主机的 MCP 弹窗：已有转发就到「Claude 注册」，否则到「端口转发」 */
  const setupClaude = (host: Host) =>
    setDialog({ kind: "mcp", host, tab: host.mcp && hostToolbox(host).length > 0 ? "reg" : "fwd" });

  const remove = async (host: Host) => {
    if (
      !(await ask(`删除主机 ${host.name}？`, {
        title: "确认删除",
        kind: "warning",
        okLabel: "删除",
      }))
    )
      return;
    await api.hostDelete(host.id).catch((e) => setError(errorText(e)));
    reload();
  };

  const onboarding = useOnboarding(hosts, hasOpened, access);
  const updater = useUpdater();
  const [showUpdate, setShowUpdate] = useState(false);
  const attention = tabs.some((t) => t.attention);
  const needsTabs = tabs.filter((t) => t.panes.some((p) => needsPanes.has(p.key))).length;
  const mcpError = [...mcpStatus.values()].some((s) => forwardState(s) === "error");

  const toggleRail = () =>
    setRailCollapsed((c) => {
      try {
        localStorage.setItem(RAIL_KEY, c ? "0" : "1");
      } catch {
        // 存不下只是下次打开恢复展开
      }
      return !c;
    });

  const navItem = (key: Page, label: string, extra?: React.ReactNode) => (
    <button
      className={`rail-item ${page === key ? "active" : ""}`}
      aria-current={page === key ? "page" : undefined}
      aria-label={label}
      title={railCollapsed ? label : undefined}
      onClick={() => {
        // 有对话在等你处理：整个「工作区」都能点着跳过去，不用瞄准小数字
        if (key === "workspace" && needsTabs) return jumpNeeds();
        setPage(key);
        // 回到工作区就算看过当前标签了
        if (key === "workspace" && activeKey) patchTab(activeKey, { attention: false });
      }}
    >
      <svg className="rail-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d={NAV_ICONS[key]} />
      </svg>
      {/* 收起后图标下面的小字，窄条只放得下三个字 */}
      <span className="rail-label">{railCollapsed ? label.replace("MCP ", "") : label}</span>
      {extra}
    </button>
  );

  // 标题栏里的位置：页面，工作区再加上当前标签的主机和类型
  // 当前标签滚到可见位置（新开的标签可能在标签栏右边看不到的地方）
  useEffect(() => {
    tabStrip.current?.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeKey, tabs.length, page]);

  const activeTab = tabs.find((t) => t.key === activeKey);
  /** 会话列表归哪个窗格：选中的是对话就是它，否则取本标签的第一个对话 */
  const sidePane = (activeTab?.panes.find((p) => p.key === activeTab.activePane && p.kind === "chat") ?? activeTab?.panes.find((p) => p.kind === "chat"))?.key;
  const onDesktop = activeTab?.panes.find((p) => p.key === activeTab.activePane)?.kind === "desktop";

  // 全局快捷键（捕获阶段，抢在 xterm 之前）：只用 F 键 / Ctrl+Alt / Ctrl+Shift / Alt+方向 这类不占 shell 的组合
  const globalKeys = useRef<(e: KeyboardEvent) => boolean>(() => false);
  globalKeys.current = (e) => {
    const mod = modKey(e);
    const k = e.key.toLowerCase();
    const typing = e.target instanceof HTMLElement && /^(INPUT|TEXTAREA)$/.test(e.target.tagName) && !e.target.closest(".xterm");
    const step = (d: number) => {
      if (!tabs.length) return;
      const i = tabs.findIndex((t) => t.key === activeKey);
      activate(tabs[(i + d + tabs.length) % tabs.length].key);
      setPage("workspace");
    };
    if ((mod && e.shiftKey && !e.altKey && k === "a") || e.key === "F1") setShowKeys(true);
    else if (mod && e.altKey && k === "s") setPage("settings");
    else if (e.ctrlKey && e.key === "Tab") step(e.shiftKey ? -1 : 1);
    else if (e.altKey && !mod && !e.shiftKey && !typing && (e.key === "ArrowRight" || e.key === "ArrowLeft")) step(e.key === "ArrowRight" ? 1 : -1);
    else if (mod && e.key === "F4" && activeKey) closeTab(activeKey);
    else if (mod && e.shiftKey && !e.altKey && k === "t") reopenTab();
    else if (e.altKey && e.key === "F12" && activeTab) openTab(activeTab.host);
    // 对话窗格里的 Ctrl+Alt+N 由对话自己处理（换新会话），这里只管其它地方：开新对话标签
    else if (mod && e.altKey && k === "n" && activeTab?.host.claude && !(e.target instanceof Element && e.target.closest(".chat-pane")))
      openTab(activeTab.host, undefined, "chat");
    else return false;
    return true;
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (globalKeys.current(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  const crumbs = [
    "cc-remote-station",
    { hosts: "主机", workspace: "工作区", toolbox: "MCP 工具箱", settings: "设置" }[page],
    ...(page === "workspace" && activeTab
      ? [`${activeTab.host.name} · ${kindName(activeTab.panes.find((p) => p.key === activeTab.activePane)?.kind)}`]
      : []),
  ];

  return (
    <div className="app-shell">
      <TitleBar crumbs={minimal ? crumbs.slice(0, 1) : crumbs} onToggleRail={minimal ? toggleRail : undefined} />
      <div className="app">
      <nav className={`rail ${railCollapsed ? "collapsed" : ""}`} aria-label="主导航">
        <div className="rail-brand" title={railCollapsed ? "cc-remote-station · 让云端 Claude 操作这台电脑" : undefined}>
          <Logo />
          <div className="rail-brand-text">
            <span className="brand">cc-remote-station</span>
            <span className="muted rail-tagline">让云端 Claude 操作这台电脑</span>
          </div>
        </div>
        {/* 放在顶部：和会话列表的收起按钮、对话工具栏的 ☰ 在同一高度，鼠标不用上下跑 */}
        <button
          className="rail-toggle"
          title={railCollapsed ? "展开导航" : "收起导航，给工作区让出空间"}
          aria-label={railCollapsed ? "展开导航" : "收起导航"}
          onClick={toggleRail}
        >
          <span className="fold-chip">{railCollapsed ? "»" : "«"}</span>
        </button>
        {navItem("hosts", "主机")}
        {navItem(
          "workspace",
          "工作区",
          <>
            {/* 一行放不下几个标：有待处理时只留它 */}
            {/* 标签数只在展开时显示：收起后它挂在图标角上，会被当成待处理的数量 */}
            {!needsTabs && !railCollapsed && tabs.length > 0 && <span className="rail-count" title={`打开了 ${tabs.length} 个标签`}>{tabs.length}</span>}
            {!needsTabs && !onboarding.hidden && onboarding.done < onboarding.total && (
              <span className="rail-count rail-onboard" title="上手清单进度；工作区没有标签时显示清单">
                上手 {onboarding.done}/{onboarding.total}
              </span>
            )}
            {needsTabs > 0 ? (
              <span className="rail-count rail-needs" title="有标签在等你处理（权限确认、提问或额度选项），点击跳过去，多个时轮流">
                <span className="rail-needs-text">待处理 </span>
                {needsTabs}
              </span>
            ) : (
              attention && <span className="tab-dot" title="有后台标签回答完了还没看" />
            )}
          </>,
        )}
        {navItem("toolbox", "MCP 工具箱", mcpError && <span className="mcp-dot error" title="有主机的端口映射建立失败" />)}
        {navItem(
          "settings",
          "设置",
          updater.info && (
            <span
              className="rail-count rail-update"
              title={`有新版本 v${updater.info.version}，点击查看`}
              onClick={(e) => {
                e.stopPropagation();
                setShowUpdate(true);
              }}
            >
              新版本
            </span>
          ),
        )}
        {minimal && !railCollapsed ? <div className="rail-sessions" ref={setSideSlot} /> : <div className="grow" />}
        {/* 霓虹主题这层不参与布局 */}
        <div className="rail-foot">
          {minimal && <div className="rail-quota" ref={setQuotaSlot} />}
          {updater.current && (
            <button
              className="rail-ver"
              title="当前版本，点击检查更新、查看版本记录"
              onClick={() => {
                setSettingsGroup("about");
                setPage("settings");
                updater.check();
              }}
            >
              v{updater.current}
            </button>
          )}
        </div>
      </nav>

      <main className="main">
        {error && (
          <div className="app-error">
            {error}
            <button className="icon" title="关闭" onClick={() => setError("")}>
              <Glyph c="×" />
            </button>
          </div>
        )}

        {page === "hosts" && (
          <HostsPage
            hosts={hosts}
            mcpStatus={mcpStatus}
            connStatus={hostConn}
            onAdd={() => setDialog({ kind: "host", host: null })}
            onImport={() => setDialog({ kind: "import" })}
            onEdit={(h) => setDialog({ kind: "host", host: h })}
            onDelete={remove}
            onTerminal={(h) => openTab(h)}
            onChat={(h) => openTab(h, undefined, "chat")}
            onDesktop={(h) => openTab(h, undefined, "desktop")}
            onSessions={(h) => setDialog({ kind: "tmux", host: h })}
            onSetupClaude={setupClaude}
            onTools={(h) => setDialog({ kind: "mcp", host: h, tab: "fwd" })}
          />
        )}

        {page === "toolbox" && (
          <McpPage
            group={mcpGroup}
            onGroup={setMcpGroup}
            access={access}
            onAccess={setAccess}
            onItemsChange={(items) => setAccess((a) => a && { ...a, toolbox: items })}
            hosts={hosts}
            status={mcpStatus}
            onHostTools={setupClaude}
            activityKey={activityKey}
          />
        )}

        {page === "settings" && (
          <SettingsPage
            group={settingsGroup}
            onGroup={setSettingsGroup}
            prefs={prefs}
            onSavePrefs={savePrefs}
            prefsError={prefsError}
            prefsUnsaved={prefsUnsaved}
            onReloadPrefs={loadPrefs}
            updater={updater}
            onShowUpdate={() => setShowUpdate(true)}
            onShortcuts={() => setShowKeys(true)}
          />
        )}

        {/* 工作区始终挂着，只是切到其他页时隐藏：卸载会断开所有终端和对话 */}
        <div className="workspace" style={{ display: page === "workspace" ? "flex" : "none" }}>
          <nav className="tabs">
            <div
              className="tab-strip"
              ref={tabStrip}
              // 标签多到溢出时，竖向滚轮转成横向滚动
              onWheel={(e) => {
                if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
              }}
            >
              {tabs.map((t) => {
                const running = t.panes.some((p) => runningPanes.has(p.key));
                const needs = t.panes.some((p) => needsPanes.has(p.key));
                const state = t.dormant ? "\n上次打开的，点击后才连接" : needs ? "\n在等你处理" : running ? "\nClaude 正在回答" : t.attention ? "\n回答完了，还没看" : "";
                return (
                <div
                  key={t.key}
                  data-key={t.key}
                  className={`tab ${t.key === activeKey ? "active" : ""} ${running ? "running" : ""} ${needs ? "needs" : ""} ${t.dormant ? "dormant" : ""} ${dragKey === t.key ? "dragging" : ""}`}
                  title={`${t.host.name}${t.title ? ` ▸ ${t.title}` : ""}${state}\n拖动可调整顺序，中键点击关闭`}
                  onPointerDown={(e) => {
                    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
                    drag.current = { key: t.key, x: e.clientX, moved: false };
                    // 挂在 window 上而不是 setPointerCapture：排序时 React 会挪动标签节点，挪动会让捕获失效
                    const end = () => {
                      window.removeEventListener("pointermove", dragMove);
                      window.removeEventListener("pointerup", end);
                      window.removeEventListener("pointercancel", end);
                      dragEnd();
                    };
                    window.addEventListener("pointermove", dragMove);
                    window.addEventListener("pointerup", end);
                    window.addEventListener("pointercancel", end);
                  }}
                  onClick={() => {
                    const dragged = drag.current?.moved;
                    drag.current = null;
                    if (!dragged) activate(t.key);
                  }}
                  // 中键关闭（和浏览器一致）；mousedown 拦掉中键自动滚动
                  onMouseDown={(e) => e.button === 1 && e.preventDefault()}
                  onAuxClick={(e) => e.button === 1 && closeTab(t.key)}
                  onContextMenu={(e) => tabMenu(e, t)}
                >
                  {needs ? <span className="tab-needs">?</span> : t.attention && <span className="tab-dot" />}
                  {running ? (
                    <span className="spinner tab-spinner" />
                  ) : (
                    // 用图标区分，省掉类型文字：小机器人 = 对话，显示器 = 远程桌面，>_ = 终端
                    <span className={`tab-kind ${t.panes[0].kind}`} title={kindName(t.panes[0].kind)}>
                      {t.panes[0].kind === "chat" ? <ChatIcon size={14} /> : t.panes[0].kind === "desktop" ? <DesktopIcon /> : minimal ? <TerminalIcon size={14} /> : ">_"}
                    </span>
                  )}
                  <span className="tab-title">
                    {t.title || t.host.name}
                    {t.panes.length > 1 && <span className="muted"> [{t.panes.length}]</span>}
                  </span>
                  <button
                    className="icon"
                    title="关闭标签"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(t.key);
                    }}
                  >
                    <Glyph c="×" />
                  </button>
                </div>
                );
              })}
              <div className="new-tab">
                <button ref={newTabBtn} className="icon" title="新建标签" onClick={() => setShowNewTab(!showNewTab)}>
                  <Glyph c="＋" />
                </button>
                {/* 挂到 body：标签栏是横向滚动区，菜单放里面会被裁成 36px 高 */}
                {showNewTab && (
                  <PopupMenu anchor={newTabBtn} onClose={() => setShowNewTab(false)}>
                    <div className="new-tab-menu">
                    {hosts.map((h) => (
                      <div key={h.id} className="menu-item new-tab-row" onMouseEnter={() => api.hostPreconnect(h.id)}>
                        <span className="grow">{h.name}</span>
                        {h.claude && (
                          <button className={minimal ? "" : "primary"} onClick={() => openTab(h, undefined, "chat")}>
                            对话
                          </button>
                        )}
                        <button className={h.claude || minimal ? "" : "primary"} onClick={() => openTab(h)}>
                          终端
                        </button>
                      </div>
                    ))}
                    {hosts.length === 0 && (
                      <div
                        className="menu-item muted"
                        onClick={() => setPage("hosts")}
                      >
                        还没有主机，先到「主机」页添加
                      </div>
                    )}
                    </div>
                  </PopupMenu>
                )}
              </div>
            </div>
            {activeTab && (
              <div className={`tab-tools${onDesktop ? " on-desktop" : ""}`}>
                {onDesktop && <div className="desktop-tools" ref={setDeskTools} />}
                <button className="act-btn" title="分屏：在当前窗格旁边开终端或对话、排成网格" onClick={(e) => splitMenu(e, activeTab, activeTab.activePane)}>
                  <i>{minimal ? <LineIcon name="split" /> : "⊞"}</i>
                  <span>分屏</span>
                </button>
                {/* 桌面里没有命令行可发 */}
                <div hidden={onDesktop}>
                  <button
                    ref={snippetsBtn}
                    className={`act-btn${showSnippets ? " on" : ""}`}
                    title="快捷命令：一键发送到当前终端，对话里则填进输入框（在「设置」里编辑）"
                    onClick={() => setShowSnippets((s) => !s)}
                  >
                    <i>{minimal ? <LineIcon name="bolt" /> : "⚡"}</i>
                    <span>快捷命令</span>
                  </button>
                  {showSnippets && (
                    <PopupMenu anchor={snippetsBtn} onClose={() => setShowSnippets(false)}>
                      {prefs.snippets.map((s) => (
                        <div key={s.id} className="menu-item" onClick={() => sendSnippet(s.command, s.run)}>
                          <span>{s.name}</span>
                          <code className="muted">{s.command}</code>
                        </div>
                      ))}
                      {prefs.snippets.length === 0 && <div className="menu-item muted">还没有快捷命令</div>}
                      <div
                        className="menu-item menu-foot"
                        onClick={() => {
                          setShowSnippets(false);
                          setSettingsGroup("snippets");
                          setPage("settings");
                        }}
                      >
                        管理快捷命令…
                      </div>
                    </PopupMenu>
                  )}
                </div>
              </div>
            )}
          </nav>
          <div className="panes">
            {bodies.filter((t) => !t.dormant).map((t) => {
              const { rects, dividers } = measure(t.layout);
              const multi = t.panes.length > 1;
              const zoomed = multi && t.zoomed;
              return (
              <div key={t.key} className={`tab-body${multi ? " multi" : ""}`} style={{ display: t.key === activeKey ? "block" : "none" }}>
                {t.panes.map((p, idx) => (
                  // 窗格按打开顺序平铺渲染，位置只靠样式定：重新排列时节点不动，终端和对话不会重建
                  // 外层始终包一层：只在多窗格时显示标题栏，包装结构不变，终端不会因为出现标题栏而重建
                  <div
                    key={p.key}
                    className={`pane-slot ${p.key === t.activePane ? "focused" : ""}`}
                    style={
                      zoomed && p.key === t.activePane
                        ? { inset: 0 }
                        : { ...rectStyle(rects.get(p.key)!), visibility: zoomed ? "hidden" : undefined }
                    }
                  >
                    {multi && (
                      <div
                        className="pane-bar"
                        onMouseDown={() => t.activePane !== p.key && patchTab(t.key, { activePane: p.key })}
                        onPointerDown={(e) => !zoomed && paneDrag.start(e, t.key, t.layout, p.key)}
                        onDoubleClick={(e) => !(e.target as HTMLElement).closest("button") && toggleZoom(t.key, p.key)}
                        onAuxClick={(e) => e.button === 1 && askClosePane(t, p)}
                        onContextMenu={(e) => splitMenu(e, t, p.key)}
                        title="拖到别的窗格上重新排列，双击放大 / 还原，中键点击关闭"
                      >
                        <span className="pane-bar-kind">{p.kind === "desktop" ? <DesktopIcon size={14} /> : minimal ? null : p.kind === "chat" ? "◆" : "▸"} {kindName(p.kind)}</span>
                        <span className="pane-bar-index">#{idx + 1}</span>
                        <div className="grow" />
                        <button className="icon pane-bar-extra" title="分屏" onClick={(e) => splitMenu(e, t, p.key)}>
                          <Glyph c="⊞" />
                        </button>
                        <button className="icon pane-bar-extra" title={zoomed ? "还原" : "放大这个窗格"} onClick={() => toggleZoom(t.key, p.key)}>
                          <Glyph c={zoomed ? "❐" : "□"} />
                        </button>
                        <button
                          className="icon pane-close"
                          title={p.kind ? `关闭这个${kindName(p.kind)}窗格` : kbd("关闭这个终端窗格（Ctrl+Shift+W）")}
                          onClick={() => askClosePane(t, p)}
                        >
                          <Glyph c="✕" />
                        </button>
                      </div>
                    )}
                  {p.kind === "chat" ? (
                    <ChatView
                      key={p.key}
                      host={t.host}
                      visible={page === "workspace" && t.key === activeKey}
                      focused={p.key === t.activePane}
                      onFocus={() => t.activePane !== p.key && patchTab(t.key, { activePane: p.key })}
                      sideSlot={t.key === activeKey && p.key === sidePane ? sideSlot : null}
                      quotaSlot={t.key === activeKey && p.key === sidePane ? quotaSlot : null}
                      onToggleRail={toggleRail}
                      onReveal={() => setPage("workspace")}
                      title={p.title}
                      onTitle={(title) => patchTab(t.key, (tab) => ({ title, panes: tab.panes.map((x) => (x.key === p.key ? { ...x, title } : x)) }))}
                      onAttention={() => (t.key !== activeKey || page !== "workspace") && patchTab(t.key, { attention: true })}
                      onRunning={(on) => setPaneRunning(p.key, on)}
                      onNeeds={(on) => setPaneNeeds(p.key, on)}
                      onConn={(st) => setConn(p.key, t.host.id, st)}
                      initialSession={p.chatSession}
                      initialDir={p.chatDir}
                      onNewChat={(dir) => openTab(t.host, undefined, "chat", undefined, undefined, dir)}
                      initialFork={p.chatFork}
                      initialInput={p.chatPrompt}
                      onFork={(f) => openTab(t.host, undefined, "chat", undefined, undefined, undefined, f)}
                      onSession={(chatId, last) => setPaneChatId(t.key, p.key, chatId, last)}
                      onQueued={(n) => (n ? queuedPanes.current.set(p.key, n) : queuedPanes.current.delete(p.key))}
                      onControl={(ctl) => (ctl ? controls.current.set(p.key, ctl) : controls.current.delete(p.key))}
                      onWarming={(warmIds) => patchTab(t.key, (tab) => ({ panes: tab.panes.map((x) => (x.key === p.key ? { ...x, warmIds } : x)) }))}
                      onOpenSession={(s, newTab) => openChatSession(t.host, p.key, s, newTab)}
                      onResumeInTerminal={(s) => resumeInTerminal(t, p.key, s)}
                      onRunInTerminal={(cmd) => openTab(t.host, undefined, undefined, undefined, cmd)}
                      onEditHost={() => setDialog({ kind: "host", host: t.host })}
                    />
                  ) : p.kind === "desktop" ? (
                    <DesktopView
                      key={p.key}
                      host={t.host}
                      visible={page === "workspace" && t.key === activeKey}
                      focused={p.key === t.activePane}
                      onFocus={() => t.activePane !== p.key && patchTab(t.key, { activePane: p.key })}
                      onConn={(st) => setConn(p.key, t.host.id, st)}
                      onRunInTerminal={(cmd) => openTab(t.host, undefined, undefined, undefined, cmd)}
                      onEditHost={() => setDialog({ kind: "host", host: t.host })}
                      tools={deskTools}
                    />
                  ) : (
                    <TerminalView
                      key={p.key}
                      host={t.host}
                      paneKey={p.key}
                      session={p.session}
                      command={p.command}
                      visible={page === "workspace" && t.key === activeKey}
                      focused={p.key === t.activePane}
                      prefs={prefs.terminal}
                      onTitle={(title) => p.key === t.activePane && patchTab(t.key, { title })}
                      onAttention={() => (t.key !== activeKey || page !== "workspace") && patchTab(t.key, { attention: true })}
                      onRunning={(on) => setPaneRunning(p.key, on)}
                      onNeeds={(on) => setPaneNeeds(p.key, on)}
                      onFocus={() => t.activePane !== p.key && patchTab(t.key, { activePane: p.key })}
                      onSplit={(dir) => splitPane(t.key, dir, undefined, p.key)}
                      onClose={() => closePane(t, p.key)}
                      onClosed={p.resumedId ? (done) => terminalClosed(t.host.id, p.resumedId!, done) : undefined}
                      onControl={(ctl) => (ctl ? controls.current.set(p.key, ctl) : controls.current.delete(p.key))}
                      onConn={(st) => setConn(p.key, t.host.id, st)}
                      onEditHost={() => setDialog({ kind: "host", host: t.host })}
                    />
                  )}
                  </div>
                ))}
                {multi && !zoomed && (
                  <PaneDividers dividers={dividers} onRatio={(path, ratio) => patchTab(t.key, (x) => ({ layout: setRatio(x.layout, path, ratio) }))} />
                )}
                {paneDrag.layer(t.key)}
              </div>
              );
            })}
            {!activeTab && (
              <div className="placeholder launchpad-bg">
                <Launchpad
                  hosts={hosts}
                  mcpStatus={mcpStatus}
                  connStatus={hostConn}
                  onboarding={onboarding}
                  onImport={() => setDialog({ kind: "import" })}
                  onTerminal={(h) => openTab(h)}
                  onChat={(h, s) => (s ? void openChatSession(h, "", s, true) : openTab(h, undefined, "chat"))}
                  onAllHosts={() => setPage("hosts")}
                  onAddHost={() => setDialog({ kind: "host", host: null })}
                  onToolbox={() => setPage("toolbox")}
                  onTry={(h) => openTab(h, undefined, "chat", undefined, undefined, undefined, undefined, TRY_LOCAL_PROMPT)}
                  onShortcuts={() => setShowKeys(true)}
                  settings={access}
                  activityKey={activityKey}
                  onMcp={(g) => {
                    setMcpGroup(g);
                    setPage("toolbox");
                  }}
                />
              </div>
            )}
          </div>
        </div>
      </main>

      <ModalHost />
      <SshPromptHost />
      <CommandConfirmHost />
      {!showUpdate && updater.info && <UpdateToast info={updater.info} onShow={() => setShowUpdate(true)} />}
      {showUpdate && updater.info && <UpdateDialog info={updater.info} openTabs={tabs.length} onClose={() => setShowUpdate(false)} />}
      <TooltipLayer />
      <ContextMenuHost />
      {showKeys && <ShortcutsPanel onClose={() => setShowKeys(false)} />}
      {dialog?.kind === "tmux" && (
        <TmuxDialog
          host={dialog.host}
          onAttach={(name) => {
            openTab(dialog.host, name);
            setDialog(null);
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "mcp" && access && (
        <HostMcpDialog
          host={dialog.host}
          settings={access}
          status={mcpStatus.get(dialog.host.id)}
          initialTab={dialog.tab}
          onHostSaved={() => reload()}
          onClose={() => setDialog(null)}
          onManage={() => {
            setDialog(null);
            setMcpGroup("tools");
            setPage("toolbox");
          }}
        />
      )}
      {dialog?.kind === "import" && (
        <ImportDialog
          hosts={hosts}
          onDone={(added) => {
            // 先合入已提交的记录再关弹窗：列表刷新回来前重开导入，这批也已算「已存在」，不会再被预选提交
            addHosts(added);
            setDialog(null);
            reload();
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "host" && (
        <HostForm
          initial={dialog.host}
          hosts={hosts}
          onCancel={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            reload();
          }}
          onCommitted={reload}
        />
      )}
      </div>
    </div>
  );
}
