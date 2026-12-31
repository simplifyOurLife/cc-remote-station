import { useEffect, useMemo, useRef, useState } from "react";
import { Glyph } from "./LineIcon";
import { AnalysisView } from "./ActivityAnalysis";
import { type AuditJump, headOf, matchFile } from "./auditStats";
import { ask, message } from "./modal";
import { copyText } from "./copy";
import { Select } from "./Select";
import { DayPicker, localDay } from "./DayPicker";
import { api, AuditEntry, BackupEntry, errorText, PrivacyStats, privacySummary } from "./api";
import { fileAlert } from "./prefs";

/** 审计文件里比 AuditEntry 多记的字段 */
export type Entry = AuditEntry & { host?: string | null; server?: string; bytes?: number; capped?: boolean; privacy?: PrivacyStats };

type Kind = "read" | "write" | "cmd" | "clip" | "other" | "ext";
const KINDS: { id: Kind; label: string }[] = [
  { id: "read", label: "读取" },
  { id: "write", label: "写入" },
  { id: "cmd", label: "命令" },
  { id: "clip", label: "剪贴板" },
  { id: "ext", label: "外部工具" },
  { id: "other", label: "其他" },
];
const KIND_OF: Record<string, Kind> = {
  read_file: "read",
  list_directory: "read",
  search_files: "read",
  view_image: "read",
  list_allowed_roots: "read",
  write_file: "write",
  edit_file: "write",
  delete_file: "write",
  move_file: "write",
  create_directory: "write",
  run_command: "cmd",
  command_output: "cmd",
  stop_command: "cmd",
  clipboard_read: "clip",
  clipboard_write: "clip",
};
/** 工具箱里外部 MCP 的调用记成「服务名/工具名」 */
export const kindOf = (tool: string): Kind => (tool.includes("/") ? "ext" : (KIND_OF[tool] ?? "other"));
export const kindLabel = (k: Kind) => KINDS.find((x) => x.id === k)!.label;

/** 时间范围：数字是「近 N 天」，YYYY-MM-DD 是某一天（昨天、月历里选的） */
/** n 天前的本地日期：按日历减天数，不按固定 24 小时（夏令时切换那天一天不是 24 小时） */
const daysAgo = (n: number) => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return localDay(d);
};
const yesterday = () => daysAgo(1);
const RANGES: { value: string | (() => string); label: string }[] = [
  { value: "1", label: "今天" },
  { value: yesterday, label: "昨天" },
  { value: "7", label: "近 7 天" },
  { value: "30", label: "近 30 天" },
  { value: "all", label: "全部" },
];
/** 一次最多画这么多行，再多点「显示更多」 */
const PAGE = 200;

const size = (b: number) => (b >= 1 << 20 ? `${(b / (1 << 20)).toFixed(1)} MB` : b >= 1024 ? `${(b / 1024).toFixed(1)} KB` : `${b} B`);
const pad = (n: number) => String(n).padStart(2, "0");
const time = (ts: string, withDate: boolean) => {
  const d = new Date(ts);
  const t = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return withDate ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${t}` : t;
};

/** 按时间范围读审计记录；refreshKey 变化（云端又调用了一次）就重新加载 */
function useAudit(range: string, refreshKey: unknown) {
  /** 有记录的日期，月历里可以单选某一天 */
  const [days, setDays] = useState<[string, number][]>([]);
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const newest = useRef("");
  const [freshAfter, setFreshAfter] = useState("");
  /** 本次读取失败的原因：还没有结果时显示错误和重试，已有旧结果时保留并标明没更新 */
  const [loadError, setLoadError] = useState("");
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let stale = false;
    api
      .auditDays()
      .then(async (days) => {
        // 取值是日期（YYYY-MM-DD）时只看那一天
        const from = range === "all" ? "" : daysAgo(Number(range) - 1);
        const pick = days.map(([d]) => d).filter((d) => (range.includes("-") ? d === range : d >= from));
        const lists = await Promise.all(pick.map((d) => api.auditEntries(d)));
        if (stale) return;
        setDays(days);
        const list = lists.flat() as Entry[];
        // 比上次最新的还新的记录闪入一下；第一次加载不闪
        const top = list.reduce((m, e) => (e.ts > m ? e.ts : m), "");
        if (newest.current && top > newest.current) setFreshAfter(newest.current);
        newest.current = top > newest.current ? top : newest.current;
        setEntries(list);
        setLoadError("");
      })
      .catch((e) => !stale && setLoadError(errorText(e)));
    return () => {
      stale = true;
    };
  }, [range, refreshKey, retry]);
  // 换了范围：旧范围的结果不能当成新范围的「未更新」结果
  useEffect(() => setEntries(null), [range]);

  return { days, entries, freshAfter, loadError, reload: () => setRetry((n) => n + 1) };
}

type View = "audit" | "analysis" | "backup";
const VIEWS: { id: View; label: string }[] = [
  { id: "audit", label: "操作审计" },
  { id: "analysis", label: "分析" },
  { id: "backup", label: "文件备份" },
];

/** 云端 Claude Code 经 MCP 对本机做过的操作（审计）、统计分析，以及改动前的备份（可恢复） */
export function ActivityPanel({ refreshKey }: { refreshKey?: unknown }) {
  const [view, setView] = useState<View>("audit");
  const [backupQuery, setBackupQuery] = useState("");
  const [range, setRange] = useState("1");
  /** 从「分析」点过来时带的筛选；手动切页签时清掉 */
  const [jump, setJump] = useState<AuditJump>({});
  const audit = useAudit(range, refreshKey);
  return (
    <section className="page-card activity">
      <div className="segmented activity-tabs">
        {VIEWS.map((v) => (
          <button
            key={v.id}
            className={view === v.id ? "on" : ""}
            onClick={() => {
              setJump({});
              setView(v.id);
            }}
          >
            {v.label}
          </button>
        ))}
      </div>
      {view !== "backup" && <AuditRange range={range} days={audit.days} onRange={setRange} />}
      {view !== "backup" && audit.loadError && (
        <p className="form-error">
          {audit.entries === null ? "读取操作记录失败" : "刷新操作记录失败，下面是上次读到的内容"}：{audit.loadError}{" "}
          <button className="link" onClick={audit.reload}>
            重试
          </button>
        </p>
      )}
      {view === "audit" && (
        <AuditView
          {...audit}
          range={range}
          init={jump}
          onBackups={(path) => {
            setBackupQuery(path);
            setView("backup");
          }}
        />
      )}
      {view === "analysis" && (
        <AnalysisView
          entries={audit.entries}
          range={range}
          loadError={audit.loadError}
          onJump={(j) => {
            setJump(j);
            setView("audit");
          }}
        />
      )}
      {view === "backup" && <BackupView refreshKey={refreshKey} query={backupQuery} onQuery={setBackupQuery} />}
    </section>
  );
}

/** 时间范围：常用范围一排按钮 + 月历选某天；选了某天时 ‹ › 跳到前/后一个有记录的日期 */
function AuditRange({ range, days, onRange }: { range: string; days: [string, number][]; onRange: (r: string) => void }) {
  const counts = useMemo(() => new Map(days), [days]);
  const isDay = range.includes("-");
  const quick = RANGES.map((r) => ({ label: r.label, value: typeof r.value === "function" ? r.value() : r.value }));
  // 昨天算快捷按钮，月历按钮上就不再重复显示
  const picked = isDay && !quick.some((q) => q.value === range) ? range : null;
  const i = days.findIndex(([d]) => d === range);
  const older = i >= 0 ? days[i + 1]?.[0] : undefined;
  const newer = i > 0 ? days[i - 1][0] : undefined;
  return (
    <div className="audit-range">
      <div className="segmented">
        {quick.map((q) => (
          <button key={q.label} className={range === q.value ? "on" : ""} onClick={() => onRange(q.value)}>
            {q.label}
          </button>
        ))}
      </div>
      <DayPicker value={picked} counts={counts} onPick={onRange} />
      {isDay && (
        <span className="day-step">
          <button className="icon" disabled={!older} title={older ? `前一个有记录的日期：${older}` : "没有更早的记录"} onClick={() => older && onRange(older)}>
            <Glyph c="‹" />
          </button>
          <button className="icon" disabled={!newer} title={newer ? `后一个有记录的日期：${newer}` : "已是最新"} onClick={() => newer && onRange(newer)}>
            <Glyph c="›" />
          </button>
        </span>
      )}
      {isDay && <span className="muted small">{counts.get(range) ?? 0} 条</span>}
    </div>
  );
}

function AuditView({
  range,
  entries,
  freshAfter,
  loadError,
  init,
  onBackups,
}: {
  range: string;
  entries: Entry[] | null;
  freshAfter: string;
  loadError: string;
  init: AuditJump;
  onBackups: (path: string) => void;
}) {
  const [query, setQuery] = useState(init.query ?? "");
  const [commands, setCommands] = useState(init.commands);
  const [file, setFile] = useState(init.file);
  const [kinds, setKinds] = useState<Set<Kind>>(new Set());
  const [host, setHost] = useState(init.host ?? "");
  const [status, setStatus] = useState(init.status ?? "");
  const [open, setOpen] = useState<Entry | null>(null);
  const [limit, setLimit] = useState(PAGE);

  useEffect(() => setLimit(PAGE), [range, query, commands, file, kinds, host, status]);

  const hosts = useMemo(() => [...new Set((entries ?? []).map((e) => e.host).filter((h): h is string => !!h))], [entries]);
  const q = query.trim().toLowerCase();
  const shown = (entries ?? []).filter(
    (e) =>
      (!commands || commands.includes(headOf(e))) &&
      (!file || matchFile(e, file)) &&
      (!kinds.size || kinds.has(kindOf(e.tool))) &&
      (!host || e.host === host) &&
      (!status || (status === "ok") === e.ok) &&
      (!q || `${e.tool} ${JSON.stringify(e.args)} ${e.error ?? ""}`.toLowerCase().includes(q)),
  );
  const failed = shown.filter((e) => !e.ok).length;
  const filtered = q || commands || file || kinds.size || host || status;
  const toggleKind = (k: Kind) =>
    setKinds((s) => {
      const next = new Set(s);
      next.has(k) ? next.delete(k) : next.add(k);
      return next;
    });

  return (
    <>
      <div className="audit-filters">
        <input className="audit-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索路径、命令、参数或错误信息" spellCheck={false} />
        {hosts.length > 0 && (
          <Select value={host} onChange={setHost} options={[{ value: "", label: "全部主机" }, ...hosts.map((h) => ({ value: h }))]} />
        )}
        <div className="segmented">
          {(
            [
              ["", "全部"],
              ["ok", "成功"],
              ["fail", "失败"],
            ] as const
          ).map(([v, label]) => (
            <button key={v} className={status === v ? "on" : ""} onClick={() => setStatus(v)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="audit-kinds">
        {KINDS.map((k) => (
          <button key={k.id} className={`audit-chip k-${k.id}${kinds.has(k.id) ? " on" : ""}`} onClick={() => toggleKind(k.id)}>
            {k.label}
          </button>
        ))}
        {commands && (
          <button className="audit-chip k-cmd on" title="从「分析」带过来的筛选，点击取消" onClick={() => setCommands(undefined)}>
            只看 {commands.join("、")} <Glyph c="×" size={12} />
          </button>
        )}
        {file && (
          <button className="audit-chip k-read on" title={`从「分析」带过来的筛选，点击取消\n${file.path}`} onClick={() => setFile(undefined)}>
            只看 {file.path.split(/[\\/]/).pop()}
            {file.big && " 的大段读取"} <Glyph c="×" size={12} />
          </button>
        )}
        <div className="grow" />
        <span className="muted small">
          {entries === null ? (loadError ? "读取失败" : "加载中…") : `${shown.length} 条${failed ? ` · ${failed} 条失败` : ""}`}
        </span>
        {filtered && (
          <button
            className="link"
            onClick={() => {
              setQuery("");
              setCommands(undefined);
              setFile(undefined);
              setKinds(new Set());
              setHost("");
              setStatus("");
            }}
          >
            清除筛选
          </button>
        )}
      </div>

      <div className="audit-table">
        <div className="audit-row audit-th">
          <span>时间</span>
          <span>主机</span>
          <span>工具</span>
          <span>对象</span>
          <span>耗时</span>
        </div>
        {shown.slice(0, limit).map((e, i) => {
          const k = kindOf(e.tool);
          const isOpen = open === e;
          return (
            <div
              key={`${e.ts}-${i}`}
              className={`audit-item${e.ok ? "" : " failed"}${isOpen ? " open" : ""}${freshAfter && e.ts > freshAfter ? " refreshed" : ""}`}
            >
              <div className="audit-row" onClick={() => setOpen(isOpen ? null : e)}>
                <span className="muted mono">{time(e.ts, range !== "1")}</span>
                <span className="audit-host" title={e.host ?? undefined}>
                  {e.host ?? (k === "ext" ? "工具箱" : "—")}
                </span>
                <span className="audit-tool">
                  <i className={`audit-dot k-${k}`} title={kindLabel(k)} />
                  <code>{e.tool}</code>
                  {e.privacy && (
                    <i className="audit-pv" title={`隐私网关：${privacySummary(e.privacy)}`}>
                      <Glyph c="◐" />
                    </i>
                  )}
                </span>
                <span className="audit-target" title={summarize(e)}>
                  {summarize(e)}
                </span>
                <span className="muted mono">{e.ms}ms</span>
              </div>
              {isOpen && <AuditDetail e={e} onBackups={onBackups} />}
            </div>
          );
        })}
        {entries !== null && shown.length === 0 && <p className="muted audit-empty">{entries.length ? "没有符合条件的记录" : "这段时间没有云端操作记录"}</p>}
        {shown.length > limit && (
          <button className="audit-more" onClick={() => setLimit((n) => n + PAGE)}>
            显示更多（还有 {shown.length - limit} 条）
          </button>
        )}
      </div>
    </>
  );
}

function AuditDetail({ e, onBackups }: { e: Entry; onBackups: (path: string) => void }) {
  const args = JSON.stringify(e.args, null, 2);
  const path = (e.args as Record<string, unknown>).path;
  return (
    <div className="audit-detail">
      <div className="audit-meta">
        <span>{new Date(e.ts).toLocaleString()}</span>
        <span>{e.ok ? "成功" : "失败"}</span>
        <span>{e.ms}ms</span>
        {e.bytes !== undefined && (
          <span>
            返回 {size(e.bytes)}
            {e.capped && "（已截断）"}
          </span>
        )}
        {e.privacy && <span className="audit-pv-meta">隐私网关：{privacySummary(e.privacy)}</span>}
        <div className="grow" />
        {kindOf(e.tool) === "write" && typeof path === "string" && (
          <button className="link" onClick={() => onBackups(path)}>
            查看这个文件的备份
          </button>
        )}
        <button className="link" onClick={() => copyText(args, "参数")}>
          复制参数
        </button>
      </div>
      {e.error && <pre className="audit-error">{e.error}</pre>}
      <pre className="audit-args">{args}</pre>
    </div>
  );
}

function BackupView({ refreshKey, query, onQuery }: { refreshKey?: unknown; query: string; onQuery: (q: string) => void }) {
  const [backups, setBackups] = useState<BackupEntry[] | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");

  /** 只认最后发起的那次读取：先发的迟到不会盖掉后读到的新列表 */
  const loadSeq = useRef(0);
  const load = () => {
    const my = ++loadSeq.current;
    return api.backupsList().then(
      (list) => my === loadSeq.current && setBackups(list),
      (e) => my === loadSeq.current && setError(`读取备份列表失败：${errorText(e)}`),
    );
  };
  useEffect(() => {
    load();
  }, [refreshKey]);

  const restore = async (b: BackupEntry) => {
    const ok = await ask(`把备份恢复到：\n${b.original}\n\n当前文件会先备份，恢复可以撤销。`, { title: "恢复备份", kind: "warning", okLabel: "恢复" });
    if (!ok) return;
    try {
      const path = await api.backupRestore(b.id);
      await message(`已恢复 ${path}`, { title: "恢复成功", kind: "info" });
    } catch (e) {
      return setError(errorText(e));
    }
    setError("");
    load();
  };

  const reasons = [...new Set((backups ?? []).map((b) => b.reason))];
  const q = query.trim().toLowerCase();
  const shown = (backups ?? []).filter((b) => (!reason || b.reason === reason) && (!q || b.original.toLowerCase().includes(q)));

  return (
    <>
      <div className="audit-filters">
        <input className="audit-search" value={query} onChange={(e) => onQuery(e.target.value)} placeholder="搜索文件路径" spellCheck={false} />
        {reasons.length > 1 && <Select value={reason} onChange={setReason} options={[{ value: "", label: "全部原因" }, ...reasons.map((r) => ({ value: r }))]} />}
        <div className="grow" />
        <span className="muted small">{backups === null ? "加载中…" : `${shown.length} 个备份 · 保留 14 天`}</span>
      </div>
      {error && <p className="form-error">{error}</p>}
      <div className="audit-table">
        <div className="audit-row backup-row audit-th">
          <span>时间</span>
          <span>原因</span>
          <span>原文件</span>
          <span>大小</span>
          <span />
        </div>
        {shown.map((b) => (
          <div key={b.id} className="audit-row backup-row">
            <span className="muted mono">{time(b.ts, true)}</span>
            <code>{b.reason}</code>
            <span className="audit-target" title={b.original}>
              {b.original}
            </span>
            <span className="muted mono">{size(b.size)}</span>
            <button onClick={() => restore(b)}>恢复</button>
          </div>
        ))}
        {backups !== null && shown.length === 0 && <p className="muted audit-empty">{backups.length ? "没有符合条件的备份" : "还没有备份"}</p>}
      </div>
    </>
  );
}

/** 会触发改动提醒的工具：delete 档只提醒删除和移动，all 档再加写入和修改 */
const ALERT_VERB: Record<string, { verb: string; level: "delete" | "all" }> = {
  delete_file: { verb: "删除", level: "delete" },
  move_file: { verb: "移动", level: "delete" },
  write_file: { verb: "写入", level: "all" },
  edit_file: { verb: "修改", level: "all" },
};
let alertBuf: { verb: string; target: string; host?: string | null }[] = [];
let alertTimer = 0;

/** 云端改动了本机文件就弹系统通知；连续改动攒 2 秒合成一条，免得刷屏 */
export function fileChangeAlert(e: Entry) {
  const a = ALERT_VERB[e.tool];
  const mode = fileAlert();
  if (!e.ok || !a || mode === "off" || (mode === "delete" && a.level !== "delete")) return;
  alertBuf.push({ verb: a.verb, target: summarize(e), host: e.host });
  clearTimeout(alertTimer);
  alertTimer = window.setTimeout(() => {
    const list = alertBuf;
    alertBuf = [];
    // 来源主机都列出来（同一台只写一次）；多台时正文每项也带上主机，分得清哪台改了哪个
    const hosts = [...new Set(list.map((x) => x.host).filter(Boolean))];
    const host = hosts.length ? `（${hosts.join("、")}）` : "";
    const many = hosts.length > 1;
    const body =
      list.length === 1
        ? `${list[0].verb} ${list[0].target}`
        : `${list.length} 处改动：${list
            .slice(0, 3)
            .map((x) => `${many && x.host ? `${x.host}：` : ""}${x.verb} ${x.target.split(/[\\/]/).pop()}`)
            .join("、")}${list.length > 3 ? " 等" : ""}`;
    api.notify(`云端 Claude 改动了本机文件${host}`, `${body}\n可在「MCP 工具箱 → 操作记录 → 文件备份」恢复`).catch(() => {});
  }, 2000);
}

/** 一行展示审计要点：失败显示原因，否则显示路径/命令等关键参数 */
export function summarize(e: AuditEntry): string {
  if (!e.ok && e.error) return e.error;
  const a = e.args as Record<string, string>;
  return a.path ?? a.command ?? (a.from ? `${a.from} → ${a.to}` : null) ?? a.target ?? a.task_id ?? "";
}
