import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { getUiTheme } from "./theme";

/** 最近一次按下鼠标的位置和触发操作的按钮：霓虹的回执飘在这里、按钮闪一下；简约在按钮上显示 ✓ */
let last = { x: innerWidth / 2, y: innerHeight / 2, button: null as HTMLElement | null };
document.addEventListener(
  "pointerdown",
  (e) => {
    last = { x: e.clientX, y: e.clientY, button: (e.target as Element | null)?.closest?.("button") ?? null };
  },
  true,
);
// 键盘操作（如 Ctrl+C）和之前点过的按钮无关；只有回车、空格是在按当前聚焦的按钮
document.addEventListener(
  "keydown",
  (e) => {
    last.button = e.key === "Enter" || e.key === " " ? (document.activeElement?.closest<HTMLElement>("button") ?? null) : null;
  },
  true,
);

/** 操作回执：霓虹在鼠标处飘一行终端风字；简约在窗口底部居中显示一条，不移动，失败的多留一会儿 */
export function hud(text: string, ok = true) {
  const el = document.createElement("div");
  el.className = `hud-receipt ${ok ? "ok" : "fail"}`;
  if (getUiTheme() === "minimal") {
    el.setAttribute("role", ok ? "status" : "alert");
    el.textContent = text.replace(/^> /, "").replace(/ ✕$/, "").replace(/^SAVED · /, "已保存到 ");
    document.querySelectorAll(".hud-receipt").forEach((old) => old.remove());
    document.body.appendChild(el);
    setTimeout(() => el.remove(), ok ? 1800 : 5000);
    return;
  }
  el.textContent = text;
  document.body.appendChild(el);
  // 默认在鼠标右上方，靠近窗口边缘就往里收
  const w = el.offsetWidth;
  el.style.left = `${Math.max(8, Math.min(last.x + 12, innerWidth - w - 8))}px`;
  el.style.top = `${Math.max(8, last.y - 30)}px`;
  el.addEventListener("animationend", () => el.remove());
  const b = last.button;
  if (b?.isConnected) {
    b.classList.remove("copy-flash", "copy-flash-fail");
    void b.offsetWidth;
    b.classList.add(ok ? "copy-flash" : "copy-flash-fail");
    setTimeout(() => b.classList.remove("copy-flash", "copy-flash-fail"), 500);
  }
}

const copiedTimers = new WeakMap<HTMLElement, number>();

/** 复制并给出回执（复制了多少字，或传入的 what）。简约主题点按钮复制的，按钮原地变 ✓，不另外提示 */
export async function copyText(text: string, what?: string): Promise<boolean> {
  const minimal = getUiTheme() === "minimal";
  const b = last.button;
  try {
    await writeText(text);
  } catch {
    hud(minimal ? "复制失败" : "> COPY FAILED ✕", false);
    return false;
  }
  const size = what ?? `${text.length} 字`;
  if (!minimal) hud(`> COPIED · ${size}`);
  else if (b?.isConnected) {
    b.classList.add("copied");
    clearTimeout(copiedTimers.get(b));
    copiedTimers.set(b, window.setTimeout(() => b.classList.remove("copied"), 1500));
  } else hud(`已复制${what ? "" : " "}${size}`);
  return true;
}
