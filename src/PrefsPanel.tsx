import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { availableFonts, fontStack, primaryFont } from "./fonts";
import { Snippet, TerminalPrefs, terminalTheme } from "./prefs";
import { NumberInput } from "./NumberInput";
import { Select } from "./Select";
import { SetRow, SetSwitch } from "./SetRow";
import { LineIcon } from "./LineIcon";
import { useMinimal, useUiTheme } from "./theme";

const CUSTOM = "__custom__";

/** 值变了停一会儿再保存；组件卸载（切分组、切页面）时把没来得及保存的立即存掉 */
function useAutoSave<T>(value: T, save: (v: T) => void, delay = 400) {
  const saved = useRef(value);
  const pending = useRef<{ v: T } | null>(null);
  const saveRef = useRef(save);
  saveRef.current = save;
  const flush = useRef(() => {
    if (!pending.current) return;
    saved.current = pending.current.v;
    saveRef.current(pending.current.v);
    pending.current = null;
  }).current;
  useEffect(() => {
    if (value === saved.current) return;
    pending.current = { v: value };
    const t = setTimeout(flush, delay);
    return () => clearTimeout(t);
  }, [value]);
  useEffect(() => flush, []);
}

/** 终端外观：改了即时作用到所有终端，右侧实时预览 */
export function TerminalPrefsPanel({ value, onSave }: { value: TerminalPrefs; onSave: (t: TerminalPrefs) => void }) {
  const [term, setTerm] = useState(value);
  useAutoSave(term, onSave);
  const fonts = useMemo(availableFonts, []);
  const primary = primaryFont(term.fontFamily);
  // 当前字体不在列表里（手填过或已卸载）就停在自定义
  const [customFont, setCustomFont] = useState(() => !fonts.some((f) => f.name === primary));
  const patch = (p: Partial<TerminalPrefs>) => setTerm((t) => ({ ...t, ...p }));
  const theme = terminalTheme(term.theme, useUiTheme());

  return (
    <div className="set-split">
      <section className="page-card host-form">
        <h3>外观</h3>
        <SetRow label="字体">
          <Select
            value={customFont ? CUSTOM : primary}
            onChange={(v) => {
              if (v === CUSTOM) setCustomFont(true);
              else {
                setCustomFont(false);
                patch({ fontFamily: fontStack(v) });
              }
            }}
            options={[
              ...fonts.map((f) => ({
                value: f.name,
                label: <span style={{ fontFamily: fontStack(f.name) }}>{f.name}</span>,
                hint: f.hint,
              })),
              { value: CUSTOM, label: "自定义…", hint: "手动填写 CSS 字体列表" },
            ]}
          />
        </SetRow>
        {customFont && (
          <SetRow label="字体列表" hint={'逗号分隔，前面的优先；含空格的字体名加引号，如 "Fira Code", Consolas, monospace'}>
            <input value={term.fontFamily} spellCheck={false} onChange={(e) => patch({ fontFamily: e.target.value })} />
          </SetRow>
        )}
        <SetRow label="字号">
          <NumberInput min={9} max={32} value={term.fontSize} onChange={(n) => patch({ fontSize: n || 14 })} />
        </SetRow>
        <SetRow label="配色">
          <Select
            value={term.theme}
            onChange={(theme) => patch({ theme })}
            options={[
              { value: "neon", label: "跟随界面", hint: "和「外观」里选的主题一致" },
              { value: "dark", label: "深色" },
              { value: "light", label: "浅色" },
            ]}
          />
        </SetRow>
        <SetRow label="滚动缓冲" hint="终端最多保留多少行历史输出">
          <NumberInput min={1000} max={100000} step={1000} value={term.scrollback} onChange={(n) => patch({ scrollback: n || 10000 })} />
        </SetRow>
        <SetSwitch
          label="预测回显"
          hint="网络延迟高时，打的字先在本地显示、云端回显后自动校正。延迟低于 30ms、vim 等全屏程序、密码输入时自动不预测"
          checked={term.predictiveEcho}
          onChange={(predictiveEcho) => patch({ predictiveEcho })}
        />
      </section>
      <section className="page-card set-preview">
        <h3>预览</h3>
        <pre className="font-preview" style={{ fontFamily: term.fontFamily, fontSize: term.fontSize, background: theme.background, color: theme.foreground }}>
          <span style={{ color: theme.green }}>ubuntu@cloud</span>:<span style={{ color: theme.blue }}>~/project</span>$ claude
          {"\n"}✓ 已修改 src/main.rs，测试全部通过
          {"\n"}0O 1lI {"{} [] => != <="}
          {"\n"}中英文混排 mixed 是否对齐
        </pre>
      </section>
    </div>
  );
}

/** 简约主题的快捷命令列表：平时只有名称、命令和 ↵，悬停或键盘聚焦到某行才显示拖动手柄和删除 */
function SnippetList(p: {
  snippets: Snippet[];
  /** 刚点「添加命令」加的那行：自动聚焦 */
  added: string;
  patch: (id: string, s: Partial<Snippet>) => void;
  move: (from: number, to: number) => void;
  remove: (id: string) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState("");
  const latest = useRef(p);
  latest.current = p;
  const stop = useRef(() => {});
  useEffect(() => () => stop.current(), []);

  /** 按住手柄拖：指针进到哪一行，就把这行挪到哪。监听挂在 window 上，行在列表里换位置也不会断 */
  const drag = (e: React.PointerEvent, id: string) => {
    if (e.button) return;
    stop.current();
    setDragging(id);
    const onMove = (ev: PointerEvent) => {
      const rows = [...(list.current?.children ?? [])];
      const to = rows.findIndex((r) => {
        const b = r.getBoundingClientRect();
        return ev.clientY >= b.top && ev.clientY < b.bottom;
      });
      const from = latest.current.snippets.findIndex((s) => s.id === id);
      if (to >= 0 && from >= 0 && to !== from) latest.current.move(from, to);
    };
    const end = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      setDragging("");
    };
    stop.current = end;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };

  return (
    <div ref={list} className={`snippet-list${dragging ? " sorting" : ""}`}>
      {p.snippets.map((s, i) => (
        <div key={s.id} className={`row snippet-row${s.id === dragging ? " dragging" : ""}`}>
          <button
            className="icon snippet-grip"
            title="拖动排序，也可以按 ↑ ↓ 移动"
            aria-label={`调整「${s.name || s.command}」的顺序`}
            onPointerDown={(e) => drag(e, s.id)}
            onKeyDown={(e) => {
              const to = e.key === "ArrowUp" ? i - 1 : e.key === "ArrowDown" ? i + 1 : -1;
              if (to < 0 || to >= p.snippets.length) return;
              e.preventDefault();
              const grip = e.currentTarget;
              // 行在页面里换了位置会丢焦点：同步换完马上聚焦回来，可以连着按
              flushSync(() => p.move(i, to));
              grip.focus();
            }}
          >
            <LineIcon name="grip" />
          </button>
          <input className="snippet-name" value={s.name} placeholder="名称" autoFocus={s.id === p.added} onChange={(e) => p.patch(s.id, { name: e.target.value })} />
          <span className="grow snippet-command">
            <input value={s.command} placeholder="命令" spellCheck={false} onChange={(e) => p.patch(s.id, { command: e.target.value })} />
            <button
              className={`icon snippet-run${s.run ? " on" : ""}`}
              aria-pressed={s.run}
              aria-label="发送后自动回车执行"
              title={s.run ? "发送后自动回车执行（点一下改成只填入）" : "只填入终端，不执行（点一下改成自动回车）"}
              onClick={() => p.patch(s.id, { run: !s.run })}
            >
              <LineIcon name="enter" />
            </button>
          </span>
          <button className="icon del snippet-del" title="删除" onClick={() => p.remove(s.id)}>
            <LineIcon name="trash" />
          </button>
        </div>
      ))}
    </div>
  );
}

/** 快捷命令：改了即时保存（没填命令的行不保存，但留在列表里接着填） */
export function SnippetsPanel({ value, onSave }: { value: Snippet[]; onSave: (s: Snippet[]) => void }) {
  const minimal = useMinimal();
  const [added, setAdded] = useState("");
  const [snippets, setSnippets] = useState(value);
  useAutoSave(snippets, (list) => onSave(list.filter((s) => s.command.trim())), 600);
  const patch = (id: string, p: Partial<Snippet>) => setSnippets((list) => list.map((s) => (s.id === id ? { ...s, ...p } : s)));
  /** 调整顺序（⚡ 菜单按这个顺序列出） */
  const move = (from: number, to: number) =>
    setSnippets((list) => {
      const next = [...list];
      next.splice(to, 0, next.splice(from, 1)[0]);
      return next;
    });
  const remove = (id: string) => setSnippets((list) => list.filter((x) => x.id !== id));
  const add = () => {
    const id = crypto.randomUUID();
    setAdded(id);
    setSnippets((list) => [...list, { id, name: "", command: "", run: true }]);
  };

  return (
    <section className="page-card host-form">
      <h3 className="dup">快捷命令</h3>
      <p className="muted">点工作区标签栏的「快捷命令」一键发送到当前终端，按这里的顺序列出。</p>
      {minimal ? (
        <SnippetList snippets={snippets} added={added} patch={patch} move={move} remove={remove} />
      ) : (
        <div className="snippet-list">
          {snippets.map((s, i) => (
            <div key={s.id} className="row snippet-row">
              <input value={s.name} placeholder="名称" onChange={(e) => patch(s.id, { name: e.target.value })} />
              <input className="grow" value={s.command} placeholder="命令" spellCheck={false} onChange={(e) => patch(s.id, { command: e.target.value })} />
              <label className="checkbox" title="发送后自动回车执行">
                <input type="checkbox" checked={s.run} onChange={(e) => patch(s.id, { run: e.target.checked })} />
                回车
              </label>
              <button className="icon" title="上移" disabled={i === 0} onClick={() => move(i, i - 1)}>
                ↑
              </button>
              <button className="icon" title="下移" disabled={i === snippets.length - 1} onClick={() => move(i, i + 1)}>
                ↓
              </button>
              <button className="icon" title="删除" onClick={() => remove(s.id)}>
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      {snippets.length === 0 && <p className="muted small">还没有快捷命令</p>}
      <button onClick={add}>添加命令</button>
    </section>
  );
}
