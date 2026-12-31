import { useEffect, useRef, useState } from "react";
import { AUTO_RESUME_NOTE, AUTO_RESUME_PROMPT, ChatState, controlRequest, MODEL_SWITCH_PROMPT, system } from "./chatModel";
import { limitResetAt, rejectedWindows, switchTarget } from "./chatShared";
import { LimitChoice } from "./ChatParts";
import { Queued } from "./ChatQueue";
import { hostShortTime, HostTz } from "./hostTime";
import { limitAction, setLimitAction } from "./prefs";
import { EarlyStart } from "./useChatProcess";

/**
 * 候补消息 + 额度用完后的处理（自动等待 / 停下 / 弹选项）。
 * 里面的 effect 顺序有依赖（出队要先于额度判断），整个 hook 要放在 ChatView 原来这些 effect 的位置调用
 */
export function useTurnQueue(o: {
  running: boolean;
  permissionCount: number;
  rateLimits: ChatState["rateLimits"];
  tz: HostTz | null;
  early: { current: EarlyStart | null };
  setState: React.Dispatch<React.SetStateAction<ChatState>>;
  write: (message: unknown) => Promise<unknown>;
  dispatch: (text: string, imgs: string[]) => void;
  steerIn: (text: string, imgs: string[]) => void;
  /** 发续跑指令：发给 Claude，界面上只显示一行提示 */
  resumeNow: (prompt: string, note: string) => void;
  changeModel: (m: string) => void;
  notify: (body: string) => void;
  onNeeds: (needs: boolean) => void;
  coldTokens: () => number | null;
  ackCold: () => void;
}) {
  const { running, rateLimits } = o;
  /** 回答进行中发的消息先候补，不插进正在进行的这一轮；中断后暂停，编辑时也先不发 */
  const [queue, setQueue] = useState<Queued[]>([]);
  const [queuePaused, setQueuePaused] = useState(false);
  const [queueEditing, setQueueEditing] = useState<number | null>(null);
  /** 额度用完、等重置后自动继续：reset 为额度重置时间，at 为实际发送时间（Unix 秒） */
  const [autoWait, setAutoWait] = useState<{ reset: number; at: number } | null>(null);
  /** 额度用完、设置为「每次询问」：弹选项卡等用户选。windows 是被拒的额度窗口，决定能不能换模型继续 */
  const [limitAsk, setLimitAsk] = useState<{ reset: number; windows: string[] } | null>(null);
  /** 最近一轮的 result：额度事件可能晚于它到，到了再判断一次；发下一条时清掉 */
  const lastResult = useRef<Record<string, any> | null>(null);

  // 等你处理的状态报给顶部标签（醒目的「?」），处理完自动消失；窗格关掉时撤掉
  const needs = o.permissionCount > 0 || limitAsk !== null;
  useEffect(() => {
    o.onNeeds(needs);
    return () => {
      if (needs) o.onNeeds(false);
    };
  }, [needs]);
  useEffect(() => {
    if (limitAsk) o.notify("额度用完了，等你选怎么继续");
  }, [limitAsk]);

  // 一轮结束就发下一条候补；等额度恢复、等用户选怎么办期间先不发（发了也是立刻被拒）；正在为别的会话预热时也不发
  useEffect(() => {
    if (running || queuePaused || queueEditing !== null || !queue.length || autoWait || limitAsk || o.early.current) return;
    // 这一轮刚因额度用完被拒、重置时间还没到：先不出队，交给下面的 effect 按设置等待 / 停下 / 弹选项
    // （这个 effect 先于下面的执行，不能抢先清掉 lastResult）
    if (lastResult.current && limitResetAt(lastResult.current, rateLimits)) return;
    const [next, ...rest] = queue;
    setQueue(rest);
    o.dispatch(next.text, next.images);
  }, [running, queuePaused, queueEditing, queue, autoWait, limitAsk]);

  useEffect(() => {
    const e = lastResult.current;
    if (running || !e || autoWait || limitAsk) return;
    const reset = limitResetAt(e, rateLimits);
    if (!reset) return;
    lastResult.current = null;
    const action = limitAction();
    if (action === "wait") return startAutoWait(reset);
    if (action === "stop") return stopAtLimit(reset);
    setLimitAsk({ reset, windows: rejectedWindows(rateLimits) });
  }, [running, rateLimits]);

  /** 重置后多等 1 分钟，再随机错开几秒：多个标签同时用完时不会一起发 */
  const startAutoWait = (reset: number) => setAutoWait({ reset, at: reset + 60 + Math.floor(Math.random() * 20) });
  const stopAtLimit = (reset: number) => {
    if (queue.length) setQueuePaused(true);
    o.setState((s) =>
      system(s, `额度已用完，${hostShortTime(reset, o.tz)} 重置${queue.length ? "；候补消息先暂停，恢复后点「继续发送」" : "，到时发消息即可继续"}`),
    );
  };
  /** 额度用完时的选项卡上选了一项；remember：以后都这样（改设置，换模型不记） */
  const chooseAtLimit = (choice: LimitChoice, remember: boolean) => {
    const ask = limitAsk;
    setLimitAsk(null);
    if (!ask) return;
    if (remember && choice !== "switch") setLimitAction(choice);
    if (choice === "wait") return startAutoWait(ask.reset);
    if (choice === "stop") return stopAtLimit(ask.reset);
    const to = switchTarget(ask.windows);
    if (!to) return;
    o.changeModel(to);
    o.resumeNow(MODEL_SWITCH_PROMPT, `已换成 ${to}，从中断处继续`);
  };
  /**
   * 到点（或点「立即重试」）：有排队的消息就放行队列，否则像 CLI 一样发续跑指令（不显示成用户消息），
   * 让 Claude 从中断处接着做。直接发算用户事先同意冷启动
   */
  const autoGo = () => {
    setAutoWait(null);
    if (running || o.early.current) return;
    if (o.coldTokens() !== null) o.ackCold();
    if (queue.length) {
      setQueuePaused(false);
      return;
    }
    o.resumeNow(AUTO_RESUME_PROMPT, AUTO_RESUME_NOTE);
  };
  const autoGoRef = useRef(autoGo);
  autoGoRef.current = autoGo;
  // 按墙上时间检查而不是一个长定时器：电脑睡眠醒来后发现已过点也会马上继续
  useEffect(() => {
    if (!autoWait) return;
    const t = setInterval(() => Date.now() / 1000 >= autoWait.at && autoGoRef.current(), 15_000);
    return () => clearInterval(t);
  }, [autoWait]);

  /** 用户自己发了消息、切走了会话：取消自动继续、收起选项卡 */
  const cancelWait = () => {
    setAutoWait(null);
    setLimitAsk(null);
  };

  /** 等待卡片上点「取消」：只是不自动继续了，候补留着并暂停，等用户点「继续发送」 */
  const stopWait = () => {
    if (queue.length) setQueuePaused(true);
    setAutoWait(null);
  };

  const interrupt = () => {
    setQueuePaused(true);
    o.write(controlRequest({ subtype: "interrupt" }));
  };

  /** 候补里的一条插话：回答进行中就插进这一轮（不中断），已经停了就当下一条发 */
  const steerQueued = (id: number) => {
    const q = queue.find((x) => x.id === id);
    if (!q) return;
    if (!running) return sendNow(id);
    setQueue((list) => list.filter((x) => x.id !== id));
    o.steerIn(q.text, q.images);
  };

  /** 插队：把这条挪到最前，中断当前回答，回答一停就发它 */
  const sendNow = (id: number) => {
    setQueue((q) => [...q.filter((x) => x.id === id), ...q.filter((x) => x.id !== id)]);
    setQueuePaused(false);
    if (running) o.write(controlRequest({ subtype: "interrupt" }));
  };

  return {
    queue,
    setQueue,
    queuePaused,
    setQueuePaused,
    queueEditing,
    setQueueEditing,
    autoWait,
    stopWait,
    limitAsk,
    lastResult,
    cancelWait,
    chooseAtLimit,
    autoGoRef,
    interrupt,
    steerQueued,
    sendNow,
  };
}
