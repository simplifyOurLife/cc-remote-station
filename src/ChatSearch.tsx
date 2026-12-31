import { RefObject, useEffect, useMemo, useRef, useState } from "react";
import { Glyph } from "./LineIcon";
import { Item, itemText } from "./chatModel";

/** 各对话窗格的搜索高亮：CSS.highlights 是全局注册表，合并后统一写入两个名字 */
const paneHighlights = new Map<string, { hits: Range[]; cur: Range[] }>();
function setHighlights(id: string, hits: Range[], cur: Range[]) {
  const reg = (CSS as any).highlights;
  if (!reg) return;
  if (hits.length || cur.length) paneHighlights.set(id, { hits, cur });
  else paneHighlights.delete(id);
  const all = [...paneHighlights.values()];
  reg.set("chat-hit", new Highlight(...all.flatMap((h) => h.hits)));
  reg.set("chat-current", new Highlight(...all.flatMap((h) => h.cur)));
}

/**
 * 对话内搜索：命中、当前处的跳转和高亮；另带「滚到某条消息」（reveal：在还没渲染的更早部分就先往前展开）。
 * shownFrom / setShownFrom 是消息分页渲染的起点
 */
export function useChatSearch(items: Item[], scrollRef: RefObject<HTMLDivElement | null>, shownFrom: number, setShownFrom: (n: number) => void) {
  const [search, setSearch] = useState<{ q: string; index: number } | null>(null);
  /** 搜索开关：区分大小写、只搜我的提问（关掉搜索框后保留） */
  const [searchOpt, setSearchOpt] = useState({ cs: false, mine: false });
  const inputRef = useRef<HTMLInputElement>(null);

  /** 按开关折叠大小写，长度必须不变：下标要拿回原文取高亮范围。İ 是唯一转小写会变长的字符，先换成 I */
  const fold = (s: string) => (searchOpt.cs ? s : s.replace(/İ/g, "I").toLowerCase());
  /** 每一处出现：所在消息 + 是该消息里的第几处（按纯文字计数，跳转时对应到渲染出的第几处） */
  const occ = useMemo(() => {
    const q = search ? fold(search.q.trim()) : "";
    const list: { key: string; n: number }[] = [];
    if (!q) return list;
    for (const it of items) {
      if (searchOpt.mine && it.kind !== "user") continue;
      const t = fold(itemText(it));
      for (let i = t.indexOf(q), n = 0; i >= 0; i = t.indexOf(q, i + q.length), n++) list.push({ key: it.key, n });
    }
    return list;
  }, [search?.q, items, searchOpt]);
  const matches = useMemo(() => [...new Set(occ.map((o) => o.key))], [occ]);
  const curOcc = search && occ.length ? occ[search.index % occ.length] : null;
  const currentMatch = curOcc?.key ?? null;

  useEffect(() => {
    if (search) inputRef.current?.focus();
  }, [search !== null]);
  /** 要滚到的消息（搜索命中所在消息还没渲染、缩略导航点击） */
  const [reveal, setReveal] = useState<string | null>(null);
  useEffect(() => {
    if (!reveal) return;
    // 在还没渲染的更早部分：先展开到那里，渲染后本效果会再跑一次
    const idx = items.findIndex((it) => it.key === reveal);
    if (idx >= 0 && idx < shownFrom) {
      setShownFrom(Math.max(0, idx - 10));
      return;
    }
    scrollRef.current?.querySelector(`[data-key="${reveal}"]`)?.scrollIntoView({ block: "center" });
    setReveal(null);
  }, [reveal, shownFrom]);

  const stepMatch = (back: boolean) => {
    if (!search || !occ.length) return;
    const n = occ.length;
    setSearch({ ...search, index: (search.index + (back ? n - 1 : 1)) % n });
  };

  // 关键词高亮：用 CSS Custom Highlight 给命中的文字上色，不改 DOM（Markdown 是 innerHTML，插标签会被重渲染冲掉）。
  // 当前这一处用亮色并滚到它所在的位置；同一处只滚一次，流式输出重渲染时不抢滚动
  const hlId = useRef(`p${Math.random().toString(36).slice(2)}`).current;
  const scrolledTo = useRef("");
  useEffect(() => {
    const q = search ? fold(search.q.trim()) : "";
    const root = scrollRef.current;
    const hits: Range[] = [];
    let cur: Range | null = null;
    if (q && root) {
      const hitKeys = new Set(matches);
      const inCur: Range[] = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const text = fold(n.nodeValue!);
        let i = text.indexOf(q);
        if (i < 0) continue;
        const key = n.parentElement?.closest<HTMLElement>("[data-key]")?.dataset.key;
        if (!key || !hitKeys.has(key)) continue;
        for (; i >= 0; i = text.indexOf(q, i + q.length)) {
          const r = new Range();
          r.setStart(n, i);
          r.setEnd(n, i + q.length);
          (key === currentMatch ? inCur : hits).push(r);
        }
      }
      // 渲染后的处数可能和纯文字不同（Markdown 转换），按序号就近对应
      cur = curOcc && inCur.length ? inCur[Math.min(curOcc.n, inCur.length - 1)] : null;
      hits.push(...inCur.filter((r) => r !== cur));
      const target = curOcc ? `${q}|${search!.index}|${searchOpt.cs}|${searchOpt.mine}` : "";
      if (curOcc && scrolledTo.current !== target) {
        const node = root.querySelector<HTMLElement>(`[data-key="${curOcc.key}"]`);
        if (!node) setReveal(curOcc.key); // 在更早还没渲染的部分：先展开，渲染后本效果再跑
        else {
          scrolledTo.current = target;
          if (cur) {
            // 命中在折叠的思考/工具块里：展开它
            for (let d = cur.startContainer.parentElement?.closest("details"); d; d = d.parentElement?.closest("details")) d.open = true;
            const box = root.getBoundingClientRect();
            root.scrollTop += cur.getBoundingClientRect().top - box.top - root.clientHeight / 2;
          } else node.scrollIntoView({ block: "center" });
        }
      }
    }
    if (!curOcc) scrolledTo.current = "";
    setHighlights(hlId, hits, cur ? [cur] : []);
  }, [search?.q, search?.index, curOcc, matches, shownFrom]);
  useEffect(() => () => setHighlights(hlId, [], []), []);

  /** 打开搜索框并选中里面的字；对话里选中了一小段单行文字就拿它当关键词（和浏览器一致） */
  const openSearch = () => {
    const sel = window.getSelection()?.toString().trim() ?? "";
    const pick = sel && sel.length <= 100 && !sel.includes("\n") ? sel : null;
    setSearch((s) => (pick ? { q: pick, index: 0 } : (s ?? { q: "", index: 0 })));
    requestAnimationFrame(() => inputRef.current?.select());
  };

  return { search, setSearch, searchOpt, setSearchOpt, inputRef, occ, matches, currentMatch, stepMatch, openSearch, setReveal };
}

/** 对话上方的搜索条（search 打开时才渲染） */
export function ChatSearchBar({ s }: { s: ReturnType<typeof useChatSearch> }) {
  const { search, setSearch, searchOpt, setSearchOpt, occ, matches, stepMatch } = s;
  if (!search) return null;
  return (
    <div className="chat-search">
      <input
        ref={s.inputRef}
        value={search.q}
        placeholder="搜索对话内容（Enter 下一个，Shift+Enter 上一个，Esc 关闭）"
        onChange={(e) => setSearch({ q: e.target.value, index: 0 })}
        onKeyDown={(e) => {
          if (e.key === "Escape") setSearch(null);
          if (e.key === "Enter") stepMatch(e.shiftKey);
        }}
      />
      <button
        className={`search-opt${searchOpt.cs ? " on" : ""}`}
        title="区分大小写"
        aria-pressed={searchOpt.cs}
        onClick={() => (setSearchOpt((o) => ({ ...o, cs: !o.cs })), setSearch({ ...search, index: 0 }))}
      >
        Aa
      </button>
      <button
        className={`search-opt${searchOpt.mine ? " on" : ""}`}
        title="只搜我的提问"
        aria-pressed={searchOpt.mine}
        onClick={() => (setSearchOpt((o) => ({ ...o, mine: !o.mine })), setSearch({ ...search, index: 0 }))}
      >
        仅提问
      </button>
      <span className="search-count muted small-text" title={matches.length ? `共 ${occ.length} 处，分布在 ${matches.length} 条消息里` : undefined}>
        {occ.length ? `${(search.index % occ.length) + 1} / ${occ.length}` : search.q ? "无结果" : ""}
      </span>
      <button className="icon" title="上一个（Shift+Enter）" disabled={!occ.length} onClick={() => stepMatch(true)}>
        <Glyph c="↑" />
      </button>
      <button className="icon" title="下一个（Enter）" disabled={!occ.length} onClick={() => stepMatch(false)}>
        <Glyph c="↓" />
      </button>
      <button className="icon" onClick={() => setSearch(null)}>
        <Glyph c="×" />
      </button>
    </div>
  );
}
