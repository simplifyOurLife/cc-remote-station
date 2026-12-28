/**
 * 从 IDEA MCP 的工具调用里认出改了哪些文件（「本轮改动」统计用）。
 * 参数格式取自 intellij-community 的 plugins/mcp-server（2026.3）：路径都相对项目目录；
 * 工具可能直接调用，也可能经 execute_tool 传一整条命令行
 */

export interface IdeaHunk {
  oldText: string;
  newText: string;
  /** 补丁里标明的加、删行数（片段里夹着没改的行，不能拿两段文字比） */
  stat?: [number, number];
}

/** 一个文件的改动；path 已接上项目目录 */
export type IdeaChange =
  | { op: "write"; path: string; text: string }
  | { op: "edit"; path: string; from?: string; hunks: IdeaHunk[] }
  | { op: "delete"; path: string }
  /** 只知道动过这个文件，不知道改了什么 */
  | { op: "touch"; path: string; note: string };

/** 命令行拆成参数，引号规则同 IDEA：单引号里照原样，双引号里只有 \" 是转义，引号外的反斜杠只转义空白和引号 */
export function tokenize(command: string): string[] {
  const read = (escapeSingle: boolean): string[] | null => {
    const out: string[] = [];
    let cur: string | null = null;
    let quote = "";
    for (let i = 0; i < command.length; i++) {
      const c = command[i];
      const next = command[i + 1];
      if (quote) {
        if (c === "\\" && next === quote && (quote === '"' || escapeSingle)) cur += command[++i];
        else if (c === quote) quote = "";
        else cur += c;
      } else if (/\s/.test(c)) {
        if (cur !== null) out.push(cur);
        cur = null;
      } else if (c === "'" || c === '"') {
        quote = c;
        cur ??= "";
      } else if (c === "\\" && next && /[\s'"]/.test(next)) cur = (cur ?? "") + command[++i];
      else cur = (cur ?? "") + c;
    }
    if (cur !== null) out.push(cur);
    return quote ? null : out;
  };
  return read(false) ?? read(true) ?? [];
}

/** 参数名不分大小写和 _ -，和 IDEA 一样 */
const fold = (name: string) => name.toLowerCase().replace(/[_-]/g, "");

/** --名字 值、--名字=值 → 参数表（名字已 fold）。值可能以 -- 开头（补丁里的 --- a/x），只有开关类参数才能不带值 */
function parseFlags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const m = /^--([\w-]+)(?:=([\s\S]*))?$/.exec(args[i]);
    if (!m) continue;
    const name = fold(m[1]);
    if (m[2] !== undefined) out[name] = m[2];
    else if (["overwrite", "optimizeimports", "preview", "replaceall"].includes(name) && !/^(true|false)$/.test(args[i + 1] ?? "")) out[name] = "true";
    else out[name] = args[++i] ?? "";
  }
  return out;
}

/** 接上项目目录；没传项目目录的只能留相对路径 */
function join(project: unknown, path: string): string {
  if (typeof project !== "string" || !project || /^([a-z]:|[\\/[])/i.test(path)) return path;
  const sep = project.includes("\\") ? "\\" : "/";
  return `${project.replace(/[\\/]+$/, "")}${sep}${path.replace(/^\.[\\/]/, "").replace(/[\\/]/g, sep)}`;
}

/** 解析补丁：Codex 的 apply_patch 格式，或 git 的 unified diff。path 是补丁里写的原样 */
export function parsePatch(text: string): IdeaChange[] {
  const out: IdeaChange[] = [];
  const codex = /^\s*\*\*\* Begin Patch/m.test(text) && !/^diff --git /m.test(text);
  let add: string[] | null = null;
  let edit: Extract<IdeaChange, { op: "edit" }> | null = null;
  let hunk: { old: string[]; new: string[]; stat: [number, number] } | null = null;
  /** git diff 当前文件的旧路径（--- 行），null 为新建 */
  let oldPath: string | null = null;
  /** 当前 hunk 还剩的旧 / 新行数：删掉的行可能长得像 --- 文件头，按行数才分得清 */
  let left = [0, 0];

  const endHunk = () => {
    if (hunk && edit) edit.hunks.push({ oldText: hunk.old.join("\n"), newText: hunk.new.join("\n"), stat: hunk.stat });
    hunk = null;
  };
  const endFile = () => {
    endHunk();
    const last = out[out.length - 1];
    if (add && last?.op === "write") last.text = add.join("\n");
    add = edit = null;
  };
  const startEdit = (path: string, from?: string) => {
    edit = { op: "edit", path, from, hunks: [] };
    out.push(edit);
  };
  const startAdd = (path: string) => {
    add = [];
    out.push({ op: "write", path, text: "" });
  };
  const row = (l: string) => {
    if (add) return void (l.startsWith("+") && add.push(l.slice(1)));
    if (!edit) return;
    hunk ??= { old: [], new: [], stat: [0, 0] };
    if (l.startsWith("+")) hunk.stat[0]++;
    else hunk.old.push(l.slice(1));
    if (l.startsWith("-")) hunk.stat[1]++;
    else hunk.new.push(l.slice(1));
  };

  for (const l of text.replace(/\r\n/g, "\n").split("\n")) {
    if (codex) {
      const m = /^\s*\*\*\* (Add File|Update File|Delete File|Move to): (.+?)\s*$/.exec(l);
      if (m?.[1] === "Move to") {
        const cur = edit as Extract<IdeaChange, { op: "edit" }> | null;
        if (cur) [cur.from, cur.path] = [cur.path, m[2]];
      } else if (m) {
        endFile();
        if (m[1] === "Add File") startAdd(m[2]);
        else if (m[1] === "Update File") startEdit(m[2]);
        else out.push({ op: "delete", path: m[2] });
      } else if (/^\s*\*\*\* /.test(l)) endHunk();
      else if (l.startsWith("@@")) endHunk();
      else if (/^[ +-]/.test(l)) row(l);
      continue;
    }
    if (left[0] > 0 || left[1] > 0) {
      if (l.startsWith("\\")) continue;
      if (!l.startsWith("+")) left[0]--;
      if (!l.startsWith("-")) left[1]--;
      row(l || " ");
      continue;
    }
    const h = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(l);
    const name = (s: string) => s.split("\t")[0].trim().replace(/^"(.*)"$/, "$1").replace(/^[ab]\//, "");
    if (h) {
      endHunk();
      left = [Number(h[1] ?? 1), Number(h[2] ?? 1)];
    } else if (l.startsWith("diff --git ")) endFile();
    else if (l.startsWith("rename from ")) oldPath = l.slice(12).trim();
    else if (l.startsWith("rename to ")) startEdit(l.slice(10).trim(), oldPath ?? undefined);
    else if (l.startsWith("--- ")) {
      // 改名又改内容的，rename 行已经开了头
      const renamed = edit as Extract<IdeaChange, { op: "edit" }> | null;
      if (!renamed?.from || renamed.hunks.length || hunk) endFile();
      oldPath = l.slice(4).trim() === "/dev/null" ? null : name(l.slice(4));
    } else if (l.startsWith("+++ ") && !edit) {
      if (l.slice(4).trim() === "/dev/null") oldPath && out.push({ op: "delete", path: oldPath });
      else if (oldPath === null) startAdd(name(l.slice(4)));
      else startEdit(name(l.slice(4)));
    }
  }
  endFile();
  return out;
}

/** 数组参数：直接调用时是数组，命令行里是 JSON 或单个值 */
function list(v: unknown): string[] {
  if (typeof v === "string") {
    try {
      const j = JSON.parse(v);
      if (Array.isArray(j)) return list(j);
    } catch {
      // 不是 JSON，就是一个路径
    }
    return v ? [v] : [];
  }
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

/** 不是 IDEA 会改文件的工具返回 null；"command" 表示在 IDEA 终端里跑了命令。result 是工具返回的文字 */
export function ideaChanges(tool: string, input: Record<string, any>, result: string): IdeaChange[] | "command" | null {
  const project = input.projectPath;
  if (tool === "execute_tool") {
    if (typeof input.command !== "string") return null;
    const [name, ...rest] = tokenize(input.command);
    if (!name || name === "execute_tool") return null;
    const flags = parseFlags(rest);
    return ideaChanges(name, { ...flags, projectPath: project ?? flags.projectpath }, result);
  }
  const args = Object.fromEntries(Object.entries(input).map(([k, v]) => [fold(k), v]));
  const path = typeof args.pathinproject === "string" ? join(project, args.pathinproject) : null;
  switch (tool) {
    case "execute_terminal_command":
      return "command";
    case "create_new_file":
      return path ? [{ op: "write", path, text: String(args.text ?? "") }] : null;
    // 旧版 IDEA 的工具
    case "replace_text_in_file":
      return path ? [{ op: "edit", path, hunks: [{ oldText: String(args.oldtext ?? ""), newText: String(args.newtext ?? "") }] }] : null;
    case "apply_patch": {
      const text = args.input ?? args.patch;
      if (typeof text !== "string") return null;
      // 部分文件没打上时整体不算失败，返回里逐行列出「路径: 原因」
      const failed = /operations failed to be applied/.test(result) ? result.split("\n") : [];
      return parsePatch(text)
        .filter((c) => !failed.some((l) => l.startsWith(`${("from" in c && c.from) || c.path}: `)))
        .map((c) => ({ ...c, path: join(project, c.path), ...("from" in c && c.from ? { from: join(project, c.from) } : {}) }));
    }
    case "reformat_file":
    case "optimize_imports":
    case "add_missing_imports":
      if (args.mode === "diff") return null;
      return [...list(args.files), ...list(args.path)].map((f) => ({ op: "touch", path: join(project, f), note: "IDEA 整理格式 / import" }));
    case "rename_refactoring": {
      // 只分析、或有歧义没改成的不算
      if (!path || String(args.preview) === "true" || /"applied"\s*:\s*false/.test(result)) return null;
      const moved = /"renamedFile"\s*:\s*\{[^}]*"path"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(result);
      const note = `IDEA 重命名 ${args.symbolname} → ${args.newname}，引用它的其他文件没有逐个列出`;
      return [{ op: "touch", path: moved ? join(project, JSON.parse(moved[1])) : path, note }];
    }
    default:
      return null;
  }
}
