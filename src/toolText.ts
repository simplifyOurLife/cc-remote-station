/** 工具调用的人话说法（简约主题）：云端工具和经 MCP 用的本机工具统一成「编辑 a.ts」「运行 3 条命令」 */
import { agentLabel } from "./SubAgentPanel";
import { toolSummary } from "./chatModel";
import { ideaChanges } from "./ideaTools";
import { count, lines } from "./review";

/** 动作 → 单条的动词、汇总时的说法；files 表示汇总按不同文件数算 */
const ACTS = {
  run: { verb: "运行", sum: (n: number) => `运行 ${n} 条命令` },
  read: { verb: "读取", sum: (n: number) => `读取 ${n} 个文件`, files: true },
  write: { verb: "写入", sum: (n: number) => `写入 ${n} 个文件`, files: true },
  edit: { verb: "编辑", sum: (n: number) => `编辑 ${n} 个文件`, files: true },
  delete: { verb: "删除", sum: (n: number) => `删除 ${n} 个文件`, files: true },
  move: { verb: "移动", sum: (n: number) => `移动 ${n} 个文件` },
  mkdir: { verb: "新建目录", sum: (n: number) => `新建 ${n} 个目录` },
  list: { verb: "查看目录", sum: (n: number) => `查看 ${n} 个目录`, files: true },
  view: { verb: "查看图片", sum: (n: number) => `查看 ${n} 张图片`, files: true },
  search: { verb: "搜索", sum: (n: number) => `搜索 ${n} 次` },
  output: { verb: "查看命令输出", sum: (n: number) => `查看 ${n} 次命令输出` },
  fetch: { verb: "读网页", sum: (n: number) => `读 ${n} 个网页` },
  web: { verb: "搜网页", sum: (n: number) => `搜网页 ${n} 次` },
  agent: { verb: "子代理", sum: (n: number) => `启动 ${n} 个子代理` },
  skill: { verb: "技能", sum: (n: number) => `使用 ${n} 个技能` },
  find: { verb: "查找工具", sum: (n: number) => `查找工具 ${n} 次` },
  todo: { verb: "待办", sum: (n: number) => `更新待办 ${n} 次` },
  other: { verb: "调用", sum: (n: number) => `调用其他工具 ${n} 次` },
} satisfies Record<string, { verb: string; sum: (n: number) => string; files?: boolean }>;
type Act = keyof typeof ACTS;

const CLOUD: Record<string, Act> = {
  Bash: "run",
  Read: "read",
  Write: "write",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Glob: "search",
  Grep: "search",
  BashOutput: "output",
  TaskOutput: "output",
  WebFetch: "fetch",
  WebSearch: "web",
  Task: "agent",
  Agent: "agent",
  Skill: "skill",
  ToolSearch: "find",
  TodoWrite: "todo",
};
/** 内置的本机工具；服务器名用户能改，按工具名认 */
const LOCAL: Record<string, Act> = {
  run_command: "run",
  read_file: "read",
  write_file: "write",
  edit_file: "edit",
  delete_file: "delete",
  move_file: "move",
  create_directory: "mkdir",
  list_directory: "list",
  view_image: "view",
  search_files: "search",
  command_output: "output",
};

export interface TextEdit {
  oldText: string;
  newText: string;
}

export interface CallText {
  act: Act;
  verb: string;
  /** 对象：文件名、命令、搜索词；完整内容放 full，悬停看 */
  target: string;
  full: string;
  /** 涉及的文件 */
  paths: string[];
  /** 改动片段（画红绿差异）、整份写入的内容 */
  edits: TextEdit[];
  written: string | null;
  add: number;
  del: number;
}

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
const str = (v: unknown) => (typeof v === "string" ? v : "");

function build(name: string, input: Record<string, any>): CallText {
  const mcp = name.startsWith("mcp__");
  const tool = mcp ? name.slice(name.lastIndexOf("__") + 2) : name;
  let act: Act = (mcp ? LOCAL : CLOUD)[tool] ?? "other";
  const path = str(input.path ?? input.file_path ?? input.notebook_path);
  let paths = path ? [path] : [];
  const edits: TextEdit[] = [];
  let written: string | null = null;
  let add = 0;
  let del = 0;
  const addEdit = (oldText: string, newText: string, stat = count(oldText, newText)) => {
    edits.push({ oldText, newText });
    add += stat[0];
    del += stat[1];
  };
  const addWrite = (text: string) => {
    written = text;
    add += lines(text);
  };

  if (tool === "NotebookEdit") addEdit("", str(input.new_source));
  else if (act === "edit") for (const e of Array.isArray(input.edits) ? input.edits : [input]) addEdit(str(e?.old_string), str(e?.new_string));
  else if (act === "write") addWrite(str(input.content));
  else if (act === "other" && mcp) {
    // IDEA 的改文件、跑命令工具
    const idea = ideaChanges(tool, input, "");
    if (idea === "command") act = "run";
    else if (idea?.length) {
      act = idea.every((c) => c.op === "write") ? "write" : idea.every((c) => c.op === "delete") ? "delete" : "edit";
      paths = idea.map((c) => c.path);
      for (const c of idea) {
        if (c.op === "edit") for (const h of c.hunks) addEdit(h.oldText, h.newText, h.stat);
        // 一次改多个文件时，新建的也当差异画，才看得全
        else if (c.op === "write") idea.length > 1 ? addEdit("", c.text, [lines(c.text), 0]) : addWrite(c.text);
      }
    }
  }

  let full: string;
  let target: string;
  if (act === "move") {
    full = `${str(input.from)} → ${str(input.to)}`;
    target = `${baseName(str(input.from))} → ${baseName(str(input.to))}`;
  } else if (act === "search") {
    const what = str(input.regex ?? input.pattern) || str(input.glob);
    full = [what, path].filter(Boolean).join("\n");
    target = [what, path && baseName(path)].filter(Boolean).join(" · ");
  } else if (act === "agent") full = target = agentLabel(input);
  else if (paths.length) {
    full = paths.join("\n");
    target = [...new Set(paths.map(baseName))].join("、");
  } else if (act === "output" || act === "todo") full = target = act === "todo" ? toolSummary(name, input) : "";
  else {
    full = str(toolSummary(name, input));
    target = full.trim().split("\n")[0];
    if (act === "other") target = [mcp ? name.slice(5).replace("__", " · ") : name, target].filter(Boolean).join("  ");
  }
  return { act, verb: ACTS[act].verb, target, full, paths, edits, written, add, del };
}

const cache = new WeakMap<object, CallText>();
/** 一次调用怎么说。参数对象不会变，算一次记住（对话流式更新时会反复渲染） */
export function callText(name: string, input: Record<string, any>): CallText {
  let t = cache.get(input);
  if (!t) cache.set(input, (t = build(name, input)));
  return t;
}

/** 一组调用的汇总：「写入 1 个文件，运行 3 条命令」，按第一次出现的顺序 */
export function groupText(calls: { name: string; input: Record<string, any> }[]): string {
  const byAct = new Map<Act, string[]>();
  for (const c of calls) {
    const t = callText(c.name, c.input);
    const files = "files" in ACTS[t.act] && t.paths.length;
    byAct.set(t.act, [...(byAct.get(t.act) ?? []), ...(files ? t.paths : [`#${byAct.get(t.act)?.length ?? 0}`])]);
  }
  return [...byAct].map(([act, keys]) => ACTS[act].sum(new Set(keys.map((k) => k.replace(/\\/g, "/"))).size)).join("，");
}
