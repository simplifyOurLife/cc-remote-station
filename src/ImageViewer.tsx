import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { save } from "@tauri-apps/plugin-dialog";
import { Glyph } from "./LineIcon";
import { api, errorText } from "./api";

const MIN = 0.05;
const MAX = 16;
/** 底部工具条占的高度，适应窗口时让出来 */
const PAD = 48;
const BAR = 56;

/**
 * 全屏看大图：滚轮按光标缩放、拖动平移、双击在适应窗口和 1:1 间切换、旋转、左右切换同一对话里的图、复制/另存。
 * 点空白处或按 Esc 关闭。挂到 body，免得被对话区的滚动和切角裁掉
 */
export function ImageViewer({ src, list, onClose }: { src: string; list?: string[]; onClose: () => void }) {
  const images = list?.length ? list : [src];
  const [index, setIndex] = useState(() => Math.max(0, images.indexOf(src)));
  const cur = images[index] ?? src;
  const stage = useRef<HTMLDivElement>(null);
  const img = useRef<HTMLImageElement>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [rot, setRot] = useState(0);
  const [view, setView] = useState({ s: 1, x: 0, y: 0, fit: true });
  const [dragging, setDragging] = useState(false);
  const [tip, setTip] = useState("");
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);

  const fitScale = useCallback(
    (r = rot) => {
      const el = stage.current;
      if (!size || !el) return 1;
      const [w, h] = r % 180 ? [size.h, size.w] : [size.w, size.h];
      return Math.min(1, (el.clientWidth - PAD * 2) / w, (el.clientHeight - PAD - BAR) / h);
    },
    [size, rot],
  );
  const fit = useCallback((r?: number) => setView({ s: fitScale(r), x: 0, y: 0, fit: true }), [fitScale]);

  // 换图：等新图加载完再按尺寸适应窗口
  useEffect(() => {
    setSize(null);
    setRot(0);
  }, [cur]);
  useLayoutEffect(() => {
    if (size) fit(0);
  }, [size]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const onResize = () => view.fit && fit();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [view.fit, fit]);

  /** 以舞台中心为原点的坐标 (cx, cy) 为不动点缩放到 s2 */
  const zoomAt = useCallback((s2: number, cx = 0, cy = 0) => {
    setView((v) => {
      const s = Math.min(MAX, Math.max(MIN, s2));
      const k = s / v.s;
      return { s, x: cx - (cx - v.x) * k, y: cy - (cy - v.y) * k, fit: false };
    });
  }, []);
  const center = (e: { clientX: number; clientY: number }) => {
    const r = stage.current!.getBoundingClientRect();
    return [e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2] as const;
  };

  const go = useCallback((d: number) => setIndex((i) => (i + d + images.length) % images.length), [images.length]);
  const rotate = useCallback(() => {
    const r = (rot + 90) % 360;
    setRot(r);
    fit(r);
  }, [rot, fit]);
  const flash = (t: string) => {
    setTip(t);
    setTimeout(() => setTip((x) => (x === t ? "" : x)), 1500);
  };

  const copy = useCallback(async () => {
    try {
      const el = img.current!;
      const c = document.createElement("canvas");
      c.width = el.naturalWidth;
      c.height = el.naturalHeight;
      c.getContext("2d")!.drawImage(el, 0, 0);
      const blob = await new Promise<Blob>((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error("转换失败"))), "image/png"));
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      flash("已复制到剪贴板");
    } catch (e) {
      flash(`复制失败：${errorText(e)}`);
    }
  }, []);
  const saveAs = async () => {
    const ext = /^data:image\/(\w+)/.exec(cur)?.[1]?.replace("jpeg", "jpg") ?? "png";
    const path = await save({ defaultPath: `image-${index + 1}.${ext}`, filters: [{ name: "图片", extensions: [ext] }] });
    if (!path) return;
    await api.saveImage(path, cur).then(
      () => flash(`已保存到 ${path}`),
      (e) => flash(`保存失败：${errorText(e)}`),
    );
  };

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const k = e.key;
      const acts: Record<string, () => void> = {
        Escape: onClose,
        ArrowLeft: () => go(-1),
        ArrowRight: () => go(1),
        "+": () => zoomAt(view.s * 1.25),
        "=": () => zoomAt(view.s * 1.25),
        "-": () => zoomAt(view.s / 1.25),
        "0": () => fit(),
        "1": () => zoomAt(1),
        r: rotate,
        R: rotate,
      };
      const act = (e.ctrlKey || e.metaKey) && k === "c" ? copy : !e.ctrlKey && !e.metaKey && !e.altKey ? acts[k] : undefined;
      if (!act) return;
      // 别让按键继续传到输入框（Esc 会误中断正在回答的对话）
      e.stopPropagation();
      e.preventDefault();
      act();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose, go, zoomAt, fit, rotate, copy, view.s]);

  const onWheel = (e: React.WheelEvent) => {
    const [cx, cy] = center(e);
    zoomAt(view.s * Math.pow(1.0015, -e.deltaY), cx, cy);
  };
  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    drag.current = { x: e.clientX, y: e.clientY, moved: false };
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    if (!d.moved) {
      d.moved = true;
      setDragging(true);
      stage.current!.setPointerCapture(e.pointerId);
    }
    d.x = e.clientX;
    d.y = e.clientY;
    setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy, fit: false }));
  };
  const onUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    setDragging(false);
    // 没拖动过、点在空白处才关闭
    if (d && !d.moved && e.target === stage.current) onClose();
  };
  const onDouble = (e: React.MouseEvent) => {
    if (e.target !== img.current) return;
    if (view.fit && view.s < 1) {
      const [cx, cy] = center(e);
      zoomAt(1, cx, cy);
    } else fit();
  };

  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  return createPortal(
    <div
      ref={stage}
      className={`image-viewer${dragging ? " dragging" : ""}`}
      onWheel={onWheel}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onDoubleClick={onDouble}
    >
      <img
        ref={img}
        key={cur}
        src={cur}
        draggable={false}
        onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
        style={{
          visibility: size ? "visible" : "hidden",
          transform: `translate(${view.x}px, ${view.y}px) scale(${view.s}) rotate(${rot}deg)`,
        }}
      />
      {images.length > 1 && (
        <>
          <button className="image-viewer-nav prev" title="上一张（←）" onPointerDown={stop} onPointerUp={stop} onClick={() => go(-1)}>
            <Glyph c="‹" />
          </button>
          <button className="image-viewer-nav next" title="下一张（→）" onPointerDown={stop} onPointerUp={stop} onClick={() => go(1)}>
            <Glyph c="›" />
          </button>
        </>
      )}
      <div className="image-viewer-bar" onPointerDown={stop} onPointerUp={stop} onDoubleClick={stop} onWheel={stop}>
        {images.length > 1 && (
          <>
            <span className="image-viewer-count">
              {index + 1} / {images.length}
            </span>
            <i />
          </>
        )}
        <button className="icon" title="缩小（-）" onClick={() => zoomAt(view.s / 1.25)}>
          <Glyph c="−" />
        </button>
        <button className="image-viewer-pct" title="实际大小（1）" onClick={() => zoomAt(1)}>
          {Math.round(view.s * 100)}%
        </button>
        <button className="icon" title="放大（+）" onClick={() => zoomAt(view.s * 1.25)}>
          <Glyph c="+" />
        </button>
        <button className={view.fit ? "on" : ""} title="适应窗口（0 / 双击）" onClick={() => fit()}>
          适应
        </button>
        <button className="icon" title="向右旋转 90°（R）" onClick={rotate}>
          <Glyph c="⟳" />
        </button>
        <i />
        <button title="复制图片（Ctrl+C）" onClick={copy}>
          复制
        </button>
        <button title="另存为…" onClick={saveAs}>
          保存
        </button>
        <i />
        {size && (
          <span className="muted">
            {size.w}×{size.h}
          </span>
        )}
        <button className="icon" title="关闭（Esc）" onClick={onClose}>
          <Glyph c="×" />
        </button>
        {tip && <span className="image-viewer-tip">{tip}</span>}
      </div>
    </div>,
    document.body,
  );
}
