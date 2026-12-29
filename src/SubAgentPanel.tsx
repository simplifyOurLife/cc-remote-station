/** 子代理查看：Agent 卡片上的进度、输入框上方的运行中汇总条、右侧按完整对话展示子代理的抽屉 */
import { createContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Glyph } from "./LineIcon";
import { api, errorText } from "./api";
import { agentInfo, ChatState, findToolUse, itemText, runningAgents, subFromLines, SubAgent, subToolCount } from "./chatModel";
import { duration } from "./chatShared";
import { ChatMessage, Elapsed } from "./ChatParts";
import { copyText } from "./copy";
import type { HostTz } from "./hostTime";
import { Loading } from "./Loading";
import { Markdown } from "./Markdown";
import { useDrawerWidth } from "./useDrawerWidth";

/** 打开某个 Agent 调用的子代理抽屉；没有提供时 Agent 卡片照普通工具卡展开 */
export const SubAgentContext = createContext<((id: string) => void) | null>(null);

/** 「类型 · 描述」：卡片摘要和抽屉标题共用 */
export function agentLabel(input: Record<string, any>): string {
  return [input.subagent_type, input.description].filter(Boolean).join(" · ") || "子代理";
}

/** 工具调用数 + 用时：有 CLI 报的统计就用它，没有按已收到的消息数；运行中实时计时 */
export function AgentProgress({ sub, info }: { sub?: SubAgent; info: ReturnType<typeof agentInfo> }) {
  const tools = Math.max(info.tools ?? 0, subToolCount(sub));
  const time = info.running ? sub ? <Elapsed since={sub.startedAt} /> : null : info.ms != null ? duration(info.ms) : null;
  return (
    <span className="agent-progress">
      {tools > 0 && <span>{tools} 次工具</span>}
      {time && <span>{time}</span>}
    </span>
  );
}

/** 输入框上方：还在跑的子代理（后台的跨轮也算），点了看详情 */
export function AgentBar({ state, onOpen }: { state: ChatState; onOpen: (id: string) => void }) {
  const list = runningAgents(state);
  if (!list.length) return null;
  return (
    <div className="agent-bar">
      <span className="agent-bar-title"><Glyph c="✦" size={14} /> {list.length} 个子代理运行中</span>
      {list.map((a) => (
        <button key={a.id} className="agent-chip" title={String(a.input.prompt ?? "")} onClick={() => onOpen(a.id)}>
          <span className="agent-chip-name">{agentLabel(a.input)}</span>
          <AgentProgress sub={state.subs[a.id]} info={agentInfo(state.results[a.id], state.tasks[a.id])} />
        </button>
      ))}
    </div>
  );
}

export function SubAgentPanel(p: {
  hostId: string;
  /** 当前会话在云端的会话文件，读历史子代理用 */
  file: string | null;
  id: string;
  state: ChatState;
  tz: HostTz | null;
  onClose: () => void;
  onImage: (src: string) => void;
}) {
  const call = findToolUse(p.state, p.id);
  const live = p.state.subs[p.id];
  const info = agentInfo(p.state.results[p.id], p.state.tasks[p.id]);
  /** 打开的历史会话没有实时数据：已经结束的到云端读子代理记录 */
  const need = !live && !info.running;
  const [hist, setHist] = useState<ReturnType<typeof subFromLines> | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setHist(null);
    setError(null);
    if (!need || !p.file) return;
    let alive = true;
    api.chatSubagent(p.hostId, p.file, p.id).then(
      (lines) => alive && setHist(subFromLines(lines)),
      (e) => alive && setError(errorText(e)),
    );
    return () => {
      alive = false;
    };
  }, [need, p.hostId, p.file, p.id]);

  const sub = live ?? hist?.sub;
  const results = hist ? { ...p.state.results, ...hist.results } : p.state.results;
  const input = call?.input ?? {};
  const status = info.running ? "运行中" : info.unknown ? "结果未知" : info.failed ? "失败" : "已完成";

  // 实时刷新时停在底部就跟着滚，往上翻着看就不动
  const { width, startResize, resetWidth } = useDrawerWidth("ccws.subagentWidth", () => Math.min(720, innerWidth * 0.55));
  const bodyRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const count = sub?.items.length ?? 0;
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [count, info.report, p.state.results]);

  return (
    <aside
      className="file-preview subagent-panel"
      style={{ width }}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        p.onClose();
      }}
    >
      <div className="file-preview-resize" title="拖动调整宽度 · 双击恢复默认" onPointerDown={startResize} onDoubleClick={resetWidth} />
      <div className="file-preview-head">
        <div className="file-preview-title">
          <b><Glyph c="✦" size={14} /> {agentLabel(input)}</b>
          <span className="muted">
            <span className={`agent-status ${info.running ? "pending" : info.failed ? "error" : "ok"}`}>{status}</span>
            <AgentProgress sub={sub} info={info} />
            {info.tokens != null && <span>{Math.round(info.tokens / 1000)}k tokens</span>}
          </span>
        </div>
        <button className="icon" title="关闭（Esc）" onClick={p.onClose}>
          <Glyph c="×" />
        </button>
      </div>
      <div
        ref={bodyRef}
        className="subagent-body"
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {input.prompt && (
          <details className="subagent-prompt">
            <summary>交给子代理的任务</summary>
            <div className="user-text">{String(input.prompt)}</div>
          </details>
        )}
        {sub?.items.map(
          (it, i) =>
            it.kind !== "system" && (
              <ChatMessage
                key={it.key}
                item={it}
                showRole={i === 0}
                hit=""
                tz={p.tz}
                results={results}
                subs={p.state.subs}
                tasks={p.state.tasks}
                onMenu={() => {}}
                onCopy={() => copyText(itemText(it))}
                onImage={p.onImage}
              />
            ),
        )}
        {!sub &&
          (error ? (
            <div className="subagent-note error">读取子代理记录失败：{error}</div>
          ) : info.running ? (
            <Loading text="子代理启动中" className="pad" />
          ) : !p.file ? (
            <div className="subagent-note">还不知道当前会话的云端文件，暂时读不到子代理记录</div>
          ) : !hist ? (
            <Loading text="正在读取子代理记录" className="pad" />
          ) : (
            <div className="subagent-note">云端没有这个子代理的记录（老版本 CLI 不存，或已被清理），下面只有交回的结果</div>
          ))}
        {info.report && (
          <div className="subagent-result">
            <div className="subagent-result-title">{info.failed ? "子代理出错" : "交回主代理的结果"}</div>
            <Markdown text={info.report} />
          </div>
        )}
      </div>
    </aside>
  );
}
