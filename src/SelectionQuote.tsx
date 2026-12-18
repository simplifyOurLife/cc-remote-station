import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

/**
 * 在 root 里选中文字后，选区旁浮出「引用」按钮：点了把 pick 算出的内容交给 onQuote（通常插进输入框）。
 * pick 返回 null 不显示（比如选区跨出了能引用的范围）。滚动、取消选中时收起
 */
export function SelectionQuote(p: {
  root: React.RefObject<HTMLElement | null>;
  pick: (sel: Selection) => string | null;
  onQuote: (text: string) => void;
}) {
  const [at, setAt] = useState<{ x: number; y: number; text: string } | null>(null);
  // 回调每次渲染都是新的：放进 ref，监听只挂一次
  const cb = useRef(p);
  cb.current = p;

  useEffect(() => {
    const el = p.root.current;
    if (!el) return;
    const up = () =>
      requestAnimationFrame(() => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || !sel.rangeCount || !el.contains(sel.anchorNode) || !el.contains(sel.focusNode)) return setAt(null);
        const text = cb.current.pick(sel);
        if (!text) return setAt(null);
        const r = sel.getRangeAt(0).getBoundingClientRect();
        setAt({ x: Math.min(Math.max(r.right - 40, 8), innerWidth - 90), y: r.bottom + 34 > innerHeight ? r.top - 30 : r.bottom + 6, text });
      });
    const change = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) setAt(null);
    };
    const hide = () => setAt(null);
    el.addEventListener("mouseup", up);
    el.addEventListener("scroll", hide, true);
    document.addEventListener("selectionchange", change);
    return () => {
      el.removeEventListener("mouseup", up);
      el.removeEventListener("scroll", hide, true);
      document.removeEventListener("selectionchange", change);
    };
  }, [p.root]);

  if (!at) return null;
  return createPortal(
    <button
      className="selection-quote"
      style={{ left: at.x, top: at.y }}
      title="把选中的内容引用到输入框"
      // 按下时不抢焦点，选区留着
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        cb.current.onQuote(at.text);
        setAt(null);
        window.getSelection()?.removeAllRanges();
      }}
    >
      ❝ 引用
    </button>,
    document.body,
  );
}
