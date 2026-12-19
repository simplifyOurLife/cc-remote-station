import { useState } from "react";

/**
 * 右侧抽屉（文件预览、本轮改动、子代理）拖左边缘调宽度：各自记在本机，双击恢复默认。
 * 最窄 300，最宽窗口的 80%
 */
export function useDrawerWidth(key: string, initial: () => number) {
  const [width, setWidth] = useState(() => Number(localStorage.getItem(key)) || initial());

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = (e.currentTarget.parentElement as HTMLElement).offsetWidth;
    let w = w0;
    const move = (ev: PointerEvent) => {
      w = Math.max(300, Math.min(innerWidth * 0.8, w0 + x0 - ev.clientX));
      setWidth(w);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      localStorage.setItem(key, String(Math.round(w)));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const resetWidth = () => {
    localStorage.removeItem(key);
    setWidth(initial());
  };

  return { width, startResize, resetWidth };
}
