/** 对话窗格里的展示组件：角色标、单条消息、就绪屏、冷启动/等额度提示卡 */
import { useContext, useEffect, useRef, useState } from "react";
import { Caret, Glyph } from "./LineIcon";
import { ChatSession, Host, PermissionMode } from "./api";
import { agentInfo, ChatState, fileName, isAgentTool, Item, lineCount, quoteTitle, splitPastes, TeamMsg } from "./chatModel";
import { duration, idleText } from "./chatShared";
import { MessageFiles } from "./FileCard";
import { MODES, WINDOWS } from "./ChatStatus";
import { hostDateTime, hostShortTime, HostTz, tzLabel } from "./hostTime";
import { Logo } from "./Logo";
import { Markdown } from "./Markdown";
import { pctText } from "./quota";
import { changesHint, changesLabel, type TurnChanges } from "./review";
import { SkillChip, SkillContext, splitSkill } from "./Skills";
import { useMinimal } from "./theme";
import { ToolCard, ToolStatus } from "./ToolCard";
import { callText, groupText } from "./toolText";
import { UserAvatar } from "./UserAvatar";

/** Claude 回复上的角色标：小机器人 + CLAUDE */
export function ClaudeRole() {
  return (
    <div className="msg-role" aria-hidden="true">
      <Logo size={18} className="logo-role" />
      CLAUDE
    </div>
  );
}

/** 正在工作时的实时计时，每秒走一次 */
export function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <span className="elapsed">{duration(now - since)}</span>;
}

/** 你的消息上的角色标：发送时间 + 你 + 兜帽黑客头像 */
function UserRole({ at, tz }: { at?: number; tz: HostTz | null }) {
  return (
    <div className="msg-role user-role">
      {at && (
        <span className="msg-time" title={hostDateTime(at / 1000, tz)}>
          {hostShortTime(at / 1000, tz)}
        </span>
      )}
      你
      <UserAvatar size={18} />
    </div>
  );
}

/** 消息里的引用：短的直接显示，超过 6 行折叠成第一行，点开看全部 */
function QuoteBlock({ text }: { text: string }) {
  const minimal = useMinimal();
  if (lineCount(text) <= 6) return <div className="quote-block">{text}</div>;
  return (
    <details className="quote-block">
      <summary>
        {!minimal && "❝ "}{quoteTitle(text)} <span className="muted">· {lineCount(text)} 行</span>
      </summary>
      {text}
    </details>
  );
}

/** 用户消息：引用在最前；粘贴的大段文字显示成可展开的卡片；开头的「/技能名」显示成技能标签 */
function UserText({ text }: { text: string }) {
  const skills = useContext(SkillContext);
  const minimal = useMinimal();
  const sk = skills && splitSkill(text, skills.names);
  const s = splitPastes(sk ? sk.rest : text);
  return (
    <>
      {sk && (
        <div className="user-skill">
          <SkillChip name={sk.name} />
        </div>
      )}
      {s.quotes.map((q, i) => (
        <QuoteBlock key={`q${i}`} text={q} />
      ))}
      {minimal && <MessageFiles files={s.files} pastes={s.pastes.map((p) => p.body)} />}
      {s.text && <div className="user-text">{s.text}</div>}
      {!minimal && s.files.map((path, i) => (
        <div key={`f${i}`} className="paste-block file-line" title={path}>
          <Glyph c="📎" size={13} /> {fileName(path)}
        </div>
      ))}
      {!minimal && s.pastes.map((p, i) => (
        <details key={i} className="paste-block">
          <summary>
            <Glyph c="📄" size={13} /> {p.name} <span className="muted">· {lineCount(p.body)} 行</span>
          </summary>
          <pre>{p.body}</pre>
        </details>
      ))}
    </>
  );
}

/** CLI 给队友分的颜色名 → 界面色 */
const TEAM_COLORS: Record<string, string> = {
  blue: "#5ab4ff",
  green: "#4ade80",
  purple: "#b98cff",
  yellow: "#facc15",
  orange: "#ff9f43",
  red: "#ff5470",
  pink: "#ff6ec7",
  cyan: "#22d3ee",
};
const TEAM_STATUS: Record<TeamMsg["status"], string> = { message: "来信", idle: "空闲", failed: "失败" };

/** 正文第一行（去掉 Markdown 记号），收起时当标题 */
function firstLine(text?: string): string | undefined {
  const line = text?.split("\n").find((l) => l.trim());
  return line?.replace(/^[\s#>*-]+|[*`]/g, "").trim() || undefined;
}

/** 队友（Agent Teams）发来的消息：每人一行，点开看全文；替代原样显示的 XML/JSON 和英文提示 */
export function TeamCard(p: { itemKey: string; hit: string; msgs: TeamMsg[]; tz: HostTz | null }) {
  return (
    <div data-key={p.itemKey} className={`team-card${p.hit}`}>
      {p.msgs.map((m, i) => (
        <TeamRow key={i} m={m} tz={p.tz} />
      ))}
    </div>
  );
}

function TeamRow({ m, tz }: { m: TeamMsg; tz: HostTz | null }) {
  const [open, setOpen] = useState(false);
  // 空闲通知里的 summary 是它最后发给别人的那条（「[to backend] …」），标题优先用这次的结果
  const head =
    (m.status === "failed" ? m.reason : m.status === "message" ? (m.summary ?? firstLine(m.text)) : firstLine(m.text)) ??
    m.summary ??
    "已空闲，等待指派";
  const more = !!m.text?.trim();
  return (
    <div className={`team-row ${m.status}${open ? " open" : ""}`} style={{ "--team": TEAM_COLORS[m.color ?? ""] ?? "var(--cyan)" } as React.CSSProperties}>
      <div className={`team-head${more ? " more" : ""}`} onClick={more ? () => setOpen(!open) : undefined}>
        <span className="team-name">{m.from}</span>
        <span className="team-chip">{TEAM_STATUS[m.status]}</span>
        <span className="team-summary" title={m.summary}>
          {head}
        </span>
        {m.at && (
          <span className="msg-time" title={hostDateTime(m.at / 1000, tz)}>
            {hostShortTime(m.at / 1000, tz)}
          </span>
        )}
        {more && <span className="team-toggle"><Caret open={open} /></span>}
      </div>
      {open && m.text && (
        <div className="team-body">
          {m.status === "failed" && m.reason && <div className="team-reason">{m.reason}</div>}
          <Markdown text={m.text} />
        </div>
      )}
    </div>
  );
}

/** 压缩点（简约）：一条横线，中间写「上下文已压缩」；有摘要的点开看 */
export function CompactDivider(p: { itemKey: string; hit: string; compact: { pre?: number; summary?: string } }) {
  const [open, setOpen] = useState(false);
  const { pre, summary } = p.compact;
  const label = `上下文已压缩${pre ? ` · 压缩前约 ${Math.round(pre / 1000)}k` : ""}`;
  return (
    <div data-key={p.itemKey} className={`compact-divider${p.hit}`}>
      <div className="compact-line">
        {summary ? (
          <button onClick={() => setOpen(!open)} aria-expanded={open} title={open ? "收起摘要" : "看 Claude 留下的摘要"}>
            {label} <Caret open={open} />
          </button>
        ) : (
          <span title="更早的细节 Claude 可能记不清了">{label}</span>
        )}
      </div>
      {open && summary && (
        <div className="compact-summary">
          <Markdown text={summary} />
        </div>
      )}
    </div>
  );
}

/** 一条你的消息或 Claude 的回复（系统提示行由调用方渲染） */
export function ChatMessage(p: {
  item: Exclude<Item, { kind: "system" }>;
  /** 连续同一方的消息只在第一条显示角色标 */
  showRole: boolean;
  /** 搜索命中的类名（带前导空格），没命中为空 */
  hit: string;
  tz: HostTz | null;
  results: ChatState["results"];
  subs: ChatState["subs"];
  tasks: ChatState["tasks"];
  onMenu: (e: React.MouseEvent<HTMLElement>) => void;
  onCopy: () => void;
  onImage: (src: string) => void;
  /** 这一轮改过的文件（只在一轮的最后一条回复上给）；点了打开审查抽屉 */
  changes?: TurnChanges;
  onReview?: () => void;
}) {
  const { item, tz } = p;
  const changed = p.changes?.files;
  // 简约：你发的图片排成一行方形缩略图，点开看原图
  const minimal = useMinimal();
  const thumbs = minimal && item.kind === "user" ? item.blocks.flatMap((b) => (b.type === "image" ? [b.src] : [])) : [];
  return (
    <div data-key={item.key} className={`chat-msg ${item.kind}${p.showRole ? " first" : ""}${p.hit}`} onContextMenu={p.onMenu}>
      {p.showRole && (item.kind === "assistant" ? <ClaudeRole /> : <UserRole at={item.at} tz={tz} />)}
      <div className="msg-actions">
        <button className="icon" title="复制这条消息" onClick={p.onCopy}>
          <Glyph c="⧉" />
        </button>
      </div>
      {item.kind === "user" && item.steer && (
        <div className="steer-tag" title="回答进行中发的，没有中断：Claude 在这一轮里、下一次工具调用前后看到">
          <Glyph c="↪" size={13} /> 插话
        </div>
      )}
      {thumbs.length > 0 && (
        <div className="attach-cards">
          {thumbs.map((src, i) => (
            <div key={i} className="attach-image">
              <img src={src} title="点击查看大图" onClick={() => p.onImage(src)} />
            </div>
          ))}
        </div>
      )}
      {item.blocks.map((b, i) => {
        if (b.type === "image" && thumbs.length) return null;
        if (b.type === "text") return item.kind === "user" ? <UserText key={i} text={b.text} /> : <Markdown key={i} text={b.text} />;
        if (b.type === "image") return <img key={i} className="chat-image" src={b.src} title="点击查看大图" onClick={() => p.onImage(b.src)} />;
        if (b.type === "thinking")
          return (
            <details key={i} className="thinking">
              <summary>思考过程</summary>
              <div className="user-text">{b.text}</div>
            </details>
          );
        return <ToolCard key={i} id={b.id} name={b.name} input={b.input} result={p.results[b.id]} sub={p.subs[b.id]} task={p.tasks[b.id]} />;
      })}
      {item.kind === "assistant" && item.done && (
        <div className="turn-done" title={hostDateTime(item.done.at / 1000, tz)}>
          ✻ {hostShortTime(item.done.at / 1000, tz, true)} · 耗时 {duration(item.done.ms)}
        </div>
      )}
      {item.kind === "assistant" && item.done && changed && (
        <button className="turn-changes" title={[...changed.map((f) => f.path), changesHint(p.changes!)].filter(Boolean).join("\n")} onClick={p.onReview}>
          <Glyph c="✎" size={14} /> 本轮改了{changesLabel(changed)}
          <span className="add">+{changed.reduce((n, f) => n + f.add, 0)}</span>
          <span className="del">−{changed.reduce((n, f) => n + f.del, 0)}</span>
          <span className="turn-changes-go">审查 ›</span>
        </button>
      )}
    </div>
  );
}

type AssistantItem = Extract<Item, { kind: "assistant" }>;

/** 只含工具调用（和思考过程）的回复：连续几条会被收成一组折叠显示。待办清单用户要看，不收 */
export function isToolOnly(item: Item): item is AssistantItem {
  return (
    item.kind === "assistant" &&
    !item.done &&
    item.blocks.some((b) => b.type === "tool_use") &&
    item.blocks.every((b) => b.type === "thinking" || (b.type === "tool_use" && b.name !== "TodoWrite"))
  );
}

/** mcp__服务器__工具 只留工具名，组标题里短一些 */
const shortName = (name: string) => (name.startsWith("mcp__") ? name.slice(name.lastIndexOf("__") + 2) : name);

/** 连续的工具调用折叠成一行（像 CLI）：「6 次工具调用 · edit_file ×5、search_files」，点开看每张卡片 */
export function ToolGroup(p: {
  items: AssistantItem[];
  showRole: boolean;
  results: ChatState["results"];
  tasks: ChatState["tasks"];
  /** 搜索当前命中在组内时强制展开，好滚过去 */
  forceOpen: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const calls = p.items.flatMap((it) => it.blocks.flatMap((b) => (b.type === "tool_use" ? [b] : [])));
  const counts = new Map<string, number>();
  for (const c of calls) counts.set(shortName(c.name), (counts.get(shortName(c.name)) ?? 0) + 1);
  const names = [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join("、");
  // 后台子代理的「已启动」回执不算完成
  const state = (c: (typeof calls)[number]) =>
    isAgentTool(c.name) ? agentInfo(p.results[c.id], p.tasks[c.id]) : { running: !p.results[c.id], failed: !!p.results[c.id]?.isError };
  const live = calls.filter((c) => state(c).running);
  const pending = live.length;
  // 简约：做的时候写当前这一步「正在运行 npx tsc」，做完写汇总「写入 1 个文件，运行 3 条命令」
  const minimal = useMinimal();
  const now = minimal && pending ? callText(live[pending - 1].name, live[pending - 1].input) : null;
  const failed = calls.filter((c) => state(c).failed).length;
  const shown = open || p.forceOpen;
  return (
    <div className={`chat-msg assistant tool-group${p.showRole ? " first" : ""}`}>
      {p.showRole && <ClaudeRole />}
      <div className={`tool-card tool-group-card ${pending ? "pending" : failed ? "error" : "ok"}`}>
        <div className="tool-head" onClick={() => setOpen(!shown)} title={shown ? "收起" : "展开每次调用"}>
          <span className="tool-icon"><Caret open={shown} /></span>
          {now ? (
            <>
              <b>正在{now.act === "agent" ? "运行子代理" : now.verb}</b>
              <span className="tool-summary">{now.target}</span>
            </>
          ) : minimal ? (
            <b className="tool-group-sum">{groupText(calls)}</b>
          ) : (
            <>
              <b>{calls.length} 次工具调用</b>
              <span className="tool-summary">{names}</span>
            </>
          )}
          {failed > 0 && <span className="tool-group-err">{failed} 次失败</span>}
          {!now && <ToolStatus status={pending ? "pending" : failed ? "error" : "ok"} />}
        </div>
      </div>
      {shown && <div className="tool-group-body">{p.children}</div>}
    </div>
  );
}

/** 就绪屏的示例提问：都用到本机能力，让新用户一眼看到能做什么 */
const LOCAL_EXAMPLES = ["列出我允许你访问的本机目录", "读一下我本机项目的 README，概括一下", "把你的回答复制到我的剪贴板"];

/** 空对话的就绪屏：大号霓虹主机名 + 地址目录一行 + 状态一行；recent 非空时列出可接着聊的会话 */
export function ReadyScreen(p: {
  host: Host;
  cwd: string;
  boot: "wait" | "ok" | "idle";
  model: string;
  mode: PermissionMode;
  recent: ChatSession[];
  titles: Record<string, string>;
  tz: HostTz | null;
  onAllHistory: () => void;
  onOpen: (s: ChatSession) => void;
  /** 本机能力：null 还没读到设置；roots 为开放的目录数，on 为这台主机转发了内置能力 */
  local: { on: boolean; roots: number; cmd: string } | null;
  /** 点示例提问：填进输入框 */
  onExample: (text: string) => void;
}) {
  const { host, cwd, boot, tz, local } = p;
  const ready = local?.on && local.roots > 0;
  const home = `/home/${host.user}`;
  const shortCwd = cwd === home || cwd.startsWith(home + "/") ? "~" + cwd.slice(home.length) : cwd;
  return (
    <div className={`chat-ready ${boot}`}>
      <div className="chat-ready-frame">
        <i />
        <i />
        <i />
        <i />
        <Logo size={34} className="logo-idle" />
        <h2 className="chat-ready-host">{host.name}</h2>
        <div className="chat-ready-where" title={`${host.user}@${host.host}:${cwd}`}>
          <b>
            {host.user}@{host.host}
          </b>{" "}
          : {shortCwd}
        </div>
      </div>
      <div className="chat-ready-status">
        <span className="dot" />
        {boot === "wait" ? (
          <span className="st">正在启动 Claude Code…</span>
        ) : boot === "ok" ? (
          <>
            <span className="st">就绪</span>
            <i>│</i>
            <span>{p.model || "默认模型"}</span>
            <i>│</i>
            <span>{MODES.find((m) => m.value === p.mode)?.label}</span>
          </>
        ) : (
          <span>发第一条消息时启动</span>
        )}
      </div>
      {local && (
        <div className={`chat-ready-local${ready ? "" : " off"}`}>
          {ready ? (
            <>
              <div className="chat-ready-caps">
                <b>本机能力</b>
                <i>│</i>
                <span>{local.roots} 个目录</span>
                <i>│</i>
                <span>命令：{local.cmd}</span>
              </div>
              <div className="chat-ready-examples">
                {LOCAL_EXAMPLES.map((t) => (
                  <button key={t} onClick={() => p.onExample(t)} title="填进输入框">
                    {t}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <span className="muted">
              {local.on ? "本机能力还没开放目录" : "这台主机还没接上本机能力"}：在左侧「MCP 工具箱」里设置后，Claude 就能读写这台电脑的文件
            </span>
          )}
        </div>
      )}
      {boot === "ok" && (
        <div className="chat-ready-prompt">
          等待指令<span className="chat-cursor" />
        </div>
      )}
      {p.recent.length > 0 && (
        <div className="chat-recent">
          <h3>
            接着聊
            <button className="link" onClick={p.onAllHistory}>
              全部历史
            </button>
          </h3>
          <ul>
            {p.recent.map((s) => (
              <li key={s.sessionId}>
                <button onClick={() => p.onOpen(s)} title={`继续这个会话\n${p.titles[s.sessionId] ?? s.title}`}>
                  <span className="ar"><Caret open={false} /></span>
                  <span className="t">{p.titles[s.sessionId] ?? s.title}</span>
                  <time title={tzLabel(tz)}>{hostDateTime(s.mtime, tz)}</time>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export type LimitChoice = "wait" | "stop" | "switch";

/** 额度用完时当场选怎么办（同 CLI 的选项菜单）：↑↓ 选、Enter 确定、Esc 等于停下 */
export function LimitAskCard(p: {
  reset: number;
  windows: string[];
  /** 能换哪个模型马上继续；null 不显示这一项 */
  switchTo: string | null;
  queued: number;
  tz: HostTz | null;
  onChoose: (c: LimitChoice, remember: boolean) => void;
}) {
  const options: { key: LimitChoice; label: string; hint: string }[] = [
    {
      key: "wait",
      label: "等重置后自动继续",
      hint: p.queued ? `重置后先发排队的 ${p.queued} 条` : "重置后让 Claude 从中断处接着做；需要这个对话标签一直开着",
    },
    { key: "stop", label: "停下，我自己来", hint: p.queued ? "排队的消息先暂停" : "额度恢复后发消息即可继续" },
    ...(p.switchTo
      ? [{ key: "switch" as const, label: `换 ${p.switchTo} 立即继续`, hint: "用完的只是这个模型单独的周额度，换模型不用等" }]
      : []),
  ];
  const [index, setIndex] = useState(0);
  const [remember, setRemember] = useState(false);
  const choose = (i: number) => p.onChoose(options[i].key, remember);
  const which = p.windows.map((w) => WINDOWS[w] ?? w).join("、");
  // 出现时拿一次焦点，直接按键就能选；输入框里正在打字时不抢
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (document.activeElement?.tagName !== "TEXTAREA") box.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      className="cold-notice limit-ask"
      tabIndex={0}
      ref={box}
      onKeyDown={(e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          setIndex((i) => (i + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
        } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          choose(index);
        } else if (e.key === "Escape") choose(1);
      }}
    >
      <div className="cold-text">
        额度已用完{which && `（${which}）`}，<b title={tzLabel(p.tz)}>{hostShortTime(p.reset, p.tz)}</b> 重置。接下来：
      </div>
      <ul className="limit-options">
        {options.map((o, i) => (
          <li key={o.key} className={i === index ? "active" : ""} onMouseEnter={() => setIndex(i)} onClick={() => choose(i)}>
            <span className="limit-caret">{i === index ? <Caret open={false} /> : " "}</span>
            <b>{o.label}</b>
            <span className="muted">{o.hint}</span>
          </li>
        ))}
      </ul>
      {options[index].key !== "switch" && (
        <label className="checkbox limit-remember">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          以后都这样，不再询问（可在设置 → 对话里改回）
        </label>
      )}
    </div>
  );
}

/** 额度用完、等重置后自动继续的提示卡 */
export function AutoWaitNotice(p: { reset: number; at: number; queued: number; tz: HostTz | null; onRetry: () => void; onCancel: () => void }) {
  return (
    <div className="cold-notice auto-wait">
      <div className="cold-text">
        额度已用完，将在 <b title={tzLabel(p.tz)}>{hostShortTime(p.reset, p.tz)}</b> 重置后自动继续
        {p.queued ? `（先发排队的 ${p.queued} 条）` : "，从中断处接着做"}，约 {idleText(Math.max(60_000, p.at * 1000 - Date.now()))}后。
        期间手动发消息会取消自动继续；那时缓存已过期，这一轮会按完整上下文重新计费。
      </div>
      <div className="cold-actions">
        <button onClick={p.onRetry}>立即重试</button>
        <button className="link" onClick={p.onCancel}>
          取消
        </button>
      </div>
    </div>
  );
}

/** 缓存过期后继续旧会话的提醒卡：armed = 第一次按发送被拦下，再按一次才真发 */
export function ColdNotice(p: {
  tokens: number;
  idleMs: number;
  heavy: boolean;
  armed: boolean;
  est: { pct: number; measured: number };
  /** 先压缩预计占百分之几 */
  compactPct: number;
  /** 输入框里有没有待发的内容：有就是「压缩后发送」 */
  hasDraft: boolean;
  onCompact: () => void;
  onNew: () => void;
  onAck: () => void;
  onNever: () => void;
}) {
  return (
    <div className={`cold-notice${p.armed ? " armed" : ""}${p.heavy ? " heavy" : ""}`}>
      <div className="cold-text">
        {p.heavy && <div className="cold-head"><Glyph c="⚠" size={14} /> 大会话冷启动：下一条消息会把整段上下文重新写入缓存</div>}
        此会话上下文约 <b>{Math.round(p.tokens / 1000)}k</b> tokens，已闲置 {idleText(p.idleMs)}，缓存已过期
        <span
          title={
            p.est.measured >= 2
              ? `按此前 ${p.est.measured} 次冷启动实测的中位数，只算第一次调用重建缓存；之后每次工具调用按缓存读另计`
              : "按默认系数估算（Opus 约每 10 万 token 3.5%），只算第一次调用重建缓存。实测几次冷启动后会更准"
          }
        >
          （直接发送预计约消耗 5 小时额度的 <b>{pctText(p.est.pct)}</b>，之后按任务正常消耗）
        </span>
        。
        <span title="压缩请求不把历史写进缓存，按基础输入价计费，约为重建缓存的一半；之后每轮都在小上下文上跑">
          先压缩成摘要约 <b>{pctText(p.compactPct)}</b>
        </span>
        ，之后每轮也更省，但细节只剩摘要；不需要旧上下文的话，新开会话不消耗额度。
        {p.armed && <div className="cold-armed"><Glyph c="⚠" size={14} /> 消息还没发出。再按一次发送（Enter）就按冷启动计费发出去。</div>}
      </div>
      <div className="cold-actions">
        <button onClick={p.onCompact} title={p.hasDraft ? "先 /compact，压完自动发出输入框里的消息" : "执行 /compact；压缩期间发的消息会候补，压完自动发出"}>
          {p.hasDraft ? "压缩后发送" : "压缩成摘要"}
        </button>
        <button onClick={p.onNew}>新开会话</button>
        <button className="link" onClick={p.onAck}>
          知道了
        </button>
        <button className="link" onClick={p.onNever} title="以后直接发送，不再提醒；可在设置 → 对话里重新打开">
          不再提醒
        </button>
      </div>
    </div>
  );
}
