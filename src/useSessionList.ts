import { useEffect, useMemo, useRef, useState } from "react";
import { api, ChatSession } from "./api";
import { basename, cacheSessions, cachedSessions, loadTitles, TITLES_EVENT, TITLES_KEY } from "./chatShared";
import { SESSIONS_KEY } from "./chatConfig";
import { STALE } from "./RefreshButton";

/** 从云端删掉的会话（主机 + 会话 id，复制过历史的两台主机会有相同的 id）→ 删除时间：
 *  删除之前就发出的读取回来时还带着它，要滤掉（各窗格共用） */
const deletedAt = new Map<string, number>();
export const sessionDeleted = (hostId: string, id: string) => void deletedAt.set(`${hostId} ${id}`, Date.now());
/** 去掉 since 及之后删除的；之后才发出的读取以云端为准 */
const alive = (hostId: string, list: ChatSession[], since: number) => list.filter((s) => (deletedAt.get(`${hostId} ${s.sessionId}`) ?? -1) < since);

/**
 * 左侧历史会话列表：按目录读取（先显示本机缓存）、过滤分组、本机重命名（跨窗格同步）、/resume 选择框的候选。
 * 打开、切换、删除会话牵动整个窗格，留在 ChatView
 */
export function useSessionList(o: {
  hostId: string;
  hostDir: string | null | undefined;
  startDir: string;
  sessionId: string | null;
  /** 切会话时 switchTo 先改它、界面后刷新：跨窗格重命名的回调按它认当前会话 */
  sessionIdRef: { current: string | null };
  cwd: string;
  onTitle: (title: string) => void;
  /** 读取失败（还没连上时并进连接失败卡片，连上后插一行错误） */
  onError: (e: unknown) => void;
}) {
  const { hostId, cwd } = o;
  const [sessions, setSessions] = useState<ChatSession[] | null>(null);
  // 事件回调是启动进程时的闭包，读列表要走 ref
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const { sessionIdRef } = o;
  /** 新对话第一轮结束后补读过列表的会话（每个会话只补一次） */
  const listedFor = useRef<string | null>(null);
  const [sessionsFailed, setSessionsFailed] = useState(false);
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
  const [listDir, setListDir] = useState(o.startDir);
  const [allDirs, setAllDirs] = useState(false);
  /** 云端 Claude 最近用过的目录（目录下拉的建议）；还在读为 null */
  const [recentDirs, setRecentDirs] = useState<string[] | null>(null);
  /** 最近一次读取的条件，刷新、删除后按它重读；序号用来丢弃过时的响应 */
  const listQuery = useRef<{ dir: string | null; seq: number }>({ dir: o.startDir, seq: 0 });
  const [titles, setTitles] = useState<Record<string, string>>(loadTitles);
  const [sessionFilter, setSessionFilter] = useState("");
  /** /resume 的会话选择框：q 为过滤关键词 */
  const [picker, setPicker] = useState<{ q: string; index: number } | null>(null);
  /** 正在播放删除动画的会话 */
  const [removing, setRemoving] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    api
      .chatDirs(hostId)
      .then(setRecentDirs)
      .catch(() => setRecentDirs([]));
  }, []);

  /** 读历史会话：dir 为 null 时读全部目录；不传则按上次的条件重读。
   *  给刷新按钮的结果是个函数，到它真正提示时再判断：那时已换过目录就是 STALE（不提示） */
  const loadSessions = (dir: string | null = listQuery.current.dir) => {
    const seq = listQuery.current.seq + 1;
    const since = Date.now();
    listQuery.current = { dir, seq };
    // 重命名只存本机，刷新时也重读一次（兜底：万一错过了其他窗格的广播）
    setTitles(loadTitles());
    // 先显示上次的列表，云端结果回来再替换（高延迟链路上要等好几个来回）
    const cached = cachedSessions(hostId, dir);
    setSessions(cached && alive(hostId, cached, 0));
    return api
      .chatSessions(hostId, dir)
      .then((all) => {
        if (listQuery.current.seq !== seq) return;
        const list = alive(hostId, all, since);
        setSessions(list);
        setSessionsFailed(false);
        cacheSessions(hostId, dir, list);
        return `> 已刷新 · ${list.length} 个会话`;
      })
      .catch((e) => {
        if (listQuery.current.seq !== seq) return;
        setSessions([]);
        setSessionsFailed(true);
        o.onError(e);
        return false as const;
      })
      .then((r) => () => (listQuery.current.seq !== seq ? STALE : r));
  };

  /** 左侧切换目录：只看这个目录的会话 */
  const showDir = (dir: string) => {
    const d = dir.trim() || "~";
    setListDir(d);
    setAllDirs(false);
    if (d !== listQuery.current.dir) loadSessions(d);
  };

  /** 打开 /resume 选择框（Ctrl+E 同） */
  const openPicker = (q: string) => {
    setPicker({ q, index: 0 });
    if (sessions === null) loadSessions();
  };

  /** 从列表里拿掉一个会话（删除后，不重扫） */
  const dropSession = (sessionId: string) =>
    setSessions((list) => {
      if (!list) return list;
      const next = list.filter((x) => x.sessionId !== sessionId);
      cacheSessions(hostId, listQuery.current.dir, next);
      return next;
    });

  /** 会话列表里就地重命名：value 为空恢复原标题 */
  const renameSession = (id: string, value: string) => {
    const title = value.trim();
    // 以本机存的最新一份为准：其他窗格可能改过别的会话，不能用本窗格的旧副本覆盖
    const next = { ...loadTitles() };
    if (title) next[id] = title;
    else delete next[id];
    setTitles(next);
    // 改的是当前打开的会话：标签名跟着变
    if (id === o.sessionId) o.onTitle(title || basename(cwd));
    try {
      localStorage.setItem(TITLES_KEY, JSON.stringify(next));
    } catch {
      // 存不下就只在本次运行里生效
    }
    // 通知其他对话窗格（同主机、别的主机都一样，标题按会话 id 存）
    window.dispatchEvent(new CustomEvent(TITLES_EVENT, { detail: { id, title, titles: next } }));
  };

  // 别的窗格重命名了会话：列表跟着变；改的正是本窗格打开的会话时，标签名也跟着变
  const onTitleRef = useRef(o.onTitle);
  onTitleRef.current = o.onTitle;
  useEffect(() => {
    const onRenamed = (e: Event) => {
      const d = (e as CustomEvent<{ id: string; title: string; titles: Record<string, string> }>).detail;
      setTitles(d.titles);
      if (d.id === sessionIdRef.current) onTitleRef.current(d.title || basename(cwd));
    };
    window.addEventListener(TITLES_EVENT, onRenamed);
    return () => window.removeEventListener(TITLES_EVENT, onRenamed);
  }, [cwd]);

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
    () => [...new Set([o.hostDir, ...(recentDirs ?? [])].filter((d): d is string => !!d))].map((d) => ({ value: d })),
    [o.hostDir, recentDirs],
  );

  /** /resume 选择框里的候选：按标题（含本机重命名）和目录过滤，列表本身已按时间倒序 */
  const pickerItems = useMemo(() => {
    if (!picker) return [];
    const q = picker.q.trim().toLowerCase();
    return (sessions ?? []).filter((s) => !q || `${titles[s.sessionId] ?? s.title} ${s.cwd}`.toLowerCase().includes(q)).slice(0, 50);
  }, [picker?.q, sessions, titles]);

  return {
    sessions,
    sessionsRef,
    listedFor,
    sessionsFailed,
    showSessions,
    setShowSessions,
    listDir,
    setListDir,
    allDirs,
    setAllDirs,
    recentDirs,
    listQuery,
    titles,
    sessionFilter,
    setSessionFilter,
    picker,
    setPicker,
    pickerItems,
    removing,
    setRemoving,
    loadSessions,
    showDir,
    openPicker,
    dropSession,
    renameSession,
    grouped,
    dirOptions,
  };
}
