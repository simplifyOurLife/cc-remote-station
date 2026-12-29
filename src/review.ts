/** 「本轮改动」：从一轮里的文件工具调用统计改了哪些文件，解析 git diff，整理审查评论 */
import { type ChatState, isAgentTool, type Item } from "./chatModel";
import { ideaChanges } from "./ideaTools";

/** 一个文件在这一轮里的改动（按工具调用统计） */
export interface FileChange {
  path: string;
  /** 经 MCP 改的你电脑上的文件；否则在云主机上 */
  local: boolean;
  /** 删除、移动的说明 */
  note?: string;
  add: number;
  del: number;
  /** Edit / MultiEdit 的片段；不在 git 仓库里时拿它们拼 diff */
  edits: { oldText: string; newText: string }[];
  /** 用 Write 整份写过（新建或覆盖，原内容不知道） */
  written: string | null;
}

/** 一轮的改动，以及没法算进去、要提醒用户的部分 */
export interface TurnChanges {
  /** 本机的在前 */
  files: FileChange[];
  /** 改过几个 Claude 自己的记忆笔记（不算进 files） */
  memory: number;
  /** 跑过命令：命令改的文件看不出来 */
  commands: boolean;
  /** 有子代理的步骤没载入（打开的历史会话），它们改的没算 */
  agents: boolean;
}

/** 「本机 9 个 · 云主机 2 个文件」 */
export function changesLabel(files: FileChange[]): string {
  const local = files.filter((f) => f.local).length;
  const cloud = files.length - local;
  return `${[local && `本机 ${local} 个`, cloud && `云主机 ${cloud} 个`].filter(Boolean).join(" · ")}文件`;
}

/** 数字之外要说明的：哪些没算进来 */
export function changesHint(c: TurnChanges): string {
  const missed = [c.commands && "命令", c.agents && "子代理"].filter(Boolean).join("、");
  return [missed && `${missed}改的文件可能没算进来`, c.memory && `另改了 ${c.memory} 个 Claude 记忆笔记，未计入`].filter(Boolean).join("；");
}

/** Claude 自己的记忆笔记（云主机上） */
const isMemory = (path: string) => /\/\.claude\/projects\/[^/]+\/memory\//.test(path);

export const lines = (s: string) => (s ? s.split("\n").length : 0);

/** 片段改动的行数：去掉首尾相同的行，剩下的算删、加 */
export function count(oldText: string, newText: string): [number, number] {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  return [b.length - i - j, a.length - i - j];
}

/**
 * 以 end 为最后一条回复的这一轮里成功的文件改动，按文件归并：云主机上的（Edit / MultiEdit / Write / NotebookEdit），
 * 和经 MCP 改的本机文件（内置工具的 edit_file / write_file / delete_file / move_file，IDEA 的见 ideaTools.ts）。子代理的步骤已载入的一起算。
 * 往前找到这轮的用户消息为止（插话在一轮中间，不算开头）
 */
export function turnChanges(items: Item[], end: number, { results, subs }: Pick<ChatState, "results" | "subs">): TurnChanges {
  const byPath = new Map<string, FileChange>();
  const memory = new Set<string>();
  let commands = false;
  let agents = false;

  /** 本机路径 IDEA 和内置工具写法不一（斜杠方向、大小写），归到同一个文件 */
  const keyOf = (path: string, local: boolean) => (local ? `L ${path.replace(/\\/g, "/").toLowerCase()}` : `C ${path}`);
  const change = (path: string, local: boolean) => {
    const k = keyOf(path, local);
    const fc = byPath.get(k) ?? { path, local, add: 0, del: 0, edits: [], written: null };
    byPath.set(k, fc);
    return fc;
  };
  const addEdit = (fc: FileChange, oldText: string, newText: string, stat = count(oldText, newText)) => {
    const [add, del] = stat;
    fc.add += add;
    fc.del += del;
    fc.edits.push({ oldText, newText });
  };
  const addWrite = (fc: FileChange, text: string) => {
    fc.note = undefined;
    fc.written = text;
    fc.add += lines(text);
  };

  const moveFile = (from: string, to: string) => {
    // 这一轮先改过再移动的，改动跟着走
    const prev = byPath.get(keyOf(from, true));
    byPath.delete(keyOf(from, true));
    if (prev) byPath.set(keyOf(to, true), { ...prev, path: to });
    const fc = change(to, true);
    fc.note = `从 ${from} 移来`;
    return fc;
  };

  /** 经 MCP 改的本机文件。服务器名用户能改，按工具名和参数认 */
  const localTool = (tool: string, input: Record<string, any>, result: string) => {
    const idea = ideaChanges(tool, input, result);
    if (idea === "command") commands = true;
    else if (idea) {
      for (const c of idea) {
        if (c.op === "write") addWrite(change(c.path, true), c.text);
        else if (c.op === "delete") change(c.path, true).note = "已删除";
        else if (c.op === "touch") change(c.path, true).note ??= c.note;
        else {
          const fc = c.from ? moveFile(c.from, c.path) : change(c.path, true);
          for (const h of c.hunks) addEdit(fc, h.oldText, h.newText, h.stat);
        }
      }
      return;
    }
    const { path, from, to } = input;
    if (tool === "move_file" && typeof from === "string" && typeof to === "string") moveFile(from, to);
    if (typeof path !== "string") return;
    if (tool === "edit_file" && typeof input.old_string === "string") addEdit(change(path, true), input.old_string, String(input.new_string ?? ""));
    else if (tool === "write_file" && typeof input.content === "string") addWrite(change(path, true), input.content);
    else if (tool === "delete_file") change(path, true).note = "已删除";
  };

  const cloudTool = (name: string, input: Record<string, any>) => {
    const path = input.file_path ?? input.notebook_path;
    if (typeof path !== "string" || !["Edit", "MultiEdit", "Write", "NotebookEdit"].includes(name)) return;
    if (isMemory(path)) return void memory.add(path);
    const fc = change(path, false);
    if (name === "Write") return addWrite(fc, String(input.content ?? ""));
    const edits =
      name === "Edit" ? [input] : name === "MultiEdit" ? (input.edits ?? []) : [{ old_string: "", new_string: String(input.new_source ?? "") }];
    for (const e of edits) addEdit(fc, String(e.old_string ?? ""), String(e.new_string ?? ""));
  };

  const walk = (list: Item[]) => {
    for (const it of list) {
      if (it.kind !== "assistant") continue;
      for (const b of it.blocks) {
        if (b.type !== "tool_use") continue;
        if (isAgentTool(b.name)) {
          if (subs[b.id]) walk(subs[b.id].items);
          else agents = true;
          continue;
        }
        if (!results[b.id] || results[b.id].isError) continue;
        const tool = b.name.startsWith("mcp__") ? b.name.slice(b.name.lastIndexOf("__") + 2) : null;
        if (b.name === "Bash" || tool === "run_command") commands = true;
        else if (tool) localTool(tool, b.input, results[b.id].text);
        else cloudTool(b.name, b.input);
      }
    }
  };

  let i = end;
  while (i > 0 && !(items[i - 1].kind === "user" && !(items[i - 1] as Extract<Item, { kind: "user" }>).steer)) i--;
  walk(items.slice(i, end + 1));
  const files = [...byPath.values()].sort((a, b) => Number(b.local) - Number(a.local));
  return { files, memory: memory.size, commands, agents };
}

/** diff 里的一行。old / new：在改动前 / 后文件里的行号（hunk 标题行没有） */
export interface DiffRow {
  kind: "hunk" | "add" | "del" | "ctx";
  text: string;
  old?: number;
  new?: number;
}

/** 解析 git 的 unified diff（跳过 diff --git、index、---/+++ 这些文件头） */
export function parseUnified(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let o = 0;
  let n = 0;
  let inHunk = false;
  for (const l of diff.split("\n")) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(l);
    if (h) {
      o = Number(h[1]);
      n = Number(h[2]);
      inHunk = true;
      rows.push({ kind: "hunk", text: l });
      continue;
    }
    if (!inHunk) continue;
    if (l.startsWith("+")) rows.push({ kind: "add", text: l.slice(1), new: n++ });
    else if (l.startsWith("-")) rows.push({ kind: "del", text: l.slice(1), old: o++ });
    else if (l.startsWith(" ")) rows.push({ kind: "ctx", text: l.slice(1), old: o++, new: n++ });
    else if (l.startsWith("diff --git")) inHunk = false;
  }
  return rows;
}

/** 不在 git 仓库里：用工具调用的片段拼出来（没有行号） */
export function toolRows(fc: FileChange): DiffRow[] {
  const rows: DiffRow[] = [];
  if (fc.note) rows.push({ kind: "hunk", text: fc.note });
  if (fc.written !== null) {
    rows.push({ kind: "hunk", text: "整份写入（Write）" });
    fc.written.split("\n").forEach((t) => rows.push({ kind: "add", text: t }));
  }
  fc.edits.forEach((e, i) => {
    rows.push({ kind: "hunk", text: `第 ${i + 1} 处修改` });
    if (e.oldText) e.oldText.split("\n").forEach((t) => rows.push({ kind: "del", text: t }));
    if (e.newText) e.newText.split("\n").forEach((t) => rows.push({ kind: "add", text: t }));
  });
  return rows;
}

/** 一条审查评论：挂在某个文件的某一行 */
export interface ReviewNote {
  id: string;
  path: string;
  row: DiffRow;
  text: string;
}

/** 评论整理成发给 Claude 的一条消息 */
export function notesMessage(notes: ReviewNote[], shown: (path: string) => string): string {
  const body = notes.map((c, i) => {
    const at = c.row.new ? `:${c.row.new}` : c.row.old ? `（改动前第 ${c.row.old} 行，已删除）` : "";
    const code = c.row.kind === "hunk" ? "" : `\n   > ${c.row.text.trim() || "（空行）"}`;
    return `${i + 1}. \`${shown(c.path)}${at}\`${code}\n   ${c.text.trim().replace(/\n/g, "\n   ")}`;
  });
  return `请按下面的代码审查意见修改（行号是修改后文件里的行号）：\n\n${body.join("\n\n")}`;
}
