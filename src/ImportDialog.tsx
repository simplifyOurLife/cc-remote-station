import { useEffect, useRef, useState } from "react";
import { Loading } from "./Loading";
import { api, errorText, Host } from "./api";

interface Entry {
  alias: string;
  hostName: string;
  user: string;
  port: number;
  identityFile: string | null;
  proxyJump: string | null;
}

/** 解析 ~/.ssh/config：只取具体主机块（跳过含通配符的 Host），关键字不区分大小写。
 *  同一别名在多个 Host 块里出现时合成一条（按别名唯一，选中和跳板引用都按别名认）；
 *  和 OpenSSH 一样每个选项取第一次出现的值 */
function parseSshConfig(text: string): Entry[] {
  const byAlias = new Map<string, { entry: Entry; set: Set<string> }>();
  let current: { entry: Entry; set: Set<string> }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(\S+)\s*=?\s*(.+)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim().replace(/^"(.*)"$/, "$1");
    if (key === "host") {
      const aliases = [...new Set(value.split(/\s+/).filter((a) => !/[*?!]/.test(a)))];
      current = aliases.map((alias) => {
        let item = byAlias.get(alias);
        if (!item) {
          item = { entry: { alias, hostName: alias, user: "root", port: 22, identityFile: null, proxyJump: null }, set: new Set() };
          byAlias.set(alias, item);
        }
        return item;
      });
    } else if (key === "match") {
      current = [];
    } else {
      for (const { entry: e, set } of current) {
        if (set.has(key)) continue;
        if (key === "hostname") e.hostName = value;
        else if (key === "user") e.user = value;
        else if (key === "port") e.port = Number(value) || 22;
        else if (key === "identityfile") e.identityFile = value;
        else if (key === "proxyjump") e.proxyJump = value.split(",")[0];
        else continue;
        set.add(key);
      }
    }
  }
  return [...byAlias.values()].map((x) => x.entry);
}

export function ImportDialog({ hosts, onDone, onClose }: { hosts: Host[]; onDone: (added: Host[]) => void; onClose: () => void }) {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const exists = (e: Entry) => hosts.some((h) => h.name === e.alias || (h.host === e.hostName && h.user === e.user && h.port === e.port));

  /** 读取请求本身失败（不是配置为空）：显示原因和重试 */
  const [readError, setReadError] = useState("");
  const load = () => {
    setReadError("");
    setEntries(null);
    api
      .sshConfigRead()
      .then((text) => {
        const list = parseSshConfig(text);
        setEntries(list);
        setPicked(new Set(list.filter((e) => !exists(e)).map((e) => e.alias)));
      })
      .catch((e) => setReadError(errorText(e)));
  };
  useEffect(load, []);

  const toggle = (alias: string) =>
    setPicked((p) => {
      const next = new Set(p);
      if (next.has(alias)) next.delete(alias);
      else next.add(alias);
      return next;
    });

  /** 提交中：同步互斥（状态要等重渲染才生效，连点两下会都通过），按钮也随 busy 禁用；失败后放开可重试 */
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  /** 提交中不让关：关掉再打开时列表还没刷新，已在途的那批会被当成新主机再导一次 */
  const close = () => !submitting.current && onClose();
  const doImport = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const chosen = entries!.filter((e) => picked.has(e.alias));
      // 同批主机先用临时 id 互相引用跳板，后端整批换成新 id 并一次写入（失败什么都没写，重试不会重复）；
      // 也支持指向已有的同名主机
      const ids = new Map<string, string>(chosen.map((e, i) => [e.alias, `import-${i}`]));
      for (const h of hosts) if (!ids.has(h.name)) ids.set(h.name, h.id);
      const batch = chosen.map((e): Host => ({
        id: ids.get(e.alias)!,
        name: e.alias,
        host: e.hostName,
        port: e.port,
        user: e.user,
        // 没写 IdentityFile 时 OpenSSH 会试 agent 和默认密钥，这里对应用 agent
        auth: e.identityFile ? { kind: "key", path: e.identityFile } : { kind: "agent" },
        jump: e.proxyJump ? ids.get(e.proxyJump) ?? null : null,
        tmux: false,
        claude: true,
        mcp: true,
        group: "ssh config",
        dir: null,
      }));
      onDone(await api.hostsImport(batch));
    } catch (e) {
      setError(errorText(e));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const fresh = entries?.filter((e) => !exists(e)) ?? [];

  return (
    <div className="terminal-overlay" onKeyDown={(e) => e.key === "Escape" && close()}>
      <div className="dialog host-edit ssh-import">
        <div className="upd-scan" />
        <div className="he-top">
          <span className="upd-tag">IMPORT</span>
          <h3>从 ~/.ssh/config 导入</h3>
          <button type="button" className="he-close" autoFocus onClick={close} disabled={busy} title="关闭（Esc）">
            ×
          </button>
        </div>
        {entries && entries.length > 0 && (
          <div className="si-bar">
            <span>
              检出 <b>{entries.length}</b> 台 · 新主机 <b>{fresh.length}</b> · 已选 <b className="hot">{picked.size}</b>
            </span>
            <button type="button" className="link" onClick={() => setPicked(new Set(fresh.map((e) => e.alias)))}>
              选新主机
            </button>
            <button type="button" className="link" onClick={() => setPicked(new Set())}>
              清空
            </button>
          </div>
        )}
        <div className="he-body">
          {entries === null && !readError && <Loading text="正在读取 ~/.ssh/config" />}
          {readError && (
            <p className="form-error">
              读取 ~/.ssh/config 失败：{readError}{" "}
              <button type="button" className="link" onClick={load}>
                重试
              </button>
            </p>
          )}
          {entries?.length === 0 && <p className="he-note">没有找到 ~/.ssh/config，或里面没有具体的主机配置</p>}
          <div className="si-list">
            {entries?.map((e) => (
              <label key={e.alias} className={`si-item${exists(e) ? " exists" : ""}`}>
                <input type="checkbox" checked={picked.has(e.alias)} onChange={() => toggle(e.alias)} />
                <span className="si-main">
                  <b>{e.alias}</b>
                  <code>
                    {e.user}@{e.hostName}
                    {e.port !== 22 && `:${e.port}`}
                  </code>
                </span>
                <span className="si-tags">
                  {e.proxyJump && <i title="ProxyJump">JUMP {e.proxyJump}</i>}
                  <i title={e.identityFile ?? "未写 IdentityFile，使用 ssh-agent"}>{e.identityFile ? "KEY" : "AGENT"}</i>
                  {exists(e) && <i className="warn">已存在</i>}
                </span>
              </label>
            ))}
          </div>
        </div>
        <p className="si-foot">导入后归入「ssh config」分组；没写 IdentityFile 的用 ssh-agent 登录，之后可在编辑里修改</p>
        {error && <p className="form-error">{error}</p>}
        <div className="dialog-actions">
          <span className="he-hint">ESC 取消</span>
          <button onClick={close} disabled={busy}>取消</button>
          <button className="primary" disabled={!picked.size || busy} onClick={doImport}>
            {busy ? "正在导入…" : `导入 ${picked.size} 台`}
          </button>
        </div>
      </div>
    </div>
  );
}
