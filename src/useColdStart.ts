import { useEffect, useRef, useState } from "react";
import { ChatState, usageRequest } from "./chatModel";
import { CACHE_TTL_MS, COLD_WARN_TOKENS, SUGGEST_QUIET_MS } from "./chatConfig";
import { coldEstimate, startCold } from "./quota";
import { coldNoticeOn } from "./prefs";

/**
 * 冷启动提醒：不管是刚载入的历史会话、还是开着的标签闲置了很久，只看「发送这一刻」缓存是否已过期。
 * coldAck：用户已确认过的那次 lastActive（确认后不再拦）；coldArmed：已拦过一次，再按发送就放行
 */
export function useColdStart(o: { hostId: string; state: ChatState; model: string; write: (message: unknown) => Promise<unknown> }) {
  const { state } = o;
  const [coldAck, setColdAck] = useState<number | null>(null);
  const [coldArmed, setColdArmed] = useState(false);
  // 闲置时没有任何重新渲染，定时刷一下，让提醒在缓存过期后自己出现
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  /** 现在发消息会冷启动计费时，返回会重新写入缓存的上下文大小；否则 null */
  const coldTokens = (): number | null => {
    const ctx = state.usage.contextUsed ?? 0;
    const at = state.lastActive;
    if (state.running || !at || coldAck === at || ctx <= COLD_WARN_TOKENS || !coldNoticeOn()) return null;
    return Date.now() - at > CACHE_TTL_MS ? ctx : null;
  };
  /** 估价用的模型：云端实际在用的，进程还没起来就用本窗格选的 */
  const priceModel = state.model ?? (o.model || null);
  /** 用户确认按冷启动发出：开始实测这一轮。进程已在跑就先查一次额度当「发送前」（新进程启动时本来就会查） */
  const ackCold = () => {
    const ctx = coldTokens()!;
    const est = coldEstimate(ctx, priceModel);
    setColdAck(state.lastActive);
    startCold(o.hostId, state.sessionId, ctx, priceModel, { idleMin: Math.round((Date.now() - state.lastActive!) / 60_000), est });
    o.write(usageRequest());
  };
  return { coldArmed, setColdArmed, setColdAck, coldTokens, ackCold, priceModel };
}

/** 云端预测的下一句（--prompt-suggestions）：发消息、换会话时清掉 */
export function useSuggestion() {
  const [suggestion, setSuggestion] = useState<string | null>(null);
  /** 打字不丢预测：输入框清空后静默一会儿再显示（同命令行），删字过程中不闪 */
  const [suggestQuiet, setSuggestQuiet] = useState(false);
  const quietTimer = useRef(0);
  const quietSuggestion = () => {
    clearTimeout(quietTimer.current);
    setSuggestQuiet(true);
    quietTimer.current = window.setTimeout(() => setSuggestQuiet(false), SUGGEST_QUIET_MS);
  };
  useEffect(() => () => clearTimeout(quietTimer.current), []);
  return { suggestion, setSuggestion, suggestQuiet, quietSuggestion };
}
