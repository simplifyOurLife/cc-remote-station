import { CSSProperties, useCallback, useMemo, useRef, useState } from "react";
import { api, ConnState, describeForwards, forwardState, Host, hostToolbox, McpHostStatus, toolLabel } from "./api";
import { DesktopIcon } from "./DesktopIcon";
import { ChatIcon, Glyph } from "./LineIcon";
import { PopupMenu } from "./PopupMenu";
import { TerminalIcon } from "./TerminalIcon";
import { useMinimal } from "./theme";

const UNGROUPED = "未分组";

type BayState = "ok" | "wait" | "error" | "idle";

/**
 * 插槽状态 = 这台主机现在连没连着：终端 / 对话窗格的 SSH 连接，加上工具箱端口映射。
 * 映射失败优先报出来（连着但工具用不了），其次任一连上就算已连接。
 */
export function bayState(conn: ConnState | undefined, fwd: ReturnType<typeof forwardState>): { state: BayState; label: string; tip: string } {
  if (fwd === "error") return { state: "error", label: "映射失败", tip: "有工具箱端口映射失败" };
  if (conn === "ok" || fwd === "ok")
    return { state: "ok", label: "已连接", tip: conn === "ok" ? "终端或对话已连上" : "工具箱端口映射在线" };
  if (conn === "wait" || fwd === "wait") return { state: "wait", label: "正在连接", tip: "正在连接" };
  if (conn === "error") return { state: "error", label: "连接中断", tip: "终端或对话断线，正在重连或已失败" };
  return { state: "idle", label: "未连接", tip: "没有打开的终端或对话" };
}

/** 接入动画走到「通电亮起」时再打开标签：打开后会切到工作区，太早切就看不到动画 */
const JACK_MS = 420;

/** 接入瞬间的整屏故障闪：挂到 body，切到工作区后还能把这一下闪完 */
function glitchFlash() {
  const el = document.createElement("div");
  el.className = "jack-glitch";
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 450);
}

interface Props {
  hosts: Host[];
  mcpStatus: Map<string, McpHostStatus>;
  /** 各主机终端 / 对话窗格的连接状态（汇总后） */
  connStatus: Map<string, ConnState>;
  onAdd: () => void;
  onImport: () => void;
  onEdit: (h: Host) => void;
  onDelete: (h: Host) => void;
  onTerminal: (h: Host) => void;
  onChat: (h: Host) => void;
  onSessions: (h: Host) => void;
  onDesktop: (h: Host) => void;
  onSetupClaude: (h: Host) => void;
  /** 单独配置这台主机用哪些 MCP 工具 */
  onTools: (h: Host) => void;
}

/**
 * 主机页：数据芯片插槽。每个分组是一个机架，每台主机是一块芯片，插槽面板的指示灯 = 工具箱映射状态，
 * 连着时主机名亮起霓虹。双击 = 接入：芯片推到底 → 指示灯亮青 → 整屏故障闪 → 打开对话。
 */
export function HostsPage(p: Props) {
  const minimal = useMinimal();
  const [filter, setFilter] = useState("");
  const [menu, setMenu] = useState<string | null>(null);
  /** 正在播接入动画的主机 */
  const [jacking, setJacking] = useState<string | null>(null);
  /** 当前打开菜单的那个 ⋯ 按钮，菜单按它定位 */
  const menuBtn = useRef<HTMLButtonElement>(null);
  const closeMenu = useCallback(() => setMenu(null), []);

  const grouped = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const groups = new Map<string, Host[]>();
    for (const h of p.hosts) {
      const g = h.group || UNGROUPED;
      if (q && !`${h.name} ${h.host} ${h.user} ${g}`.toLowerCase().includes(q)) continue;
      groups.set(g, [...(groups.get(g) ?? []), h]);
    }
    return [...groups.entries()].sort(([a], [b]) => (a === UNGROUPED ? 1 : b === UNGROUPED ? -1 : a.localeCompare(b)));
  }, [p.hosts, filter]);
  const hasGroups = grouped.some(([g]) => g !== UNGROUPED);
  const live = useMemo(
    () => p.hosts.filter((h) => bayState(p.connStatus.get(h.id), forwardState(p.mcpStatus.get(h.id))).state === "ok").length,
    [p.hosts, p.mcpStatus, p.connStatus],
  );

  /** 双击接入：跟双击以前一样，装了 Claude Code 的开对话、没装的开终端 */
  const jackIn = (h: Host) => {
    if (jacking) return;
    const open = () => (h.claude ? p.onChat(h) : p.onTerminal(h));
    if (minimal || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return open();
    setJacking(h.id);
    setTimeout(() => {
      glitchFlash();
      setJacking(null);
      open();
    }, JACK_MS);
  };

  /** 连着的主机名打开页面时依次通电：按出现顺序错开 */
  let litIndex = 0;

  const bay = (h: Host) => {
    const st = p.mcpStatus.get(h.id);
    const { state, label, tip: why } = bayState(p.connStatus.get(h.id), forwardState(st));
    const tip = st ? `${why}\n工具箱端口映射：\n${describeForwards(st)}` : why;
    const delay = state === "ok" ? litIndex++ * 0.25 : 0;
    return (
      <article
        key={h.id}
        className={`host-bay ${state} ${jacking === h.id ? "jack" : ""}`}
        style={{ "--d": `${delay}s` } as CSSProperties}
        title={`双击${h.claude ? "开始对话" : "打开终端"}`}
        onMouseEnter={() => api.hostPreconnect(h.id)}
        // 双击芯片空白处接入；双击在按钮上（如快速点两下「打开终端」）不算
        onDoubleClick={(e) => !(e.target as HTMLElement).closest("button") && jackIn(h)}
      >
        <div className="host-bay-face" title={tip}>
          <span className="host-led" />
          {label}
        </div>
        <div className="host-chip-track">
          <div className="host-chip">
            <span className="host-contacts" />
            <div className="host-chip-id">
              <div className="host-chip-name" title={h.name}>
                {h.name}
              </div>
              <div className="host-addr" title={`${h.user}@${h.host}${h.port !== 22 ? `:${h.port}` : ""}`}>
                {h.user}@{h.host}
                {h.port !== 22 && `:${h.port}`}
              </div>
            </div>
            <div className="host-chip-mid">
              <div className="host-dir" title={h.dir ? `默认工作目录：${h.dir}` : undefined}>
                {h.dir || <span className="muted">未设默认目录</span>}
              </div>
              <div className="host-traits">
            {minimal && <span className="host-state">{label}</span>}
            {h.jump && <span title="经跳板机连接">经跳板机</span>}
            {h.tmux && <span title="断线后可以接回之前的终端">保持会话</span>}
            {h.claude ? (
              <button
                className={`host-mcp ${h.mcp ? "on" : ""}`}
                title={h.mcp ? `连接时转发的工具：${hostToolbox(h).map(toolLabel).join("、") || "无"}\n点击修改` : "未转发 MCP 工具，点击配置"}
                onClick={() => p.onTools(h)}
              >
                {h.mcp ? `MCP 转发 ${hostToolbox(h).length} 个工具` : "MCP 未转发"}
              </button>
            ) : (
              <span title="未安装 Claude Code，只提供终端；装好后在「编辑主机」里勾选">仅终端</span>
            )}
              </div>
            </div>
          <div className="host-actions">
            {/* 靠右排，终端和 ⋯ 每台都有放右边，各行图标才对得齐 */}
            {h.desktop && (
              <button className="host-open" title="打开远程桌面" aria-label="打开远程桌面" onClick={() => p.onDesktop(h)}>
                <DesktopIcon size={20} />
              </button>
            )}
            {h.claude && (
              <button className="host-open chat" title="开始对话" aria-label="开始对话" onClick={() => p.onChat(h)}>
                <ChatIcon size={20} />
              </button>
            )}
            <button className="host-open" title="打开终端" aria-label="打开终端" onClick={() => p.onTerminal(h)}>
              <TerminalIcon size={20} />
            </button>
            <button
              ref={menu === h.id ? menuBtn : undefined}
              className="icon host-more"
              title="更多操作"
              aria-haspopup="menu"
              aria-expanded={menu === h.id}
              onClick={() => setMenu(menu === h.id ? null : h.id)}
            >
              <Glyph c="⋯" />
            </button>
            {menu === h.id && (
              <PopupMenu anchor={menuBtn} onClose={closeMenu}>
                <div className="menu-item" onClick={() => p.onEdit(h)}>
                  编辑主机
                </div>
                {h.tmux && (
                  <div className="menu-item" onClick={() => p.onSessions(h)}>
                    <span>保持的会话</span>
                    <span className="muted menu-hint">接回断线前的终端</span>
                  </div>
                )}
                {h.claude && (
                  <div className="menu-item" onClick={() => p.onSetupClaude(h)}>
                    <span>MCP 工具</span>
                    <span className="muted menu-hint">端口转发、注册到云端 Claude</span>
                  </div>
                )}
                <div className="menu-item danger" onClick={() => p.onDelete(h)}>
                  删除主机
                </div>
              </PopupMenu>
            )}
          </div>
          </div>
        </div>
      </article>
    );
  };

  return (
    <div className="page wide">
      <header className="page-head hosts-head">
        <div>
          <h1>主机</h1>
          <p className="muted">
            {p.hosts.length
              ? `${p.hosts.length} 台主机${live ? `，${live} 台已连接` : ""}。${minimal ? "双击一行直接开始对话" : "双击芯片接入"}。`
              : "添加一台云主机，让云端 Claude Code 直接改你本地的文件。"}
          </p>
        </div>
        {p.hosts.length > 0 && (
          <div className="hosts-tools">
            <div className="search-box hosts-search">
              <span className="hosts-search-prompt">&gt;_</span>
              <input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                onKeyDown={(e) => e.key === "Escape" && setFilter("")}
                placeholder="按名称、地址、分组搜索"
              />
              {filter && (
                <button className="icon" title="清空（Esc）" aria-label="清空搜索" onClick={() => setFilter("")}>
                  <Glyph c="✕" />
                </button>
              )}
            </div>
            <button onClick={p.onImport}>从 ssh config 导入</button>
            <button className={minimal ? "" : "primary"} onClick={p.onAdd}>
              添加主机
            </button>
          </div>
        )}
      </header>

      {grouped.map(([g, list]) => (
        <section key={g} className="host-rack">
          {hasGroups && (
            <h2 className="host-rack-title">
              {g}
              <span>{list.length}</span>
            </h2>
          )}
          <div className="host-bays">{list.map(bay)}</div>
        </section>
      ))}
      {p.hosts.length > 0 && grouped.length === 0 && <p className="muted">没有匹配「{filter}」的主机</p>}
      {p.hosts.length === 0 && (
        <section className="hosts-empty">
          <h3>还没有主机</h3>
          <p className="muted">添加一台云主机，或从 ~/.ssh/config 导入已有的主机。</p>
          <div className="row">
            <button onClick={p.onImport}>从 ssh config 导入</button>
            <button className="primary" onClick={p.onAdd}>
              添加主机
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
