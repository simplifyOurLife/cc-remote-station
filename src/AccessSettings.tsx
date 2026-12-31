import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Glyph } from "./LineIcon";
import { ask, message } from "./modal";
import { NumberInput } from "./NumberInput";
import { copyText } from "./copy";
import { EnableSwitch, SetRow } from "./SetRow";
import { FileAlert, fileAlert, setFileAlert } from "./prefs";
import { api, BUILTIN_NAME, COMMAND_MODES, CommandMode, defaultCloudName, errorText, Privacy, Settings, SettingsPatch, ToolBrief } from "./api";
import { useLocalPort } from "./HostTools";
import { ToolList } from "./ToolboxPage";

type Patch = SettingsPatch;

/** 排队读写：保存只提交改了的字段，后端在设置锁里合并（后台同时写入的白名单、授权不会被盖掉）；
 *  失败后的重新读取也排进来，读到的一定晚于排在前面的保存，确认值只会往前走 */
let queue: Promise<unknown> = Promise.resolve();
function queued<T>(f: () => Promise<T>) {
  const job = queue.then(f);
  queue = job.catch(() => {});
  return job;
}
const savePatch = (patch: Patch) => queued(() => api.settingsSave(patch));

/** 补丁涉及的字段：隐私按子项算，白名单增删都算 commandAllowlist（保存失败按字段提示、回退） */
function fieldsOf(p: Patch): string[] {
  const out = Object.keys(p).flatMap((k) =>
    k === "privacy"
      ? Object.keys(p.privacy ?? {}).map((x) => `privacy.${x}`)
      : k === "allowlistAdd" || k === "allowlistRemove"
        ? ["commandAllowlist"]
        : [k],
  );
  return [...new Set(out)];
}

/** 白名单的改动换成增删：只动用户这次改的规则 */
function allowlistDiff(prev: string[], next: string[]): Patch {
  return { allowlistAdd: next.filter((r) => !prev.includes(r)), allowlistRemove: prev.filter((r) => !next.includes(r)) };
}

/**
 * 改了即时保存。commit 立即保存（开关、列表）；later 停 600ms 再存（文字输入），切走时把没存的补存。
 * 保存结果不回填到本地状态：打字途中回来的旧结果会吞掉刚打的字
 */
export function useSettings(onSaved: (s: Settings) => void) {
  const [s, setS] = useState<Settings | null>(null);
  const [loadError, setLoadError] = useState("");
  /** 按字段记保存失败的原因：别的字段保存成功不清掉它，只有这个字段之后保存成功才清 */
  const [errors, setErrors] = useState<Record<string, string>>({});
  /** 失败后重新读取也失败、只能退回上次确认值的字段：提示里不能说已是实际生效的值 */
  const [unsure, setUnsure] = useState<Record<string, true>>({});
  const savedRef = useRef(onSaved);
  savedRef.current = onSaved;
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const pending = useRef<Record<string, Patch>>({});
  /** 每个字段本地改了几次：保存失败回退时，发起保存之后又改过的字段不动，以更新的操作为准 */
  const versions = useRef<Record<string, number>>({});
  const bump = (p: Patch) => fieldsOf(p).forEach((f) => (versions.current[f] = (versions.current[f] ?? 0) + 1));
  /** 最近一次后端确认的整份设置（初次读取、每次保存成功的返回、失败后重新读到的）：回退的依据，
   *  失败后重新读取也失败时照样有值可退，界面不会停在没生效的值上 */
  const confirmed = useRef<Settings | null>(null);
  /** 没存成、已回退的字段 → 当时的本地修改计数：之后别的保存成功时按返回的设置再校正一遍；用户又改过的不再动 */
  const failedAt = useRef<Record<string, number>>({});
  useEffect(() => {
    api
      .settingsGet()
      .then((x) => {
        confirmed.current = x;
        setS(x);
      })
      .catch((e) => setLoadError(errorText(e)));
  }, []);
  /** 把 fields 换成 source 里的值；at 之后本地又改过的字段不动，以更新的操作为准 */
  const revert = (source: Settings, fields: string[], at: Record<string, number>) =>
    setS((cur) => {
      if (!cur) return cur;
      const next = { ...cur, privacy: { ...cur.privacy } };
      for (const f of fields) {
        if ((versions.current[f] ?? 0) !== at[f]) continue;
        if (f.startsWith("privacy.")) {
          const k = f.slice("privacy.".length) as keyof Privacy;
          (next.privacy as unknown as Record<string, unknown>)[k] = source.privacy[k];
        } else (next as unknown as Record<string, unknown>)[f] = (source as unknown as Record<string, unknown>)[f];
      }
      return next;
    });
  const save = async (p: Patch) => {
    const fields = fieldsOf(p);
    const at = Object.fromEntries(fields.map((f) => [f, versions.current[f] ?? 0]));
    try {
      const saved = await savePatch(p);
      confirmed.current = saved;
      savedRef.current(saved);
      fields.forEach((f) => delete failedAt.current[f]);
      const drop = <T,>(cur: Record<string, T>) => {
        const next = { ...cur };
        fields.forEach((f) => delete next[f]);
        return next;
      };
      setErrors(drop);
      setUnsure(drop);
      // 之前没存成、之后没再改的字段：按这次返回的实际设置再校正一遍
      const stale = Object.keys(failedAt.current);
      if (stale.length) revert(saved, stale, failedAt.current);
    } catch (e) {
      const msg = errorText(e);
      setErrors((cur) => ({ ...cur, ...Object.fromEntries(fields.map((f) => [f, msg])) }));
      fields.forEach((f) => {
        if ((versions.current[f] ?? 0) === at[f]) failedAt.current[f] = at[f];
      });
      // 没存成：界面上这些字段换回实际生效的值。优先重新读取（排队，不会读到比已确认更旧的）；读不到就退回最近一次确认的值
      const server = await queued(() => api.settingsGet()).catch(() => null);
      if (server) confirmed.current = server;
      setUnsure((cur) => {
        const next = { ...cur };
        fields.forEach((f) => (server ? delete next[f] : (next[f] = true)));
        return next;
      });
      if (confirmed.current) revert(confirmed.current, fields, at);
    }
  };
  const failed = [...new Set(Object.values(errors))];
  const note = Object.keys(unsure).some((f) => f in errors)
    ? "没保存成的设置已回退到上次确认的值，当前状态无法确认，可再试一次"
    : "没保存成的设置已恢复为实际生效的值";
  const error = loadError || (failed.length ? `${failed.join("；")}（${note}）` : "");
  useEffect(
    () => () => {
      Object.values(timers.current).forEach(clearTimeout);
      const rest = Object.assign({}, ...Object.values(pending.current));
      if (Object.keys(rest).length) save(rest);
    },
    [],
  );
  /** 本地改并立即保存 */
  const commit = (local: Partial<Settings>, p: Patch = local as Patch) => {
    bump(p);
    // 隐私按补丁里的子项合到最新状态上，不用调用方渲染时的快照（快速连切两个开关时前一个不会被改回去）
    setS((cur) => cur && { ...cur, ...local, ...(p.privacy && { privacy: { ...cur.privacy, ...p.privacy } }) });
    save(p);
  };
  /** 本地改，停一会儿再保存（同一个 key 只存最后一次） */
  const later = (key: string, local: Partial<Settings>, p: Patch) => {
    bump(p);
    setS((cur) => cur && { ...cur, ...local });
    pending.current[key] = p;
    clearTimeout(timers.current[key]);
    timers.current[key] = setTimeout(() => {
      delete pending.current[key];
      save(p);
    }, 600);
  };
  return { s, setS, error, commit, later };
}

/** 命令执行的管控：全局模式 + 白名单（主机可在「MCP 工具」里单独设模式） */
function CommandControl({
  mode,
  allowlist,
  onMode,
  onAllowlist,
}: {
  mode: CommandMode;
  allowlist: string[];
  onMode: (m: CommandMode) => void;
  onAllowlist: (rules: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const rule = draft.trim().split(/\s+/).join(" ");
    if (rule && !allowlist.includes(rule)) onAllowlist([...allowlist, rule]);
    setDraft("");
  };
  return (
    <section className="page-card host-form command-control">
      <h3>命令执行</h3>
      <p className="muted">
        命令不受目录限制，能做当前用户能做的任何事；个别主机可在它的「MCP 工具」里单独设。
        <br />
        这里只管云端 Claude 在本机跑命令。对话里的审批卡片是 Claude Code 自己的权限，在对话输入框旁的权限模式里改。
      </p>
      <div className="seg command-modes" role="radiogroup">
        {COMMAND_MODES.map((m) => (
          <button key={m.value} type="button" role="radio" aria-checked={mode === m.value} className={mode === m.value ? "active" : ""} onClick={() => onMode(m.value)}>
            {m.label}
            <span className="muted small">{m.hint}</span>
          </button>
        ))}
      </div>
      <div className="field-title">白名单 <span className="muted small">「白名单 + 确认」模式下直接执行</span></div>
      <ul className="root-list">
        {allowlist.map((r) => (
          <li key={r}>
            <code>{r}</code>
            <button className="icon" title="移除" onClick={() => onAllowlist(allowlist.filter((x) => x !== r))}>
              <Glyph c="×" icon="trash" />
            </button>
          </li>
        ))}
        {allowlist.length === 0 && <li className="muted">空：所有命令都要确认，可在确认弹窗里点「总是允许」加入</li>}
      </ul>
      <div className="row command-rule-add">
        <input
          className="grow"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
          placeholder="如 git 或 npm run build"
          spellCheck={false}
        />
        <button type="button" disabled={!draft.trim()} onClick={add}>
          添加
        </button>
      </div>
      <p className="muted small">
        按词匹配开头：git 放行全部 git 命令，git status 只放这一种；带 &amp; | &gt; 等拼接符或带路径的命令总要确认。
        <br />
        npm、mvn、node、python 会运行项目里的脚本，加进白名单等于允许运行项目代码。
      </p>
    </section>
  );
}

const FILE_ALERTS: { value: FileAlert; label: string }[] = [
  { value: "off", label: "关闭" },
  { value: "delete", label: "删除和移动" },
  { value: "all", label: "所有改动" },
];

/** 云端改动本机文件时弹系统通知 */
function FileAlertRow() {
  const [v, setV] = useState(fileAlert);
  return (
    <SetRow label="改动提醒" hint="云端 Claude 删除、移动或写入本机文件时弹系统通知；误改可在「操作记录 → 文件备份」恢复">
      <div className="segmented">
        {FILE_ALERTS.map((a) => (
          <button
            key={a.value}
            className={v === a.value ? "on" : ""}
            onClick={() => {
              setFileAlert(a.value);
              setV(a.value);
            }}
          >
            {a.label}
          </button>
        ))}
      </div>
    </SetRow>
  );
}

/** 本机权限：云端能访问的目录、命令执行模式和白名单，改了即时保存 */
export function PermsPanel({ onSaved }: { onSaved: (s: Settings) => void }) {
  const { s, error, commit } = useSettings(onSaved);
  if (!s) return error ? <p className="form-error">{error}</p> : null;

  const addRoot = async () => {
    const dir = await open({ directory: true, multiple: false });
    if (typeof dir === "string" && !s.roots.includes(dir)) commit({ roots: [...s.roots, dir] });
  };

  return (
    <>
      {error && <p className="form-error">{error}</p>}
      <section className="page-card host-form">
        <h3>文件访问</h3>
        <p className="muted">只有这些目录对云端开放，改动前自动备份。</p>
        <ul className="root-list">
          {s.roots.map((r) => (
            <li key={r}>
              <code>{r}</code>
              <button className="icon" title="移除" onClick={() => commit({ roots: s.roots.filter((x) => x !== r) })}>
                <Glyph c="×" icon="trash" />
              </button>
            </li>
          ))}
          {s.roots.length === 0 && <li className="muted">还没有添加，云端目前访问不到任何文件</li>}
        </ul>
        <button onClick={addRoot}>添加目录…</button>
        <FileAlertRow />
      </section>
      <CommandControl
        mode={s.commandMode}
        allowlist={s.commandAllowlist}
        onMode={(commandMode) => commit({ commandMode })}
        onAllowlist={(commandAllowlist) => commit({ commandAllowlist }, allowlistDiff(s.commandAllowlist, commandAllowlist))}
      />
      <ToolSwitches off={s.disabledTools} onChange={(disabledTools) => commit({ disabledTools })} />
    </>
  );
}

/** 内置工具逐个开关：描述只显示第一句，全文放悬停提示 */
function ToolSwitches({ off, onChange }: { off: string[]; onChange: (off: string[]) => void }) {
  const [tools, setTools] = useState<ToolBrief[]>([]);
  useEffect(() => {
    api.toolboxBuiltin().then(setTools).catch(() => {});
  }, []);
  return (
    <section className="page-card host-form">
      <h3>工具开关</h3>
      <p className="muted">关掉后云端调用会被拒绝，新开的会话里直接看不到。</p>
      <ul className="tool-switches">
        {tools.map((t) => {
          const on = !off.includes(t.name);
          return (
            <li key={t.name} className={on ? "" : "off"} title={t.description}>
              <code>{t.name}</code>
              <span className="muted grow">{t.description.split(/(?<=。)/)[0]}</span>
              <EnableSwitch name={t.name} checked={on} onChange={(v) => onChange([...off.filter((n) => n !== t.name), ...(v ? [] : [t.name])])} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** 内置能力概览：能做什么、主机默认映射（端口和名称） */
export function BuiltinPanel({ onSaved }: { onSaved: (s: Settings) => void }) {
  const { s, error, commit, later } = useSettings(onSaved);
  const [tools, setTools] = useState<ToolBrief[]>([]);
  const localPort = useLocalPort();
  // 端口改了会重建转发：输入时只改草稿，离开输入框或回车才保存
  const [port, setPort] = useState<number | null>(null);
  const portBox = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    api.toolboxBuiltin().then(setTools).catch(() => {});
  }, []);
  if (!s) return error ? <p className="form-error">{error}</p> : null;
  const device = s.device.trim();

  const commitPort = (n = port) => {
    if (n === null) return;
    setPort(null);
    if (n >= 1024 && n <= 65535 && n !== s.remotePort) commit({ remotePort: n });
  };
  // ＋/－ 按钮不抢焦点：不是在输入框里打字就直接保存
  const onPort = (n: number) => (portBox.current?.contains(document.activeElement) ? setPort(n) : commitPort(n));

  return (
    <>
      {error && <p className="form-error">{error}</p>}
      <section className="page-card">
        <h3>能做什么</h3>
        <p className="muted">
          云端 Claude 经 SSH 隧道读写文件、执行命令、用剪贴板、发通知、看图；范围在「权限」里设，哪台主机启用在主机的「MCP 工具」里选。
        </p>
        <p className="muted small">
          本机服务 <code>127.0.0.1:{localPort ?? "…"}</code> · {tools.length} 个工具
          {s.disabledTools.length > 0 && `（已关闭 ${s.disabledTools.length} 个，在「权限」里开关）`}
        </p>
        {tools.length > 0 && <ToolList tools={tools} />}
      </section>

      <section className="page-card host-form">
        <h3>主机默认映射</h3>
        <p className="muted">端口用于转发，名称用于注册到 Claude（工具名 mcp__名称__…）。</p>
        <SetRow label="云端端口" hint="改端口后，在主机的「MCP 工具」里重新注册一次。离开输入框或按回车后保存">
          <span ref={portBox} onBlur={() => commitPort()} onKeyDown={(e) => e.key === "Enter" && commitPort()}>
            <NumberInput min={1024} max={65535} value={port ?? s.remotePort} onChange={onPort} />
          </span>
        </SetRow>
        <SetRow label="名称" hint="只影响以后的注册">
          <input
            value={s.builtinAlias}
            onChange={(e) => later("alias", { builtinAlias: e.target.value }, { builtinAlias: e.target.value.trim() })}
            placeholder={`${defaultCloudName(BUILTIN_NAME, device)}，可改成如 win-home`}
            spellCheck={false}
          />
        </SetRow>
      </section>
    </>
  );
}

/** 这台电脑：标识、访问令牌 */
export function DevicePanel({ onSaved }: { onSaved: (s: Settings) => void }) {
  const { s, setS, error, later } = useSettings(onSaved);
  if (!s) return error ? <p className="form-error">{error}</p> : null;
  const device = s.device.trim();
  const regen = async () => {
    const ok = await ask("更换令牌后，已注册的云端 Claude Code 需要在主机的「MCP 工具」里重新注册。继续？", { title: "更换令牌", kind: "warning", okLabel: "更换" });
    if (!ok) return;
    try {
      const next = await api.settingsRegenToken();
      setS(next);
      onSaved(next);
    } catch (e) {
      message(`没有更换成功，原来的令牌仍然有效，已注册的云端不受影响。\n${errorText(e)}`, { title: "更换令牌", kind: "error" });
    }
  };

  return (
    <>
      {error && <p className="form-error">{error}</p>}
      <section className="page-card host-form">
        <h3>标识</h3>
        <p className="muted">多台电脑连同一台主机时设不同的标识，云端名字才不会互相覆盖；映射端口也要错开。</p>
        <SetRow label="电脑标识">
          <input
            value={s.device}
            onChange={(e) => later("device", { device: e.target.value }, { device: e.target.value.trim() })}
            placeholder="可选，如 home / office"
            spellCheck={false}
          />
        </SetRow>
        <p className="muted small">
          没自定义名称的工具会自动加上它，如 <code>{defaultCloudName("playwright", device)}</code>
        </p>
      </section>

      <section className="page-card host-form">
        <h3>访问令牌</h3>
        <p className="muted">内置工具和本机命令类工具用它验证云端，注册时自动写入；HTTP 类工具用自己的鉴权。</p>
        <div className="row token-row">
          <code className="grow">
            {s.token.slice(0, 6)}…{s.token.slice(-4)}
          </code>
          <button onClick={() => copyText(s.token, "访问令牌")}>复制</button>
          <button onClick={regen}>更换</button>
        </div>
      </section>
    </>
  );
}
