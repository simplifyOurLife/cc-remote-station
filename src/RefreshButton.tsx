import { ReactNode, useEffect, useState } from "react";
import { Glyph } from "./LineIcon";
import { hud } from "./copy";

/** 请求已作废（如刷新途中切到了别的文件）：只停止转圈，不提示、不闪 */
export const STALE = Symbol("stale");

/** onClick 的结果：字符串是成功回执，false 是失败，STALE 是已作废，其它按「已刷新」。
 *  也可以返回一个函数，到真正提示时（最短转圈时间之后）才取结果：这期间请求可能已作废（如切到了别的文件） */
type Result = string | false | typeof STALE | null | undefined | void;
type Outcome = Result | (() => Result);

/**
 * 刷新类按钮：点了显示「刷新中」转圈（至少 400ms，免得一闪而过看不出），完成后鼠标旁飘回执、按钮闪一下。
 * 两种完成方式：onClick 返回 Promise 就等它；数据靠别处推回来的（如控制请求回执），传 busy，等它变回 false 再用 result() 取结果。
 */
export function RefreshButton(p: {
  onClick: () => unknown;
  busy?: boolean;
  result?: () => Result;
  onDone?: (ok: boolean) => void;
  className?: string;
  children?: ReactNode;
  /** 图标按钮（如预览抽屉标题栏）：刷新中只转圈，不写「刷新中」，免得把一排图标挤开 */
  icon?: boolean;
  title?: string;
}) {
  const [spinning, setSpinning] = useState(false);
  /** 已过最短转圈时间、等 busy 落下 */
  const [waiting, setWaiting] = useState(false);

  const finish = (o: Outcome) => {
    setSpinning(false);
    setWaiting(false);
    const r = typeof o === "function" ? o() : o;
    if (r === STALE) return;
    hud(r === false ? "> 刷新失败 ✕" : r || "> 已刷新", r !== false);
    p.onDone?.(r !== false);
  };

  const click = async () => {
    setSpinning(true);
    const [r] = await Promise.all([Promise.resolve(p.onClick()).catch(() => false as const), new Promise((ok) => setTimeout(ok, 400))]);
    if (p.busy === undefined) finish(r as Outcome);
    else setWaiting(true);
  };

  useEffect(() => {
    if (!waiting) return;
    if (!p.busy) return finish(p.result?.());
    // 回执丢了（如云端进程已退出）也别一直转
    const t = setTimeout(() => finish(false), 20000);
    return () => clearTimeout(t);
  }, [waiting, p.busy]);

  // 别处发起的刷新（如打开面板时重新取数据）busy 期间也转
  const active = spinning || !!p.busy;
  if (p.icon)
    return (
      <button className={`icon${active ? " busy" : ""} ${p.className ?? ""}`} title={active ? "刷新中" : p.title} onClick={click} disabled={active}>
        {active ? <span className="spinner" /> : (p.children ?? <Glyph c="⟳" />)}
      </button>
    );
  return (
    <button className={`refresh-btn ${p.className ?? ""}`} title={p.title} onClick={click} disabled={active}>
      {active ? (
        <>
          刷新中
          <span className="spinner" />
        </>
      ) : (
        p.children ?? "刷新"
      )}
    </button>
  );
}
