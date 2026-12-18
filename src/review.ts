/** 「本轮改动」：从一轮里的文件工具调用统计改了哪些文件，解析 git diff，整理审查评论 */
import type { ChatState, Item } from "./chatModel";

/** 一个文件在这一轮里的改动（按工具调用统计） */
export interface FileChange {
  path: string;
  add: number;
  del: number;
  /** Edit / MultiEdit 的片段；不在 git 仓库里时拿它们拼 diff */
  edits: { oldText: string; newText: string }[];
  /** 用 Write 整份写过（新建或覆盖，原内容不知道） */
  written: string | null;
}

const lines = (s: string) => (s ? s.split("\n").length : 0);

/** 片段改动的行数：去掉首尾相同的行，剩下的算删、加 */
function count(oldText: string, newText: string): [number, number] {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  return [b.length - i - j, a.length - i - j];
}

/**
 * 以 end 为最后一条回复的这一轮里，成功的文件改动（Edit / MultiEdit / Write / NotebookEdit），按文件归并。
 * 往前找到这轮的用户消息为止（插话在一轮中间，不算开头）
 */
export function turnChanges(items: Item[], end: number, results: ChatState["results"]): FileChange[] {
  const byPath = new Map<string, FileChange>();
  let i = end;
  while (i > 0 && !(items[i - 1].kind === "user" && !(items[i - 1] as Extract<Item, { kind: "user" }>).steer)) i--;
  for (const it of items.slice(i, end + 1)) {
    if (it.kind !== "assistant") continue;
    for (const b of it.blocks) {
      if (b.type !== "tool_use" || results[b.id]?.isError || !results[b.id]) continue;
      const path = b.input.file_path ?? b.input.notebook_path;
      if (typeof path !== "string" || !["Edit", "MultiEdit", "Write", "NotebookEdit"].includes(b.name)) continue;
      const fc = byPath.get(path) ?? { path, add: 0, del: 0, edits: [], written: null };
      byPath.set(path, fc);
      if (b.name === "Write") {
        fc.written = String(b.input.content ?? "");
        fc.add += lines(fc.written);
        continue;
      }
      const edits =
        b.name === "Edit"
          ? [b.input]
          : b.name === "MultiEdit"
            ? (b.input.edits ?? [])
            : [{ old_string: "", new_string: String(b.input.new_source ?? "") }];
      for (const e of edits) {
        const [add, del] = count(String(e.old_string ?? ""), String(e.new_string ?? ""));
        fc.add += add;
        fc.del += del;
        fc.edits.push({ oldText: String(e.old_string ?? ""), newText: String(e.new_string ?? "") });
      }
    }
  }
  return [...byPath.values()];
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
