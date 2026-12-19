import { useRef, useState } from "react";
import { api } from "./api";
import { lineCount, pasteName, quoteTitle, SlashCommand } from "./chatModel";
import { LOCAL_COMMANDS } from "./chatConfig";
import { SKILL_ICON, SkillChip } from "./Skills";

export interface Completion {
  items: string[];
  /** 与 items 一一对应的说明（斜杠命令有，文件没有） */
  hints?: (string | undefined)[];
  index: number;
  /** 替换范围：输入框里 [start, caret) 的文字会被选中项替换 */
  start: number;
  prefix: "/" | "@";
  /** 建议是按这段查询（[start, caret) 的文字）算的；接受时这一段得还是它 */
  typed: string;
}

/**
 * 输入框的 / 命令与 @ 文件补全。viewGen：窗格的会话代次，文件列表回来时换过会话就丢掉；
 * 换会话时调用方清空 filesRef（文件列表按目录缓存）
 */
export function useCompletion(o: {
  hostId: string;
  cwd: string;
  slashCommands: SlashCommand[];
  skillNames: Set<string>;
  inputRef: { current: HTMLTextAreaElement | null };
  input: string;
  setInput: (v: string) => void;
  viewGen: { current: number };
}) {
  const { hostId, cwd, inputRef, input } = o;
  const [completion, setCompletion] = useState<Completion | null>(null);
  const filesRef = useRef<{ cwd: string; files: string[] } | null>(null);

  const updateCompletion = async (value: string, caret: number) => {
    const before = value.slice(0, caret);
    if (/^\/\S*$/.test(before)) {
      const q = before.slice(1).toLowerCase();
      // 本地命令优先，云端同名命令不重复列出
      const all = [...LOCAL_COMMANDS, ...o.slashCommands.filter((c) => !LOCAL_COMMANDS.some((l) => l.name === c.name))];
      const cmds = all.filter((c) => c.name.toLowerCase().startsWith(q)).slice(0, 14);
      return setCompletion(
        cmds.length
          ? {
              items: cmds.map((c) => c.name),
              hints: cmds.map((c) => (o.skillNames.has(c.name) ? `${SKILL_ICON} 技能 · ${c.description ?? ""}` : c.description)),
              index: 0,
              start: 0,
              prefix: "/",
              typed: before,
            }
          : null,
      );
    }
    const at = before.match(/(^|\s)@([^\s@]*)$/);
    if (!at) return setCompletion(null);
    if (filesRef.current?.cwd !== cwd) {
      const gen = o.viewGen.current;
      const files = await api.chatFiles(hostId, cwd).catch(() => []);
      if (gen !== o.viewGen.current) return;
      filesRef.current = { cwd, files };
      // 等列表期间输入或光标变了（删了 @、接着打字、换了会话）：这次的建议作废，由最新的那次输入决定
      const el = inputRef.current;
      if (!el || el.value !== value || el.selectionStart !== caret) return;
    }
    const q = at[2].toLowerCase();
    const items = filesRef.current.files.filter((f) => f.toLowerCase().includes(q)).slice(0, 15);
    setCompletion(items.length ? { items, index: 0, start: caret - at[2].length - 1, prefix: "@", typed: `@${at[2]}` } : null);
  };

  const accept = (c: Completion) => {
    const caret = inputRef.current?.selectionStart ?? input.length;
    // 起点到光标得还是算建议时的那段查询（光标挪进词中间、改过文字都算过时），否则不替换
    if (input.slice(c.start, caret) !== c.typed) return setCompletion(null);
    const insert = `${c.prefix}${c.items[c.index]} `;
    o.setInput(input.slice(0, c.start) + insert + input.slice(caret));
    setCompletion(null);
    inputRef.current?.focus();
  };

  return { completion, setCompletion, updateCompletion, accept, filesRef };
}

/** 补全候选列表：鼠标按下即接受（不让输入框失焦） */
export function CompletionMenu({ completion, onAccept }: { completion: Completion; onAccept: (c: Completion) => void }) {
  return (
    <div className="menu completion">
      {completion.items.map((c, i) => (
        <div
          key={c}
          className={`menu-item ${i === completion.index ? "selected" : ""}`}
          onMouseDown={(e) => {
            e.preventDefault();
            onAccept({ ...completion, index: i });
          }}
        >
          <span>
            {completion.prefix}
            {c}
          </span>
          {completion.hints?.[i] && <span className="muted menu-hint">{completion.hints[i]}</span>}
        </div>
      ))}
    </div>
  );
}

/** 输入框上方：选中的技能、引用、粘贴的大段文字卡片、待发的图片 */
export function InputAttachments(p: {
  skill: string | null;
  onRemoveSkill: () => void;
  /** 引用的内容：发送时放在你的话前面 */
  quotes: string[];
  onQuotes: (quotes: string[]) => void;
  pastes: string[];
  onPastes: (pastes: string[]) => void;
  /** 点粘贴卡片：放回输入框编辑 */
  onEditPaste: (text: string) => void;
  images: string[];
  onImages: (images: string[]) => void;
  onViewImage: (src: string) => void;
}) {
  const { pastes, images, quotes } = p;
  // 引用单独一列：每段一行细条，多了滚动，不和附件卡片挤在一起
  const quoteList = quotes.length > 0 && (
    <div className="quote-list">
      {quotes.length > 1 && (
        <div className="quote-list-head muted">
          {quotes.length} 段引用
          <button className="link" onClick={() => p.onQuotes([])}>
            全部移除
          </button>
        </div>
      )}
      {quotes.map((text, i) => (
        <div key={`q${i}`} className="quote-chip" title={`${text.slice(0, 600)}${text.length > 600 ? "\n…" : ""}`}>
          <span className="quote-chip-mark">❝</span>
          <span className="quote-chip-text">{quoteTitle(text)}</span>
          {lineCount(text) > 1 && <span className="quote-chip-lines muted">{lineCount(text)} 行</span>}
          <button className="icon" title="移除这条引用" onClick={() => p.onQuotes(quotes.filter((_, j) => j !== i))}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
  if (!images.length && !pastes.length && !p.skill) return quoteList || null;
  return (
    <>
    {quoteList}
    <div className="chat-attachments">
      {p.skill && <SkillChip name={p.skill} onRemove={p.onRemoveSkill} />}
      {pastes.map((text, i) => (
        <div key={`p${i}`} className="paste-chip">
          <span
            title={`${text.slice(0, 600)}${text.length > 600 ? "\n…" : ""}\n\n点击放回输入框编辑`}
            onClick={() => {
              p.onEditPaste(text);
              p.onPastes(pastes.filter((_, j) => j !== i));
            }}
          >
            📄 {pasteName(i)} <span className="muted">· {lineCount(text)} 行</span>
          </span>
          <button className="icon" title="移除" onClick={() => p.onPastes(pastes.filter((_, j) => j !== i))}>
            ×
          </button>
        </div>
      ))}
      {images.map((src, i) => (
        <div key={i} className="chat-thumb">
          <img src={src} title="点击查看大图" onClick={() => p.onViewImage(src)} />
          <button className="icon" onClick={() => p.onImages(images.filter((_, j) => j !== i))}>
            ×
          </button>
        </div>
      ))}
    </div>
    </>
  );
}
