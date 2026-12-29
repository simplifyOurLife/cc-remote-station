/** 回复过程的动效（只用于简约主题）：文字匀速输出、末尾几个字由淡变实、新消息淡入、等待图标 */
import { RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Markdown } from "./Markdown";
import { useMinimal } from "./theme";

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** 末尾多少个字处在淡入中 */
const TAIL = 12;
/** 淡入分几档，和 minimal.css 的 ::highlight(ccws-fade-*) 对应 */
const LEVELS = 4;

let fades: Highlight[] | null = null;
/** 用 CSS 自定义高亮改末尾文字的颜色，不动 Markdown 渲染出来的节点；不支持的 WebView 就没有淡入 */
function fadeHighlights(): Highlight[] {
  if (!fades) {
    fades = "highlights" in CSS ? Array.from({ length: LEVELS }, () => new Highlight()) : [];
    fades.forEach((h, i) => CSS.highlights.set(`ccws-fade-${i}`, h));
  }
  return fades;
}

/**
 * 正在输出的回复：收到的文字（经 SSH 一批一批到）先攒着，再匀速放出来，积得多就放得快。
 * 回答结束时本组件被完整消息替换，没放完的立刻全部显示
 */
export function StreamingText({ text }: { text: string }) {
  return useMinimal() && !reducedMotion() ? <SmoothText text={text} /> : <Markdown text={text} />;
}

function SmoothText({ text }: { text: string }) {
  const box = useRef<HTMLDivElement>(null);
  const target = useRef(text);
  /** 放到第几个字；文字放完后继续走 TAIL 个，让末尾也变实 */
  const pos = useRef(0);
  const [shown, setShown] = useState(0);
  // 换成了另一段回复：从头放
  if (!text.startsWith(target.current)) pos.current = 0;
  target.current = text;

  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      const len = target.current.length;
      // 约 30 帧/秒就够顺；很长的回复每次都要重排，再放慢
      if (now - last < (len > 6000 ? 80 : 30)) return;
      const dt = Math.min(0.25, (now - last) / 1000);
      last = now;
      if (pos.current >= len + TAIL) return;
      pos.current = Math.min(len + TAIL, pos.current + Math.max(45, (len - pos.current) / 0.45) * dt);
      setShown(pos.current);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  let end = Math.min(text.length, Math.floor(shown));
  // 不从表情等双码元字符中间切开
  if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end--;

  useLayoutEffect(() => {
    const levels = fadeHighlights();
    const added: [Highlight, Range][] = [];
    const walker = document.createTreeWalker(box.current!, NodeFilter.SHOW_TEXT);
    /** 离末尾第几个字：越靠后越淡 */
    let back = Math.floor(shown) - end;
    for (let n = walker.lastChild(); n && back < TAIL && levels.length; n = walker.previousNode()) {
      if (!n.nodeValue!.trim()) continue;
      for (let i = n.nodeValue!.length - 1; i >= 0 && back < TAIL; i--, back++) {
        const r = new Range();
        r.setStart(n, i);
        r.setEnd(n, i + 1);
        const h = levels[Math.floor((back / TAIL) * LEVELS)];
        h.add(r);
        added.push([h, r]);
      }
    }
    return () => added.forEach(([h, r]) => h.delete(r));
  }, [shown, end]);

  return (
    <div ref={box} style={{ display: "contents" }}>
      <Markdown text={text.slice(0, end)} />
    </div>
  );
}

/**
 * 新出现的你的消息、工具调用淡入。只认回答进行中、接在末尾的新条目：
 * 打开历史、加载更早的、切换标签都不闪；Claude 的文字已经逐字淡入过，也不再闪
 */
export function useFreshFade(scrollRef: RefObject<HTMLDivElement | null>, items: unknown, running: boolean) {
  const minimal = useMinimal();
  const prev = useRef<Element[]>([]);
  useLayoutEffect(() => {
    const now = [...(scrollRef.current?.querySelectorAll(":scope > .chat-msg:not(.streaming)") ?? [])];
    const old = prev.current;
    prev.current = now;
    if (!minimal || !running || reducedMotion()) return;
    const lastOld = now.reduce((k, el, i) => (old.includes(el) ? i : k), -1);
    const fresh = now.slice(lastOld + 1);
    // 整段换掉（切换会话）或一次来很多（载入历史）
    if ((lastOld < 0 && old.length) || fresh.length > 3) return;
    // 单个工具调用变成折叠组：是替换，不是新出现
    const regrouped = old.some((el) => !el.isConnected);
    for (const el of fresh) {
      if (el.querySelector(":scope > .markdown") || (regrouped && el.classList.contains("tool-group"))) continue;
      el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, easing: "ease-out" });
    }
  }, [items]);
}

/** 等待时的星芒，代替转圈 */
export function WorkStar() {
  return (
    <svg className="work-star" viewBox="0 0 24 24" width={18} height={18} aria-hidden="true">
      <path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4" />
    </svg>
  );
}
