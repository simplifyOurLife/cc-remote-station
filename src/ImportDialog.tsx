import { useEffect, useRef, useState } from "react";
import { Glyph } from "./LineIcon";
import { Loading } from "./Loading";
import { api, errorText, Host } from "./api";
import { Entry, parseSshConfig } from "./sshConfig";

/** ProxyJump 的各段（user@host:port 这类写法对不上主机别名，导入时会报出来） */
const hopsOf = (e: Entry) => (e.proxyJump ? e.proxyJump.split(",").filter(Boolean) : []);

export function ImportDialog({ hosts, onDone, onClose }: { hosts: Host[]; onDone: (added: Host[]) => void; onClose: () => void }) {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  /** 配置里没写 User 的主机，用户在列表里填的用户名 */
  const [users, setUsers] = useState<Record<string, string>>({});
  const userOf = (e: Entry) => e.user || users[e.alias]?.trim() || "";
  const exists = (e: Entry) => hosts.some((h) => h.name === e.alias || (h.host === e.hostName && h.user === userOf(e) && h.port === e.port));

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
        setPicked(new Set(list.filter((e) => !exists(e) && !e.unsupported.length).map((e) => e.alias)));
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
      const unsupported = chosen.filter((e) => e.unsupported.length);
      if (unsupported.length) {
        setError(
          `这些主机用了暂不支持的配置，按直连导入会连错地方：${unsupported.map((e) => `${e.alias}（${e.unsupported.join("、")}）`).join("、")}。` +
            "请取消勾选，或改用 ProxyJump 后重新导入",
        );
        return;
      }
      const noUser = chosen.filter((e) => !userOf(e));
      if (noUser.length) {
        setError(`这些主机的配置里没写 User，请在列表里填上登录用户名：${noUser.map((e) => e.alias).join("、")}`);
        return;
      }
      // 同批主机先用临时 id 互相引用跳板，后端整批换成新 id 并一次写入（失败什么都没写，重试不会重复）；
      // 也支持指向已有的同名主机
      const ids = new Map<string, string>(chosen.map((e, i) => [e.alias, `import-${i}`]));
      for (const h of hosts) if (!ids.has(h.name)) ids.set(h.name, h.id);
      /** 某台（同批或已有）实际经哪台跳：返回跳板 id，直连为 null */
      const viaOf = (alias: string) => {
        const ent = chosen.find((c) => c.alias === alias);
        if (ent) return ent.proxyJump ? (ids.get(hopsOf(ent).slice(-1)[0]) ?? null) : null;
        return hosts.find((h) => h.name === alias)?.jump ?? null;
      };
      /** 目标的跳板：每一段都要能对上同批或已有主机，多级时前一段必须正是后一段自己的跳板；对不上返回 undefined，不静默改成直连 */
      const jumpOf = (e: Entry): string | null | undefined => {
        const hops = hopsOf(e);
        if (!hops.length) return null;
        if (!hops.every((a) => ids.has(a))) return undefined;
        for (let i = 1; i < hops.length; i++) if (viaOf(hops[i]) !== ids.get(hops[i - 1])) return undefined;
        return ids.get(hops[hops.length - 1])!;
      };
      const bad = chosen.filter((e) => jumpOf(e) === undefined);
      if (bad.length) {
        setError(
          `这些主机的跳板对不上：${bad.map((e) => `${e.alias}（ProxyJump ${e.proxyJump}）`).join("、")}。` +
            "请把跳板主机一起勾选导入（或先在应用里添加同名主机）；多级跳板要求每一段跳板主机自己的跳板与链上前一段一致",
        );
        return;
      }
      const batch = chosen.map((e): Host => ({
        id: ids.get(e.alias)!,
        name: e.alias,
        host: e.hostName,
        port: e.port,
        user: userOf(e),
        // 没写 IdentityFile 时 OpenSSH 会试 agent 和默认密钥，这里对应用 agent
        auth: e.identityFile ? { kind: "key", path: e.identityFile } : { kind: "agent" },
        jump: jumpOf(e)!,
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
            <Glyph c="×" />
          </button>
        </div>
        {entries && entries.length > 0 && (
          <div className="si-bar">
            <span>
              检出 <b>{entries.length}</b> 台 · 新主机 <b>{fresh.length}</b> · 已选 <b className="hot">{picked.size}</b>
            </span>
            <button type="button" className="link" onClick={() => setPicked(new Set(fresh.filter((e) => !e.unsupported.length).map((e) => e.alias)))}>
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
                  {e.user ? (
                    <code>
                      {e.user}@{e.hostName}
                      {e.port !== 22 && `:${e.port}`}
                    </code>
                  ) : (
                    <span className="si-user">
                      <input
                        value={users[e.alias] ?? ""}
                        placeholder="用户名"
                        title="配置里没写 User，填上要登录的用户名"
                        onChange={(ev) => setUsers((u) => ({ ...u, [e.alias]: ev.target.value }))}
                      />
                      <code>
                        @{e.hostName}
                        {e.port !== 22 && `:${e.port}`}
                      </code>
                    </span>
                  )}
                </span>
                <span className="si-tags">
                  {e.unsupported.map((u) => (
                    <i key={u} className="warn" title="暂不支持，导入后会按直连或原样保存，可能连错">
                      不支持 {u}
                    </i>
                  ))}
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
