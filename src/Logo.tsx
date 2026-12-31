import { useMinimal } from "./theme";

/**
 * 品牌小机器人，跟随界面主题：霓虹是像素画，简约是圆角画法（同 src-tauri/app-icon-minimal.svg）。
 * 霓虹版：和应用图标（src-tauri/app-icon.svg）、托盘图标是同一张 16px 像素图，这里去掉底板。
 * 眼睛（logo-eye）和天线灯（logo-antenna）单独成块，眨眼、扫视、闪烁等动效都挂在它们上
 */
export function Logo({ size = 26, className = "" }: { size?: number; className?: string }) {
  if (useMinimal()) {
    return (
      <svg className={`logo ${className}`} viewBox="0 -1 16 16" width={size} height={size} aria-hidden="true">
        <g fill="var(--magenta)">
          <rect x="6" y="0" width="4" height="1.2" rx="0.6" />
          <rect x="7.3" y="0.6" width="1.4" height="2" />
          <rect x="2" y="2" width="12" height="9.4" rx="2" />
          <rect x="0" y="5" width="3" height="3" rx="0.9" />
          <rect x="13" y="5" width="3" height="3" rx="0.9" />
          {[2.5, 5.5, 8.5, 11.5].map((x) => (
            <rect key={x} x={x} y="9" width="2" height="5" rx="0.8" />
          ))}
        </g>
        <rect x="3.4" y="4" width="9.2" height="3.4" rx="1.4" fill="var(--void)" />
        <rect x="4.6" y="5.1" width="2.4" height="1.2" rx="0.6" fill="var(--white)" />
        <rect x="9" y="5.1" width="2.4" height="1.2" rx="0.6" fill="var(--white)" />
      </svg>
    );
  }
  return (
    <svg className={`logo ${className}`} viewBox="0 -1 16 16" width={size} height={size} shapeRendering="crispEdges" aria-hidden="true">
      <rect className="logo-antenna" x="6" y="0" width="4" height="1" fill="var(--cyan)" />
      <g fill="var(--magenta)">
        <rect x="7" y="1" width="2" height="1" />
        <rect x="2" y="2" width="12" height="9" />
        <rect x="0" y="5" width="2" height="3" />
        <rect x="14" y="5" width="2" height="3" />
        <rect x="3" y="11" width="2" height="3" />
        <rect x="6" y="11" width="2" height="3" />
        <rect x="9" y="11" width="2" height="3" />
        <rect x="12" y="11" width="2" height="3" />
      </g>
      <rect x="3" y="4" width="10" height="3" fill="var(--void)" />
      <rect className="logo-eye" x="4" y="5" width="3" height="1" fill="var(--cyan)" />
      <rect className="logo-eye" x="9" y="5" width="3" height="1" fill="var(--cyan)" />
      <rect x="4" y="8" width="3" height="1" fill="var(--amber)" />
    </svg>
  );
}
