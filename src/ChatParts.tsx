/** 对话窗格里的展示组件：角色标、单条消息、就绪屏、冷启动/等额度提示卡 */
import { useContext, useEffect, useState } from "react";
import { ChatSession, Host, PermissionMode } from "./api";
import { ChatState, Item, lineCount, splitPastes } from "./chatModel";
import { duration, idleText } from "./chatShared";
import { MODES } from "./ChatStatus";
import { hostDateTime, hostShortTime, HostTz, tzLabel } from "./hostTime";
import { Logo } from "./Logo";
import { Markdown } from "./Markdown";
import { pctText } from "./quota";
import { SkillChip, SkillContext, splitSkill } from "./Skills";
import { ToolCard } from "./ToolCard";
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

/** 用户消息：粘贴的大段文字显示成可展开的卡片；开头的「/技能名」显示成技能标签 */
function UserText({ text }: { text: string }) {
  const skills = useContext(SkillContext);
  const sk = skills && splitSkill(text, skills.names);
  const s = splitPastes(sk ? sk.rest : text);
  return (
    <>
      {sk && (
        <div className="user-skill">
          <SkillChip name={sk.name} />
        </div>
      )}
      {s.text && <div className="user-text">{s.text}</div>}
      {s.pastes.map((p, i) => (
        <details key={i} className="paste-block">
          <summary>
            📄 {p.name} <span className="muted">· {lineCount(p.body)} 行</span>
          </summary>
          <pre>{p.body}</pre>
        </details>
      ))}
    </>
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
  onMenu: (e: React.MouseEvent<HTMLElement>) => void;
  onCopy: () => void;
  onImage: (src: string) => void;
}) {
  const { item, tz } = p;
  return (
    <div data-key={item.key} className={`chat-msg ${item.kind}${p.showRole ? " first" : ""}${p.hit}`} onContextMenu={p.onMenu}>
      {p.showRole && (item.kind === "assistant" ? <ClaudeRole /> : <UserRole at={item.at} tz={tz} />)}
      <div className="msg-actions">
        <button className="icon" title="复制这条消息" onClick={p.onCopy}>
          ⧉
        </button>
      </div>
      {item.blocks.map((b, i) => {
        if (b.type === "text") return item.kind === "user" ? <UserText key={i} text={b.text} /> : <Markdown key={i} text={b.text} />;
        if (b.type === "image") return <img key={i} className="chat-image" src={b.src} title="点击查看大图" onClick={() => p.onImage(b.src)} />;
        if (b.type === "thinking")
          return (
            <details key={i} className="thinking">
              <summary>思考过程</summary>
              <div className="user-text">{b.text}</div>
            </details>
          );
        return <ToolCard key={i} name={b.name} input={b.input} result={p.results[b.id]} steps={p.subs[b.id]} />;
      })}
      {item.kind === "assistant" && item.done && (
        <div className="turn-done" title={hostDateTime(item.done.at / 1000, tz)}>
          ✻ {hostShortTime(item.done.at / 1000, tz, true)} · 耗时 {duration(item.done.ms)}
        </div>
      )}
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
                  <span className="ar">▸</span>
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

/** 额度用完、等重置后自动继续的提示卡 */
export function AutoWaitNotice(p: { reset: number; at: number; queued: number; tz: HostTz | null; onRetry: () => void; onCancel: () => void }) {
  return (
    <div className="cold-notice auto-wait">
      <div className="cold-text">
        额度已用完，将在 <b title={tzLabel(p.tz)}>{hostShortTime(p.reset, p.tz)}</b> 重置后自动继续
        {p.queued ? `（先发排队的 ${p.queued} 条）` : "（发送「继续」）"}，约 {idleText(Math.max(60_000, p.at * 1000 - Date.now()))}后。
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
  onCompact: () => void;
  onNew: () => void;
  onAck: () => void;
}) {
  return (
    <div className={`cold-notice${p.armed ? " armed" : ""}${p.heavy ? " heavy" : ""}`}>
      <div className="cold-text">
        {p.heavy && <div className="cold-head">⚠ 大会话冷启动：下一条消息会把整段上下文重新写入缓存</div>}
        此会话上下文约 <b>{Math.round(p.tokens / 1000)}k</b> tokens，已闲置 {idleText(p.idleMs)}，缓存已过期
        <span
          title={
            p.est.measured >= 2
              ? `按此前 ${p.est.measured} 次冷启动实测的中位数，只算第一次调用重建缓存；之后每次工具调用按缓存读另计`
              : "按默认系数估算（Opus 约每 10 万 token 3.5%），只算第一次调用重建缓存。实测几次冷启动后会更准"
          }
        >
          （重新激活预计约消耗 5 小时额度的 <b>{pctText(p.est.pct)}</b>，之后按任务正常消耗）
        </span>
        。发送消息或执行 /compact 都会按完整上下文重新计费一次。只是追问一两句就直接发；还要继续很多轮，先 /compact
        更省；不需要旧上下文的话，新开会话不消耗额度。
        {p.armed && <div className="cold-armed">⚠ 消息还没发出。再按一次发送（Enter）就按冷启动计费发出去。</div>}
      </div>
      <div className="cold-actions">
        <button onClick={p.onCompact}>/compact</button>
        <button onClick={p.onNew}>新开会话</button>
        <button className="link" onClick={p.onAck}>
          知道了
        </button>
      </div>
    </div>
  );
}
