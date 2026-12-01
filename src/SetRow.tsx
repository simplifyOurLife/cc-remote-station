import { ReactNode } from "react";

/**
 * 设置页 / MCP 工具箱的分组标题：等宽小标签 + 标题 + 一句说明。
 * key 随分组变，切换时重新挂载，扫一道光；savedAt 变化时右侧飘一行 HUD 回执（0 不显示）
 */
export function SetHead({ tag, label, desc, savedAt }: { tag: string; label: string; desc: string; savedAt: number }) {
  return (
    <header className="set-head" key={tag}>
      <div>
        <span className="set-tag">{`// ${tag}`}</span>
        <h2>{label}</h2>
        <p className="muted">{desc}</p>
      </div>
      {savedAt > 0 && (
        <span key={savedAt} className="set-saved">
          {`> CONFIG WRITTEN · ${new Date(savedAt).toLocaleTimeString("zh-CN", { hour12: false })}`}
        </span>
      )}
    </header>
  );
}

/** 设置页的一行：左边名称（有说明时带 ⓘ 悬停提示），右边控件 */
export function SetRow({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="set-row">
      <span className="set-label">
        {label}
        {hint && (
          <span className="set-hint" title={hint}>
            ⓘ
          </span>
        )}
      </span>
      <div className="set-control">{children}</div>
    </div>
  );
}
