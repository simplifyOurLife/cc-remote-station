import { CSSProperties, ReactNode, RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const GAP = 4;
const EDGE = 8;

/**
 * 挂到 body 上的弹出菜单：不会被页面滚动区或卡片裁掉。
 * 默认从按钮左边对齐向右展开、在下方；右边放不下才右对齐向左，下方放不下才翻到上方。
 */
export function PopupMenu({
  anchor,
  onClose,
  className = "",
  children,
}: {
  anchor: RefObject<HTMLElement | null>;
  onClose: () => void;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // 先隐藏渲染一次量尺寸，再定位，避免闪一下
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden", left: 0, top: 0 });

  useLayoutEffect(() => {
    /** 翻到上方后（底边贴着按钮）只要上方还放得下就留在上方：搜索过滤让菜单变矮时不跳回下方 */
    let up = false;
    const place = () => {
      const el = ref.current;
      const a = anchor.current?.getBoundingClientRect();
      if (!a || !el) return;
      // 先去掉上次按剩余空间加的高度上限，量出菜单本来的高度（已含 CSS 自己的上限）
      el.style.removeProperty("--popup-room");
      const m = el.getBoundingClientRect();
      const { innerWidth: w, innerHeight: h } = window;
      let left = a.left;
      if (left + m.width > w - EDGE) left = a.right - m.width;
      left = Math.max(EDGE, Math.min(left, w - m.width - EDGE));
      const below = h - EDGE - a.bottom - GAP;
      const above = a.top - GAP - EDGE;
      // 下方放不下：上方放得下、或上下都放不下但上方空间更大，就翻上去。
      // 已在上方时只要还放得下就不动（搜索过滤变矮不跳回）；窗口缩放、布局变化让上方放不下且下方更宽时翻回下方
      if (up) up = m.height <= above || above >= below;
      else up = m.height > below && (m.height <= above || above > below);
      // 高度限制在所在一侧的剩余空间内，放不下就在菜单里滚动
      el.style.setProperty("--popup-room", `${Math.max(0, up ? above : below)}px`);
      // 上方用 bottom 定位：底边贴着按钮，菜单高度怎么变都不用重算
      setStyle(up ? { left, bottom: h - a.top + GAP } : { left, top: a.bottom + GAP });
    };
    place();
    window.addEventListener("resize", place);
    // 内容是异步加载的（先显示加载中、再出列表）时菜单会变高：尺寸一变就重新定位。
    // 已顶到剩余空间时外框不再变高，ResizeObserver 收不到，再靠内容变动触发
    const ro = new ResizeObserver(place);
    const mo = new MutationObserver(place);
    if (ref.current) {
      ro.observe(ref.current);
      mo.observe(ref.current, { childList: true, subtree: true, characterData: true });
    }
    return () => {
      window.removeEventListener("resize", place);
      ro.disconnect();
      mo.disconnect();
    };
  }, [anchor]);

  useEffect(() => {
    const inside = (t: EventTarget | null) => [ref, anchor].some((r) => r.current?.contains(t as Node));
    const down = (e: MouseEvent) => !inside(e.target) && onClose();
    // 按钮跟着滚走了才关；对话区边回复边自动滚动时，输入框里的菜单不受影响
    const at = anchor.current?.getBoundingClientRect();
    const scroll = (e: Event) => {
      const now = anchor.current?.getBoundingClientRect();
      if (!inside(e.target) && (!at || !now || Math.abs(at.top - now.top) > 1 || Math.abs(at.left - now.left) > 1)) onClose();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", down);
    document.addEventListener("scroll", scroll, true);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("scroll", scroll, true);
      document.removeEventListener("keydown", key);
    };
  }, [anchor, onClose]);

  return createPortal(
    // 点任一项后关闭；各项自己的 onClick 先执行
    <div ref={ref} className={`menu popup-menu ${className}`} role="menu" style={style} onClick={onClose}>
      {children}
    </div>,
    document.body,
  );
}
