import { useRef, useState } from "react";
import { api } from "./api";
import { SlashCommand } from "./chatModel";
import { LOCAL_COMMANDS } from "./chatConfig";
import { SKILL_ICON } from "./Skills";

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
  /** 建议属于窗格的哪一代会话（viewGen），换过会话就不能再接受 */
  gen: number;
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
              gen: o.viewGen.current,
            }
          : null,
      );
    }
    const at = before.match(/(^|\s)@([^\s@]*)$/);
    if (!at) return setCompletion(null);
    const gen = o.viewGen.current;
    if (filesRef.current?.cwd !== cwd) {
      // 只缓存读成功的：失败了下次输入再读，也不盖掉别的请求已经读到的
      const files = await api.chatFiles(hostId, cwd).catch(() => null);
      if (gen !== o.viewGen.current) return;
      if (files) filesRef.current = { cwd, files };
      // 等列表期间输入或光标变了（删了 @、接着打字、换了会话）：这次的建议作废，由最新的那次输入决定
      const el = inputRef.current;
      if (!el || el.value !== value || el.selectionStart !== caret) return;
    }
    const q = at[2].toLowerCase();
    const all = filesRef.current?.cwd === cwd ? filesRef.current.files : [];
    const items = all.filter((f) => f.toLowerCase().includes(q)).slice(0, 15);
    setCompletion(items.length ? { items, index: 0, start: caret - at[2].length - 1, prefix: "@", typed: `@${at[2]}`, gen } : null);
  };

  const accept = (c: Completion) => {
    const caret = inputRef.current?.selectionStart ?? input.length;
    // 起点到光标得还是算建议时的那段查询（光标挪进词中间、改过文字都算过时），否则不替换
    if (c.gen !== o.viewGen.current || input.slice(c.start, caret) !== c.typed) return setCompletion(null);
    const item = c.items[c.index];
    // 带空格的路径要加引号，CLI 才认得出整个文件名
    const insert = `${c.prefix}${c.prefix === "@" && /\s/.test(item) ? `"${item}"` : item} `;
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
