import { useEffect, useMemo, useRef, useState } from "react";
import { availableFonts, fontStack, primaryFont } from "./fonts";
import { Snippet, TerminalPrefs, themes } from "./prefs";
import { NumberInput } from "./NumberInput";
import { Select } from "./Select";
import { SetRow } from "./SetRow";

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
  const theme = themes[term.theme];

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
              { value: "neon", label: "霓虹" },
              { value: "dark", label: "深色" },
              { value: "light", label: "浅色" },
            ]}
          />
        </SetRow>
        <SetRow label="滚动缓冲" hint="终端最多保留多少行历史输出">
          <NumberInput min={1000} max={100000} step={1000} value={term.scrollback} onChange={(n) => patch({ scrollback: n || 10000 })} />
        </SetRow>
        <SetRow
          label="预测回显"
          hint="网络延迟高时，打的字先在本地显示、云端回显后自动校正。延迟低于 30ms、vim 等全屏程序、密码输入时自动不预测"
        >
          <input type="checkbox" className="set-switch" checked={term.predictiveEcho} onChange={(e) => patch({ predictiveEcho: e.target.checked })} />
        </SetRow>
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

/** 快捷命令：改了即时保存（没填命令的行不保存，但留在列表里接着填） */
export function SnippetsPanel({ value, onSave }: { value: Snippet[]; onSave: (s: Snippet[]) => void }) {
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

  return (
    <section className="page-card host-form">
      <h3>快捷命令</h3>
      <p className="muted">在工作区标签栏的 ⚡ 里一键发送到当前终端，按这里的顺序列出。</p>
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
            <button className="icon" title="删除" onClick={() => setSnippets((list) => list.filter((x) => x.id !== s.id))}>
              ×
            </button>
          </div>
        ))}
        {snippets.length === 0 && <p className="muted small">还没有快捷命令</p>}
      </div>
      <button onClick={() => setSnippets((list) => [...list, { id: crypto.randomUUID(), name: "", command: "", run: true }])}>添加命令</button>
    </section>
  );
}
