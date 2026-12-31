import { Logo } from "./Logo";
import { useMinimal } from "./theme";

const PATHS = {
  chat: "M4 5h16v11H10l-5 4v-4H4z",
  terminal: "m5 7 5 5-5 5M13 17h6",
  desktop: "M5 4h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM8 20h8M12 16v4",
  search: "M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM20 20l-4.5-4.5",
  bolt: "M13 3 5 14h6l-1 7 8-11h-6z",
  split: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM12 4v16M12 12h9",
  grip: "M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01",
  enter: "M19 6v5a3 3 0 0 1-3 3H5M9 10l-4 4 4 4",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5",
  sidebar: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM9 4v16",
  close: "M6 6l12 12M18 6 6 18",
  copy: "M10 9h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1zM15 9V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h4",
  refresh: "M20 12a8 8 0 1 1-2.4-5.7L20 8.5M20 4v4.5h-4.5",
  plus: "M12 5v14M5 12h14",
  minus: "M5 12h14",
  expand: "M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7",
  shrink: "M20 4l-6 6M14 5v5h5M4 20l6-6M5 14h5v5",
  up: "M12 19V5M6 11l6-6 6 6",
  down: "M12 5v14M6 13l6 6 6-6",
  left: "M14.5 6l-6 6 6 6",
  right: "M9.5 6l6 6-6 6",
  fold: "M6 9.5l6 6 6-6",
  edit: "M4 20h4L19 9l-4-4L4 16zM13 7l4 4",
  steer: "M5 5v6a3 3 0 0 0 3 3h11M15 10l4 4-4 4",
  download: "M12 4v11M7 10l5 5 5-5M5 20h14",
  image: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM3 17l5-5 4 4 3-3 6 6M15.5 8.5h.01",
  file: "M6 3h8l5 5v13H6zM14 3v5h5",
  folders: "M8 4h4l2 2.5h7V16H8zM4 8v12h13",
  clip: "M19 11l-7.5 7.5a4.5 4.5 0 0 1-6.4-6.4L13 4.3a3 3 0 0 1 4.2 4.2l-7.6 7.6a1.5 1.5 0 0 1-2.1-2.1L14.5 7",
  warn: "M12 4 2.8 20h18.4zM12 10v5M12 17.5h.01",
  agent: "M12 3v18M4.2 7.5l15.6 9M19.8 7.5l-15.6 9",
  star: "M12 4l1.9 6.1L20 12l-6.1 1.9L12 20l-1.9-6.1L4 12l6.1-1.9z",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  contrast: "M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM12 4v16M12 8h5.5M12 12h8M12 16h5.5",
  shield: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z",
  lock: "M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3",
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  list: "M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01",
  plug: "M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4",
  server: "M4 4h16v7H4zM4 13h16v7H4zM7.5 7.5h.01M7.5 16.5h.01",
  laptop: "M5 5h14v10H5zM2 19h20",
  info: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5M12 8h.01",
};
export type IconName = keyof typeof PATHS;

/** 细线图标：简约主题用，颜色跟随文字 */
export function LineIcon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg className={`line-icon i-${name}`} viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

/** 霓虹主题的文字符号 → 简约主题的细线图标 */
const GLYPHS: Record<string, IconName> = {
  "×": "close",
  "✕": "close",
  "⧉": "copy",
  "⟳": "refresh",
  "⊞": "split",
  "□": "expand",
  "❐": "shrink",
  "☰": "sidebar",
  "⚡": "bolt",
  "❯_": "terminal",
  "✎": "edit",
  "↪": "steer",
  "↑": "up",
  "↓": "down",
  "‹": "left",
  "›": "right",
  "⋯": "more",
  "＋": "plus",
  "+": "plus",
  "−": "minus",
  "⤓": "download",
  "◐": "shield",
  "🖼": "image",
  "📄": "file",
  "📎": "clip",
  "⚠": "warn",
  "✦": "agent",
  "✺": "star",
};

/** 界面里的小符号：霓虹照旧显示文字符号，简约换成细线图标。icon 指定和默认不同的图标（如删除用垃圾桶） */
export function Glyph({ c, icon, size }: { c: string; icon?: IconName; size?: number }) {
  const name = icon ?? GLYPHS[c];
  return useMinimal() && name ? <LineIcon name={name} size={size} /> : <>{c}</>;
}

/** 展开 / 收起的箭头：简约是朝右、朝下的细线箭头；neon 为霓虹里 [展开, 收起] 用的符号 */
export function Caret({ open, neon = ["▾", "▸"] }: { open: boolean; neon?: [string, string] }) {
  return useMinimal() ? <LineIcon name={open ? "fold" : "right"} size={13} /> : <>{neon[open ? 0 : 1]}</>;
}

/** 「对话」图标：霓虹是小机器人，简约是气泡 */
export function ChatIcon({ size = 16 }: { size?: number }) {
  return useMinimal() ? <LineIcon name="chat" size={size} /> : <Logo size={size} />;
}
