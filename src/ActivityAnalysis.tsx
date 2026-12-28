import { useMemo, useState } from "react";
import type { Entry } from "./ActivityPanel";
import { AuditJump, auditStats, Bucket, percent, Ranked, sizeText, ToolStat } from "./auditStats";
import { copyText } from "./copy";
import { Select } from "./Select";

const num = (n: number) => n.toLocaleString("en-US");
const duration = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} 分`);
/** 「复制省上下文建议」的内容，贴进项目的 CLAUDE.md */
const ADVICE = `- 超过 500 行的文件，先用 search_files 定位，再用 offset/limit 读需要的段，不要整份读
- 搜索先用 output_mode=files_with_matches 或 count 看范围，再缩小 path/glob 看内容
- 只需要文档的某几节时，先用 search_files 搜 ^## 查到各节行号，再用 read_file 的 offset/limit 只读那几节，不要整份读
- 派子代理时写明要看哪个文档的哪几节
`;
/** 粗算：约 4 字节 1 个 token */
const tokens = (b: number) => (b >= 40_000 ? `${(b / 40_000).toFixed(1)} 万` : num(Math.round(b / 4)));

/** 内置 MCP 操作记录的统计：总览、趋势、各工具用量，以及常用命令、常动文件、失败原因 */
export function AnalysisView({
  entries,
  range,
  loadError,
  onJump: jump,
}: {
  entries: Entry[] | null;
  range: string;
  loadError: string;
  onJump: (j: AuditJump) => void;
}) {
  const [host, setHost] = useState("");
  const builtin = useMemo(() => (entries ?? []).filter((e) => !e.tool.includes("/")), [entries]);
  const hosts = useMemo(() => [...new Set(builtin.map((e) => e.host).filter((h): h is string => !!h))], [builtin]);
  const hourly = range === "1" || range.includes("-");
  const s = useMemo(
    () => auditStats(host ? builtin.filter((e) => e.host === host) : builtin, hourly, range === "all" ? null : Number(range)),
    [builtin, host, hourly, range],
  );
  const onJump = (j: AuditJump) => jump({ ...j, host });
  const external = (entries?.length ?? 0) - builtin.length;

  if (entries === null) return <p className="muted audit-empty">{loadError ? "读取失败" : "加载中…"}</p>;
  return (
    <div className="ana">
      <div className="audit-filters">
        {(hosts.length > 1 || host) && <Select value={host} onChange={setHost} options={[{ value: "", label: "全部主机" }, ...hosts.map((h) => ({ value: h }))]} />}
        <span className="muted small">只统计内置工具{external > 0 && `，另有 ${num(external)} 次外部工具调用没算在内`}</span>
        <div className="grow" />
        <button title={`贴进项目的 CLAUDE.md，提醒 Claude 少读不需要的内容：\n${ADVICE}`} onClick={() => copyText(ADVICE, "建议")}>
          复制省上下文建议
        </button>
      </div>
      {s.total === 0 ? (
        <p className="muted audit-empty">这段时间没有内置工具的操作记录</p>
      ) : (
        <>
          <div className="ana-tiles">
            <Tile label="调用次数" value={num(s.total)} />
            <Tile label="失败" value={num(s.failed)} note={percent(s.failed, s.total)} />
            <Tile label="执行命令" value={num(s.commands)} />
            <Tile label="改动文件" value={num(s.changedFiles)} note="个" />
            <Tile
              label="返回给 Claude"
              value={sizeText(s.bytes)}
              note={`约 ${tokens(s.bytes)} token`}
              title={"不含图片。token 按 4 字节 1 个粗算，中文多时实际会更高"}
            />
          </div>

          {s.hints.length > 0 && (
            <section className="ana-hints">
              <h4>值得留意</h4>
              {s.hints.map((h) => (
                <div key={h.text}>
                  <p>
                    {h.text}
                    <button className="link" onClick={() => onJump(h.jump)}>
                      查看记录
                    </button>
                  </p>
                  <p className="muted small">{h.detail}</p>
                </div>
              ))}
            </section>
          )}

          <Trend buckets={s.trend} hourly={hourly} />
          <Tools tools={s.tools} onJump={onJump} />
          {s.bigTop.length > 0 && (
            <Rank
              title="大块读取"
              desc={`单次返回超过 20 KB 的读文件，占全部返回的 ${percent(s.bigShare, 1)}。想省上下文先看这里：只读需要的段`}
              empty=""
              rows={s.bigTop}
              onJump={onJump}
              path
            />
          )}
          <div className="ana-cols">
            <Rank title="常用命令" empty="没有执行过命令" rows={s.commandTop} onJump={onJump} />
            <Rank title="常动文件" empty="没有读写过文件" rows={s.fileTop} onJump={onJump} path />
          </div>
          {s.errorTop.length > 0 && <Rank title="失败原因" empty="" rows={s.errorTop} onJump={onJump} />}
        </>
      )}
    </div>
  );
}

function Tile({ label, value, note, title }: { label: string; value: string; note?: string; title?: string }) {
  return (
    <div className="ana-tile" title={title}>
      <span>{label}</span>
      <b>{value}</b>
      {note && <small>{note}</small>}
    </div>
  );
}

function Trend({ buckets, hourly }: { buckets: Bucket[]; hourly: boolean }) {
  const max = Math.max(...buckets.map((b) => b.ok + b.failed), 1);
  // 横轴最多标 8 个左右，最后一格一定标
  const step = Math.ceil(buckets.length / 8);
  const last = buckets.length - 1;
  return (
    <section>
      <h4>
        调用趋势 <span className="muted small">{hourly ? "按小时" : "按天"}</span>
        <span className="ana-legend">
          <i className="ok" /> 成功 <i className="bad" /> 失败
        </span>
      </h4>
      <div className="ana-trend">
        <span className="ana-max">{num(max)}</span>
        {buckets.map((b, i) => (
          <div key={b.label} className="ana-col" title={`${b.label}\n成功 ${num(b.ok)} 次\n失败 ${num(b.failed)} 次`}>
            <div className="ana-stack">
              {b.failed > 0 && <i className="bad" style={{ height: `${(b.failed / max) * 100}%` }} />}
              {b.ok > 0 && <i className="ok" style={{ height: `${(b.ok / max) * 100}%` }} />}
            </div>
            <span>{(last - i) % step === 0 && b.label}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function Tools({ tools, onJump }: { tools: ToolStat[]; onJump: (j: AuditJump) => void }) {
  const max = tools[0]?.count ?? 1;
  return (
    <section>
      <h4>各工具用量</h4>
      <div className="ana-tools">
        <div className="ana-tool ana-th">
          <span>工具</span>
          <span>次数</span>
          <span>失败</span>
          <span title="一半的调用比这快">耗时中位数</span>
          <span title="95% 的调用比这快；执行命令包含等你确认的时间">95% 不超过</span>
          <span title="返回给 Claude 的文字总量，不含图片">返回</span>
        </div>
        {tools.map((t) => (
          <button key={t.tool} className="ana-tool" title="在操作审计里查看" onClick={() => onJump({ query: t.tool })}>
            <code>{t.tool}</code>
            <span className="ana-bar">
              {/* 减掉的是后面数字的位置，各行同样减，长度才成比例 */}
              <i style={{ width: `calc((100% - 52px) * ${t.count / max})` }} />
              <b>{num(t.count)}</b>
            </span>
            <span className={t.failed ? "bad" : "muted"}>{t.failed ? `${num(t.failed)}（${percent(t.failed, t.count)}）` : "—"}</span>
            <span>{duration(t.p50)}</span>
            <span>{duration(t.p95)}</span>
            <span>{t.bytes ? sizeText(t.bytes) : "—"}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

function Rank(p: { title: string; desc?: string; empty: string; rows: Ranked[]; path?: boolean; onJump: (j: AuditJump) => void }) {
  const { title, desc, empty, rows, path, onJump } = p;
  return (
    <section>
      <h4>{title}</h4>
      {desc && <p className="muted small ana-desc">{desc}</p>}
      {rows.length === 0 && <p className="muted small">{empty}</p>}
      {rows.map((r) => (
        <button key={r.key} className="ana-rank" title={`${r.key}\n点击在操作审计里查看`} onClick={() => onJump(r.jump)}>
          <span className="ana-key">{path ? r.key.split(/[\\/]/).slice(-2).join("\\") : r.key}</span>
          <span className="muted small">{r.note}</span>
          <b>{r.value ?? num(r.count)}</b>
        </button>
      ))}
    </section>
  );
}
