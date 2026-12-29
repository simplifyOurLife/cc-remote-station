import { FormEvent, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Caret, Glyph } from "./LineIcon";
import { api, BUILTIN_CLOUD_NAME, BUILTIN_NAME, defaultCloudName, errorText, KeyValue, ToolboxItem, ToolboxTest, ToolBrief } from "./api";
import { ask } from "./modal";
import { NumberInput } from "./NumberInput";
import { EnableSwitch, Switch } from "./SetRow";
import { getUiTheme } from "./theme";
import { freePort, ToolboxImport } from "./ToolboxImport";

/** 测试结果只留在内存里：切换页面不丢，重启后重新测。按来源配置（命令、地址、请求头等）记：
 *  表单里测的草稿配置取消后不会显示到已保存的同名工具上，改了来源再保存也不沿用旧结果 */
const testCache = new Map<string, ToolboxTest>();
function sourceKey(item: ToolboxItem) {
  return JSON.stringify(
    item.kind === "stdio" ? [item.kind, item.command, item.args, item.env, item.cwd] : [item.kind, item.url, item.headers, item.legacySse],
  );
}

const KIND_LABEL = { stdio: "本机命令", http: "HTTP 服务" };

/**
 * 按空格拆命令行，规则同 Windows（CommandLineToArgvW）：双引号里的空格保留，引号可以出现在参数中间（a"b c" 是一个参数）；
 * 反斜杠只在双引号前才是转义（2n 个加引号 → n 个、引号起止；2n+1 个加引号 → n 个加一个字面引号），其余反斜杠原样，
 * Windows 路径不用改写。和 joinCommand 往返无损（含空参数、带引号的 JSON 参数）
 */
export function splitCommand(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let started = false;
  let quoted = false;
  for (let i = 0; i < line.length; ) {
    const c = line[i];
    if (c === "\\") {
      let n = 0;
      while (line[i] === "\\") n++, i++;
      if (line[i] === '"') {
        cur += "\\".repeat(n >> 1);
        if (n % 2) (cur += '"'), i++;
      } else cur += "\\".repeat(n);
      started = true;
    } else if (c === '"') {
      // 引号里连着两个引号算一个字面引号（同 Windows）
      if (quoted && line[i + 1] === '"') (cur += '"'), (i += 2);
      else (quoted = !quoted), i++;
      started = true;
    } else if (/\s/.test(c) && !quoted) {
      if (started) out.push(cur);
      cur = "";
      started = false;
      i++;
    } else (cur += c), (started = true), i++;
  }
  if (started) out.push(cur);
  return out;
}

/** splitCommand 的逆：含空白、引号或为空的参数加引号，引号前的反斜杠加倍再转义引号，结尾的反斜杠加倍 */
function joinCommand(parts: string[]) {
  return parts
    .map((p) => {
      if (p && !/[\s"]/.test(p)) return p;
      let s = '"';
      for (let i = 0; i < p.length; ) {
        let n = 0;
        while (p[i] === "\\") n++, i++;
        if (i === p.length) s += "\\".repeat(n * 2);
        else if (p[i] === '"') (s += "\\".repeat(n * 2 + 1) + '"'), i++;
        else (s += "\\".repeat(n) + p[i]), i++;
      }
      return s + '"';
    })
    .join(" ");
}

function parseKV(text: string, sep: string): KeyValue[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.includes(sep))
    .map((l) => {
      const i = l.indexOf(sep);
      return { key: l.slice(0, i).trim(), value: l.slice(i + 1).trim() };
    })
    .filter((kv) => kv.key);
}

function formatKV(list: KeyValue[], sep: string) {
  return list.map((kv) => `${kv.key}${sep}${kv.value}`).join("\n");
}

function describe(item: ToolboxItem) {
  return item.kind === "stdio" ? joinCommand([item.command, ...item.args]) : item.url;
}

/** HTTP 条目本机一侧的 host:port */
function localTarget(url: string) {
  try {
    const u = new URL(url);
    return u.port ? u.host : `${u.hostname}:${u.protocol === "https:" ? 443 : 80}`;
  } catch {
    return "";
  }
}

/** 云端 Claude Code 用的地址，和后端注册（toolbox.rs 的 cloud_url）同一规则：本机命令和标准 HTTP 都经内置服务的
 *  /mcp/<名字>（过隐私网关）；只有旧版 SSE 直接转发，本机地址的 host:port 换成云端 127.0.0.1:云端端口、协议和路径不变 */
function cloudUrl(item: ToolboxItem) {
  if (item.kind === "stdio" || !item.legacySse) return `http://127.0.0.1:${item.remotePort}/mcp/${item.name}`;
  try {
    const u = new URL(item.url);
    u.hostname = "127.0.0.1";
    u.port = String(item.remotePort);
    return u.toString();
  } catch {
    return "";
  }
}

export function ToolList({ tools }: { tools: ToolBrief[] }) {
  return (
    <div className="mcp-tools">
      {tools.map((t) => (
        <code key={t.name} title={t.description}>
          {t.name}
        </code>
      ))}
    </div>
  );
}

/** 共享其他 MCP：用户加的本机/局域网 MCP（内置能力在「概览」里） */
export function ToolboxPage({
  builtinPort,
  device,
  items,
  onItemsChange,
}: {
  /** 内置工具的云端端口：新增时避开 */
  builtinPort: number;
  /** 这台电脑的标识，云端名字的后缀 */
  device: string;
  items: ToolboxItem[];
  onItemsChange: (items: ToolboxItem[]) => void;
}) {
  /** 展开了工具列表的行 */
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<ToolboxItem | "new" | null>(null);
  const [importing, setImporting] = useState(false);
  /** 正在测试的来源（sourceKey） */
  const [testing, setTesting] = useState<Set<string>>(new Set());
  /** 列表里测试失败的提示，按来源（sourceKey）记 */
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [, rerender] = useState(0);

  const toggleOpen = (name: string) => setOpen(open === name ? null : name);

  /** 保存按「改动」排队：每次改动都作用在上一次保存后的最新列表上，不用发起时的页面快照。
   *  快速切两个开关、两次都成功时两项改动都保留，后一次不会把前一次改回去 */
  const latest = useRef(items);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const pending = useRef(0);
  // 没有排队中的保存时跟上外部传入的列表；排队期间以保存结果为准
  if (!pending.current) latest.current = items;
  const save = (change: (cur: ToolboxItem[]) => ToolboxItem[]) => {
    pending.current++;
    const job = queue.current.then(async () => {
      try {
        const saved = await api.toolboxSave(change(latest.current));
        latest.current = saved;
        onItemsChange(saved);
        setError("");
      } catch (e) {
        setError(errorText(e));
        throw e;
      } finally {
        pending.current--;
      }
    });
    queue.current = job.catch(() => {});
    return job;
  };

  /** 每个来源最后一次测试的序号：同一来源又测了一次，先发的迟到回执（成功或失败）都丢掉 */
  const testSeq = useRef(new Map<string, number>());
  /**
   * 失败提示和成功结果一样按来源记：测试中改了同名工具的来源，旧来源的失败不显示到新来源上。
   * 在测的也按来源记（可同时测几个），各自的按钮各自禁用
   */
  const test = async (item: ToolboxItem) => {
    const key = sourceKey(item);
    const my = (testSeq.current.get(key) ?? 0) + 1;
    testSeq.current.set(key, my);
    const latestOne = () => testSeq.current.get(key) === my;
    setTesting((t) => new Set(t).add(key));
    setRowError((r) => ({ ...r, [key]: "" }));
    try {
      const r = await api.toolboxTest(item);
      if (latestOne()) {
        testCache.set(key, r);
        setOpen(item.name);
      }
    } catch (e) {
      if (latestOne()) {
        testCache.delete(key);
        setRowError((r) => ({ ...r, [key]: errorText(e) }));
      }
    } finally {
      if (latestOne())
        setTesting((t) => {
          const next = new Set(t);
          next.delete(key);
          return next;
        });
      rerender((n) => n + 1);
    }
  };

  const remove = async (item: ToolboxItem) => {
    const ok = await ask(`从工具箱删除「${item.name}」？\n用过它的主机要在主机的「MCP 工具」里重新注册，才会从云端移除。`, {
      title: "删除 MCP",
      kind: "warning",
      okLabel: "删除",
    });
    if (ok) await save((cur) => cur.filter((i) => i.name !== item.name)).catch(() => {});
  };

  const submit = async (item: ToolboxItem, original: string | null) => {
    await save((cur) => (original === null ? [...cur, item] : cur.map((i) => (i.name === original ? item : i))));
    setEditing(null);
  };

  return (
    <section className="page-card toolbox">
      <div className="card-head">
        <div>
          <h3 className="dup">其他 MCP</h3>
          <p className="muted">每个工具带一份默认映射（→ 名称 :云端端口）；哪台主机用哪些，在主机的「MCP 工具」里选。</p>
        </div>
        <div className="card-head-actions">
          <button onClick={() => setImporting(true)} title="从本机 Claude Code / Claude Desktop / Cursor 的配置里批量导入">
            <Glyph c="↓" icon="download" size={14} /> 从本机导入
          </button>
          <button className={getUiTheme() === "minimal" ? "" : "primary"} onClick={() => setEditing("new")}>
            <Glyph c="＋" size={14} /> 添加 MCP
          </button>
        </div>
      </div>

      <div className="tool-list">
        {items.map((item) => {
          const result = testCache.get(sourceKey(item));
          const failed = rowError[sourceKey(item)];
          const isOpen = open === item.name;
          return (
            <div key={item.name} className={`tool-row ${item.enabled ? "" : "off"}`}>
              <div className="tool-row-main">
                <span className={`mcp-state ${failed ? "error" : item.enabled ? "ok" : "idle"}`} />
                <span className="tool-name">{item.name}</span>
                <span className="toolbox-kind">
                  {KIND_LABEL[item.kind]}
                  {item.kind === "http" && item.legacySse && " · SSE"}
                </span>
                {!item.enabled && <span className="muted small">已停用</span>}
                <div className="grow" />
                <div className="tool-actions">
                  <button disabled={testing.has(sourceKey(item))} onClick={() => test(item)}>
                    {testing.has(sourceKey(item)) ? "测试中…" : "测试"}
                  </button>
                  <button onClick={() => setEditing(item)}>编辑</button>
                  <button className="icon tool-del" title="删除" onClick={() => remove(item)}>
                    <Glyph c="×" icon="trash" />
                  </button>
                  <EnableSwitch
                    name={item.name}
                    title="停用后云端暂时用不了它，不用重新配置主机"
                    checked={item.enabled}
                    onChange={(enabled) => save((cur) => cur.map((i) => (i.name === item.name ? { ...i, enabled } : i))).catch(() => {})}
                  />
                </div>
              </div>
              <div className="tool-row-meta">
                <span className="toolbox-map" title={describe(item)}>
                  <code className="toolbox-desc">{item.kind === "stdio" ? describe(item) : localTarget(item.url)}</code>
                </span>
                <button className="cloud-name" title={`主机默认映射，点击修改\n云端地址：${cloudUrl(item)}`} onClick={() => setEditing(item)}>
                  → {item.alias || defaultCloudName(item.name, device)} :{item.remotePort}
                </button>
                {result ? (
                  <button className="link" onClick={() => toggleOpen(item.name)}>
                    {result.tools.length} 个工具 <Caret open={isOpen} neon={["▴", "▾"]} />
                  </button>
                ) : (
                  <span className="muted">未测试</span>
                )}
              </div>
              {failed && <div className="form-error mcp-error">{failed}</div>}
              {isOpen && result && (
                <>
                  {result.server && <div className="muted tool-server">{result.server}</div>}
                  <ToolList tools={result.tools} />
                </>
              )}
            </div>
          );
        })}
      </div>
      {items.length === 0 && (
        <p className="muted toolbox-empty">
          还没有其他 MCP。可以加本机命令（如 <code>npx -y @playwright/mcp@latest</code>，让云端 Claude 操作你本机的浏览器），
          或本机/局域网的 HTTP MCP 地址。
        </p>
      )}
      {error && <p className="form-error">{error}</p>}

      {/* 弹窗挂到 body：卡片的切角 clip-path 会把 fixed 定位的弹窗也裁掉 */}
      {editing &&
        createPortal(
          <ToolboxForm
            initial={editing === "new" ? null : editing}
            others={items.filter((i) => editing === "new" || i.name !== editing.name)}
            builtinPort={builtinPort}
            device={device}
            onSubmit={(item) => submit(item, editing === "new" ? null : editing.name)}
            onCancel={() => setEditing(null)}
          />,
          document.body,
        )}
      {importing &&
        createPortal(
          <ToolboxImport
            items={items}
            builtinPort={builtinPort}
            onImport={async (added) => {
              await save((cur) => [...cur, ...added]);
              setImporting(false);
            }}
            onCancel={() => setImporting(false)}
          />,
          document.body,
        )}
    </section>
  );
}

function ToolboxForm({
  initial,
  others,
  builtinPort,
  device,
  onSubmit,
  onCancel,
}: {
  initial: ToolboxItem | null;
  /** 其他条目：名字和云端端口不能重复 */
  others: ToolboxItem[];
  builtinPort: number;
  device: string;
  onSubmit: (item: ToolboxItem) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [alias, setAlias] = useState(initial?.alias ?? "");
  // 新条目默认取已用端口里最大的下一个（到顶了从低处找空的；全满就留空让用户填，保存时会报占用）
  const [remotePort, setRemotePort] = useState(
    () => initial?.remotePort || freePort(new Set([builtinPort, ...others.map((i) => i.remotePort)])) || 0,
  );
  const [kind, setKind] = useState<ToolboxItem["kind"]>(initial?.kind ?? "stdio");
  const [commandLine, setCommandLine] = useState(initial?.kind === "stdio" ? joinCommand([initial.command, ...initial.args]) : "");
  const [cwd, setCwd] = useState(initial?.kind === "stdio" ? initial.cwd ?? "" : "");
  const [envText, setEnvText] = useState(initial?.kind === "stdio" ? formatKV(initial.env, "=") : "");
  const [url, setUrl] = useState(initial?.kind === "http" ? initial.url : "");
  const [headersText, setHeadersText] = useState(initial?.kind === "http" ? formatKV(initial.headers, ": ") : "");
  const [legacySse, setLegacySse] = useState(initial?.kind === "http" && initial.legacySse);
  const [testing, setTesting] = useState(false);
  /** 最近一次测试的回执（成功结果 r 或失败原因 error）和它测的来源（sourceKey） */
  const [result, setResult] = useState<{ key: string; r?: ToolboxTest; error?: string } | null>(null);
  const [error, setError] = useState("");

  /** 把表单变成条目；不合法时抛出提示文字 */
  const build = (): ToolboxItem => {
    const n = name.trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(n)) throw "名字只能用英文字母、数字、- 和 _，最多 32 个字符";
    if (n === BUILTIN_NAME || n === BUILTIN_CLOUD_NAME) throw `名字 ${n} 已被内置工具占用`;
    if (others.some((i) => i.name === n)) throw `工具箱里已经有「${n}」`;
    if (!(remotePort >= 1024 && remotePort <= 65535)) throw "默认映射端口要在 1024–65535 之间";
    if (remotePort === builtinPort) throw `默认映射端口 ${remotePort} 已被内置工具占用`;
    const clash = others.find((i) => i.remotePort === remotePort);
    if (clash) throw `默认映射端口 ${remotePort} 已被「${clash.name}」占用`;
    const a = alias.trim();
    if (a && !/^[A-Za-z0-9_-]{1,48}$/.test(a)) throw "默认映射名称只能用英文字母、数字、- 和 _";
    const enabled = initial?.enabled ?? true;
    return { name: n, enabled, remotePort, alias: a, ...source() } as ToolboxItem;
  };
  /** 表单里的来源配置（决定连到哪、怎么连的那部分）；不合法时抛出提示文字 */
  const source = () => {
    if (kind === "stdio") {
      // 启动命令没改过就原样用保存的参数，不经过一次拆分
      const [command, ...args] =
        initial?.kind === "stdio" && commandLine === joinCommand([initial.command, ...initial.args])
          ? [initial.command, ...initial.args]
          : splitCommand(commandLine.trim());
      if (!command) throw "请填启动命令";
      return { kind, command, args, env: parseKV(envText, "="), cwd: cwd.trim() || null };
    }
    if (!/^https?:\/\/\S+$/.test(url.trim()) || !localTarget(url.trim())) throw "本机地址要以 http:// 或 https:// 开头，如 http://127.0.0.1:17823/mcp";
    return { kind, url: url.trim(), headers: parseKV(headersText, ":"), legacySse };
  };
  /** 当前来源的键：测试结果只在它和发起测试时一致时显示，改了命令、地址、请求头等旧结果就不算数 */
  let currentKey: string | null = null;
  try {
    currentKey = sourceKey(source() as ToolboxItem);
  } catch {
    // 来源还没填完整
  }
  const tested = result && result.key === currentKey ? result : null;
  const shownResult = tested?.r ?? null;
  const testError = tested?.error ?? "";

  const run = async (action: (item: ToolboxItem) => Promise<void>) => {
    let item: ToolboxItem;
    try {
      item = build();
    } catch (msg) {
      setError(String(msg));
      return;
    }
    setError("");
    try {
      await action(item);
    } catch (e) {
      setError(errorText(e));
    }
  };

  /** 只认最后一次测试的回执：测试中改了来源又测一次，先发的迟到也不会盖掉 */
  const testSeq = useRef(0);
  const test = () =>
    run(async (item) => {
      const my = ++testSeq.current;
      const key = sourceKey(item);
      setTesting(true);
      setResult(null);
      try {
        const r = await api.toolboxTest(item);
        testCache.set(key, r);
        if (my === testSeq.current) setResult({ key, r });
      } catch (e) {
        // 失败也连同来源记下：只在来源与测试时一致时显示，改了来源（之后又改回来也一样按键比）不显示到别的来源上
        if (my === testSeq.current) setResult({ key, error: errorText(e) });
      } finally {
        if (my === testSeq.current) setTesting(false);
      }
    });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    run(onSubmit);
  };

  let preview = "";
  try {
    preview = cloudUrl(build());
  } catch {
    // 表单还没填完，没有完整地址
  }
  const shown = alias.trim() || defaultCloudName(name.trim() || "名称", device);
  const local = kind === "stdio" ? splitCommand(commandLine.trim())[0] || "本机命令" : localTarget(url.trim()) || "本机地址";

  return (
    <div className="terminal-overlay" onKeyDown={(e) => e.key === "Escape" && onCancel()}>
      <form className="dialog host-form host-edit toolbox-form" onSubmit={submit}>
        <div className="upd-scan" />
        <div className="he-top">
          <span className="upd-tag">{initial ? "EDIT TOOL" : "NEW TOOL"}</span>
          <h3>{initial ? `编辑 ${initial.name}` : "添加 MCP"}</h3>
          <button type="button" className="he-close" onClick={onCancel} title="关闭（Esc）">
            <Glyph c="×" />
          </button>
        </div>
        {/* 实时显示映射：本机来源 ⇄ 云主机端口 · Claude 里的名字 */}
        <div className="he-cmd" title={preview || undefined}>
          <i>⇄</i> {local} <em>→</em> cloud:{remotePort} <em>·</em> {shown}
        </div>

        <div className="he-body">
          <section className="he-sec">
            <header><b>01</b>来源</header>
            <div className="he-grid">
              <label>
                名称
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder="如 playwright（英文标识）" autoFocus spellCheck={false} />
              </label>
              {/* 不能用 label 包：label 会把整块区域的悬停、按下和点击都转给第一个按钮 */}
              <div className="he-field">
                类型
                <div className="he-seg" role="radiogroup" aria-label="类型">
                  {(
                    [
                      ["stdio", "本机命令"],
                      ["http", "HTTP 服务"],
                    ] as const
                  ).map(([k, label]) => (
                    <button
                      type="button"
                      key={k}
                      role="radio"
                      aria-checked={kind === k}
                      className={kind === k ? "on" : ""}
                      onClick={() => {
                        setKind(k);
                        setResult(null);
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              {kind === "stdio" ? (
                <>
                  <label className="span2">
                    启动命令
                    <input value={commandLine} onChange={(e) => setCommandLine(e.target.value)} placeholder="npx -y @playwright/mcp@latest" spellCheck={false} />
                    <small className="he-help">由 cc-remote-station 在本机启动，云端第一次用到时才运行；含空格的参数用双引号括起来</small>
                  </label>
                  <label className="span2">
                    工作目录
                    <input value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="可选" spellCheck={false} />
                  </label>
                  <label className="span2">
                    环境变量
                    <textarea rows={2} value={envText} onChange={(e) => setEnvText(e.target.value)} placeholder={"可选，每行一个\nAPI_KEY=xxxx"} spellCheck={false} />
                  </label>
                </>
              ) : (
                <>
                  <label className="span2">
                    本机地址
                    <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://127.0.0.1:17823/mcp" spellCheck={false} />
                    <small className="he-help">本机或局域网里 MCP 服务的完整地址，其中的 host:port 就是转发目标</small>
                  </label>
                  <label className="span2">
                    请求头
                    <textarea rows={2} value={headersText} onChange={(e) => setHeadersText(e.target.value)} placeholder={"可选，每行一个\nAuthorization: Bearer xxxx"} spellCheck={false} />
                    <small className="muted">本机转发时加上，不发到云端（旧版 SSE 除外）</small>
                  </label>
                  <div className="he-opt span2">
                    <span>
                      <b>旧版 SSE 协议</b>
                      <small>地址一般以 /sse 结尾；不确定时先关着，测试失败再试。打开后直接转发，不过隐私网关</small>
                    </span>
                    <Switch label="旧版 SSE 协议" checked={legacySse} onChange={setLegacySse} />
                  </div>
                </>
              )}
            </div>
          </section>

          <section className="he-sec">
            <header><b>02</b>主机默认映射</header>
            <div className="he-grid">
              <label>
                云主机端口
                <NumberInput min={1024} max={65535} value={remotePort} onChange={setRemotePort} />
              </label>
              <label>
                在 Claude 里的名字
                <input value={alias} onChange={(e) => setAlias(e.target.value)} placeholder={defaultCloudName(name.trim() || "名称", device)} spellCheck={false} />
              </label>
              <p className="he-note span2">每台主机默认这样映射：端口用于端口转发，名字用于注册到 Claude；个别主机可在主机的「MCP 工具」里另改</p>
            </div>
          </section>

          {shownResult && (
            <div className="toolbox-result">
              <span className="ok">●</span> 连接成功{shownResult.server && `：${shownResult.server}`}，共 {shownResult.tools.length} 个工具
              <ToolList tools={shownResult.tools} />
            </div>
          )}
        </div>

        {(error || testError) && <p className="form-error">{error || testError}</p>}
        <div className="dialog-actions">
          <button type="button" disabled={testing} onClick={test}>
            {testing ? "测试中…" : "测试连接"}
          </button>
          <span className="he-hint" />
          <button type="button" onClick={onCancel}>
            取消
          </button>
          <button type="submit" className="primary">
            保存
          </button>
        </div>
      </form>
    </div>
  );
}
