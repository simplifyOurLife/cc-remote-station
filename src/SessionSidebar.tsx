/** 对话窗格左侧的历史会话列表，以及 /resume 的会话选择框 */
import { useState } from "react";
import { Glyph, LineIcon } from "./LineIcon";
import { ChatSession, resumeCommand } from "./api";
import { ago, basename } from "./chatShared";
import { openMenu } from "./ContextMenu";
import { copyText } from "./copy";
import { hostDateTime, HostTz, tzLabel } from "./hostTime";
import { Loading } from "./Loading";
import { kbd } from "./platform";
import { RefreshButton } from "./RefreshButton";
import { Combo } from "./Select";
import { useMinimal } from "./theme";

export function SessionSidebar(p: {
  listDir: string;
  onListDir: (v: string) => void;
  dirOptions: { value: string }[];
  dirsLoading: boolean;
  /** 切到这个目录的会话 */
  onShowDir: (dir: string) => void;
  /** inPlace：Shift+点击，在本窗格开始 */
  onNewChat: (inPlace: boolean) => void;
  filter: string;
  onFilter: (v: string) => void;
  sessions: ChatSession[] | null;
  failed: boolean;
  allDirs: boolean;
  /** 按目录分组、已按过滤词筛过的会话 */
  grouped: [string, ChatSession[]][];
  activeId: string | null;
  loadingId: string | null;
  removing: Set<string>;
  titles: Record<string, string>;
  tz: HostTz | null;
  onOpen: (s: ChatSession, newTab: boolean, careful?: boolean) => void;
  onResumeInTerminal: (s: ChatSession) => void;
  /** value 为空表示恢复原标题 */
  onRename: (id: string, value: string) => void;
  onDelete: (s: ChatSession) => void;
  onRefresh: () => void;
  onAllDirs: () => void;
  onClose: () => void;
}) {
  const minimal = useMinimal();
  /** 正在就地重命名的会话（WebView 里的 prompt() 不可靠，改成列表内输入框） */
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const commitRename = () => {
    if (!renaming) return;
    setRenaming(null);
    p.onRename(renaming.id, renaming.value);
  };
  const title = (s: ChatSession) => p.titles[s.sessionId] ?? s.title;
  const total = p.grouped.reduce((n, [, list]) => n + list.length, 0);
  const startRename = (s: ChatSession) => setRenaming({ id: s.sessionId, value: title(s) });
  /** 行内按钮：不触发整行的打开 */
  const act = (fn: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation();
    fn();
  };

  return (
    <aside className="chat-sessions">
      <div className="chat-sessions-head">
        <div className="cs-title">
          <b>历史会话</b>
          <small>SESSION LOG</small>
        </div>
        {p.sessions && (
          <span className="cs-count" title={p.allDirs ? "全部目录的会话数" : "这个目录的会话数"}>
            {String(total).padStart(2, "0")}
          </span>
        )}
        <button className="fold-btn" title="收起会话列表，给对话让出空间（工具栏的 ☰ 可再展开）" aria-label="收起会话列表" onClick={p.onClose}>
          <span className="fold-chip">«</span>
        </button>
      </div>
      <div className="chat-new">
        <Combo
          value={p.listDir}
          onChange={(v) => {
            p.onListDir(v);
            // 从建议里选中就立即切换；手动输入的等失焦再读
            if (p.dirOptions.some((o) => o.value === v)) p.onShowDir(v);
          }}
          onBlur={p.onShowDir}
          options={p.dirOptions}
          loading={p.dirsLoading ? "正在读取最近用过的目录" : undefined}
          placeholder="工作目录，如 ~/project"
          title="只显示这个目录的历史会话，「新对话」也在这个目录开始"
        />
        <button
          className={minimal ? "new-chat" : "primary"}
          onClick={(e) => p.onNewChat(e.shiftKey)}
          title={"在这里选的工作目录开始新对话。\n本窗格已有对话时新开一个对话标签，当前对话不受影响；按住 Shift 点击则在本窗格开始（会结束当前对话进程）"}
        >
          {minimal && <LineIcon name="plus" size={18} />}
          新对话
        </button>
      </div>
      <input value={p.filter} onChange={(e) => p.onFilter(e.target.value)} placeholder="搜索会话" />
      {/* 对列表的操作放在列表上方，不和左下角的额度挨着，免得「刷新」被当成刷新额度 */}
      <div className="row chat-list-head">
        {minimal && <span>{p.allDirs ? "全部目录" : "最近会话"}</span>}
        <div className="grow" />
        <RefreshButton icon={minimal} className={minimal ? "" : "link"} title="刷新会话列表" onClick={p.onRefresh} />
        <button
          className={minimal ? `icon${p.allDirs ? " on" : ""}` : "link"}
          title={p.allDirs ? "只看当前目录" : "查看全部目录（扫一遍所有目录最近的会话，会慢一些）"}
          aria-pressed={p.allDirs}
          onClick={() => (p.allDirs ? p.onShowDir(p.listDir) : p.onAllDirs())}
        >
          {minimal ? <LineIcon name="folders" /> : p.allDirs ? "只看当前目录" : "查看全部目录"}
        </button>
      </div>
      <div className="chat-session-list">
        {p.sessions === null && <Loading text={p.allDirs ? "正在读取全部历史会话" : "正在读取这个目录的会话"} />}
        {p.sessions?.length === 0 &&
          (p.failed ? (
            <p className="sessions-failed">
              <b><Glyph c="✕" icon="warn" size={14} /></b> 会话列表读取失败{" "}
              <button className="link" onClick={p.onRefresh}>
                重试
              </button>
            </p>
          ) : (
            <p className="muted">{p.allDirs ? "还没有历史会话" : "这个目录下还没有历史会话"}</p>
          ))}
        {p.grouped.map(([c, list]) => (
          <div key={c}>
            {p.allDirs && (
              <div className="group-head" title={c}>
                <span>{basename(c)}</span>
                <i>{list.length}</i>
              </div>
            )}
            {list.map((s) => (
              <div
                key={s.sessionId}
                className={`chat-session ${s.sessionId === p.activeId ? "active" : ""} ${s.sessionId === p.loadingId ? "loading" : ""} ${
                  p.removing.has(s.sessionId) ? "removing" : ""
                }`}
                onClick={(e) => p.onOpen(s, e.ctrlKey || e.metaKey)}
                // 中键：新标签打开（按下时拦掉浏览器的自动滚动）
                onMouseDown={(e) => e.button === 1 && e.preventDefault()}
                onAuxClick={(e) => e.button === 1 && p.onOpen(s, true)}
                onContextMenu={(e) =>
                  openMenu(e, [
                    { label: "打开", onClick: () => p.onOpen(s, false, false) },
                    { label: "在新标签打开", hint: kbd("Ctrl+点击"), onClick: () => p.onOpen(s, true) },
                    { label: "在终端中继续", hint: "claude --resume", onClick: () => p.onResumeInTerminal(s) },
                    { label: "复制恢复命令", onClick: () => copyText(resumeCommand(s), "恢复命令") },
                    "sep",
                    { label: "重命名", onClick: () => startRename(s) },
                    { label: "删除", danger: true, onClick: () => p.onDelete(s) },
                  ])
                }
                title={`${title(s)}\n${kbd("中键或 Ctrl+点击")}：在新标签打开`}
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
                    {title(s)}
                    {s.sessionId === p.loadingId && <span className="spinner" aria-label="正在载入" />}
                  </div>
                )}
                <div className="row chat-session-meta">
                  <span className="chat-session-time grow" title={minimal ? `${hostDateTime(s.mtime, p.tz)}（${tzLabel(p.tz)}）` : tzLabel(p.tz)}>
                    {minimal ? ago(s.mtime) : hostDateTime(s.mtime, p.tz)}
                  </span>
                  <span className="chat-session-actions">
                    <button className="icon" title="在新标签打开" onClick={act(() => p.onOpen(s, true))}>
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
                      </svg>
                    </button>
                    <button className="icon" title="在终端中继续（新开终端标签执行 claude --resume）" onClick={act(() => p.onResumeInTerminal(s))}>
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M4 5h16v14H4zM7 9l3 3-3 3M12 15h5" />
                      </svg>
                    </button>
                    <button className="icon" title="重命名" onClick={act(() => startRename(s))}>
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4" />
                      </svg>
                    </button>
                    <button className="icon del" title="删除" onClick={act(() => p.onDelete(s))}>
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
    </aside>
  );
}

/** /resume 的会话选择框：↑↓ 选择，Enter 继续，Esc 关闭 */
export function SessionPicker(p: {
  q: string;
  index: number;
  onChange: (v: { q: string; index: number }) => void;
  items: ChatSession[];
  loading: boolean;
  titles: Record<string, string>;
  tz: HostTz | null;
  onPick: (s: ChatSession) => void;
  onClose: () => void;
}) {
  const n = p.items.length;
  return (
    <div className="pane-overlay" onMouseDown={(e) => e.target === e.currentTarget && p.onClose()}>
      <div className="dialog session-picker">
        <h3>继续哪个会话</h3>
        <input
          autoFocus
          value={p.q}
          placeholder="按标题或目录过滤（↑↓ 选择，Enter 继续，Esc 关闭）"
          onChange={(e) => p.onChange({ q: e.target.value, index: 0 })}
          onKeyDown={(e) => {
            // 输入法组词中的 Enter、方向键交给输入法
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Escape") p.onClose();
            else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n) {
              e.preventDefault();
              const delta = e.key === "ArrowDown" ? 1 : -1;
              p.onChange({ q: p.q, index: (p.index + delta + n) % n });
            } else if (e.key === "Enter" && n) {
              p.onPick(p.items[p.index % n]);
            }
          }}
        />
        <div className="picker-list">
          {p.loading && <Loading text="正在读取历史会话" />}
          {!p.loading && n === 0 && <p className="muted">没有匹配的会话</p>}
          {p.items.map((s, i) => (
            <div
              key={s.sessionId}
              className={`menu-item ${i === p.index % n ? "selected" : ""}`}
              onMouseEnter={() => p.onChange({ q: p.q, index: i })}
              onClick={() => p.onPick(s)}
            >
              <span className="picker-title">{p.titles[s.sessionId] ?? s.title}</span>
              <span className="muted menu-hint">
                {basename(s.cwd)} · {hostDateTime(s.mtime, p.tz)}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
