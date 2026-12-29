import { ReactNode, useEffect, useRef, useState } from "react";
import { getUiTheme, useMinimal } from "./theme";

/** 上次保存之后是不是在打字：打字停一会儿才存，要告诉用户存好了；开关、下拉点了就看得到结果，不用提示 */
let typed = false;
document.addEventListener("input", (e) => (typed = !(e.target as Element).matches('[type="checkbox"], [type="radio"]')), true);
document.addEventListener("pointerdown", (e) => (e.target as Element).closest("button, label, [role=option], [type=checkbox]") && (typed = false), true);

/**
 * 设置页 / MCP 工具箱的分组标题：等宽小标签 + 标题 + 一句说明。
 * key 随分组变，切换时重新挂载，扫一道光；savedAt 变化时右侧显示回执（霓虹每次都飘，简约只在打字后显示）
 */
export function SetHead({ tag, label, desc, savedAt }: { tag: string; label: string; desc: string; savedAt: number }) {
  const [shown, setShown] = useState(0);
  useEffect(() => setShown(0), [tag]);
  useEffect(() => {
    if (savedAt) setShown(getUiTheme() === "neon" || typed ? savedAt : 0);
    typed = false;
  }, [savedAt]);
  const time = new Date(shown).toLocaleTimeString("zh-CN", { hour12: false });
  const receipt = useMinimal() ? "✓ 已保存" : `> CONFIG WRITTEN · ${time}`;
  return (
    <header className="set-head" key={tag}>
      <div>
        <span className="set-tag">{`// ${tag}`}</span>
        <h2>{label}</h2>
        <p className="muted">{desc}</p>
      </div>
      {shown > 0 && (
        <span key={shown} className="set-saved" role="status">
          {receipt}
        </span>
      )}
    </header>
  );
}

/**
 * 拨动开关：点下去先翻面，画出来之后才执行 onChange（保存、整页重渲染都可能慢，不能让开关等着）。
 * onChange 返回 Promise 的等它结束；处理完改以 checked 为准，没存成就自己拨回去。连点时等最后一次处理完
 */
export function Switch({ label, className = "set-switch", checked, onChange }: { label: string; className?: string; checked: boolean; onChange: (on: boolean) => unknown }) {
  const [shown, setShown] = useState<boolean | null>(null);
  const pending = useRef(0);
  const latest = useRef(onChange);
  latest.current = onChange;
  const toggle = (on: boolean) => {
    setShown(on);
    pending.current++;
    // 30ms 够画出一两帧；不用 requestAnimationFrame，窗口被挡住时它不触发，改动会一直没存
    setTimeout(async () => {
      try {
        await latest.current(on);
      } finally {
        if (!--pending.current) setShown(null);
      }
    }, 30);
  };
  return <input type="checkbox" className={className} aria-label={label} checked={shown ?? checked} onChange={(e) => toggle(e.target.checked)} />;
}

/** 设置页的一行开关，只有开关本身能点。简约主题：说明直接写在名称下面，开关靠右；霓虹和其他行一样排 */
export function SetSwitch({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (on: boolean) => unknown }) {
  const input = <Switch label={label} checked={checked} onChange={onChange} />;
  if (!useMinimal())
    return (
      <SetRow label={label} hint={hint}>
        {input}
      </SetRow>
    );
  return (
    <div className="set-row set-switch-row">
      <span>
        {label}
        <small>{hint}</small>
      </span>
      {input}
    </div>
  );
}

/** 列表行尾的启用开关：简约只有拨动开关，霓虹是勾选框加「启用」 */
export function EnableSwitch({ name, title, checked, onChange }: { name: string; title?: string; checked: boolean; onChange: (on: boolean) => unknown }) {
  const minimal = useMinimal();
  return (
    <label className="checkbox toolbox-switch" title={title}>
      <Switch label={`启用 ${name}`} className={minimal ? "set-switch" : ""} checked={checked} onChange={onChange} />
      {!minimal && "启用"}
    </label>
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
