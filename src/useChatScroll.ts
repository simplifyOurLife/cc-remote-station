import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { PAGE } from "./chatConfig";
import { startsRun } from "./ChatItemList";
import type { Item } from "./chatModel";

/**
 * 消息区滚动：在底部时跟随新内容、翻上去时提示「跳到最新 / 回到底部」，
 * 大会话分页渲染（shownFrom 起），往上滚到顶加载更早的且画面不跳
 */
export function useChatScroll(o: { running: boolean; permissionCount: number; visible: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // 新内容到达时，若用户本来就在底部则跟随滚动
  const nearBottom = useRef(true);
  const runningRef = useRef(false);
  runningRef.current = o.running;
  /** 用户翻到上面时又有了新内容：显示「跳到最新」 */
  const [behind, setBehind] = useState(false);
  /** 翻上去超过半屏：没有新内容也给一个「回到底部」 */
  const [away, setAway] = useState(false);
  /** 在底部（同 nearBottom）：翻上去又回来时变一次，触发收起旧消息（useTrimOld） */
  const [atBottom, setAtBottom] = useState(true);
  /** 从第几条开始渲染：大会话先只画最近 PAGE 条，往上滚到顶或点按钮再加载更早的 */
  const [shownFrom, setShownFrom] = useState(0);
  /** 加载更早消息前的内容高度：渲染后按增量补上 scrollTop，画面不跳 */
  const heightBeforeLoad = useRef<number | null>(null);
  /** 刚在顶部补上了更早的消息：这次内容变化不算「有新内容」 */
  const earlierLoaded = useRef(false);

  const toBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottom.current = true;
    setBehind(false);
    el.scrollTop = el.scrollHeight;
  };
  // 内容高度的任何变化都要跟：不只是新消息，还有工具结果、子代理步骤、Markdown/图片渲染完撑高。
  // 只盯 React 状态会漏掉这些，落后超过阈值后就再也不跟了
  useEffect(() => {
    const el = scrollRef.current!;
    const follow = () => {
      if (earlierLoaded.current) earlierLoaded.current = false;
      else if (nearBottom.current) el.scrollTop = el.scrollHeight;
      // 只有回答进行中才算「有新内容」；回答完后翻上去展开卡片、图片加载撑高都不算
      else if (runningRef.current) setBehind(true);
    };
    const mo = new MutationObserver(follow);
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    el.addEventListener("load", follow, true);
    return () => {
      mo.disconnect();
      el.removeEventListener("load", follow, true);
    };
  }, []);
  // 等你审批/回答的卡片一定要看到，翻到上面了也拉回来
  const prevPermCount = useRef(0);
  useEffect(() => {
    if (o.permissionCount > prevPermCount.current) toBottom();
    prevPermCount.current = o.permissionCount;
  }, [o.permissionCount]);
  // 隐藏的标签页里滚不动，切回来时补一次
  useEffect(() => {
    if (o.visible && nearBottom.current) toBottom();
  }, [o.visible]);

  const loadEarlier = () => {
    if (shownFrom === 0 || heightBeforeLoad.current !== null) return;
    heightBeforeLoad.current = scrollRef.current!.scrollHeight;
    earlierLoaded.current = true;
    setShownFrom((n) => Math.max(0, n - PAGE));
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && heightBeforeLoad.current !== null) el.scrollTop += el.scrollHeight - heightBeforeLoad.current;
    heightBeforeLoad.current = null;
  }, [shownFrom]);

  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (nearBottom.current) setBehind(false);
    setAtBottom(nearBottom.current);
    setAway(el.scrollHeight - el.scrollTop - el.clientHeight > el.clientHeight / 2);
    if (el.scrollTop < 40) loadEarlier();
  };

  return { scrollRef, nearBottom, atBottom, behind, away, toBottom, shownFrom, setShownFrom, loadEarlier, onScroll };
}

/**
 * 长时间聊下去页面上的消息只增不减，内存一直涨：停在底部、积到两页以上时，把前面的收回「更早的消息」，往上滚照样加载。
 * 底部至少留三屏，只从自成一段的消息开始（折叠的工具组不拆开）。翻在上面、搜索中（active 为 false）、
 * 选着对话里的文字时不动
 */
export function useTrimOld(s: ReturnType<typeof useChatScroll>, items: Item[], active: boolean) {
  useEffect(() => {
    const el = s.scrollRef.current;
    if (!active || !el?.clientHeight || !s.nearBottom.current || items.length - s.shownFrom <= 2 * PAGE) return;
    const sel = getSelection();
    if (sel && !sel.isCollapsed && el.contains(sel.anchorNode)) return;
    const limit = el.scrollHeight - 3 * el.clientHeight;
    for (let i = items.length - PAGE; i - s.shownFrom >= PAGE / 2; i--) {
      if (!startsRun(items[i])) continue;
      const node = el.querySelector<HTMLElement>(`[data-key="${items[i].key}"]`);
      if (node && node.offsetTop <= limit) return s.setShownFrom(i);
    }
  }, [items.length, active, s.atBottom]);
}
