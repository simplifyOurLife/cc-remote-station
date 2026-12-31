/** 终端里跑的命令行 Claude 的运行状态。两个来源：
 *  1. 普通终端：OSC 7501（Program Status Protocol）。CLI（2.1.295 起）启动时发 `7501;?` 询问，
 *     终端回同样的序列，它之后就自己上报 `7501;state=…:kind=…:msg=…`
 *  2. tmux：询问会被 tmux 吞掉，改由远端的监视脚本读 CLI 登记的状态，经窗口标题带出来
 *     （`ccws7501;状态;原因`，见 terminal.rs 的 TMUX_WATCH） */

type State = "idle" | "working" | "blocked" | "done" | "error";
const STATES: readonly string[] = ["idle", "working", "blocked", "done", "error"];

/** 应答询问，表示支持状态上报 */
export const STATUS_REPLY = "\x1b]7501;?\x1b\\";
/** 协议规定一条上报的上限 */
const MAX_REPORT = 4096;
/** 通知里原因的最大长度 */
const MAX_MSG = 120;

const TITLE_PREFIX = "ccws7501;";
/** 用户自己开了 tmux 的 set-titles 时，他的标题接在状态后面 */
const TITLE_SEP = "␞";

function decodeText(b64: string) {
  try {
    const text = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
    const line = text.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
    return line.length > MAX_MSG ? `${line.slice(0, MAX_MSG)}…` : line;
  } catch {
    return "";
  }
}

const DONE = "Claude 已完成本轮回复";
function blockedText(kind?: string, msg = "") {
  if (kind === "question") return "Claude 在等你回答";
  const what = msg.replace(/^approve /, "");
  if (kind === "permission") return what ? `Claude 等待审批：${what}` : "Claude 等待审批";
  return what ? `Claude 在等你处理：${what}` : "Claude 在等你处理";
}

export class CliStatus {
  /** 每条记录的状态，键为上报的 id，"" 为程序本身 */
  private records = new Map<string, State>();
  /** tmux 上一次的状态；还没收到过为 null（刚接上时只认现状，不当成刚发生） */
  private tmux: string | null = null;

  /** 有事要告诉用户时调 notify；running / needs 变化时调 onState */
  constructor(
    private notify: (text: string) => void,
    private onState: (running: boolean, needs: boolean) => void,
  ) {}

  /** 正在接收上报：CLI 的响铃说的是同一件事，不用再提醒一遍 */
  get active() {
    return this.records.size > 0;
  }

  /** 连接断开、程序退出 */
  reset() {
    this.records.clear();
    this.tmux = null;
    this.emit();
  }

  private emit() {
    const all = [...this.records.values()];
    const needs = all.includes("blocked");
    this.onState(needs || all.includes("working"), needs);
  }

  /** OSC 7501 的内容（不含询问） */
  report(data: string) {
    if (data.length > MAX_REPORT) return;
    const f: Record<string, string> = {};
    for (const pair of data.split(":")) {
      const eq = pair.indexOf("=");
      if (eq > 0) f[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    const id = f.id ?? "";
    if (f.state === "clear") {
      for (const k of [...this.records.keys()]) if (!id || k === id || k.startsWith(`${id}/`)) this.records.delete(k);
      return this.emit();
    }
    if (!STATES.includes(f.state)) return;
    const state = f.state as State;
    const before = this.records.get(id);
    this.records.set(id, state);
    this.emit();
    if (state === before) return;
    if (state === "blocked") this.notify(blockedText(f.kind, decodeText(f.msg ?? "")));
    // 子任务完成不算这一轮完成
    else if (!id && state === "done") this.notify(DONE);
    else if (!id && state === "error") this.notify("Claude 本轮出错");
  }

  /** 处理窗口标题：带 tmux 状态的取走状态，返回剩下的标题；没有要显示的标题为 null */
  title(title: string): string | null {
    if (!title.startsWith(TITLE_PREFIX)) return title;
    const sep = title.indexOf(TITLE_SEP);
    this.tmuxStatus(title.slice(TITLE_PREFIX.length, sep < 0 ? undefined : sep));
    return sep < 0 ? null : title.slice(sep + TITLE_SEP.length);
  }

  private tmuxStatus(value: string) {
    if (value === this.tmux) return;
    const split = value.indexOf(";");
    const status = split < 0 ? value : value.slice(0, split);
    const why = split < 0 ? "" : value.slice(split + 1);
    const last = this.tmux?.split(";")[0];
    this.tmux = value;
    this.records.clear();
    if (status) this.records.set("", status === "waiting" ? "blocked" : status === "busy" ? "working" : "idle");
    this.emit();
    if (last === undefined || status === last) return;
    if (status === "waiting") this.notify(blockedText(/permission/.test(why) ? "permission" : undefined));
    // 每秒看一次，批准后很快做完的会直接从等待变空闲，也算完成
    else if (status === "idle" && (last === "busy" || last === "waiting")) this.notify(DONE);
  }
}
