import { LineIcon } from "./LineIcon";
import { useMinimal } from "./theme";

/** 终端图标：像素窗口，里面一个 >_ 提示符；和小机器人、显示器图标同一套画法。简约主题换成细线图标 */
export function TerminalIcon({ size = 16 }: { size?: number }) {
  if (useMinimal()) return <LineIcon name="terminal" size={size} />;
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#2de2ff" fillOpacity="0.16" d="M1 4h14v9H1z" />
      <path fill="#2de2ff" fillRule="evenodd" d="M0 2h16v12H0zM1 5v8h14V5z" />
      <path fill="#ffc14d" d="M3 6h1v1h1v1h1v1H5v1H4v1H3v-1h1V9h1V8H4V7H3zM8 10h4v1H8z" />
    </svg>
  );
}
