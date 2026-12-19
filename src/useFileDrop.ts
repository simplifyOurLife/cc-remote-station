import { useEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";

/** 从资源管理器拖文件进来：Tauri 拦截系统拖放并给出本机路径，落在哪个对话窗格就传给哪个。返回是否正悬停在本窗格上 */
export function useFileDrop(paneRef: React.RefObject<HTMLElement | null>, onDrop: (paths: string[]) => void) {
  const [dropHover, setDropHover] = useState(false);
  const dropRef = useRef(onDrop);
  dropRef.current = onDrop;
  useEffect(() => {
    const inPane = (p: { x: number; y: number }) => {
      const el = document.elementFromPoint(p.x / devicePixelRatio, p.y / devicePixelRatio);
      return !!el && !!paneRef.current?.contains(el);
    };
    const un = getCurrentWebview().onDragDropEvent(({ payload: d }) => {
      if (d.type === "leave") return setDropHover(false);
      const hit = inPane(d.position);
      setDropHover(d.type !== "drop" && hit);
      if (d.type === "drop" && hit) dropRef.current(d.paths);
    });
    return () => {
      un.then((f) => f());
    };
  }, []);
  return dropHover;
}
