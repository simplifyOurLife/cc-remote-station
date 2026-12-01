import { useState } from "react";
import { DevicePanel, PermsPanel } from "./AccessSettings";
import { ActivityPanel } from "./ActivityPanel";
import { commandModeLabel, forwardState, Host, McpHostStatus, Settings, ToolboxItem } from "./api";
import { SetHead } from "./SetRow";
import { ToolboxPage } from "./ToolboxPage";

export type McpGroup = "tools" | "perms" | "hosts" | "log" | "device";

const GROUPS: { id: McpGroup; icon: string; label: string; tag: string; desc: string }[] = [
  { id: "tools", icon: "▦", label: "工具", tag: "TOOLS", desc: "把本机的 MCP 经 SSH 端口映射共享给云端 Claude Code，每个工具一条映射" },
  { id: "perms", icon: "◇", label: "本机权限", tag: "PERMISSIONS", desc: "云端 Claude 能访问本机哪些目录、能不能执行命令" },
  { id: "hosts", icon: "▣", label: "主机", tag: "HOSTS", desc: "开启了工具箱的主机和每条端口映射的状态" },
  { id: "log", icon: "☰", label: "操作记录", tag: "AUDIT LOG", desc: "云端经 MCP 对本机做过的操作，以及改动前的文件备份" },
  { id: "device", icon: "⌂", label: "这台电脑", tag: "DEVICE", desc: "电脑标识、内置工具的默认映射和访问令牌" },
];

/** MCP 工具箱页：左侧分组，右侧只显示当前分组，顶部一行总体状态；设置改了即时保存 */
export function McpPage(p: {
  group: McpGroup;
  onGroup: (g: McpGroup) => void;
  access: Settings | null;
  onAccess: (s: Settings) => void;
  onItemsChange: (items: ToolboxItem[]) => void;
  hosts: Host[];
  status: Map<string, McpHostStatus>;
  onHostTools: (h: Host) => void;
  activityKey?: unknown;
}) {
  const [savedAt, setSavedAt] = useState(0);
  const saved = () => setSavedAt(Date.now());
  const cur = GROUPS.find((g) => g.id === p.group)!;
  const items = p.access?.toolbox ?? [];
  const mcpHosts = p.hosts.filter((h) => h.mcp);
  const states = mcpHosts.map((h) => forwardState(p.status.get(h.id)));
  const okHosts = states.filter((s) => s === "ok").length;
  const errHosts = states.filter((s) => s === "error").length;
  const roots = p.access?.roots.length ?? 0;
  const mode = p.access?.commandMode;

  return (
    // 操作记录：页面本身不滚，只滚列表（状态条、筛选、表头固定）
    <div className={`page settings-page mcp-page${p.group === "log" ? " fill" : ""}`}>
      <nav className="set-nav">
        <h1>MCP 工具箱</h1>
        {GROUPS.map((g) => (
          <button key={g.id} className={`set-nav-item${g.id === p.group ? " active" : ""}`} onClick={() => p.onGroup(g.id)}>
            <span className="set-nav-icon">{g.icon}</span>
            {g.label}
            {g.id === "hosts" && errHosts > 0 && <span className="mcp-dot error" title="有主机的端口映射建立失败" />}
          </button>
        ))}
        <p className="set-nav-foot muted small">改动即时保存</p>
      </nav>
      <div className="set-body">
        <div className="mcp-status">
          <button onClick={() => p.onGroup("tools")}>
            <b>{items.filter((i) => i.enabled).length + 1}</b> 个工具
          </button>
          <button className={errHosts ? "bad" : ""} onClick={() => p.onGroup("hosts")}>
            <b>{okHosts}</b>/{mcpHosts.length} 台主机已映射{errHosts > 0 && ` · ${errHosts} 台失败`}
          </button>
          <button className={mode === "all" ? "warn" : ""} onClick={() => p.onGroup("perms")}>
            命令：<b>{mode ? commandModeLabel(mode) : "…"}</b>
          </button>
          <button className={roots ? "" : "dim"} onClick={() => p.onGroup("perms")}>
            文件：<b>{roots ? `${roots} 个目录` : "未开放"}</b>
          </button>
        </div>
        <SetHead tag={`MCP · ${cur.tag}`} label={cur.label} desc={cur.desc} savedAt={savedAt} />

        {p.group === "tools" && (
          <ToolboxPage
            builtinPort={p.access?.remotePort ?? 0}
            device={p.access?.device ?? ""}
            builtinAlias={p.access?.builtinAlias ?? ""}
            items={items}
            onItemsChange={(next) => {
              p.onItemsChange(next);
              saved();
            }}
            onPerms={() => p.onGroup("perms")}
            onDevice={() => p.onGroup("device")}
          />
        )}
        {p.group === "perms" && (
          <PermsPanel
            onSaved={(s) => {
              p.onAccess(s);
              saved();
            }}
          />
        )}
        {p.group === "hosts" && <HostsPanel hosts={mcpHosts} status={p.status} onHostTools={p.onHostTools} />}
        {p.group === "log" && <ActivityPanel refreshKey={p.activityKey} />}
        {p.group === "device" && (
          <DevicePanel
            onSaved={(s) => {
              p.onAccess(s);
              saved();
            }}
          />
        )}
      </div>
    </div>
  );
}

function HostsPanel({ hosts, status, onHostTools }: { hosts: Host[]; status: Map<string, McpHostStatus>; onHostTools: (h: Host) => void }) {
  return (
    <section className="page-card">
      <h3>主机</h3>
      <p className="muted">点「MCP 工具」选这台主机要用的工具、注册到 Claude。</p>
      {hosts.length === 0 && <p className="muted empty-note">还没有主机开启工具箱。在主机卡片上点「工具箱」标签即可开启。</p>}
      <ul className="root-list access-hosts">
        {hosts.map((h) => {
          const st = status.get(h.id);
          return (
            <li key={h.id} className="access-host">
              <span className="grow">
                <b>{h.name}</b>{" "}
                {!st && (
                  <span className="muted">
                    {h.mcpAutostart ? "正在启动" : "未连接：打开它的对话或终端后建立映射（可在「MCP 工具」里改成打开应用就建立）"}
                  </span>
                )}
                {st && !st.mode && <span className="muted">{st.note ?? "正在连接"}</span>}
                {st?.mode && <span className="fwd-via">{st.mode === "own" ? "独立连接" : "借用终端连接"}</span>}
                {st?.mode && (
                  <span className="forward-list">
                    {st.forwards.map((f) => (
                      <span key={f.name} className={f.error ? "form-error inline" : ""} title={f.error ?? undefined}>
                        {f.error ? "✕" : "●"} {f.name}{" "}
                        <span className="muted">
                          {f.target} → 云端 :{f.remotePort}
                        </span>
                      </span>
                    ))}
                  </span>
                )}
              </span>
              <button onClick={() => onHostTools(h)}>MCP 工具</button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
