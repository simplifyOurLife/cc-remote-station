import { useState } from "react";
import { CHAT_WIDTH_DEFAULT, CHAT_WIDTH_KEY, CHAT_WIDTH_MIN, savedChatWidth } from "./chatShared";

/** 对话列宽度（0 = 铺满）：拖两侧把手调整、双击恢复默认，记在本机 */
export function useChatWidth() {
  const [chatWidth, setChatWidth] = useState(savedChatWidth);
  const [resizing, setResizing] = useState(false);

  // 拖对话列两侧的把手改宽度：以列中心对称伸缩，拖到最宽即铺满
  function startResize(e: React.PointerEvent<HTMLDivElement>) {
    const stage = e.currentTarget.parentElement!;
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    setResizing(true);
    let width = chatWidth;
    const move = (ev: PointerEvent) => {
      const rect = stage.getBoundingClientRect();
      const avail = rect.width - 60; // .chat-messages 左右 padding 44 + 给角色标外伸留的 16
      const w = Math.round(2 * Math.abs(ev.clientX - (rect.left + rect.width / 2)));
      width = w >= avail - 4 ? 0 : Math.max(Math.min(CHAT_WIDTH_MIN, avail), w);
      setChatWidth(width);
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      setResizing(false);
      try {
        localStorage.setItem(CHAT_WIDTH_KEY, String(width));
      } catch {
        // 存不下只是下次恢复默认
      }
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  }

  function resetWidth() {
    setChatWidth(CHAT_WIDTH_DEFAULT);
    try {
      localStorage.removeItem(CHAT_WIDTH_KEY);
    } catch {
      // 忽略
    }
  }

  return { chatWidth, resizing, startResize, resetWidth };
}
