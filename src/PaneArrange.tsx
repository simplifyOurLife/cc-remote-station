import { useState } from "react";
import { Divider, Layout, measure, Rect, rectStyle, Side } from "./paneLayout";

/** 拖分隔线时每边至少留这么宽 / 高（像素） */
const MIN_PANE = 120;

/** 跟踪一次拖动：移过 5px 才算开始，按 Esc 或被系统打断则取消 */
function trackDrag(e: React.PointerEvent, onMove: (e: PointerEvent) => void, onEnd: (ok: boolean) => void) {
  const { clientX, clientY } = e;
  let moved = false;
  const move = (ev: PointerEvent) => {
    moved ||= Math.hypot(ev.clientX - clientX, ev.clientY - clientY) >= 5;
    if (moved) onMove(ev);
  };
  const finish = (ok: boolean) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("keydown", key, true);
    if (moved) onEnd(ok);
  };
  const up = () => finish(true);
  const cancel = () => finish(false);
  const key = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || !moved) return;
    ev.preventDefault();
    ev.stopPropagation();
    finish(false);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", cancel);
  window.addEventListener("keydown", key, true);
}

/** 窗格之间的分隔线。拖动时只移动线，松开才改大小：边拖边改会让终端和长对话反复重排 */
export function PaneDividers({ dividers, onRatio }: { dividers: Divider[]; onRatio: (path: string, ratio: number) => void }) {
  const [drag, setDrag] = useState<{ path: string; ratio: number } | null>(null);
  const start = (e: React.PointerEvent<HTMLDivElement>, d: Divider) => {
    if (e.button !== 0) return;
    const body = e.currentTarget.closest(".tab-body")!.getBoundingClientRect();
    const row = d.dir === "row";
    const from = row ? body.left + (body.width * d.box.x) / 100 : body.top + (body.height * d.box.y) / 100;
    const size = row ? (body.width * d.box.w) / 100 : (body.height * d.box.h) / 100;
    const min = Math.min(0.5, MIN_PANE / size);
    let ratio = d.ratio;
    trackDrag(
      e,
      (ev) => {
        ratio = Math.max(min, Math.min(1 - min, ((row ? ev.clientX : ev.clientY) - from) / size));
        setDrag({ path: d.path, ratio });
      },
      (ok) => {
        setDrag(null);
        if (ok) onRatio(d.path, ratio);
      },
    );
  };
  return (
    <>
      {dividers.map((d) => {
        const on = drag?.path === d.path;
        const r = on ? drag.ratio : d.ratio;
        const { x, y, w, h } = d.box;
        return (
          <div
            key={d.path}
            className={`pane-divider ${d.dir}${on ? " on" : ""}`}
            style={d.dir === "row" ? { left: `${x + w * r}%`, top: `${y}%`, height: `${h}%` } : { top: `${y + h * r}%`, left: `${x}%`, width: `${w}%` }}
            onPointerDown={(e) => start(e, d)}
            onDoubleClick={() => onRatio(d.path, 0.5)}
          />
        );
      })}
      {/* 盖住窗格，免得拖动经过终端、远程桌面时被它们当成鼠标操作 */}
      {drag && <div className="pane-drag-layer" />}
    </>
  );
}

interface Drop {
  tabKey: string;
  target: string;
  side: Side | "center";
  rect: Rect;
}

/** 指针落在窗格的哪一块：中间是互换，靠边是放到那一边 */
function sideAt(fx: number, fy: number): Side | "center" {
  if (Math.abs(fx - 0.5) < 0.2 && Math.abs(fy - 0.5) < 0.2) return "center";
  const near: [number, Side][] = [
    [fx, "left"],
    [1 - fx, "right"],
    [fy, "top"],
    [1 - fy, "bottom"],
  ];
  return near.sort((p, q) => p[0] - q[0])[0][1];
}

function dropRect({ x, y, w, h }: Rect, side: Side | "center"): Rect {
  if (side === "center") return { x, y, w, h };
  if (side === "left" || side === "right") return { x: side === "left" ? x : x + w / 2, y, w: w / 2, h };
  return { x, y: side === "top" ? y : y + h / 2, w, h: h / 2 };
}

/** 按住窗格标题栏拖到别的窗格上重新排列 */
export function usePaneDrag(onDrop: (tabKey: string, key: string, target: string, side: Side | "center") => void) {
  const [drop, setDrop] = useState<Drop | { tabKey: string; target: null } | null>(null);
  const start = (e: React.PointerEvent<HTMLElement>, tabKey: string, layout: Layout, key: string) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    const body = e.currentTarget.closest(".tab-body")!.getBoundingClientRect();
    const { rects } = measure(layout);
    let cur: Drop | null = null;
    let last = "";
    trackDrag(
      e,
      (ev) => {
        const px = ((ev.clientX - body.left) / body.width) * 100;
        const py = ((ev.clientY - body.top) / body.height) * 100;
        const hit = [...rects].find(([k, r]) => k !== key && px >= r.x && px < r.x + r.w && py >= r.y && py < r.y + r.h);
        const side = hit && sideAt((px - hit[1].x) / hit[1].w, (py - hit[1].y) / hit[1].h);
        // 落点没变就不更新，免得每次鼠标移动都重渲染
        const id = hit ? `${hit[0]} ${side}` : "none";
        if (id === last) return;
        last = id;
        cur = hit && side ? { tabKey, target: hit[0], side, rect: dropRect(hit[1], side) } : null;
        setDrop(cur ?? { tabKey, target: null });
      },
      (ok) => {
        setDrop(null);
        if (ok && cur) onDrop(tabKey, key, cur.target, cur.side);
      },
    );
  };
  const layer = (tabKey: string) =>
    drop?.tabKey === tabKey && (
      <div className="pane-drag-layer moving">
        {drop.target && (
          <div className="pane-drop" style={rectStyle(drop.rect)}>
            {drop.side === "center" ? "互换位置" : "放到这里"}
          </div>
        )}
      </div>
    );
  return { start, layer };
}
