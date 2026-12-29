import { Glyph } from "./LineIcon";
import { useEffect, useRef, useState } from "react";

const pad = (n: number) => String(n).padStart(2, "0");
export const localDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** 12-01 周一 */
export const dayLabel = (d: string) => `${d.slice(5)} 周${"日一二三四五六"[new Date(`${d}T00:00`).getDay()]}`;

/**
 * 选某一天的小月历：只有 counts 里的日期能点，角上标条数。
 * value 为 null 时按钮显示「选日期」，月历从最近有记录的月份打开
 */
export function DayPicker({ value, counts, onPick }: { value: string | null; counts: Map<string, number>; onPick: (day: string) => void }) {
  const [open, setOpen] = useState(false);
  /** 当前显示的月份：YYYY-MM */
  const [month, setMonth] = useState("");
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const toggle = () => {
    if (!open) setMonth((value ?? [...counts.keys()][0] ?? localDay(new Date())).slice(0, 7));
    setOpen(!open);
  };

  const [y, m] = month.split("-").map(Number);
  const shift = (n: number) => {
    const d = new Date(y, m - 1 + n, 1);
    setMonth(`${d.getFullYear()}-${pad(d.getMonth() + 1)}`);
  };
  // 周一开头：前面补上个月的空位
  const lead = (new Date(y, m - 1, 1).getDay() + 6) % 7;
  const total = new Date(y, m, 0).getDate();
  const today = localDay(new Date());

  return (
    <div className="day-picker" ref={box}>
      <button className={value ? "on" : ""} onClick={toggle}>
        {/* 线条日历图标，和界面里的几何符号同一风格（不用彩色 emoji） */}
        <svg className="day-icon" viewBox="0 0 16 16" aria-hidden>
          <rect x="2" y="3.5" width="12" height="10.5" />
          <path d="M2 7h12M5.5 2v3M10.5 2v3" />
        </svg>
        {value ? dayLabel(value) : "选日期"}
        <span className="day-caret">▾</span>
      </button>
      {open && (
        <div className="day-pop">
          <div className="day-head">
            <button className="icon" onClick={() => shift(-1)}>
              <Glyph c="‹" />
            </button>
            <span>
              {y} 年 {m} 月
            </span>
            <button className="icon" onClick={() => shift(1)}>
              <Glyph c="›" />
            </button>
          </div>
          <div className="day-grid">
            {"一二三四五六日".split("").map((w) => (
              <span key={w} className="day-week">
                {w}
              </span>
            ))}
            {Array.from({ length: lead }, (_, i) => (
              <span key={`l${i}`} />
            ))}
            {Array.from({ length: total }, (_, i) => {
              const day = `${month}-${pad(i + 1)}`;
              const n = counts.get(day);
              return (
                <button
                  key={day}
                  disabled={!n}
                  className={`day-cell${day === value ? " on" : ""}${day === today ? " today" : ""}`}
                  title={n ? `${n} 条记录` : "没有记录"}
                  onClick={() => {
                    onPick(day);
                    setOpen(false);
                  }}
                >
                  {i + 1}
                  {n ? <small>{n > 999 ? "999+" : n}</small> : null}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
