import { useEffect, useRef, useState } from "react";
import { api, ChatSession, ConnState, forwardState, Host, McpHostStatus } from "./api";
import { Checklist } from "./Checklist";
import { bayState } from "./HostsPage";
import { Logo } from "./Logo";
import { Step } from "./onboarding";
import { kbd } from "./platform";
import { PopupMenu } from "./PopupMenu";

const MAX_HOSTS = 6;
const MAX_RECENT = 8;
const JACK_MS = 380;

interface Recent extends ChatSession {
  host: Host;
}

/** 从对话页的会话列表缓存（ccws.sessionList.<主机>.<目录>）里挑最近的会话，跨主机、按修改时间排 */
function recentSessions(hosts: Host[]): Recent[] {
  const seen = new Map<string, Recent>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i) ?? "";
      const host = hosts.find((h) => key.startsWith(`ccws.sessionList.${h.id}.`));
      if (!host) continue;
      const list: ChatSession[] = JSON.parse(localStorage.getItem(key) ?? "[]") ?? [];
      for (const s of list) {
        const k = `${host.id}/${s.sessionId}`;
        if (!seen.has(k)) seen.set(k, { ...s, host });
      }
    }
  } catch {
    // 缓存读不了就不显示最近对话
  }
  return [...seen.values()].sort((a, b) => b.mtime - a.mtime).slice(0, MAX_RECENT);
}

/** 用户改过的会话名（和对话页共用 ccws.sessionTitles） */
function customTitles(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem("ccws.sessionTitles") ?? "{}") ?? {};
  } catch {
    return {};
  }
}

function ago(mtime: number) {
  const s = Math.max(0, Date.now() / 1000 - mtime);
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} 天前`;
  return new Date(mtime * 1000).toLocaleDateString();
}

/**
 * 工作区没有标签时的启动台：左栏「接着聊」是主角，右栏是紧凑的主机芯片（和主机页同一套状态）。
 * 品红实心按钮整页只有「＋ 新对话」；上手清单完成后收成标题下的一行。
 */
export function Launchpad({
  hosts,
  mcpStatus,
  connStatus,
  onboarding,
  onTerminal,
  onChat,
  onAllHosts,
  onAddHost,
  onImport,
  onToolbox,
  onTry,
  onShortcuts,
}: {
  /** 上手清单「试一试」：在这台主机上开新对话并预填一句 */
  onTry: (h: Host) => void;
  hosts: Host[];
  mcpStatus: Map<string, McpHostStatus>;
  /** 各主机终端 / 对话窗格的连接状态 */
  connStatus: Map<string, ConnState>;
  onboarding: { steps: Step[]; done: number; total: number; hidden: boolean };
  onTerminal: (h: Host) => void;
  /** session 为空开新对话，否则接着这个会话 */
  onChat: (h: Host, session?: ChatSession) => void;
  onAllHosts: () => void;
  onAddHost: () => void;
  onImport: () => void;
  onToolbox: () => void;
  onShortcuts: () => void;
}) {
  const recent = recentSessions(hosts);
  const titles = customTitles();
  // 最近用过的主机排前面
  const lastUsed = (h: Host) => Math.max(0, ...recent.filter((r) => r.host.id === h.id).map((r) => r.mtime));
  const shown = [...hosts].sort((a, b) => lastUsed(b) - lastUsed(a)).slice(0, MAX_HOSTS);
  const claudeHosts = hosts.filter((h) => h.claude);
  const tryHost = claudeHosts.find((h) => h.mcp) ?? claudeHosts[0];
  const fresh = hosts.length === 0;
  const finished = onboarding.done === onboarding.total;
  const optional = onboarding.steps.filter((s) => s.optional);
  const [showGuide, setShowGuide] = useState(false);
  const [pick, setPick] = useState(false);
  const [jacking, setJacking] = useState<string | null>(null);
  const newBtn = useRef<HTMLButtonElement>(null);
  // 最近用过的那台大概率马上要用：先连上；其余的鼠标移上去再连
  const top = shown[0] && lastUsed(shown[0]) > 0 ? shown[0].id : null;
  useEffect(() => {
    if (top) api.hostPreconnect(top);
  }, [top]);

  // 双击主机接入：装了 Claude 开对话，否则开终端；先播一下接入动画
  const jackIn = (h: Host) => {
    const open = () => (h.claude ? onChat(h) : onTerminal(h));
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return open();
    setJacking(h.id);
    setTimeout(() => {
      setJacking(null);
      open();
    }, JACK_MS);
  };

  const newChat = () => (claudeHosts.length === 1 ? onChat(claudeHosts[0]) : setPick(!pick));

  const guide = !onboarding.hidden && (!finished || showGuide) && (
    <Checklist {...onboarding} initialOpen={finished || undefined} hosts={hosts} onAddHost={onAddHost} onImport={onImport} onTerminal={onTerminal} onToolbox={onToolbox} onTry={() => tryHost && onTry(tryHost)} />
  );

  return (
    <div className="launchpad">
      <header className="launchpad-head">
        <Logo size={40} />
        <div className="launchpad-title">
          <h2>{fresh ? "欢迎使用 cc-remote-station" : "开始工作"}</h2>
          {/* 新用户阶段把卖点说清楚；上手完成后不再占地方 */}
          {!finished && <p className="muted">让云端 Claude 操作你的电脑：读写本机文件、执行命令、用剪贴板，全程走 SSH，权限由你决定。</p>}
        </div>
        <span className="grow" />
        {claudeHosts.length > 0 && (
          <button ref={newBtn} className="primary launchpad-new" title={kbd("Ctrl+Alt+N")} onClick={newChat}>
            ＋ 新对话
          </button>
        )}
        {pick && (
          <PopupMenu anchor={newBtn} onClose={() => setPick(false)}>
            {claudeHosts.map((h) => (
              <div
                key={h.id}
                className="menu-item"
                onMouseEnter={() => api.hostPreconnect(h.id)}
                onClick={() => {
                  setPick(false);
                  onChat(h);
                }}
              >
                <span className="grow">{h.name}</span>
                <span className="muted menu-hint">{h.host}</span>
              </div>
            ))}
          </PopupMenu>
        )}
      </header>
      {fresh && <p className="muted launchpad-sub">在云主机上跑 Claude Code，用本机的文件和工具。按下面的清单一步步来。</p>}
      {!onboarding.hidden && finished && (
        <div className="launchpad-sub launchpad-onboard">
          <span className="ok">✓ 上手完成</span>
          <button className="link" onClick={() => setShowGuide(!showGuide)}>
            {showGuide ? "收起清单" : <>可选：<b>{optional.length > 1 ? "把本机能力交给云端 Claude" : "让云端 Claude 在本机执行命令"}</b>（{optional.filter((s) => s.done).length}/{optional.length}）</>}
          </button>
        </div>
      )}
      {guide}

      {fresh && onboarding.hidden && (
        <section className="launchpad-empty">
          <p className="muted">还没有主机。添加一台云主机，或从 ~/.ssh/config 导入。</p>
          <div className="row">
            <button onClick={onImport}>从 ssh config 导入</button>
            <button className="primary" onClick={onAddHost}>
              添加主机
            </button>
          </div>
        </section>
      )}

      {!fresh && (
        <div className="launchpad-cols">
          <section>
            <h3 className="launchpad-title">接着聊</h3>
            {recent.length > 0 ? (
              <ul className="launchpad-recent">
                {recent.map((r) => {
                  const title = titles[r.sessionId] || r.title || "（无标题）";
                  return (
                    <li key={`${r.host.id}/${r.sessionId}`}>
                      <button onClick={() => onChat(r.host, r)} onMouseEnter={() => api.hostPreconnect(r.host.id)} title={`${title}\n${r.host.name}:${r.cwd}`}>
                        <span className="ar">▸</span>
                        <span className="t">{title}</span>
                        <span className="h">{r.host.name}</span>
                        <time>{ago(r.mtime)}</time>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="muted launchpad-none">还没有对话。双击右边一台主机，或点「＋ 新对话」。</p>
            )}
          </section>

          <section>
            <h3 className="launchpad-title">
              主机
              <button className="link" onClick={onAllHosts}>
                全部主机（{hosts.length}）
              </button>
            </h3>
            <div className="launchpad-hosts">
              {shown.map((h) => {
                const { state, tip } = bayState(connStatus.get(h.id), forwardState(mcpStatus.get(h.id)));
                return (
                  <div
                    key={h.id}
                    className={`launchpad-host ${state}${jacking === h.id ? " jack" : ""}`}
                    onMouseEnter={() => api.hostPreconnect(h.id)}
                    onDoubleClick={(e) => !(e.target as Element).closest("button") && jackIn(h)}
                    title={`${tip}\n双击${h.claude ? "开始对话" : "打开终端"}`}
                  >
                    <span className="led" />
                    <span className="id">
                      <span className="name">{h.name}</span>
                      <span className="addr">
                        {h.user}@{h.host}
                        {h.port !== 22 && `:${h.port}`}
                      </span>
                    </span>
                    {h.group && <span className="grp">{h.group}</span>}
                    <span className="acts">
                      {h.claude && (
                        <button className="chat" title="图形界面和云端 Claude Code 协作" onClick={() => onChat(h)}>
                          对话
                        </button>
                      )}
                      <button title="像 SSH 一样操作云主机" onClick={() => onTerminal(h)}>
                        终端
                      </button>
                    </span>
                  </div>
                );
              })}
            </div>
            <div className="launchpad-hosts-foot">
              <button className="link" onClick={onAddHost}>
                ＋ 添加主机
              </button>
              <button className="link" onClick={onImport}>
                从 ssh config 导入
              </button>
            </div>
          </section>
        </div>
      )}

      <footer className="launchpad-keys muted small">
        <span>
          <kbd>{kbd("Ctrl+Alt+N")}</kbd> 新对话
        </span>
        <span>
          <kbd>{kbd("Ctrl+Tab")}</kbd> 切换标签
        </span>
        <span>
          <kbd>{kbd("Ctrl+F4")}</kbd> 关闭标签
        </span>
        <span className="grow" />
        <button className="link" onClick={onShortcuts}>
          全部快捷键（F1）
        </button>
      </footer>
    </div>
  );
}
