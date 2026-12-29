import { FormEvent, useState } from "react";
import { Switch } from "./SetRow";
import { Glyph } from "./LineIcon";
import { api, Auth, BUILTIN_NAME, CmdError, errorText, Host } from "./api";
import { NumberInput } from "./NumberInput";
import { Combo, Select } from "./Select";

const emptyHost: Host = { id: "", name: "", host: "", port: 22, user: "root", auth: { kind: "password" }, jump: null, tmux: false, claude: true, mcp: true, tools: [{ name: BUILTIN_NAME, remotePort: null }], group: null, dir: null };

export function HostForm({
  initial,
  hosts,
  onSaved,
  onCancel,
  onCommitted,
}: {
  initial: Host | null;
  hosts: Host[];
  onSaved: (h: Host) => void;
  onCancel: () => void;
  /** 配置已落盘但保存没完全成功（凭据没写成）：表单留着显示错误，列表先按已落盘的刷新 */
  onCommitted: () => void;
}) {
  const [host, setHost] = useState<Host>(initial ?? emptyHost);
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const isNew = !initial;
  // 地址、端口、账号、认证方式或私钥变了：后端不沿用旧密码/口令（和 Host::same_login 一致）
  const loginChanged =
    !!initial && JSON.stringify([initial.host, initial.port, initial.user, initial.auth]) !== JSON.stringify([host.host, host.port, host.user, host.auth]);
  const set = (patch: Partial<Host>) => setHost((h) => ({ ...h, ...patch }));
  // 换认证方式时清掉已输入的密码/口令：密码不能当私钥口令提交，反过来也一样
  const setAuthKind = (kind: Auth["kind"]) => {
    if (kind !== host.auth.kind) setSecret("");
    set({ auth: kind === "key" ? { kind, path: "~/.ssh/id_ed25519" } : { kind } });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    try {
      const name = host.name.trim() || `${host.user}@${host.host}`;
      // 编辑时留空表示不改已保存的密码/口令；agent 认证不需要凭据，顺手清掉
      const secretArg = host.auth.kind === "agent" ? "" : secret || undefined;
      const group = host.group?.trim() || null;
      const dir = host.dir?.trim() || null;
      onSaved(await api.hostSave({ ...host, name, group, dir }, secretArg));
    } catch (e) {
      // 配置已保存、只是凭据没写成：表单换成保存后的主机（新建的拿到 id），再点保存更新这一条，不会另建一条；
      // 列表同步刷新，退出表单后也看得到这条（再改走编辑，不会从新建表单另建一条）
      const err = e as CmdError;
      if (err?.code === "partlySaved") {
        setHost(err.saved);
        onCommitted();
      }
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const secretLabel = host.auth.kind === "password" ? "密码" : "私钥口令";
  const jumpName = hosts.find((h) => h.id === host.jump)?.name;
  // 选项卡：标题 + 一行短说明，完整说明放悬停提示
  const opt = (checked: boolean, onChange: (v: boolean) => void, title: string, desc: string, tip: string) => (
    <div className="he-opt" title={tip}>
      <span>
        <b>{title}</b>
        <small>{desc}</small>
      </span>
      <Switch label={title} checked={checked} onChange={onChange} />
    </div>
  );

  return (
    <div className="terminal-overlay" onKeyDown={(e) => e.key === "Escape" && onCancel()}>
      <form className="dialog host-form host-edit" onSubmit={submit}>
        <div className="upd-scan" />
        <div className="he-top">
          <span className="upd-tag">{isNew ? "NEW NODE" : "EDIT NODE"}</span>
          <h3>{isNew ? "新建主机" : `编辑 ${initial.name}`}</h3>
          <button type="button" className="he-close" onClick={onCancel} title="关闭（Esc）">
            <Glyph c="×" />
          </button>
        </div>
        {/* 实时拼出等效的 ssh 命令，填完一眼核对 */}
        <div className="he-cmd">
          <i>$</i> ssh {jumpName && <em>-J {jumpName} </em>}
          {host.user || "user"}@{host.host || <em>host</em>}
          {host.port !== 22 && ` -p ${host.port}`}
          <span className="upd-blink">▌</span>
        </div>

        <div className="he-body">
          <section className="he-sec">
            <header><b>01</b>连接</header>
            <div className="he-grid">
              {/* 两个输入框不能共用一个 label：鼠标放在端口上，地址框也会跟着亮 */}
              <div className="he-field">
                主机地址
                <div className="he-hostport">
                  <input
                    required
                    autoFocus={isNew}
                    aria-label="主机地址"
                    value={host.host}
                    onChange={(e) => set({ host: e.target.value.trim() })}
                    placeholder="IP 或域名"
                  />
                  <NumberInput required min={1} max={65535} value={host.port} onChange={(port) => set({ port })} />
                </div>
              </div>
              <label>
                用户名
                <input required value={host.user} onChange={(e) => set({ user: e.target.value.trim() })} />
              </label>
              {/* 不能用 label 包：label 会把整块区域的悬停、按下和点击都转给第一个按钮 */}
              <div className="he-field">
                认证方式
                <div className="he-seg" role="radiogroup" aria-label="认证方式">
                  {(
                    [
                      ["password", "密码"],
                      ["key", "私钥"],
                      ["agent", "agent"],
                    ] as const
                  ).map(([k, label]) => (
                    <button
                      type="button"
                      key={k}
                      role="radio"
                      aria-checked={host.auth.kind === k}
                      className={host.auth.kind === k ? "on" : ""}
                      onClick={() => setAuthKind(k)}
                      title={k === "agent" ? "ssh-agent / Pageant：用本机已加载的密钥，无需凭据" : undefined}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              {host.auth.kind === "agent" ? (
                <p className="he-note">使用本机 ssh-agent / Pageant 已加载的密钥，无需填写凭据</p>
              ) : (
                <label>
                  {secretLabel}
                  <input
                    type="password"
                    value={secret}
                    onChange={(e) => setSecret(e.target.value)}
                    placeholder={
                      isNew ? (host.auth.kind === "key" ? "无口令可留空" : "") : loginChanged ? "登录信息改了，旧的不再沿用；留空则连接时再问" : "留空则不修改"
                    }
                  />
                </label>
              )}
              {host.auth.kind === "key" && (
                <label>
                  私钥路径
                  <input required value={host.auth.path} onChange={(e) => set({ auth: { kind: "key", path: e.target.value } })} />
                </label>
              )}
              <label>
                跳板机
                <Select
                  value={host.jump ?? ""}
                  onChange={(v) => set({ jump: v || null })}
                  options={[
                    { value: "", label: "无，直接连接" },
                    ...hosts.filter((h) => h.id !== host.id).map((h) => ({ value: h.id, label: h.name, hint: h.host })),
                  ]}
                />
              </label>
              {!host.jump && (
                <label title="云主机上 who、ss、登录日志都能看到连接的来源地址。经代理连接时看到的是代理出口，不是本机公网 IP。用 Clash 这类按规则分流的代理时，要让这台主机的地址走代理（或用全局模式），否则仍是直连">
                  代理
                  <input
                    value={host.proxy ?? ""}
                    spellCheck={false}
                    placeholder="留空直连；如 socks5://127.0.0.1:7890 或 http://127.0.0.1:7890"
                    onChange={(e) => set({ proxy: e.target.value || null })}
                  />
                </label>
              )}
            </div>
          </section>

          <section className="he-sec">
            <header><b>02</b>标识</header>
            <div className="he-grid">
              <label>
                名称
                <input value={host.name} onChange={(e) => set({ name: e.target.value })} placeholder="留空则用 user@host" />
              </label>
              <label>
                分组
                <Combo
                  value={host.group ?? ""}
                  onChange={(v) => set({ group: v || null })}
                  options={[...new Set(hosts.map((h) => h.group).filter((g): g is string => !!g))].map((g) => ({ value: g }))}
                  placeholder="可选，如：生产 / 测试"
                />
              </label>
              <label className="span2">
                默认工作目录
                <input
                  value={host.dir ?? ""}
                  onChange={(e) => set({ dir: e.target.value || null })}
                  placeholder="可选，如 ~/projects/a；新终端和新对话都从这里开始"
                />
              </label>
            </div>
          </section>

          <section className="he-sec">
            <header><b>03</b>选项</header>
            <div className="he-opts">
              {/* 没装 Claude Code 时 MCP 转发没人用，一并关掉；重新打开时恢复默认的转发 */}
              {opt(host.claude, (v) => set({ claude: v, mcp: v }), "Claude Code", "已安装", "已安装 Claude Code：关闭则只当 SSH 主机用，不显示「开始对话」，也不转发 MCP 工具")}
              {opt(host.tmux, (tmux) => set({ tmux }), "保持会话", "tmux 断线续连", "保持会话（tmux）：断线后终端不中断，重连自动接回；需服务器已装 tmux")}
              {opt(!!host.desktop, (desktop) => set({ desktop }), "远程桌面", "图形界面", "远程桌面：打开后主机列表里出现显示器图标，点它进入。主机上没装桌面也可以打开，进去后按提示安装（自动安装只支持 Ubuntu / Debian）")}
              {host.claude &&
                opt(host.mcp, (mcp) => set({ mcp }), "转发 MCP", "连接时自动", "连接时转发 MCP 工具：转发哪些、注册到 Claude，在主机卡片的「MCP 转发」里设置")}
            </div>
          </section>
        </div>

        {error && <p className="form-error">{error}</p>}
        <div className="dialog-actions">
          <span className="he-hint">ESC 取消</span>
          <button type="button" onClick={onCancel}>
            取消
          </button>
          <button type="submit" className="primary" disabled={saving}>
            保存
          </button>
        </div>
      </form>
    </div>
  );
}
