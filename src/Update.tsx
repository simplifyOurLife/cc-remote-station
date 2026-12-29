import { useCallback, useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Glyph } from "./LineIcon";
import { api, errorText, UpdateInfo, UpdateProgress } from "./api";
import { isMac } from "./platform";
import { useMinimal } from "./theme";

const GLYPHS = "#%@!&$*<>/\\|=+?01アカサタナ";
/** n 个随机乱码字符，检查更新按钮跳字用 */
const noise = (n: number) => Array.from({ length: n }, () => GLYPHS[Math.floor(Math.random() * GLYPHS.length)]).join("");

/** 发布页：在线升级失败时给用户手动下载；仓库地址和 tauri.conf.json 的 updater.endpoints 保持一致 */
export const RELEASES_URL = "https://github.com/simplifyOurLife/cc-remote-station/releases/latest";
const PROXY_KEY = "ccws-update-proxy";
/** 提示条点过「×」的版本：同一版本不再弹，侧栏「新版本」徽标照常显示 */
const DISMISSED_KEY = "ccws-update-dismissed";
const RECHECK_MS = 4 * 3600_000;

function loadProxy(): string {
  try {
    return localStorage.getItem(PROXY_KEY) ?? "";
  } catch {
    return "";
  }
}

export interface Updater {
  current: string;
  info: UpdateInfo | null;
  checking: boolean;
  /** 上次检查的结果：未检查 / 已是最新 / 有新版本 / 有新版本但本机系统的安装包还没传上来 / 出错 */
  status: "idle" | "latest" | "found" | "noPackage" | "error";
  error: string;
  /** 上次检查完成的时刻（HH:MM:SS） */
  checkedAt: string;
  proxy: string;
  setProxy: (p: string) => void;
  check: () => Promise<Updater["status"]>;
}

/** 启动 5 秒后悄悄检查一次（失败不打扰，只在设置页显示），设置页可手动再查 */
export function useUpdater(): Updater {
  const [current, setCurrent] = useState("");
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [status, setStatus] = useState<Updater["status"]>("idle");
  const [error, setError] = useState("");
  const [checkedAt, setCheckedAt] = useState("");
  const [proxy, setProxyState] = useState(loadProxy);

  const setProxy = (p: string) => {
    setProxyState(p);
    try {
      localStorage.setItem(PROXY_KEY, p.trim());
    } catch {
      // 存不下只是下次启动要重填
    }
  };

  // 同一代理下正在查的直接共用（自动检查和手动点击撞上）；代理改了另发一次，只认最后发起的那次
  const seq = useRef(0);
  const inflight = useRef<{ proxy: string; done: Promise<Updater["status"]> } | null>(null);
  /** 最后发起的那次：较早的调用返回它的结果，按钮回执和主状态一致 */
  const latest = useRef<Promise<Updater["status"]> | null>(null);
  const check = useCallback((): Promise<Updater["status"]> => {
    const proxy = loadProxy();
    if (inflight.current?.proxy === proxy) return inflight.current.done;
    const my = ++seq.current;
    setChecking(true);
    setError("");
    const done = (async () => {
      let result: Updater["status"];
      try {
        const { info: found, noPackage } = await api.updateCheck(proxy);
        if (my === seq.current) setInfo(found);
        result = found ? "found" : noPackage ? "noPackage" : "latest";
      } catch (e) {
        if (my === seq.current) setError(errorText(e));
        result = "error";
      }
      if (my !== seq.current) return latest.current!;
      inflight.current = null;
      setStatus(result);
      setCheckedAt(new Date().toLocaleTimeString("zh-CN", { hour12: false }));
      setChecking(false);
      return result;
    })();
    inflight.current = { proxy, done };
    latest.current = done;
    return done;
  }, []);

  useEffect(() => {
    getVersion().then(setCurrent).catch(() => {});
    // 开发模式没有发布版可比，不自动查
    if (import.meta.env.DEV) return;
    const t = setTimeout(check, 5000);
    // 应用常常一开好几天：之后每隔几小时再查一次
    const every = setInterval(check, RECHECK_MS);
    return () => {
      clearTimeout(t);
      clearInterval(every);
    };
  }, [check]);

  return { current, info, checking, status, error, checkedAt, proxy, setProxy, check };
}

const mb = (n: number) => (n / 1048576).toFixed(1);

type NoteLine = { kind: "item" | "head" | "text"; text: string; n?: number };

/** 发版说明（标签说明）拆成行：首行是版本号去掉；「- 」开头是条目，「#」开头或紧跟条目的短行（不带句末标点）是分组标题，其余是普通段落 */
function parseNotes(notes: string, version: string): NoteLine[] {
  const lines = notes
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines[0]?.replace(/^#+\s*/, "") === `v${version}`) lines.shift();
  const out: NoteLine[] = lines.map((l) => {
    const text = (s: string) => s.replace(/\*\*(.+?)\*\*/g, "$1");
    const item = /^[-*•]\s+(.*)$/.exec(l);
    if (item) return { kind: "item", text: text(item[1]) };
    const head = /^#+\s+(.*)$/.exec(l);
    if (head) return { kind: "head", text: text(head[1]) };
    return { kind: "text", text: text(l) };
  });
  out.forEach((l, i) => {
    if (l.kind === "text" && out[i + 1]?.kind === "item" && l.text.length <= 20 && !/[。.！!？?：:；;，,]$/.test(l.text)) l.kind = "head";
  });
  // n：条目是组内序号（每组从 1 起），分组标题是本组条目数
  let head: NoteLine | undefined;
  let no = 0;
  for (const l of out) {
    if (l.kind === "head") {
      head = l;
      l.n = no = 0;
    } else if (l.kind === "item") {
      l.n = ++no;
      if (head) head.n = no;
    }
  }
  return out;
}

/** 发布日期离今天几天：今天发布 / 昨天发布 / N 天前发布 */
function releasedAgo(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  if (!m) return "";
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(+m[1], +m[2] - 1, +m[3]).getTime()) / 86400000);
  return days <= 0 ? "今天发布" : days === 1 ? "昨天发布" : `${days} 天前发布`;
}

/** 行内 `代码` 单独上色 */
function inline(text: string) {
  return text.split(/(`[^`]+`)/).map((p, i) => (p.length > 2 && p.startsWith("`") && p.endsWith("`") ? <code key={i}>{p.slice(1, -1)}</code> : p));
}

/** 更新说明列表：升级弹窗和版本记录共用 */
function NoteList({ notes }: { notes: NoteLine[] }) {
  return (
    <ol className="upd-notes">
      {notes.length === 0 && <li className="upd-text muted">这个版本没有写更新说明。</li>}
      {notes.map((n, i) =>
        n.kind === "item" ? (
          <li key={i} className="upd-item" style={{ "--i": i } as React.CSSProperties}>
            <span className="upd-idx">{String(n.n).padStart(2, "0")}</span>
            <span>{inline(n.text)}</span>
          </li>
        ) : n.kind === "head" ? (
          <li key={i} className="upd-sub" style={{ "--i": i } as React.CSSProperties}>
            {inline(n.text)}
            {n.n ? <span className="upd-sub-n">· {n.n}</span> : null}
          </li>
        ) : (
          <li key={i} className="upd-text" style={{ "--i": i } as React.CSSProperties}>
            {inline(n.text)}
          </li>
        ),
      )}
    </ol>
  );
}

/** 打包时 __RELEASES__ 每处引用都会换成一整份数据，只在这里引用一次 */
const RELEASES = __RELEASES__;

/** 「在线升级」里的版本记录，默认收起。左边选版本，右边看那一版改了什么；默认停在当前版本 */
function ReleaseHistory({ current }: { current: string }) {
  const [picked, setPicked] = useState<string | null>(null);
  const shown = RELEASES.find((r) => r.version === (picked ?? current)) ?? RELEASES[0];
  if (!shown) return null;
  return (
    <details className="update-fold">
      <summary>
        版本记录 <span className="muted small">共 {RELEASES.length} 个版本</span>
      </summary>
      <div className="rel-history">
        <div className="rel-list">
          {RELEASES.map((r) => (
            <button key={r.version} className={`rel-item${r === shown ? " active" : ""}`} onClick={() => setPicked(r.version)}>
              <span className="rel-ver">v{r.version}</span>
              {r.version === current && <span className="rel-current">当前</span>}
              <span className="rel-date">{r.date}</span>
            </button>
          ))}
        </div>
        <NoteList key={shown.version} notes={parseNotes(shown.notes, shown.version)} />
      </div>
    </details>
  );
}

/** 新版本详情：版本号、更新说明、下载进度；安装会重启应用 */
export function UpdateDialog({ info, openTabs, onClose }: { info: UpdateInfo; openTabs: number; onClose: () => void }) {
  const minimal = useMinimal();
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState("");

  const install = async () => {
    setInstalling(true);
    setError("");
    try {
      await api.updateInstall(info.version, setProgress);
    } catch (e) {
      setError(errorText(e));
      setInstalling(false);
      setProgress(null);
    }
  };

  const pct = progress?.total ? Math.min(100, (progress.downloaded / progress.total) * 100) : null;
  const notes = parseNotes(info.notes, info.version);
  const items = notes.filter((n) => n.kind === "item").length;
  const ago = info.date ? releasedAgo(info.date) : "";

  return (
    <div className="terminal-overlay modal-overlay" onKeyDown={(e) => e.key === "Escape" && !installing && onClose()}>
      <div className="dialog modal update-dialog" role="dialog" aria-modal="true" aria-labelledby="update-title">
        <div className="upd-scan" aria-hidden />
        <div className="upd-top">
          <span className="upd-tag">
            <span className="upd-blink">●</span> NEW BUILD
          </span>
          <span className="upd-meta">{info.date ? `RELEASED ${info.date}` : "RELEASE"}</span>
        </div>
        <h3 id="update-title" className="upd-title">
          <span className="upd-from">v{info.current}</span>
          <span className="upd-arrow" aria-label="升级到">
            {minimal ? "→" : "▸▸"}
          </span>
          <span className="upd-to" data-text={`v${info.version}`}>
            v{info.version}
          </span>
          {ago && <span className="upd-ago">{ago}</span>}
        </h3>
        <div className="upd-label">
          <span>{minimal ? "更新内容" : "// 更新内容"}</span>
          <span className="upd-rule" />
          {items > 0 && <span className="upd-count">{items} 项</span>}
        </div>
        <NoteList notes={notes} />
        {installing ? (
          <div className="update-progress">
            <div className="upd-progress-head">
              <span>
                {pct !== null && pct >= 100
                  ? "下载完成，正在安装，应用即将重启…"
                  : progress
                    ? `下载中 ${mb(progress.downloaded)}${progress.total ? ` / ${mb(progress.total)}` : ""} MB`
                    : "正在连接…"}
              </span>
              {pct !== null && <span className="upd-pct">{pct.toFixed(0).padStart(3, "0")}%</span>}
            </div>
            <div className="update-bar">
              <div className={`update-bar-fill ${pct === null ? "indeterminate" : ""}`} style={pct === null ? undefined : { width: `${pct}%` }} />
            </div>
          </div>
        ) : (
          <p className="upd-warn">
            <span className="upd-warn-tag">!</span>
            <span>
              安装时应用会重启{openTabs > 0 ? `，${openTabs} 个标签会断开（tmux 会话可接回）` : ""}。
            </span>
          </p>
        )}
        {error && (
          <UpdateAlert key={error} title="升级中断" message={error} hint="连不上 GitHub 的话，可以在「设置 → 在线升级」里填代理，或者到发布页手动下载安装包。" />
        )}
        <div className="dialog-actions">
          <button disabled={installing} onClick={onClose}>
            以后再说
          </button>
          <button onClick={() => openUrl(RELEASES_URL)}>打开发布页</button>
          <div className="grow" />
          <button className="primary" disabled={installing} onClick={install}>
            {installing ? "安装中…" : "下载并安装"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 发现新版本时右下角的提示条：点「查看」打开详情升级，点「×」这个版本不再弹 */
export function UpdateToast({ info, onShow }: { info: UpdateInfo; onShow: () => void }) {
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(DISMISSED_KEY);
    } catch {
      return null;
    }
  });
  if (dismissed === info.version) return null;
  const dismiss = () => {
    setDismissed(info.version);
    try {
      localStorage.setItem(DISMISSED_KEY, info.version);
    } catch {
      // 存不下只是下次启动还会弹
    }
  };
  return (
    <div className="update-toast" role="status">
      <span className="modal-mark">↑</span>
      <span className="grow">
        发现新版本 <b>v{info.version}</b>
        <span className="muted small">当前 v{info.current}</span>
      </span>
      <button
        className="primary"
        onClick={() => {
          dismiss();
          onShow();
        }}
      >
        查看
      </button>
      <button className="icon" title="这个版本不再提示（侧栏「设置」旁的徽标仍可点开）" onClick={dismiss}>
        <Glyph c="×" />
      </button>
    </div>
  );
}

/** 终端风报错块：红色切角面板 + 扫描线，出现时信号撕裂一下 */
function UpdateAlert({ title, message, hint }: { title: string; message: string; hint?: string }) {
  return (
    <div className="update-alert" role="alert">
      <div className="update-alert-head">
        <span className="update-alert-tag">ERR</span>
        {title}
      </div>
      <div className="update-alert-msg">{message}</div>
      {hint && <div className="update-alert-hint">{hint}</div>}
    </div>
  );
}

/** 检查更新按钮：简约主题检查中只转圈，结果看左边的状态文字；霓虹见 CyberCheckButton */
function CheckButton(p: { checking: boolean; onCheck: () => Promise<Updater["status"]> }) {
  if (!useMinimal()) return <CyberCheckButton {...p} />;
  return (
    <button className="update-check-btn" disabled={p.checking} onClick={p.onCheck}>
      {p.checking && <span className="spinner" aria-hidden="true" />}
      {p.checking ? "检查中…" : "检查更新"}
    </button>
  );
}

/** 检查时按钮文字乱码跳动（红青错位），完成后按钮上方飘一行回执；失败时按钮撕裂一下 */
function CyberCheckButton({ checking, onCheck }: { checking: boolean; onCheck: () => Promise<Updater["status"]> }) {
  const label = "检查更新";
  const [text, setText] = useState(label);
  const [result, setResult] = useState<{ status: Updater["status"]; n: number } | null>(null);
  const [hudOn, setHudOn] = useState(false);
  const timer = useRef(0);

  useEffect(() => {
    if (!checking) {
      setText(label);
      return;
    }
    timer.current = window.setInterval(() => setText(noise(label.length + 2)), 50);
    return () => clearInterval(timer.current);
  }, [checking]);

  const click = async () => {
    setHudOn(false);
    // 至少跳 0.4 秒乱码，结果回来太快看不到扫描感
    const [status] = await Promise.all([onCheck(), new Promise((r) => setTimeout(r, 400))]);
    setResult({ status, n: Date.now() });
    setHudOn(true);
  };

  const hud = result && {
    latest: { cls: "ok", text: "> UPLINK OK · 已是最新" },
    found: { cls: "found", text: "> NEW BUILD DETECTED" },
    noPackage: { cls: "ok", text: "> 安装包准备中" },
    error: { cls: "fail", text: "> SIGNAL LOST ✕" },
    idle: null,
  }[result.status];
  const failed = !checking && result?.status === "error";

  return (
    <span className="save-wrap">
      {hudOn && hud && (
        <span key={result!.n} className={`save-hud ${hud.cls}`} onAnimationEnd={() => setHudOn(false)}>
          {hud.text}
        </span>
      )}
      <button
        key={failed ? result!.n : "btn"}
        className={`update-check-btn${checking ? " busy" : ""}${failed ? " fail" : ""}`}
        disabled={checking}
        onClick={click}
      >
        <span className="update-check-glyph">⟳</span>
        <span className="update-check-text">{text}</span>
      </button>
    </span>
  );
}

/** 设置页里的「在线升级」：当前版本、手动检查、下载代理 */
export function UpdatePanel({ updater, onShow }: { updater: Updater; onShow: () => void }) {
  const { current, info, checking, status, error, checkedAt, proxy, setProxy, check } = updater;
  // 只按打开设置页那一刻决定是否展开，输入时清空也不会突然收起
  const [proxyOpen] = useState(() => !!proxy.trim());
  const readout = checking
    ? { cls: "scan", text: "正在连接发布源 github.com" }
    : status === "latest"
      ? { cls: "ok", text: `已是最新版本 · ${checkedAt}` }
      : status === "found" && info
        ? { cls: "found", text: `检测到新版本 v${info.version}${info.date ? ` · ${info.date} 发布` : ""}` }
        : status === "noPackage"
          ? { cls: "scan", text: `有新版本，${isMac ? "Mac" : "Windows"} 安装包还没准备好，请过些时候再检查` }
          : status === "error"
            ? { cls: "fail", text: `检查失败 · ${checkedAt}` }
            : { cls: "", text: "尚未检查" };
  return (
    <section className="page-card host-form update-panel">
      <h3>在线升级</h3>
      <div className="update-row">
        <span className="update-ver" title="当前版本">
          <span className="update-ver-label">BUILD</span>v{current || "…"}
        </span>
        <span className={`update-readout ${readout.cls}`}>
          <span className="update-prompt">›_</span>
          {readout.text}
          {checking && <span className="caret">▌</span>}
        </span>
        <div className="grow" />
        {status === "found" && info && (
          <button className="primary" onClick={onShow}>
            查看并升级
          </button>
        )}
        <CheckButton checking={checking} onCheck={check} />
      </div>
      {status === "error" && !checking && <UpdateAlert key={checkedAt} title="检查更新失败" message={error} />}
      <ReleaseHistory current={current} />
      {/* 大多数人用不到：默认收起，填过代理或检查失败时展开 */}
      <details className="update-fold" open={proxyOpen || status === "error"}>
        <summary>
          下载代理 <span className="muted small">{proxy.trim() ? proxy.trim() : "连不上 GitHub 时才需要"}</span>
        </summary>
        <label>
          <input value={proxy} placeholder="留空跟随系统代理，如 http://127.0.0.1:7890" spellCheck={false} onChange={(e) => setProxy(e.target.value)} />
          <span className="muted small">新版本发布在 GitHub，直连不通时填本机代理地址（http 代理）。也可以到发布页手动下载安装包覆盖安装，配置不会丢。</span>
        </label>
      </details>
    </section>
  );
}
