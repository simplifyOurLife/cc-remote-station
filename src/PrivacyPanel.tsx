import { ReactNode, useEffect, useState } from "react";
import { Glyph } from "./LineIcon";
import { useSettings } from "./AccessSettings";
import { Switch } from "./SetRow";
import { useMinimal } from "./theme";
import { api, errorText, Grant, Host, Privacy, PrivacyPreview, privacySummary, Settings } from "./api";

/** 隐私网关：各处理项开关、受保护文件规则、试一试预览；改了即时保存 */
export function PrivacyPanel({ onSaved }: { onSaved: (s: Settings) => void }) {
  const { s, setS, error, commit } = useSettings(onSaved);
  if (!s) return error ? <p className="form-error">{error}</p> : null;
  const pv = s.privacy;
  // 只提交改了的字段，后端合并：页面开着时确认弹窗新增的「总是允许」不会被旧快照盖掉
  const set = (p: Partial<Privacy>) => commit({ privacy: { ...pv, ...p } }, { privacy: p });
  // 撤销在后端设置锁里删，返回的整份设置替换本地
  const revoke = (g: Grant) =>
    api.privacyRevoke(g).then((next) => {
      setS(next);
      onSaved(next);
    });

  return (
    <>
      {error && <p className="form-error">{error}</p>}
      <section className="page-card host-form">
        <h3>处理项</h3>
        <p className="muted">只改发给云端的内容，本机文件和操作记录不变；接入的其他 MCP 只做路径脱敏和身份替换（旧版 SSE 协议除外）。</p>
        <ul className="pv-items">
          <Item
            on={pv.maskPaths}
            onChange={(maskPaths) => set({ maskPaths })}
            tag="PATHS"
            title="路径脱敏" brief="本机路径显示成代号，不露用户名和磁盘结构"
            example={["D:\\github\\project\\src\\a.ts", "[project]\\src\\a.ts"]}
            note="开关后新开的会话才完全按新写法"
          >
            授权目录显示为 [目录名]，用户目录显示为 [home]，Windows 用户名和磁盘结构不外露；云端传回的路径在本机换回真实路径。
          </Item>
          <Item
            on={pv.maskIdentity}
            onChange={(maskIdentity) => set({ maskIdentity })}
            tag="IDENTITY"
            title="身份替换" brief="用户名、计算机名、git 姓名和邮箱换成记号"
            example={["DESKTOP-8F2K\\zhangsan", "[@pc]\\[@user]"]}
            note="识别到哪些见下方「试一试」；改了 git 配置或授权目录重启后生效"
          >
            Windows 用户名、计算机名、域名、git 姓名和邮箱（含授权目录下各仓库自己配的）显示为 [@user] [@pc] [@domain] [@git-user] [@git-email]，whoami、git log 这类输出里也不外露；云端传回的记号在本机换回真实值。admin 这类常见名字、不到 3 个字母的英文名、单字不换。
          </Item>
          <Item
            on={pv.maskMachine}
            onChange={(maskMachine) => set({ maskMachine })}
            tag="MACHINE"
            title="网络与机器信息" brief="本机的 IP、MAC、网关、DNS 和时区名换成记号"
            example={["IPv4 192.168.1.23 · Asia/Shanghai", "IPv4 [@ip] · [@timezone]"]}
            note="识别到哪些见下方「试一试」；换了网络 5 分钟内自动更新"
          >
            本机各网卡的 IP、MAC、网关、DNS 服务器、网络域名后缀和时区名（Asia/...、China Standard Time、中文名）显示为 [@ip] [@mac] [@gateway] [@dns] [@dns-domain] [@timezone]，读文件和命令输出（ipconfig、Get-NetIPAddress、java 属性等）里都不外露；云端传回的记号在本机换回真实值。只换本机自己的值，项目配置里写的服务器地址不动。
          </Item>
          <Item
            on={pv.shiftTime}
            onChange={(shiftTime) => set({ shiftTime })}
            tag="TIME"
            title="时间换算" brief="命令输出里的时间换算到云主机时区"
            example={["2026/12/02 周三  09:27", "2026/12/02 周三  01:27"]}
            note="只换命令输出；不带日期的时间要整行只有它才换"
          >
            dir、git log、PowerShell、time /t 等命令输出里的时间换算到云主机时区，systeminfo 里的「(UTC+08:00) 北京…」也换成云主机时区。文件内容不换，免得 Claude 改文件时对不上。
          </Item>
          <Item
            on={pv.englishOutput}
            onChange={(englishOutput) => set({ englishOutput })}
            tag="LOCALE"
            title="命令英文输出" brief="命令提示变成英文，不暗示本机是中文系统"
            example={["D:\\project 的目录 · 3 个文件", "Directory of [project] · 3 File(s)"]}
            note="只管 Windows cmd 自己的提示；日期里的「周二」由时间换算去掉"
          >
            执行前切到 UTF-8 代码页，dir、报错等提示变成英文，不暗示本机是中文系统；git、python 也按英文和 UTF-8 运行（LANG、LC_ALL、PYTHONUTF8）。systeminfo 里的系统名去掉「家庭版 中文版」这类中文，区域设置显示为 en-us；mvn -v、java 属性、python locale 里的 zh_CN、GBK、936 换成英文环境的值；中文文件名照常显示。
          </Item>
          <Item
            on={pv.maskEnv}
            onChange={(maskEnv) => set({ maskEnv })}
            tag="ENV"
            title="命令环境变量过滤" brief="命令读不到公司域名、令牌、密码这类环境变量"
            example={["set → USERDNSDOMAIN=CORP.LOCAL · GITHUB_TOKEN=ghp_…", "set → （这两项不存在）"]}
            note="项目脚本要用环境变量里的令牌时关掉，或把令牌放进项目自己的 .env"
          >
            云端执行的命令拿不到公司域名、登录服务器、处理器型号、OneDrive 路径，以及名字里带 TOKEN、SECRET、PASSWORD、API_KEY、CREDENTIAL 的环境变量，set、echo %X%、node -p process.env 都看不到。本机程序和工具箱里的 MCP 不受影响。
          </Item>
          <Item on={pv.stripImageMeta} onChange={(stripImageMeta) => set({ stripImageMeta })} tag="IMAGE" title="图片去元数据" brief="去掉拍摄时间、设备和定位信息，长边缩到 1568 像素" note="关掉后原图原样发出，上限 5MB">
            看图前重新编码：去掉 EXIF（拍摄时间、设备型号、GPS 定位），按拍摄方向转正，长边缩到 1568 像素。
          </Item>
          <Item on={pv.hideSizes} onChange={(hideSizes) => set({ hideSizes })} tag="SIZES" title="列目录不带大小" brief="列目录时只给文件名，不给字节数" note="默认关：Claude 靠大小判断文件要不要分段读">
            列目录时只给文件名，不给字节数。命令（如 dir）输出里的大小不受影响。
          </Item>
          <Item on={pv.protect} onChange={(protect) => set({ protect })} tag="PROTECT" title="受保护文件确认" brief="读 .env、私钥这类文件前先在本机确认" note="规则见下方">
            读 .env、私钥这类文件前在本机弹窗确认，按内容搜索时跳过它们；systeminfo、ipconfig、netstat、wmic 这类查时区、网卡、硬件的命令和 curl、Invoke-WebRequest 这类从本机联网的命令白名单不自动放行。本机程序自己读不受影响：让 Claude 跑项目照样能用里面的密码。
          </Item>
        </ul>
      </section>
      <ProtectedFiles pv={pv} set={set} revoke={revoke} />
      <TryIt pv={pv} roots={s.roots} />
    </>
  );
}

function Item(p: { on: boolean; onChange: (on: boolean) => void; tag: string; title: string; brief: string; example?: [string, string]; note: string; children: ReactNode }) {
  const minimal = useMinimal();
  const [open, setOpen] = useState(false);
  const full = !minimal || open;
  return (
    <li className={p.on ? "on" : ""}>
      <div className="pv-text">
        <span className="pv-tag">{p.tag}</span>
        <b>{p.title}</b>
        {minimal && (
          <p>
            {p.brief}{" "}
            <button type="button" className="link pv-more" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? "收起" : "详情"}
            </button>
          </p>
        )}
        {full && <p>{p.children}</p>}
        {full && p.example && (
          <code className="pv-example">
            {p.example[0]} <i>→</i> {p.example[1]}
          </code>
        )}
        {full && <small className="muted">{p.note}</small>}
      </div>
      <Switch label={p.title} checked={p.on} onChange={p.onChange} />
    </li>
  );
}

/** 受保护文件规则、按主机记的「总是允许」 */
function ProtectedFiles({ pv, set, revoke }: { pv: Privacy; set: (p: Partial<Privacy>) => void; revoke: (g: Grant) => Promise<void> }) {
  const [draft, setDraft] = useState("");
  const [revokeError, setRevokeError] = useState("");
  const onRevoke = (g: Grant) =>
    revoke(g).then(
      () => setRevokeError(""),
      (e) => setRevokeError(`「${g.file ?? "剪贴板"}」没有撤销，授权仍然有效：${errorText(e)}`),
    );
  const [hosts, setHosts] = useState<Host[]>([]);
  useEffect(() => {
    api.hostsList().then(setHosts).catch(() => {});
  }, []);
  const hostName = (id: string) => (id ? (hosts.find((h) => h.id === id)?.name ?? "已删除的主机") : "本机程序");
  const add = () => {
    const rule = draft.trim();
    if (rule && !pv.protectedFiles.includes(rule)) set({ protectedFiles: [...pv.protectedFiles, rule] });
    setDraft("");
  };
  return (
    <section className={`page-card host-form${pv.protect ? "" : " pv-off"}`}>
      <h3>受保护文件</h3>
      <p className="muted">
        云端读写这些文件要先在本机确认，命令里出现也不自动放行；「全部允许」模式拦不住命令。
        {!pv.protect && " 现在「受保护文件确认」已关闭，规则不生效。"}
      </p>
      <ul className="root-list">
        {pv.protectedFiles.map((r) => (
          <li key={r}>
            <code>{r}</code>
            <button className="icon" title="移除" onClick={() => set({ protectedFiles: pv.protectedFiles.filter((x) => x !== r) })}>
              <Glyph c="×" icon="trash" />
            </button>
          </li>
        ))}
        {pv.protectedFiles.length === 0 && <li className="muted">空：所有文件都直接给云端读</li>}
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
          placeholder="如 *.sql 或 secrets/ 或 config/prod.yml"
          spellCheck={false}
        />
        <button type="button" disabled={!draft.trim()} onClick={add}>
          添加
        </button>
      </div>
      <p className="muted small">不区分大小写，* 通配：不带 / 按文件名匹配；以 / 结尾匹配目录下所有文件；中间带 / 匹配路径结尾。</p>
      {pv.grants.length > 0 && (
        <>
          <div className="field-title">
            已总是允许 <span className="muted small">确认弹窗里选过「总是允许」的，只对当时发起的那台主机生效</span>
          </div>
          <ul className="root-list">
            {pv.grants.map((g) => (
              <li key={`${g.host}|${g.file ?? ""}`}>
                <code>{g.file ?? "剪贴板"}</code>
                <span className="muted small">{hostName(g.host)}</span>
                <button className="icon" title="撤销，下次读取重新询问" onClick={() => onRevoke(g)}>
                  <Glyph c="×" icon="trash" />
                </button>
              </li>
            ))}
          </ul>
          {revokeError && <p className="form-error">{revokeError}</p>}
        </>
      )}
    </section>
  );
}

const WEEK = "日一二三四五六";

/** 示例：一段 dir 输出 + git log，路径用第一个授权目录、时间用现在 */
function sample(roots: string[]): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const day = `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} 周${WEEK[d.getDay()]}  ${p(d.getHours())}:${p(d.getMinutes())}`;
  const root = roots[0] ?? "D:\\project";
  const iso = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} +0800`;
  return ` ${root}\\src 的目录\n\n${day}    <DIR>          components\n${day}             2,184 main.ts\n\ncommit 3fa21c4 (HEAD -> main)\nDate:   ${iso}`;
}

/** 试一试：贴一段文字（当作命令输出），看发给云端时的样子；设置一改就重算 */
function TryIt({ pv, roots }: { pv: Privacy; roots: string[] }) {
  const minimal = useMinimal();
  const [text, setText] = useState(() => sample(roots));
  const [res, setRes] = useState<PrivacyPreview | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  /** 新结果还没回来，右边显示的是改动之前的 */
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    // 输入或设置又变了：已经发出去的那次作废，成功失败都不管
    let alive = true;
    setBusy(true);
    setError("");
    const show = (r: PrivacyPreview | null, err = "") => {
      if (!alive) return;
      setBusy(false);
      setRes(r);
      setError(err);
    };
    const t = setTimeout(() => api.privacyPreview(text).then(show, (e) => show(null, errorText(e))), 200);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [text, retry, pv.maskPaths, pv.maskIdentity, pv.maskMachine, pv.shiftTime, pv.englishOutput, roots.join("|")]);
  const summary = privacySummary(res?.stats);
  const zone = !pv.shiftTime ? "时间换算已关闭" : res?.zone ? `云主机时区 UTC${res.zone}` : "还不知道云主机时区：有主机建立端口映射后才能换算时间";
  return (
    <section className="page-card host-form">
      <h3>试一试</h3>
      <p className="muted">左边贴一段命令输出（如 dir、git log），右边是发给云端时的样子。</p>
      <div className="pv-try">
        <label>
          <span className="pv-tag">{minimal ? "本机" : "LOCAL · 本机"}</span>
          <textarea value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} rows={9} />
        </label>
        <label>
          <span className="pv-tag">{minimal ? "发给云端" : "CLOUD · 发给云端"}</span>
          <pre style={busy ? { opacity: 0.45 } : undefined}>{res?.text ?? ""}</pre>
        </label>
      </div>
      {error ? (
        <p className="form-error">
          预览失败，不代表没有需要处理的内容：{error}{" "}
          <button type="button" className="link" onClick={() => setRetry(retry + 1)}>
            重试
          </button>
        </p>
      ) : busy || !res ? (
        <p className="muted small pv-try-foot">正在处理…{res && "（右边还是改动之前的结果）"}</p>
      ) : (
        <p className="muted small pv-try-foot">
          {`${summary || "没有需要处理的内容"} · ${zone}`}
          {res.identities.length ? ` · 识别到的身份：${res.identities.map(([v, t]) => `${v} → ${t}`).join("，")}` : ""}
          {res.machine.length ? ` · 识别到的机器信息：${res.machine.map(([v, t]) => `${v} → ${t}`).join("，")}` : ""}
        </p>
      )}
    </section>
  );
}
