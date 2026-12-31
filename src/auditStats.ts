import type { Entry } from "./ActivityPanel";
import { localDay } from "./DayPicker";

/** 跳到「操作审计」时带的筛选 */
export interface AuditJump {
  query?: string;
  /** 只看归到这几类的命令（commandHead），和「常用命令」的次数对得上 */
  commands?: string[];
  /** 只看这个文件的记录；big 时只看「大文件读取」算进去的，否则只看「常动文件」算进去的 */
  file?: { path: string; big?: boolean };
  host?: string;
  status?: "" | "ok" | "fail";
}

export interface ToolStat {
  tool: string;
  count: number;
  failed: number;
  /** 耗时中位数、第 95 百分位（毫秒） */
  p50: number;
  p95: number;
  bytes: number;
}
export interface Bucket {
  /** 横轴标签：14 时 / 12-27 */
  label: string;
  ok: number;
  failed: number;
}
export interface Ranked {
  key: string;
  count: number;
  /** 行尾显示的数，缺省为次数 */
  value?: string;
  /** 行尾的补充说明 */
  note: string;
  jump: AuditJump;
}
export interface Hint {
  text: string;
  detail: string;
  jump: AuditJump;
}
export interface AuditStats {
  total: number;
  failed: number;
  commands: number;
  changedFiles: number;
  /** 返回给 Claude 的文字总量，不含图片 */
  bytes: number;
  trend: Bucket[];
  tools: ToolStat[];
  commandTop: Ranked[];
  fileTop: Ranked[];
  errorTop: Ranked[];
  /** 单次返回超过 BIG_READ 的文件读取，按返回总量排；bigShare 是它们占全部返回的比例 */
  bigTop: Ranked[];
  bigShare: number;
  hints: Hint[];
}

export const BIG_READ = 20_000;
export const percent = (part: number, total: number) => (total ? `${((part / total) * 100).toFixed(1)}%` : "0%");
export const sizeText = (b: number) => (b >= 1 << 20 ? `${(b / (1 << 20)).toFixed(1)} MB` : b >= 1024 ? `${(b / 1024).toFixed(0)} KB` : `${b} B`);

const TOP = 8;
const CHANGES = new Set(["write_file", "edit_file", "delete_file", "move_file"]);
const READS = new Set(["read_file", "view_image"]);
/** 这些程序的第一个参数是子命令，一起算才看得出在干什么 */
const WITH_SUB = new Set(["git", "gh", "npm", "npx", "pnpm", "yarn", "cargo", "docker", "kubectl", "dotnet", "go", "pip"]);
/** 有专用工具可用的命令 */
const SHELL_READS = new Set(["type", "cat", "more", "head", "tail", "dir", "ls", "find", "findstr", "grep"]);

/** 命令归类：「cd x && git status -sb」→「git status」 */
export function commandHead(command: string): string {
  const s = command.replace(/^\s*cd\s+[^&]*&&\s*/i, "").trim();
  const m = /^(?:"([^"]+)"|(\S+))\s*(\S*)/.exec(s);
  if (!m) return "";
  const program = (m[1] ?? m[2])
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(exe|cmd|bat)$/i, "")
    .toLowerCase();
  return WITH_SUB.has(program) && /^[a-z][\w:-]*$/i.test(m[3]) ? `${program} ${m[3]}` : program;
}

const arg = (e: Entry, k: string) => {
  const v = (e.args as Record<string, unknown> | null)?.[k];
  return typeof v === "string" ? v : "";
};
/** 这条记录执行的命令归到哪一类；不是内置的 run_command 为空 */
export const headOf = (e: Entry) => (e.tool === "run_command" ? commandHead(arg(e, "command")) : "");

/** 返回给 Claude 的文字量，图片不算 */
const textBytes = (e: Entry) => (e.tool === "view_image" ? 0 : (e.bytes ?? 0));
const pathOf = (e: Entry) => arg(e, "path") || arg(e, "from");
/** Windows 路径不分大小写，斜杠两种写法都有 */
const samePath = (path: string) => path.replace(/\//g, "\\").toLowerCase();
/** 「常动文件」算进去的：成功的读、写、移动 */
const isTouch = (e: Entry) => e.ok && (CHANGES.has(e.tool) || READS.has(e.tool));
/** 「大文件读取」算进去的：成功、单次返回超过 BIG_READ 的 read_file */
const isBigRead = (e: Entry) => e.ok && e.tool === "read_file" && textBytes(e) > BIG_READ;
/** 从榜单跳过来的文件筛选：和榜单用同样的条件，条数才对得上 */
export const matchFile = (e: Entry, f: NonNullable<AuditJump["file"]>) => (f.big ? isBigRead(e) : isTouch(e)) && samePath(pathOf(e)) === samePath(f.path);

/** 失败原因归类：去掉路径、引号里的内容和数字，只留说法相同的部分 */
export function errorKey(error: string): string {
  return error
    .split("\n")[0]
    .replace(/「[^」]*」|"[^"]*"|`[^`]*`/g, "…")
    .replace(/(?:[a-z]:|\[[^\]]+\])[\\/][^\s：，,;；）)]*/gi, "…")
    .replace(/\d+/g, "…")
    .replace(/…(?:[\s.:]*…)+/g, "…")
    .trim();
}

const longest = (parts: string[]) => parts.reduce((a, b) => (b.trim().length > a.length ? b.trim() : a), "");
const percentile = (sorted: number[], p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0;

function group<T>(list: T[], key: (x: T) => string): [string, T[]][] {
  const map = new Map<string, T[]>();
  for (const x of list) {
    const k = key(x);
    if (!k) continue;
    const got = map.get(k);
    if (got) got.push(x);
    else map.set(k, [x]);
  }
  return [...map.entries()].sort((a, b) => b[1].length - a[1].length);
}

/** 单日按小时，多日按天；中间没有调用的也占一格。days 为 null 表示从最早一条算起 */
function trendOf(list: Entry[], hourly: boolean, days: number | null): Bucket[] {
  const at = (e: Entry) => (hourly ? String(new Date(e.ts).getHours()) : localDay(new Date(e.ts)));
  const keys: { key: string; label: string }[] = [];
  if (hourly) for (let h = 0; h < 24; h++) keys.push({ key: String(h), label: `${h} 时` });
  else {
    const first = list.reduce((m, e) => (at(e) < m ? at(e) : m), localDay(new Date()));
    const d = new Date();
    for (let i = 0; days ? i < days : i === 0 || keys[0].key > first; i++) {
      const key = localDay(d);
      keys.unshift({ key, label: key.slice(5) });
      d.setDate(d.getDate() - 1);
    }
  }
  const buckets = new Map(keys.map(({ key, label }) => [key, { label, ok: 0, failed: 0 }]));
  for (const e of list) {
    const b = buckets.get(at(e));
    if (b) b[e.ok ? "ok" : "failed"]++;
  }
  return [...buckets.values()];
}

/** list 只含内置工具的记录 */
export function auditStats(list: Entry[], hourly: boolean, days: number | null): AuditStats {
  const sum = (l: Entry[]) => l.reduce((n, e) => n + textBytes(e), 0);
  const failedOf = (l: Entry[]) => l.filter((e) => !e.ok).length;

  const tools = group(list, (e) => e.tool).map(([tool, l]) => {
    const ms = l.map((e) => e.ms).sort((a, b) => a - b);
    return {
      tool,
      count: l.length,
      failed: failedOf(l),
      p50: percentile(ms, 0.5),
      p95: percentile(ms, 0.95),
      bytes: sum(l),
    };
  });

  const commands = list.filter((e) => e.tool === "run_command");
  const commandTop = group(commands, headOf)
    .slice(0, TOP)
    .map(([key, l]) => ({ key, count: l.length, note: failedOf(l) ? `失败 ${failedOf(l)}` : "", jump: { commands: [key] } }));

  const files = group(list.filter(isTouch), (e) => samePath(pathOf(e)));
  const fileTop = files.slice(0, TOP).map(([, l]) => {
    const path = pathOf(l[0]);
    const changed = l.filter((e) => CHANGES.has(e.tool)).length;
    return { key: path, count: l.length, note: `读 ${l.length - changed} · 改 ${changed}`, jump: { file: { path } } };
  });

  const errorTop = group(
    list.filter((e) => !e.ok && e.error),
    (e) => errorKey(e.error!),
  )
    .slice(0, TOP)
    .map(([key, l]) => ({
      key,
      count: l.length,
      note: [...new Set(l.map((e) => e.tool))].join("、"),
      jump: { query: longest(key.split("…")), status: "fail" as const },
    }));

  const hints: Hint[] = [];
  for (const t of tools)
    if (t.count >= 10 && t.failed / t.count >= 0.2)
      hints.push({
        text: `${t.tool} 失败偏多：${t.count} 次里失败 ${t.failed} 次`,
        detail: "看看下面的失败原因，常见的是目录没开放、命令被拒绝，或要改的内容对不上。",
        jump: { query: t.tool, status: "fail" },
      });
  const shell = commands.filter((e) => SHELL_READS.has(headOf(e)));
  if (shell.length >= 5)
    hints.push({
      text: `${shell.length} 次用命令读文件或查找`,
      detail: "内置的读取、搜索工具输出更精简。可以在 CLAUDE.md 里提醒 Claude 优先用专用工具。",
      jump: { commands: [...new Set(shell.map(headOf))] },
    });
  const bytes = sum(list);
  // 重复读不提醒：记录里分不出是子代理各读一遍、压缩后重读还是真浪费，实测几乎全是前两种。
  // 截断占返回内容不多的也不提醒：省不出多少
  const capped = list.filter((e) => e.capped);
  if (capped.length >= 5 && sum(capped) >= bytes * 0.1) {
    const [tool, l] = group(capped, (e) => e.tool)[0];
    hints.push({
      text: `${capped.length} 次返回内容太长被截断，占返回内容的 ${percent(sum(capped), bytes)}`,
      detail: `最多的是 ${tool}（${l.length} 次）。超出的部分没有发给 Claude，但每次都到了上限，缩小读取或搜索范围会更省。`,
      jump: { query: tool },
    });
  }

  const big = list.filter(isBigRead);
  const bigTop = group(big, (e) => samePath(pathOf(e)))
    .sort((a, b) => sum(b[1]) - sum(a[1]))
    .slice(0, TOP)
    .map(([, l]) => {
      const path = pathOf(l[0]);
      return { key: path, count: l.length, value: percent(sum(l), bytes), note: `${l.length} 次 · ${sizeText(sum(l))}`, jump: { file: { path, big: true } } };
    });

  return {
    total: list.length,
    failed: failedOf(list),
    commands: commands.length,
    changedFiles: files.filter(([, l]) => l.some((e) => CHANGES.has(e.tool))).length,
    bytes,
    bigTop,
    bigShare: bytes ? sum(big) / bytes : 0,
    trend: trendOf(list, hourly, days),
    tools,
    commandTop,
    fileTop,
    errorTop,
    hints,
  };
}
