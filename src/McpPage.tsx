import { useState } from "react";
import { Glyph, IconName } from "./LineIcon";
import { BuiltinPanel, DevicePanel, PermsPanel } from "./AccessSettings";
import { ActivityPanel } from "./ActivityPanel";
import { PrivacyPanel } from "./PrivacyPanel";
import { commandModeLabel, forwardState, Host, McpHostStatus, Settings, ToolboxItem } from "./api";
import { ForwardState } from "./HostTools";
import { SetHead } from "./SetRow";
import { ToolboxPage } from "./ToolboxPage";

export type McpGroup = "builtin" | "perms" | "privacy" | "log" | "tools" | "hosts" | "device";

/** 左侧导航分三段：应用自带的能力、共享的第三方 MCP、两者共用的连接设置 */
const GROUPS: { id: McpGroup; section: string; icon: string; line: IconName; label: string; tag: string; desc: string }[] = [
  { id: "builtin", section: "内置能力", icon: "◆", line: "grid", label: "概览", tag: "BUILT-IN", desc: "cc-remote-station 自带的 MCP：让云端 Claude 操作这台电脑" },
  { id: "perms", section: "内置能力", icon: "◇", line: "lock", label: "权限", tag: "PERMISSIONS", desc: "云端 Claude 能访问本机哪些目录、能不能执行命令" },
  { id: "privacy", section: "内置能力", icon: "◐", line: "shield", label: "隐私", tag: "PRIVACY GATEWAY", desc: "云端拿到的结果先过隐私网关：路径、时间、图片元数据脱敏，敏感文件读取要确认" },
  { id: "log", section: "内置能力", icon: "☰", line: "list", label: "操作记录", tag: "AUDIT LOG", desc: "云端经 MCP 对本机做过的操作、用量分析，以及改动前的文件备份" },
  { id: "tools", section: "共享其他 MCP", icon: "▦", line: "plug", label: "工具", tag: "TOOLS", desc: "把本机的其他 MCP 经 SSH 端口映射共享给云端 Claude Code，每个工具一条映射" },
  { id: "hosts", section: "连接", icon: "▣", line: "server", label: "主机", tag: "HOSTS", desc: "开启了工具箱的主机和每条端口映射的状态" },
  { id: "device", section: "连接", icon: "⌂", line: "laptop", label: "这台电脑", tag: "DEVICE", desc: "电脑标识和访问令牌" },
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
        {GROUPS.map((g, i) => [
          g.section !== GROUPS[i - 1]?.section && (
            <span key={g.section} className="set-nav-sec">
              {g.section}
            </span>
          ),
          <button key={g.id} className={`set-nav-item${g.id === p.group ? " active" : ""}`} onClick={() => p.onGroup(g.id)}>
            <span className="set-nav-icon"><Glyph c={g.icon} icon={g.line} /></span>
            {g.label}
            {g.id === "hosts" && errHosts > 0 && <span className="mcp-dot error" title="有主机的端口映射建立失败" />}
          </button>,
        ])}
        <p className="set-nav-foot muted small">改动即时保存</p>
      </nav>
      <div className="set-body">
        <div className="mcp-status">
          <button onClick={() => p.onGroup("tools")}>
            内置 + <b>{items.filter((i) => i.enabled).length}</b> 个共享 MCP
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
            items={items}
            onItemsChange={(next) => {
              p.onItemsChange(next);
              saved();
            }}
          />
        )}
        {p.group === "builtin" && (
          <BuiltinPanel
            onSaved={(s) => {
              p.onAccess(s);
              saved();
            }}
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
        {p.group === "privacy" && (
          <PrivacyPanel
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
      <h3 className="dup">主机</h3>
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
                      <span key={f.name}>
                        <ForwardState error={f.error} /> {f.name}{" "}
                        <span className="muted">
                          {f.target} → 云端 :{f.remotePort}
                        </span>
                      </span>
                    ))}
                  </span>
                )}
                {st?.mode &&
                  st.forwards
                    .filter((f) => f.error)
                    .map((f) => (
                      <small key={f.name} className="fwd-why">
                        {f.name}：{f.error}
                      </small>
                    ))}
              </span>
              <button onClick={() => onHostTools(h)}>MCP 工具</button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
