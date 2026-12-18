import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import hljs from "highlight.js/lib/common";
import { save } from "@tauri-apps/plugin-dialog";
import { api, errorText, FilePreviewData } from "./api";
import { copyText, hud } from "./copy";
import type { PreviewTarget } from "./fileLinks";
import { Loading } from "./Loading";
import { RefreshButton, STALE } from "./RefreshButton";
import { Markdown } from "./Markdown";
import { Diff } from "./ToolCard";
import { SelectionQuote } from "./SelectionQuote";

const WIDTH_KEY = "ccws.previewWidth";
/** 扩展名 → highlight.js 语言名（同名的不用列） */
const ALIAS: Record<string, string> = { tsx: "typescript", jsx: "javascript", mjs: "javascript", cjs: "javascript", vue: "xml", htm: "xml", kts: "kotlin" };
/** 超过这么大不高亮，免得卡住界面 */
const HIGHLIGHT_LIMIT = 300_000;

const basename = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p;
const dirname = (p: string) => p.replace(/\/[^/]*$/, "") || "/";
const escapeHtml = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
const sizeText = (n: number) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`);

function langOf(path: string) {
  const name = basename(path).toLowerCase();
  const ext = name.includes(".") ? name.split(".").pop()! : name;
  const lang = ALIAS[ext] ?? ext;
  return hljs.getLanguage(lang) ? lang : undefined;
}

/** 高亮后按行切开：多行注释、字符串的 span 会跨行，每行开头补上没闭合的标签、结尾补闭合 */
function highlightLines(text: string, lang: string | undefined): string[] {
  const html = lang && text.length < HIGHLIGHT_LIMIT ? hljs.highlight(text, { language: lang, ignoreIllegals: true }).value : escapeHtml(text);
  const open: string[] = [];
  return html.split("\n").map((line) => {
    const prefix = open.join("");
    for (const m of line.matchAll(/<span[^>]*>|<\/span>/g)) {
      if (m[0] === "</span>") open.pop();
      else open.push(m[0]);
    }
    return prefix + line + "</span>".repeat(open.length);
  });
}

/** 改动后的片段在文件里占哪几行（找不到的跳过） */
function editRanges(text: string, edits: NonNullable<PreviewTarget["edits"]>): [number, number][] {
  return edits.flatMap(({ newText }): [number, number][] => {
    const i = newText ? text.indexOf(newText) : -1;
    if (i < 0) return [];
    const start = text.slice(0, i).split("\n").length;
    return [[start, start + newText.split("\n").length - 1]];
  });
}

type Mode = "diff" | "render" | "code";

/** 对话右侧的文件预览抽屉：文件在云主机上，经 SSH 读前 1MB；只看不改 */
export function FilePreview({
  hostId,
  cwd,
  target,
  onClose,
  onOpenTerminal,
  onQuote,
}: {
  hostId: string;
  /** 相对路径按它解析 */
  cwd: string;
  target: PreviewTarget;
  onClose: () => void;
  /** 新开终端标签，cd 到这个目录 */
  onOpenTerminal: (dir: string) => void;
  /** 选中内容引用到输入框（代码按整行、带「路径:行号」） */
  onQuote: (block: string) => void;
}) {
  /** 读到的内容连同它属于哪个文件：只有属于当前文件的才拿来显示、复制路径和下载，切换文件后同步失效 */
  const [loaded, setLoaded] = useState<{ key: string; data: FilePreviewData } | null>(null);
  const fileKey = `${hostId}\n${cwd}\n${target.path}`;
  const data = loaded?.key === fileKey ? loaded.data : null;
  const setData = (d: FilePreviewData | null) => setLoaded(d && { key: fileKey, data: d });
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<Mode>("code");
  const [width, setWidth] = useState(() => Number(localStorage.getItem(WIDTH_KEY)) || 560);
  const codeRef = useRef<HTMLDivElement>(null);
  const isMd = /\.(md|markdown)$/i.test(target.path);
  const fullPath = data?.path ?? target.path;

  /** 请求序号：只认最新一次的结果和结束状态，切换文件后先发出的请求迟到也不会盖掉当前文件 */
  const seq = useRef(0);
  // 抽屉关掉（卸载）时作废在途的请求：关掉再打开是新的组件，旧组件的刷新回执迟到也不再提示
  useEffect(
    () => () => {
      seq.current++;
    },
    [],
  );
  /** 读取文件。给刷新按钮的结果是个函数，到它真正提示时再判断：那时已被更新的请求取代（如转圈期间切到别的文件）
   *  就是 STALE（不提示、不闪），否则失败为 false（「刷新失败」）、成功为「已刷新」 */
  const load = () => {
    const my = ++seq.current;
    setLoading(true);
    setError(null);
    return api
      .filePreview(hostId, cwd, target.path)
      .then(
        (d) => {
          if (my === seq.current) setData(d);
          return true;
        },
        (e) => {
          if (my !== seq.current) return false;
          setData(null);
          setError(errorText(e));
          return false;
        },
      )
      .then((ok) => () => (my !== seq.current ? STALE : ok ? undefined : (false as const)))
      .finally(() => my === seq.current && setLoading(false));
  };
  /** 刷新完内容闪入一下（换 key 重新播 .refreshed）：内容没变时也看得出确实重读了 */
  const [flash, setFlash] = useState(0);
  const [downloading, setDownloading] = useState(false);
  useEffect(() => {
    setData(null);
    load();
  }, [hostId, cwd, target.path]);
  useEffect(() => setMode(target.edits?.length ? "diff" : isMd && !target.line ? "render" : "code"), [target]);

  const lines = useMemo(() => (data?.text != null ? highlightLines(data.text, langOf(target.path)) : []), [data, target.path]);
  const ranges = useMemo<[number, number][]>(() => {
    if (target.line) return [[target.line, target.endLine ?? target.line]];
    return data?.text && target.edits ? editRanges(data.text, target.edits) : [];
  }, [data, target]);
  // 一整段 HTML 塞进去，比每行一个 React 节点快得多（文件可能上万行）
  const codeHtml = useMemo(
    () =>
      lines
        .map((l, i) => {
          const n = i + 1;
          const hit = ranges.some(([a, b]) => n >= a && n <= b);
          return `<div class="ln${hit ? " hit" : ""}" data-line="${n}"><span class="no">${n}</span><span>${l}</span></div>`;
        })
        .join(""),
    [lines, ranges],
  );

  const bodyRef = useRef<HTMLDivElement>(null);
  /**
   * 选中的内容怎么引用：代码按选到的整行取原文（不带行号），前面标上「路径:起-止行」；
   * Markdown 渲染、改动对比里选的按原样引用，注明出自哪个文件
   */
  const pickQuote = (sel: Selection) => {
    const shown = fullPath.startsWith(`${cwd.replace(/\/+$/, "")}/`) ? fullPath.slice(cwd.replace(/\/+$/, "").length + 1) : fullPath;
    const lineOf = (n: Node | null) => Number((n instanceof Element ? n : n?.parentElement)?.closest<HTMLElement>(".ln")?.dataset.line) || 0;
    const [a, b] = [lineOf(sel.anchorNode), lineOf(sel.focusNode)].sort((x, y) => x - y);
    if (mode === "code" && a && data?.text != null) {
      const code = data.text.split("\n").slice(a - 1, b).join("\n");
      const fence = code.includes("```") ? "~~~~" : "```";
      return `\`${shown}:${a === b ? a : `${a}-${b}`}\`\n${fence}${langOf(target.path) ?? ""}\n${code}\n${fence}`;
    }
    const text = sel.toString().trim();
    return text && `${text.split("\n").map((l) => `> ${l}`).join("\n")}\n（出自 \`${shown}\`）`;
  };

  // 滚到要看的行
  useLayoutEffect(() => {
    if (mode === "code" && ranges.length) codeRef.current?.querySelector(`[data-line="${ranges[0][0]}"]`)?.scrollIntoView({ block: "center" });
  }, [codeHtml, mode]);

  /** 一点就进入忙碌：系统「另存为」对话框首次弹出要好几秒，下载大文件也要时间，期间按钮转圈 */
  const download = async () => {
    // 加载中（切换文件、刷新）不下载：手里的 data 可能还是上一个文件的
    if (!data || loading || downloading) return;
    setDownloading(true);
    try {
      const dest = await save({ defaultPath: basename(data.path) });
      if (!dest) return;
      await api.fileDownload(hostId, cwd, data.path, dest).then(
        () => hud(`> SAVED · ${dest}`),
        (e) => hud(`> 下载失败：${errorText(e)}`, false),
      );
    } finally {
      setDownloading(false);
    }
  };

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = width;
    let w = w0;
    const move = (ev: PointerEvent) => {
      w = Math.max(300, Math.min(innerWidth * 0.8, w0 + x0 - ev.clientX));
      setWidth(w);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      localStorage.setItem(WIDTH_KEY, String(Math.round(w)));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const modes: [Mode, string][] = [
    ...(target.edits?.length ? ([["diff", "改动"]] as [Mode, string][]) : []),
    ...(isMd ? ([["render", "渲染"]] as [Mode, string][]) : []),
    ["code", isMd ? "源码" : "文件"],
  ];

  let body: React.ReactNode;
  if (mode === "diff" && target.edits) body = target.edits.map((e, i) => <Diff key={i} oldText={e.oldText} newText={e.newText} />);
  else if (error) body = <div className="form-error pad">{error}</div>;
  else if (!data) body = <Loading text={`正在读取 ${basename(target.path)}`} className="pad" />;
  else if (data.kind === "image") body = <img className="file-preview-image" src={data.image!} />;
  else if (data.kind === "binary")
    body = <div className="muted pad">{data.truncated && /\.(png|jpe?g|gif|webp|bmp|ico|svg)$/i.test(data.path) ? "图片超过 10MB" : "二进制文件"}，不能预览，可以下载到本机查看</div>;
  else if (mode === "render")
    body = (
      <div className="file-preview-md">
        <Markdown text={data.text!} />
      </div>
    );
  else
    body = (
      <div
        ref={codeRef}
        className="file-preview-code hljs"
        style={{ "--digits": String(lines.length).length } as React.CSSProperties}
        dangerouslySetInnerHTML={{ __html: codeHtml }}
      />
    );

  return (
    <aside
      className="file-preview"
      style={{ width }}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        onClose();
      }}
    >
      <div className="file-preview-resize" title="拖动调整宽度" onPointerDown={startResize} />
      <div className="file-preview-head">
        <div className="file-preview-title">
          <b>{basename(fullPath)}</b>
          <span className="muted" title={fullPath}>
            {fullPath}
          </span>
        </div>
        <button className="icon" title="复制路径" onClick={() => copyText(fullPath, "路径")}>
          ⧉
        </button>
        <RefreshButton icon title="刷新" onClick={load} onDone={(ok) => ok && setFlash((n) => n + 1)} />
        <button
          className={`icon${downloading ? " busy" : ""}`}
          title={downloading ? "正在下载…" : "下载到本机"}
          disabled={!data || downloading}
          onClick={download}
        >
          {downloading ? <span className="spinner" /> : "⤓"}
        </button>
        <button className="icon" title="在新终端标签打开所在目录" disabled={!data} onClick={() => data && onOpenTerminal(dirname(data.path))}>
          ❯_
        </button>
        <button className="icon" title="关闭（Esc）" onClick={onClose}>
          ×
        </button>
      </div>
      {modes.length > 1 && (
        <div className="file-preview-modes">
          {modes.map(([m, label]) => (
            <button key={m} className={mode === m ? "active" : ""} onClick={() => setMode(m)}>
              {label}
            </button>
          ))}
        </div>
      )}
      {data && (
        <div className="file-preview-meta muted">
          {sizeText(data.size)} · 修改于 {new Date(data.mtime * 1000).toLocaleString()}
          {data.truncated && data.kind === "text" && " · 文件较大，只显示前 1MB"}
        </div>
      )}
      <div ref={bodyRef} className="file-preview-body">
        <div key={flash} className={flash ? "refreshed" : undefined}>
          {body}
        </div>
      </div>
      <SelectionQuote root={bodyRef} pick={(sel) => pickQuote(sel) || null} onQuote={onQuote} />
    </aside>
  );
}
