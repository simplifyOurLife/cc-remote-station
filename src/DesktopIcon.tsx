import { LineIcon } from "./LineIcon";
import { useMinimal } from "./theme";

/** 远程桌面图标：像素显示器，屏幕里一个鼠标指针；和小机器人同一套画法。简约主题换成细线图标 */
export function DesktopIcon({ size = 16 }: { size?: number }) {
  if (useMinimal()) return <LineIcon name="desktop" size={size} />;
  return (
    <svg className="desktop-kind" viewBox="0 0 16 16" width={size} height={size} shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#2de2ff" fillOpacity="0.16" d="M1 2h14v9H1z" />
      <path fill="#2de2ff" fillRule="evenodd" d="M0 1h16v11H0zM1 2v9h14V2zM7 12h2v2H7zM4 14h8v1H4z" />
      <path fill="#ff3d9a" d="M6 3h1v1h1v1h1v1h1v1H8v1h1v2H8V8H7v1H6z" />
    </svg>
  );
}
