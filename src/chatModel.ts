/** Claude Code stream-json 协议的前端模型：把事件归并成可渲染的消息列表 */

export type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, any> }
  | { type: "image"; src: string };

export type Item =
  /** at：发送时间（毫秒）；steer：回答进行中插进这一轮的（不中断，Claude 在下一次工具调用前后看到） */
  | { kind: "user"; key: string; blocks: Block[]; at?: number; steer?: boolean }
  /** done：这条是一轮的最后一条回复时，这轮的结束时间和耗时（毫秒） */
  | { kind: "assistant"; key: string; messageId: string; blocks: Block[]; done?: { at: number; ms: number } }
  /** team：队友（Agent Teams）发来的消息，渲染成队友卡片；text 是给搜索/复制用的纯文字 */
  /** compact：压缩点，pre 为压缩前的 token 数，summary 为 Claude 留下的摘要 */
  | { kind: "system"; key: string; text: string; tone: "info" | "error"; team?: TeamMsg[]; compact?: { pre?: number; summary?: string } };

/** 队友发来的一条：直接说的话（message），或空闲（idle）/失败（failed）通知 */
export interface TeamMsg {
  from: string;
  color?: string;
  status: "message" | "idle" | "failed";
  /** 毫秒 */
  at?: number;
  summary?: string;
  text?: string;
  reason?: string;
}

const TEAM_MSG = /<teammate-message\b([^>]*)>([\s\S]*?)<\/teammate-message>/g;

/**
 * CLI 把队友消息塞成一条用户消息：「Another Claude session sent a message:」+ 若干 <teammate-message> + 一段英文安全提示。
 * 正文是纯文字（属性里带 summary），或 idle_notification 的 JSON（idleReason=available/failed、result、failureReason）
 */
function teamMsgs(t: string): TeamMsg[] | null {
  if (!/^(Another Claude session sent a message:|<teammate-message\b)/.test(t)) return null;
  const attr = (a: string, n: string) => new RegExp(`\\b${n}="([^"]*)"`).exec(a)?.[1];
  const msgs = [...t.matchAll(TEAM_MSG)].map(([, a, raw]): TeamMsg => {
    const body = raw.trim();
    const from = attr(a, "teammate_id") ?? "队友";
    const color = attr(a, "color");
    let j: any = null;
    try {
      if (body.startsWith("{")) j = JSON.parse(body);
    } catch {
      // 不是 JSON 就按文字显示
    }
    if (j?.type !== "idle_notification") return { from, color, status: "message", summary: attr(a, "summary"), text: body };
    const at = Date.parse(j.timestamp);
    return {
      from: j.from ?? from,
      color,
      status: j.idleReason === "failed" ? "failed" : "idle",
      at: isNaN(at) ? undefined : at,
      summary: j.summary,
      text: j.result,
      reason: j.failureReason,
    };
  });
  return msgs.length ? msgs : null;
}

/** 队友消息挨着上一张队友卡片就并进去 */
function addTeam(s: ChatState, msgs: TeamMsg[]): ChatState {
  const last = s.items[s.items.length - 1];
  const merge = last?.kind === "system" && !!last.team;
  const team = merge ? [...last.team!, ...msgs] : msgs;
  const text = team.map((m) => `${m.from}：${m.reason ?? m.summary ?? m.text ?? ""}`).join("\n");
  const item = { kind: "system" as const, key: merge ? last.key : key(), text, tone: "info" as const, team };
  return { ...s, items: merge ? [...s.items.slice(0, -1), item] : [...s.items, item] };
}

export interface ToolResult {
  text: string;
  isError: boolean;
  /** Skill 工具：CLI 随后塞进对话的技能说明（SKILL.md 正文）和技能目录 */
  skill?: SkillDoc;
  /** 子代理（Agent 工具）结束时 CLI 报的统计 */
  agent?: AgentStats;
  /** 后台子代理：结果只是「已启动」回执，真正的状态和报告看 ChatState.tasks */
  async?: boolean;
}

/**
 * 后台子代理的状态（新版 CLI 默认后台跑子代理，2.1.x 实测）：实时是 system 事件 task_started / task_progress / task_notification，
 * 历史里是排队消息（queued_command）里的 <task-notification>。status：running / completed / failed / killed，历史里没收到结束通知的是 unknown
 */
export interface AgentTask {
  status: string;
  tools?: number;
  ms?: number;
  tokens?: number;
  /** 交回主代理的报告 */
  report?: string;
}

/** CLI 塞进对话的后台任务结束通知 */
function taskNote(text: string): { id: string; task: AgentTask; summary?: string } | null {
  const t = text.trim();
  if (!t.startsWith("<task-notification>")) return null;
  const tag = (n: string) => new RegExp(`<${n}>([\\s\\S]*?)</${n}>`).exec(t)?.[1].trim();
  const num = (n: string) => (tag(n) ? Number(tag(n)) : undefined);
  const id = tag("tool-use-id");
  if (!id) return null;
  return {
    id,
    task: { status: tag("status") ?? "completed", tools: num("tool_uses"), ms: num("duration_ms"), tokens: num("subagent_tokens"), report: tag("result") },
    summary: tag("summary"),
  };
}

/** 合并任务状态：没带的字段沿用之前的 */
function withTask(s: ChatState, id: string, patch: Partial<AgentTask>): ChatState {
  const prev = s.tasks[id] ?? { status: "running" };
  const next = { ...prev, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
  return { ...s, tasks: { ...s.tasks, [id]: next } };
}

/** 结束通知：子代理的记进任务状态；后台命令等别的任务显示一行提示（不把原始 XML 当消息显示） */
function addTaskNote(s: ChatState, n: NonNullable<ReturnType<typeof taskNote>>): ChatState {
  const call = findToolUse(s, n.id);
  if (call && isAgentTool(call.name)) return withTask(s, n.id, n.task);
  return n.summary ? system(s, `后台任务结束：${n.summary}`) : s;
}

/** 一次 Agent 调用当前的状态：前台的看工具结果，后台的看任务状态 */
export function agentInfo(r?: ToolResult, t?: AgentTask) {
  const running = !r || (!!r.async && (!t || t.status === "running"));
  const failed = !running && (!!r?.isError || (!!t && !["completed", "unknown"].includes(t.status)));
  return {
    running,
    failed,
    unknown: !running && t?.status === "unknown",
    tools: t?.tools ?? r?.agent?.tools,
    ms: t?.ms ?? r?.agent?.ms,
    tokens: t?.tokens ?? r?.agent?.tokens,
    report: r?.async ? t?.report : r?.text,
  };
}

export interface AgentStats {
  tools?: number;
  ms?: number;
  tokens?: number;
}

/** CLI 随子代理结果附带的 toolUseResult（实时事件叫 tool_use_result）里取统计 */
function agentStats(r: any): AgentStats | undefined {
  if (typeof r?.totalToolUseCount !== "number") return undefined;
  return { tools: r.totalToolUseCount, ms: r.totalDurationMs, tokens: r.totalTokens };
}

/** 后台子代理启动后 Agent 工具的回执开头（2.1.x 实测） */
const ASYNC_RECEIPT = /^Async agent launched successfully/;

/** 起子代理的工具：新版 CLI 叫 Agent，老版叫 Task */
export const isAgentTool = (name: string) => name === "Agent" || name === "Task";

export interface SkillDoc {
  dir: string;
  text: string;
}

const SKILL_DOC = /^Base directory for this skill: (.+)\n/;

/** 技能说明消息（CLI 加载技能后以用户身份塞进对话）：认出来就返回目录和正文 */
function skillDoc(content: any): SkillDoc | null {
  const text = typeof content === "string" ? content : Array.isArray(content) && content.length === 1 && content[0]?.type === "text" ? String(content[0].text) : "";
  const m = SKILL_DOC.exec(text);
  return m ? { dir: m[1].trim(), text: text.slice(m[0].length).trim() } : null;
}

/** 实时说明没带工具 id 时找它属于哪个 Skill 调用：只在本轮（最后一条用户消息之后）还没有说明、没失败的 Skill 调用里找。
 *  先在全部候选（已出结果和还在等的）里按技能名对上说明目录名，唯一就是它；对不上再按完成状态兜底：
 *  已成功出结果的优先（说明紧跟在结果后面到），没有才看还在等结果的，只剩一个才挂。
 *  同一回复里并行调用多个技能、又分不清归属时不挂，卡片照常显示原始结果 */
function skillOwner(s: ChatState, doc: SkillDoc): string | null {
  const calls: { id: string; name: string }[] = [];
  for (let i = s.items.length - 1; i >= 0; i--) {
    const it = s.items[i];
    if (it.kind === "user") break;
    if (it.kind !== "assistant") continue;
    for (const b of it.blocks)
      if (b.type === "tool_use" && b.name === "Skill" && !s.results[b.id]?.skill) calls.push({ id: b.id, name: String(b.input?.skill ?? "") });
  }
  const live = calls.filter((c) => !s.results[c.id]?.isError);
  const dirName = doc.dir.replace(/\/+$/, "").split("/").pop();
  const named = live.filter((c) => c.name.split(":").pop() === dirName);
  // 名字对上的唯一一个直接是它；同名调用了几次就在这几次里按完成状态挑
  const cand = named.length ? named : live;
  const done = cand.filter((c) => s.results[c.id]);
  const pool = done.length ? done : cand;
  return pool.length === 1 ? pool[0].id : null;
}

/**
 * 技能说明挂到对应的 Skill 工具卡片上，不当成用户消息。实测（2.1.339）：历史记录里是 isMeta 并带 sourceToolUseID；
 * 实时事件只有 isSynthetic、不带工具 id（带了就用），紧跟在 Skill 结果后面到达，按 skillOwner 找归属。
 * 自己打 /技能名 时没有工具调用，实时不推这条，历史里的也没有工具 id，丢掉
 */
function attachSkill(s: ChatState, id: string | null, doc: SkillDoc, latest: boolean): ChatState {
  if (!id && latest) id = skillOwner(s, doc);
  if (!id) return s;
  return { ...s, results: { ...s.results, [id]: { ...(s.results[id] ?? { text: "", isError: false }), skill: doc } } };
}

/** 子代理（Agent 工具）的完整对话：回复照主对话的样子存，工具结果放在 ChatState.results 里 */
export interface SubAgent {
  items: Item[];
  /** 第一条消息到达的时间（毫秒），运行中计时用 */
  startedAt: number;
}

export interface PermissionRequest {
  requestId: string;
  toolName: string;
  input: Record<string, any>;
  /** 为什么问我：decision_reason 缺失时回退到 description */
  reason: string;
  /** CLI 给出的「记住这条规则」建议，选「本次会话都允许」时原样回传 */
  suggestions: unknown[] | null;
}

export interface SlashCommand {
  name: string;
  description?: string;
  argumentHint?: string;
  /** 别名：实测（2.1.339）云端同步的技能在 initialize 里叫 pdf、别名 anthropic-skills:pdf，init 的 skills 报的是别名 */
  aliases?: string[];
}

/** init 只给命令名：补进列表，但不覆盖 initialize 已经拿到的说明；是已知命令的别名就不重复列 */
function mergeCommands(cur: SlashCommand[], names: string[]): SlashCommand[] {
  const known = new Set(cur.flatMap((c) => [c.name, ...(c.aliases ?? [])]));
  return [...cur, ...names.filter((n) => !known.has(n)).map((name) => ({ name }))];
}

/** 代号或完整 id 对应的显示名（opus、claude-opus-5-6 → Opus 5.6），列表里没有就原样 */
export const modelLabel = (models: ModelOption[], id: string) =>
  models.find((m) => m.value !== "default" && (m.value === id || m.resolved === id))?.label ?? id;

export interface ModelOption {
  value: string;
  label: string;
  /** 别名（opus 等）实际指向的模型 id */
  resolved?: string;
  /** 旧型号：收在「更多模型」里 */
  more?: boolean;
  description?: string;
  efforts?: string[];
}

/**
 * CLI 原生命令的数据：-p 模式下靠控制请求（get_usage / get_context_usage / get_settings）取，
 * 不进对话记录、不占一轮、不消耗 token。usage / context 失败时为 { error }
 */
export interface NativeInfo {
  version: string | null;
  account: { email?: string; organization?: string; subscriptionType?: string; apiProvider?: string } | null;
  outputStyle: string | null;
  outputStyles: string[];
  /** 可用的子代理（内置 + ~/.claude/agents + 项目 .claude/agents） */
  agents: { name: string; description?: string; model?: string }[];
  /** 实际生效的模型和思考强度 */
  applied: { model?: string; effort?: string } | null;
  /** 云端 settings.json 里配的默认模型，没配为空；中途换模型不影响它 */
  configuredModel?: string;
  usage: Record<string, any> | null;
  context: Record<string, any> | null;
}

/** 用量：各项拿不到时为 null（如还没回复过） */
export interface Usage {
  /** 本会话累计花费（来自每轮 result 的 total_cost_usd） */
  costUsd: number | null;
  /** 当前上下文大小：最近一次回复的 输入 + 缓存写入 + 缓存命中 + 输出 */
  contextUsed: number | null;
  /** 模型的上下文窗口（来自 result.modelUsage） */
  contextWindow: number | null;
}

/** 订阅额度（速率限制）的一个窗口：CLI 以 rate_limit_event 上报，字段按宽松方式解析 */
export interface RateLimit {
  /** allowed / allowed_warning / rejected */
  status: string;
  /** 重置时间，Unix 秒 */
  resetsAt: number | null;
  /** five_hour / seven_day / seven_day_opus … */
  window: string;
  /** 已用百分比（0–100），没报告就是 null */
  usedPct: number | null;
  /** 收到这条数据的时间（毫秒），用于提示数据新旧 */
  updatedAt: number;
}

export interface ChatState {
  items: Item[];
  /** 正在流式输出、尚未收到完整 assistant 消息的文字 */
  streaming: string;
  results: Record<string, ToolResult>;
  /** Agent 工具 id → 子代理的对话 */
  subs: Record<string, SubAgent>;
  /** Agent 工具 id → 后台子代理的状态 */
  tasks: Record<string, AgentTask>;
  permissions: PermissionRequest[];
  /** 一轮对话是否在进行（进程在轮与轮之间不退出，不能拿进程存活当忙碌） */
  running: boolean;
  /** CLI 报告正在压缩上下文（自动压缩也会报） */
  compacting: boolean;
  sessionId: string | null;
  model: string | null;
  /** 可用斜杠命令：initialize 回执带说明，init 事件只有名字 */
  slashCommands: SlashCommand[];
  /** 其中哪些是技能（init 事件的 skills）。null：CLI 还没报（第一轮开始前、或 init 不带这个字段）；[] 是 CLI 明确说没有技能 */
  skills: string[] | null;
  /** initialize 回执里的可选模型；efforts 为支持的思考强度（不支持则没有） */
  models: ModelOption[];
  /** 图形版 /usage、/context、/model、/status 的数据 */
  native: NativeInfo;
  /** 云端 claude 加载的 MCP 服务器及状态（init 事件只有名字和状态，mcp_status 回执更详细） */
  mcpServers: McpServer[];
  /** 本轮可用的全部工具名（来自 init），MCP 工具形如 mcp__服务器__工具 */
  tools: string[];
  usage: Usage;
  /** 各额度窗口的最新状态，按窗口名 */
  rateLimits: Record<string, RateLimit>;
  /** 会话最后一次活动的时间（毫秒）：超过缓存有效期后，下一轮要按完整上下文重新计费 */
  lastActive: number | null;
  /** 最近的 stderr，进程异常退出时展示 */
  stderr: string[];
}

export const emptyState: ChatState = {
  items: [],
  streaming: "",
  results: {},
  subs: {},
  tasks: {},
  permissions: [],
  running: false,
  compacting: false,
  sessionId: null,
  model: null,
  slashCommands: [],
  skills: null,
  models: [],
  native: { version: null, account: null, outputStyle: null, outputStyles: [], agents: [], applied: null, usage: null, context: null },
  mcpServers: [],
  tools: [],
  usage: { costUsd: null, contextUsed: null, contextWindow: null },
  rateLimits: {},
  lastActive: null,
  stderr: [],
};

let seq = 0;
const key = () => `k${++seq}`;

/** 工具调用的一行摘要：取最能说明在做什么的参数 */
export function toolSummary(name: string, input: Record<string, any>): string {
  return (
    input.command ??
    input.file_path ??
    input.notebook_path ??
    input.pattern ??
    input.url ??
    input.query ??
    input.description ??
    input.prompt ??
    input.skill ??
    (name === "TodoWrite" ? `${input.todos?.length ?? 0} 项待办` : "")
  );
}

/** tool_result 的 content 可能是字符串，也可能是 text/image 块数组 */
function resultText(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b.type === "text" ? b.text : b.type === "image" ? "[图片]" : "")).join("\n");
}

function toBlocks(content: any): Block[] {
  if (typeof content === "string") return content.trim() ? [{ type: "text", text: content }] : [];
  const blocks: Block[] = [];
  for (const b of content ?? []) {
    if (b.type === "text" && b.text?.trim()) blocks.push({ type: "text", text: b.text });
    else if (b.type === "thinking" && b.thinking) blocks.push({ type: "thinking", text: b.thinking });
    else if (b.type === "tool_use") blocks.push({ type: "tool_use", id: b.id, name: b.name, input: b.input ?? {} });
    else if (b.type === "image" && b.source?.data)
      blocks.push({ type: "image", src: `data:${b.source.media_type};base64,${b.source.data}` });
  }
  return blocks;
}

/** 同一条 assistant 消息会按内容块分多次到达，按 message.id 合并 */
function addAssistant(items: Item[], messageId: string, blocks: Block[]): Item[] {
  const last = items[items.length - 1];
  if (last?.kind === "assistant" && last.messageId === messageId) {
    return [...items.slice(0, -1), { ...last, blocks: [...last.blocks, ...blocks] }];
  }
  return [...items, { kind: "assistant", key: key(), messageId, blocks }];
}

/** CLI 命令记录里单个标签的内容：不含任何命令类标签的开头或结尾 */
const TAG_BODY = String.raw`(?:(?!</?(?:command-|local-command-))[\s\S])*`;
/** 整条只由命令标签组成（斜杠命令记录） */
const CMD_RECORD = new RegExp(String.raw`^(?:<(command-message|command-name|command-args)>${TAG_BODY}</\1>\s*)+$`);
/** 整条就是单个提示类标签（丢弃） */
const CMD_NOTE = new RegExp(String.raw`^<(command-message|local-command-caveat)>${TAG_BODY}</\1>$`);

/** 用户消息里可能混着 tool_result（工具回传）和真正的用户输入 */
function addUser(s: ChatState, content: any, at?: number, compactSummary?: boolean, toolUseResult?: any): ChatState {
  // CLI 塞进对话的本地记录：压缩摘要挂到压缩点上，本地命令的回显丢掉、输出转成系统提示
  const text = typeof content === "string" ? content : content?.length === 1 && content[0].type === "text" ? String(content[0].text) : null;
  // 摘要/注入的记忆在不同 CLI 版本里可能是字符串、单块或多块：只看第一个文本块的开头
  // （带 tool_result 的不算，免得把工具结果一起丢了）
  const first = (
    typeof content === "string"
      ? content
      : Array.isArray(content) && !content.some((b: any) => b?.type === "tool_result")
        ? String(content.find((b: any) => b?.type === "text")?.text ?? "")
        : ""
  ).trimStart();
  if (compactSummary || /^This session is being continued from a previous conversation/.test(first)) return withSummary(s, first);
  if (first.startsWith("<system-reminder>")) return s;
  if (text !== null) {
    const t = text.trim();
    const note = taskNote(t);
    if (note) return addTaskNote(s, note);
    const team = teamMsgs(t);
    if (team) return addTeam(s, team);
    const out = /^<local-command-(stdout|stderr)>([\s\S]*)<\/local-command-\1>$/.exec(t);
    if (out) {
      const msg = out[2].trim();
      return !msg || msg === "Compacted" || msg === "(no content)" ? s : system(s, msg, out[1] === "stderr" ? "error" : "info");
    }
    // 斜杠命令存成 <command-name>/x</command-name><command-args>…：还原成用户当时打的「/x 参数」。
    // 整条只由这几个命令标签组成才算命令记录；普通消息里引用到这种标签（贴日志、XML）原样显示，不截掉前后的正文
    // 标签内容不许再出现命令标签（TAG_BODY），免得两个同名标签之间夹着的正文被当成一个标签的内容吞掉
    const isCmd = CMD_RECORD.test(t);
    const cmd = isCmd ? /<command-name>\/?([^<\s]+)<\/command-name>/.exec(t) : null;
    if (cmd) {
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1].trim();
      return addUser(s, `/${cmd[1]}${args ? ` ${args}` : ""}`, at);
    }
    if (CMD_NOTE.test(t)) return s;
    // 额度恢复后自动发的续跑指令：不是用户说的话，显示成一行提示（历史记录里也一样）
    if (t === AUTO_RESUME_PROMPT) return system(s, AUTO_RESUME_NOTE);
    if (t === MODEL_SWITCH_PROMPT) return system(s, "额度用完，已换模型从中断处继续");
  }
  const results = { ...s.results };
  if (Array.isArray(content)) {
    // toolUseResult 是整条消息的：只有一个工具结果时才对得上
    const one = content.filter((b: any) => b.type === "tool_result").length === 1;
    const agent = one ? agentStats(toolUseResult) : undefined;
    const launched = one && toolUseResult?.status === "async_launched";
    for (const b of content) {
      if (b.type !== "tool_result") continue;
      const text = resultText(b.content);
      // 后台子代理的「已启动」回执：历史瘦身后没有 toolUseResult，按 CLI 回执的固定开头认
      const async = launched || ASYNC_RECEIPT.test(text) ? true : undefined;
      // 已挂上的技能说明保留（说明先到、结果后到时不被结果盖掉）
      results[b.tool_use_id] = { text, isError: !!b.is_error, skill: results[b.tool_use_id]?.skill, agent, async };
    }
  }
  const blocks = toBlocks(Array.isArray(content) ? content.filter((b: any) => b.type !== "tool_result") : content);
  const items = blocks.length ? [...s.items, { kind: "user" as const, key: key(), blocks, at }] : s.items;
  return { ...s, results, items };
}

/** 给本轮（最后一条用户消息之后）的最后一条回复打上结束时间和耗时；本轮没有回复就不动 */
function markTurnEnd(items: Item[], at: number, ms: number): Item[] {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === "user" && !it.steer) return items;
    if (it.kind === "assistant") return [...items.slice(0, i), { ...it, done: { at, ms } }, ...items.slice(i + 1)];
  }
  return items;
}

/** 最后一条用户消息的发送时间（本轮开始时间）；插话在一轮中间，不算开始 */
export function lastUserAt(items: Item[]): number | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === "user" && !it.steer) return it.at;
  }
}

/**
 * 子代理的消息（带 parent_tool_use_id）：不进主对话，存进对应 Agent 卡片的子对话。
 * 用户消息只取工具结果：里面的文字是交给子代理的任务，抽屉里直接显示 Agent 的 prompt 参数
 */
function addSub(s: ChatState, parent: string, e: Record<string, any>, at = Date.now()): ChatState {
  const prev = s.subs[parent] ?? { items: [], startedAt: at };
  const content = e.message?.content;
  if (e.type === "assistant") {
    const items = addAssistant(prev.items, e.message?.id ?? key(), toBlocks(content));
    return { ...s, subs: { ...s.subs, [parent]: { ...prev, items } } };
  }
  const results = { ...s.results };
  for (const b of Array.isArray(content) ? content : [])
    if (b.type === "tool_result") results[b.tool_use_id] = { text: resultText(b.content), isError: !!b.is_error };
  return { ...s, results, subs: { ...s.subs, [parent]: prev } };
}

/** 云端存的子代理记录（chat_subagent 读出的行）转成子对话和它的工具结果 */
export function subFromLines(lines: Record<string, any>[]): { sub?: SubAgent; results: Record<string, ToolResult> } {
  let s = emptyState;
  for (const l of lines) s = addSub(s, "_", l, Date.parse(l.timestamp) || undefined);
  return { sub: s.subs._, results: s.results };
}

/** 子代理调过几次工具 */
export function subToolCount(sub?: SubAgent): number {
  let n = 0;
  for (const it of sub?.items ?? []) if (it.kind === "assistant") n += it.blocks.filter((b) => b.type === "tool_use").length;
  return n;
}

type ToolUse = Extract<Block, { type: "tool_use" }>;

/** 还在跑的子代理：本轮发起的（前台的还没结果、后台的还没结束），加上更早几轮发起、仍在后台跑的 */
export function runningAgents(s: ChatState): ToolUse[] {
  const out: ToolUse[] = [];
  const live = (b: Block): b is ToolUse => b.type === "tool_use" && isAgentTool(b.name) && agentInfo(s.results[b.id], s.tasks[b.id]).running;
  for (let i = s.items.length - 1; i >= 0; i--) {
    const it = s.items[i];
    if (it.kind === "user" && !it.steer) break;
    if (it.kind === "assistant") out.unshift(...it.blocks.filter(live));
  }
  for (const [id, t] of Object.entries(s.tasks)) {
    if (t.status !== "running" || out.some((b) => b.id === id)) continue;
    const b = findToolUse(s, id);
    if (b && live(b)) out.push(b);
  }
  return out;
}

/** 按 id 找 Agent 调用：主对话里找不到再到各子对话里找（子代理又起了子代理） */
export function findToolUse(s: ChatState, id: string): ToolUse | null {
  const lists = [s.items, ...Object.values(s.subs).map((x) => x.items)];
  for (const items of lists)
    for (const it of items)
      if (it.kind === "assistant") for (const b of it.blocks) if (b.type === "tool_use" && b.id === id) return b;
  return null;
}

/** 额度恢复后自动续跑发的指令：照搬 CLI 交互模式「Wait here, then continue automatically」到点后发的原文（2.1.339），让 Claude 从中断处接着做、不重做已完成的 */
export const AUTO_RESUME_PROMPT =
  "Your claude.ai usage limit has reset. Continue the task you were working on when the limit was reached; do not repeat work that is already complete.";
export const AUTO_RESUME_NOTE = "额度已恢复，自动从中断处继续";
/** 某个模型单独的周额度用完、换了别的模型立即续跑时发的指令（措辞仿照上面那句） */
export const MODEL_SWITCH_PROMPT =
  "The usage limit for the previous model was reached, so the session has switched to another model. Continue the task you were working on when the limit was reached; do not repeat work that is already complete.";

/** 自动续跑：指令发给 Claude，界面上只显示一行提示，并进入进行中状态 */
export function addAutoResume(s: ChatState, note = AUTO_RESUME_NOTE): ChatState {
  return { ...system(s, note), running: true };
}

/** 本地发出的用户消息立即上屏（CLI 不回显用户输入），并进入进行中状态 */
export function addLocalUser(s: ChatState, text: string, images: string[]): ChatState {
  const blocks: Block[] = images.map((src) => ({ type: "image", src }));
  if (text.trim()) blocks.push({ type: "text", text });
  return { ...s, running: true, items: [...s.items, { kind: "user", key: key(), blocks, at: Date.now() }] };
}

/**
 * 插话：回答进行中直接写进 stdin，CLI 不中断，把它并进正在跑的这一轮（输出流里不回显，也不多一个 result）。
 * 恰好赶上这一轮结束的会自成一轮，那一轮的回复到来时 reduce 会重新进入进行中
 */
export function addSteer(s: ChatState, text: string, images: string[]): ChatState {
  const next = addLocalUser(s, text, images);
  const last = next.items[next.items.length - 1];
  return { ...next, items: [...next.items.slice(0, -1), { ...last, steer: true } as Item] };
}

const afterCompact = (s: ChatState): ChatState => ({ ...s, usage: { ...s.usage, contextUsed: null } });

/** 插一个压缩点 */
function addCompact(s: ChatState, preTokens: unknown): ChatState {
  const pre = typeof preTokens === "number" ? preTokens : undefined;
  const k = pre ? `（压缩前约 ${Math.round(pre / 1000)}k tokens）` : "";
  const text = `上下文已压缩${k}，更早的细节 Claude 可能记不清了`;
  return { ...afterCompact(s), compacting: false, items: [...s.items, { kind: "system", key: key(), text, tone: "info", compact: { pre } }] };
}

/** 摘要在压缩点后面到（中间可能隔着别的记录）：去掉 CLI 加的头尾套话，挂到最近的压缩点上 */
function withSummary(s: ChatState, raw: string): ChatState {
  let i = s.items.length - 1;
  while (i >= 0 && !(s.items[i] as { compact?: object }).compact) i--;
  const it = s.items[i];
  if (it?.kind !== "system" || it.compact!.summary) return s;
  const summary = raw
    .replace(/^This session is being continued[^\n]*\n+(Summary:\s*)?/, "")
    .replace(/\n+If you need specific details from before compaction[\s\S]*$/, "")
    .trim();
  return { ...s, items: [...s.items.slice(0, i), { ...it, compact: { ...it.compact, summary: summary || undefined } }, ...s.items.slice(i + 1)] };
}

/** 正在压缩上下文：CLI 报了状态，或刚发出的就是 /compact */
export function isCompacting(s: ChatState): boolean {
  if (!s.running) return false;
  const last = s.items[s.items.length - 1];
  return s.compacting || (last?.kind === "user" && last.blocks.some((b) => b.type === "text" && /^\/compact(\s|$)/.test(b.text)));
}

export function system(s: ChatState, text: string, tone: "info" | "error" = "info"): ChatState {
  return { ...s, items: [...s.items, { kind: "system", key: key(), text, tone }] };
}

/** 处理一条来自云端 claude 的事件 */
export function reduce(s: ChatState, e: Record<string, any>): ChatState {
  // 子代理的 assistant / user 消息归到对应 Agent 卡片
  if ((e.type === "assistant" || e.type === "user") && e.parent_tool_use_id) {
    return addSub(s, e.parent_tool_use_id, e);
  }
  switch (e.type) {
    case "system":
      if (e.subtype === "init") {
        return {
          ...s,
          sessionId: e.session_id ?? s.sessionId,
          model: e.model ?? s.model,
          slashCommands: mergeCommands(s.slashCommands, e.slash_commands ?? []),
          skills: Array.isArray(e.skills) ? e.skills : s.skills,
          mcpServers: e.mcp_servers ? mergeServers(s.mcpServers, e.mcp_servers) : s.mcpServers,
          tools: e.tools ?? s.tools,
        };
      }
      // 压缩不产生 assistant 回复，上下文大小不会自己更新：先清空，ChatView 随即查 get_context_usage 补上实际值
      if (e.subtype === "compact_boundary") return addCompact(s, e.compact_metadata?.pre_tokens);
      if (e.subtype === "status") {
        const compacting = e.status === "compacting";
        return compacting === s.compacting ? s : { ...s, compacting };
      }
      // 后台子代理的进度：只记 Agent 调用的（后台命令也会报，记了也不显示）
      if (e.tool_use_id && (e.subtype === "task_started" || e.subtype === "task_progress" || e.subtype === "task_notification")) {
        const u = e.usage ?? {};
        return withTask(s, e.tool_use_id, {
          status: e.subtype === "task_notification" ? e.status ?? "completed" : "running",
          tools: u.tool_uses,
          ms: u.duration_ms,
          tokens: u.total_tokens,
          report: e.subtype === "task_notification" && e.summary_is_report ? e.summary : undefined,
        });
      }
      return s;
    case "stream_event": {
      // 子代理的流式片段不显示在主对话里
      if (e.parent_tool_use_id) return s;
      const ev = e.event ?? {};
      // 流式的 message_start / message_delta 带着本次回复的用量，上下文大小边回复边更新
      if (ev.type === "message_start") return withContext({ ...s, streaming: "" }, ev.message?.usage);
      if (ev.type === "message_delta") return withContext(s, ev.usage);
      if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") {
        return { ...s, streaming: s.streaming + ev.delta.text };
      }
      return s;
    }
    case "assistant":
      // 有回复就是在进行中：插话赶上上一轮结束、自成一轮时，靠这里重新进入进行中
      return withContext(
        { ...s, running: true, streaming: "", items: addAssistant(s.items, e.message?.id ?? key(), toBlocks(e.message?.content)) },
        e.message?.usage,
      );
    case "user": {
      // 只有 CLI 合成的消息（isSynthetic）才可能是技能说明；普通用户消息开头碰巧是这行字也照常显示
      const doc = e.isSynthetic === true ? skillDoc(e.message?.content) : null;
      if (doc) return attachSkill(s, e.sourceToolUseID ?? null, doc, true);
      return addUser(s, e.message?.content, undefined, e.isCompactSummary, e.tool_use_result ?? e.toolUseResult);
    }
    case "rate_limit_event": {
      const list = rateLimitsOf(e.rate_limit_info ?? {});
      if (!list.length) return s;
      return { ...s, rateLimits: { ...s.rateLimits, ...Object.fromEntries(list.map((r) => [r.window, r])) } };
    }
    case "result": {
      const usage = { ...s.usage, costUsd: e.total_cost_usd ?? s.usage.costUsd, contextWindow: contextWindowOf(e) ?? s.usage.contextWindow };
      const now = Date.now();
      const start = lastUserAt(s.items);
      const ms = typeof e.duration_ms === "number" ? e.duration_ms : start ? now - start : null;
      const items = ms !== null ? markTurnEnd(s.items, now, ms) : s.items;
      const next = { ...s, items, running: false, compacting: false, streaming: "", usage, lastActive: now };
      return e.is_error ? system(next, `本轮出错：${e.result ?? e.subtype}`, "error") : next;
    }
    case "control_request":
      if (e.request?.subtype === "can_use_tool") {
        const r = e.request;
        const req: PermissionRequest = {
          requestId: e.request_id,
          toolName: r.tool_name,
          input: r.input ?? {},
          reason: r.decision_reason || r.description || "",
          suggestions: r.permission_suggestions ?? null,
        };
        return { ...s, permissions: [...s.permissions, req] };
      }
      return s;
    case "control_cancel_request":
      return { ...s, permissions: s.permissions.filter((p) => p.requestId !== e.request_id) };
    case "control_response": {
      const native = nativeResponse(s, String(e.response?.request_id ?? ""), e.response);
      if (native) return native;
      if (e.response?.subtype === "error") {
        // 老版本 CLI 不认 initialize 时静默忽略，命令列表退回到第一轮 init 里取
        const id = String(e.response.request_id ?? "");
        // mcp_status 同理：不支持就只用 init 里的简要状态
        if (id.startsWith(INIT_PREFIX) || id.startsWith(MCP_STATUS_PREFIX)) return s;
        return system(s, `操作未生效：${e.response.error}`, "error");
      }
      // initialize 回执：还没发消息就能拿到完整命令列表（带说明）和可选模型
      const r = e.response?.response ?? {};
      const next = { ...s };
      if (Array.isArray(r.mcpServers)) next.mcpServers = r.mcpServers.map(parseServer);
      if (Array.isArray(r.commands)) {
        next.slashCommands = r.commands.map((c: any) =>
          typeof c === "string"
            ? { name: c }
            : {
                name: c.name,
                // 说明末尾的「 (user)」「 (project)」是来源标记，技能选择器另按来源分组
                description: c.descriptionEnding && c.description?.endsWith(c.descriptionEnding) ? c.description.slice(0, -c.descriptionEnding.length) : c.description,
                argumentHint: c.argumentHint,
                aliases: Array.isArray(c.aliases) ? c.aliases : undefined,
              },
        );
      }
      if (Array.isArray(r.models)) {
        next.models = r.models.map((m: any) =>
          typeof m === "string"
            ? { value: m, label: m }
            : {
                value: m.value,
                label: m.displayName ?? m.value,
                resolved: m.resolvedModel,
                more: !!m.overflow,
                description: m.description,
                efforts: m.supportsEffort && Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels : undefined,
              },
        );
      }
      if (r.claude_code_version || r.account) {
        next.native = {
          ...s.native,
          version: r.claude_code_version ?? null,
          account: r.account ?? null,
          outputStyle: r.output_style ?? null,
          outputStyles: Array.isArray(r.available_output_styles) ? r.available_output_styles : [],
          agents: Array.isArray(r.agents) ? r.agents.filter((a: any) => a?.name).map((a: any) => ({ name: a.name, description: a.description, model: a.model })) : [],
        };
      }
      return next;
    }
    case "stderr":
      return { ...s, stderr: [...s.stderr, e.text].slice(-30) };
    case "stdout":
      return system(s, e.text);
    case "exit": {
      const next = { ...s, running: false, compacting: false, streaming: "", permissions: [] };
      if (e.code === 0 || e.code === null) return next;
      const detail = s.stderr.join("\n").trim() || "（无输出）";
      return system(next, `云端 claude 异常退出（退出码 ${e.code}）：\n${detail}`, "error");
    }
    default:
      return s;
  }
}

function oneLimit(window: string, w: Record<string, any>, now: number): RateLimit | null {
  if (!w?.status) return null;
  const resets = w.resetsAt ?? null;
  const used = w.utilization ?? null;
  return {
    status: String(w.status),
    resetsAt: typeof resets === "number" ? (resets > 1e12 ? Math.round(resets / 1000) : resets) : null,
    window,
    // utilization 是 0–1 的比例
    usedPct: typeof used === "number" ? Math.round(used <= 1 ? used * 100 : used) : null,
    updatedAt: now,
  };
}

/**
 * 额度事件（rate_limit_event.rate_limit_info）：unifiedWindows 里是各窗口（five_hour / seven_day…）的已用比例、
 * 重置时间和状态；外层只有当前最关键的那个窗口。没有 unifiedWindows 的旧版本就用外层
 */
function rateLimitsOf(info: Record<string, any>): RateLimit[] {
  const now = Date.now();
  const windows = info.unifiedWindows && typeof info.unifiedWindows === "object" ? info.unifiedWindows : null;
  if (windows) {
    return Object.entries(windows)
      .map(([name, w]) => oneLimit(name, w as Record<string, any>, now))
      .filter((r): r is RateLimit => !!r);
  }
  const one = oneLimit(String(info.rateLimitType ?? "default"), info, now);
  return one ? [one] : [];
}

/** 一次回复的上下文大小：输入 + 缓存写入 + 缓存命中 + 输出 */
function contextOf(u: Record<string, any> | undefined): number | null {
  if (!u || typeof u.input_tokens !== "number") return null;
  return (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
}

function withContext(s: ChatState, u: Record<string, any> | undefined): ChatState {
  const used = contextOf(u);
  return used === null ? s : { ...s, usage: { ...s.usage, contextUsed: used } };
}

/** 主模型的上下文窗口：modelUsage 里 token 最多的那个（子代理可能用了小模型） */
function contextWindowOf(e: Record<string, any>): number | null {
  const models = Object.values(e.modelUsage ?? {}) as any[];
  if (!models.length) return null;
  const size = (m: any) => (m.inputTokens ?? 0) + (m.cacheReadInputTokens ?? 0) + (m.cacheCreationInputTokens ?? 0);
  const main = models.reduce((a, b) => (size(b) > size(a) ? b : a));
  return typeof main.contextWindow === "number" ? main.contextWindow : null;
}

/** 把会话 jsonl 的历史行转成初始状态（用于继续历史会话时回显） */
export function fromHistory(lines: Record<string, any>[]): ChatState {
  let s = emptyState;
  // 历史里没有每轮耗时：用「用户发消息」到「这轮最后一条回复」的时间差
  let turnStart: number | null = null;
  let lastReply: number | null = null;
  const endTurn = (items: Item[]) => (turnStart && lastReply ? markTurnEnd(items, lastReply, lastReply - turnStart) : items);
  for (const l of lines) {
    const t = Date.parse(l.timestamp);
    if (t > (s.lastActive ?? 0)) s = { ...s, lastActive: t };
    if (l.isSidechain) continue;
    if (l.type === "user" && l.isMeta) {
      const doc = skillDoc(l.message?.content);
      if (doc) s = attachSkill(s, l.sourceToolUseID ?? null, doc, false);
      continue;
    }
    if (l.isMeta) continue;
    if (l.type === "user") {
      const before = s.items;
      s = addUser(s, l.message?.content, t || undefined, l.isCompactSummary, l.toolUseResult);
      // 新的一轮（不是只带工具结果、也不是本地命令输出的用户行）：结算上一轮
      if (s.items.length > before.length && s.items[s.items.length - 1].kind === "user") {
        s = { ...s, items: [...endTurn(before), s.items[s.items.length - 1]] };
        turnStart = t || null;
        lastReply = null;
      }
    } else if (l.type === "attachment" && l.attachment?.type === "queued_command" && taskNote(String(l.attachment.prompt ?? ""))) {
      s = addTaskNote(s, taskNote(l.attachment.prompt)!);
    } else if (l.type === "attachment" && l.attachment?.type === "queued_command" && typeof l.attachment.prompt === "string") {
      // 回答进行中插进来的话（本应用的插话、CLI 里边跑边打的字）：属于当前这一轮，不结算
      s = { ...s, items: [...s.items, { kind: "user", key: key(), blocks: [{ type: "text", text: l.attachment.prompt }], at: t || undefined, steer: true }] };
    } else if (l.type === "system" && l.subtype === "compact_boundary") {
      // 压缩点之后若没有回复，记录里最后一条用量还是压缩前的
      s = addCompact(s, l.compactMetadata?.preTokens ?? l.preTokens);
    } else if (l.type === "assistant") {
      if (t) lastReply = t;
      // 历史里的 assistant 记录带着当时的用量，取最后一条就是继续会话时的上下文大小
      s = withContext({ ...s, items: addAssistant(s.items, l.message?.id ?? key(), toBlocks(l.message?.content)) }, l.message?.usage);
    }
  }
  // 记录里没等到结束通知的后台子代理：进程已经不在了，不知道结果，不再显示运行中
  const tasks = { ...s.tasks };
  for (const [id, r] of Object.entries(s.results)) if (r.async && !tasks[id]) tasks[id] = { status: "unknown" };
  return { ...s, tasks, items: endTurn(s.items) };
}

/** 一条消息里的纯文字（复制、搜索用） */
export function itemText(item: Item): string {
  if (item.kind === "system") return item.text;
  return item.blocks
    .map((b) => (b.type === "text" ? b.text : b.type === "tool_use" ? `${b.name} ${toolSummary(b.name, b.input)}` : ""))
    .filter(Boolean)
    .join("\n\n");
}

/** 导出成 Markdown：用户/Claude 分节，工具调用压成一行，系统提示用引用 */
export function toMarkdown(s: ChatState, title: string): string {
  const parts = [`# ${title}`, ""];
  for (const item of s.items) {
    if (item.kind === "system") {
      parts.push(`> ${item.text.replace(/\n/g, "\n> ")}`, "");
      continue;
    }
    parts.push(item.kind === "user" ? "## 用户" : "## Claude", "");
    for (const b of item.blocks) {
      if (b.type === "text") parts.push(b.text, "");
      else if (b.type === "tool_use") {
        const r = s.results[b.id];
        parts.push(`- 🔧 **${b.name}** \`${toolSummary(b.name, b.input)}\`${r?.isError ? "（失败）" : ""}`, "");
      } else if (b.type === "image") parts.push("*[图片]*", "");
    }
  }
  return parts.join("\n");
}

// ---- 粘贴的大段文字：输入框里折叠成卡片，发送时包成 <pasted_text> 拼在消息末尾 ----
// ---- 引用：输入框上方的引用卡片，发送时包成 <quoted_text> 放在消息开头 ----

/** 只按字数算：行多但字少的（几十行短日志）照常留在输入框里 */
export const isLongPaste = (t: string) => t.length > 2000;

const PASTED_RE = /<pasted_text name="([^"]*)">\n([\s\S]*?)\n<\/pasted_text>/g;
const QUOTED_RE = /<quoted_text>\n([\s\S]*?)\n<\/quoted_text>/g;
const FILE_RE = /<attached_file path="([^"]*)" \/>/g;

/** 引用放在你的话前面（像回复邮件），一段一个 */
export function withQuotes(text: string, quotes: string[]): string {
  return [...quotes.map((q) => `<quoted_text>\n${q}\n</quoted_text>`), text].filter((s) => s.trim()).join("\n\n");
}

/** 引用卡片上的一行摘要：第一行非空文字 */
export const quoteTitle = (q: string) => (q.split("\n").find((l) => l.trim()) ?? "").trim();

export const pasteName = (i: number) => `粘贴文本${i + 1}.txt`;

export const lineCount = (t: string) => t.split("\n").length;

export function withPastes(text: string, pastes: string[]): string {
  const blocks = pastes.map((p, i) => `<pasted_text name="${pasteName(i)}">\n${p}\n</pasted_text>`);
  return [text.trim() ? text : "", ...blocks].filter(Boolean).join("\n\n");
}

/** 上传到云主机的附件：消息里只带远端路径，Claude 用 Read 读 */
export function withFiles(text: string, files: string[]): string {
  return [text.trim() ? text : "", ...files.map((p) => `<attached_file path="${p}" />`)].filter(Boolean).join("\n\n");
}

/** 展示用文件名：远端路径的最后一段，去掉上传时加的时间戳前缀 */
export const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1).replace(/^\d{13}-/, "");

/** 拆成正文、粘贴块、引用和附件，用于渲染卡片、重新编辑 */
export function splitPastes(text: string): { text: string; pastes: { name: string; body: string }[]; quotes: string[]; files: string[] } {
  const pastes: { name: string; body: string }[] = [];
  const quotes: string[] = [];
  const files: string[] = [];
  const rest = text
    .replace(QUOTED_RE, (_, body) => (quotes.push(body), ""))
    .replace(PASTED_RE, (_, name, body) => (pastes.push({ name, body }), ""))
    .replace(FILE_RE, (_, path) => (files.push(path), ""))
    .trim();
  return { text: rest, pastes, quotes, files };
}

/** 一行展示用：粘贴块压成「📄 文件名」，引用压成「❝ 第一行」，附件压成「📎 文件名」 */
export const collapsePastes = (text: string) =>
  text
    .replace(QUOTED_RE, (_, body) => `❝ ${quoteTitle(body)}`)
    .replace(PASTED_RE, (_, name) => `📄 ${name}`)
    .replace(FILE_RE, (_, path) => `📎 ${fileName(path)}`);

/** 复制用：去掉标记，粘贴的留原文，引用换成 Markdown 引用，附件留路径 */
export const unwrapPastes = (text: string) =>
  text
    .replace(QUOTED_RE, (_, body: string) => body.split("\n").map((l) => `> ${l}`).join("\n"))
    .replace(PASTED_RE, (_, __, body) => body)
    .replace(FILE_RE, (_, path) => path);

// ---- 发往云端的消息 ----

export function userMessage(text: string, images: string[], sessionId: string | null) {
  const content: any[] = images.map((src) => {
    const [head, data] = src.split(",");
    return { type: "image", source: { type: "base64", media_type: head.slice(5, head.indexOf(";")), data } };
  });
  if (text.trim()) content.push({ type: "text", text });
  return { type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: sessionId ?? "" };
}

export function permissionReply(req: PermissionRequest, decision: "allow" | "always" | "deny") {
  const response =
    decision === "deny"
      ? { behavior: "deny", message: "用户拒绝了这次操作" }
      : {
          behavior: "allow",
          updatedInput: req.input,
          ...(decision === "always" && req.suggestions ? { updatedPermissions: req.suggestions } : {}),
        };
  return { type: "control_response", response: { subtype: "success", request_id: req.requestId, response } };
}

/** 允许并替换工具参数：AskUserQuestion 的答案就是放在 updatedInput.answers 里回传的 */
export function permissionAllow(req: PermissionRequest, updatedInput: Record<string, any>) {
  return {
    type: "control_response",
    response: { subtype: "success", request_id: req.requestId, response: { behavior: "allow", updatedInput } },
  };
}

/** 拒绝并把理由告诉 Claude（如计划的修改意见） */
export function permissionDeny(req: PermissionRequest, message: string) {
  return {
    type: "control_response",
    response: { subtype: "success", request_id: req.requestId, response: { behavior: "deny", message } },
  };
}

export function controlRequest(request: Record<string, any>) {
  return { type: "control_request", request_id: crypto.randomUUID(), request };
}

const INIT_PREFIX = "init-";
const MCP_STATUS_PREFIX = "mcp-status-";
export const MCP_ACTION_PREFIX = "mcp-act-";

export interface McpServer {
  name: string;
  /** connected / failed / needs-auth / pending / disabled */
  status: string;
  error?: string;
  /** 配置来源：user / project / local 等 */
  scope?: string;
  version?: string;
  tools?: string[];
}

function parseServer(m: any): McpServer {
  return {
    name: m.name,
    status: m.status,
    error: m.error || undefined,
    scope: m.scope ?? m.config?.scope,
    version: m.serverInfo?.version,
    tools: Array.isArray(m.tools) ? m.tools.map((t: any) => (typeof t === "string" ? t : t.name)) : undefined,
  };
}

/** init 只带名字和状态，保留 mcp_status 拿到的其余字段 */
function mergeServers(prev: McpServer[], list: any[]): McpServer[] {
  return list.map((m) => ({ ...prev.find((p) => p.name === m.name), ...parseServer(m) }));
}

/** 查询 MCP 服务器详细状态（对应 Agent SDK 的 mcpServerStatus） */
export function mcpStatusRequest() {
  return { type: "control_request", request_id: MCP_STATUS_PREFIX + crypto.randomUUID(), request: { subtype: "mcp_status" } };
}

/** 重连 / 启停某个 MCP 服务器；成功后调用方再查一次状态 */
export function mcpActionRequest(serverName: string, enabled?: boolean) {
  const request = enabled === undefined ? { subtype: "mcp_reconnect", serverName } : { subtype: "mcp_toggle", serverName, enabled };
  return { type: "control_request", request_id: MCP_ACTION_PREFIX + crypto.randomUUID(), request };
}

/** 某个服务器提供的工具：优先用 mcp_status 的列表，否则按工具名前缀 mcp__服务器__ 从 init 里筛 */
export function serverTools(server: McpServer, tools: string[]): string[] {
  if (server.tools) return server.tools;
  const prefix = `mcp__${server.name.replace(/[^a-zA-Z0-9_-]/g, "_")}__`;
  return tools.filter((t) => t.startsWith(prefix)).map((t) => t.slice(prefix.length));
}

// ---- 原生命令（/usage /context /model /effort）的控制请求 ----

const USAGE_PREFIX = "usage-";
const CONTEXT_PREFIX = "ctx-";
const SETTINGS_PREFIX = "settings-";
export const FLAGS_PREFIX = "flags-";

const request = (prefix: string, req: Record<string, any>) => ({ type: "control_request", request_id: prefix + crypto.randomUUID(), request: req });
/** 订阅额度、本会话花费、近 24 小时 / 7 天的用量构成和建议（即 /usage） */
export const usageRequest = () => request(USAGE_PREFIX, { subtype: "get_usage" });
/** 上下文按类别的占用（即 /context） */
export const contextRequest = () => request(CONTEXT_PREFIX, { subtype: "get_context_usage" });
/** 实际生效的设置：applied 里有模型和思考强度 */
export const settingsRequest = () => request(SETTINGS_PREFIX, { subtype: "get_settings" });
/** 会话级设置（思考强度 effortLevel、输出风格 outputStyle）：CLI 没有单独的 set_effort 等请求，只对当前进程生效 */
export const flagsRequest = (settings: Record<string, string>) => request(FLAGS_PREFIX, { subtype: "apply_flag_settings", settings });

const USAGE_WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"];

/** get_usage 里的各窗口换成状态栏的额度格式：utilization 已经是 0–100，resets_at 是 ISO 时间 */
function usageLimits(u: Record<string, any>): Record<string, RateLimit> {
  const now = Date.now();
  const out: Record<string, RateLimit> = {};
  for (const w of USAGE_WINDOWS) {
    const r = u.rate_limits?.[w];
    if (typeof r?.utilization !== "number") continue;
    const t = r.resets_at ? Date.parse(r.resets_at) : NaN;
    out[w] = {
      window: w,
      status: r.locked_reason || r.utilization >= 100 ? "rejected" : "allowed",
      usedPct: Math.round(r.utilization),
      resetsAt: isNaN(t) ? null : Math.round(t / 1000),
      updatedAt: now,
    };
  }
  return out;
}

/**
 * 面板数据收到回执：面板正在等某次刷新（stale 是那次的请求 id）而来的是别的请求的回执时，
 * 成功的只换数据、仍标着在等；失败的不覆盖。等的那次到了才整体替换
 */
function settle(old: Record<string, any> | null, id: string, ok: boolean, data: Record<string, any>) {
  if (!old?.stale || old.stale === id) return data;
  return ok ? { ...data, stale: old.stale } : old;
}

/** 原生命令请求的回执；不是这几类返回 null */
function nativeResponse(s: ChatState, id: string, resp: any): ChatState | null {
  const ok = resp?.subtype !== "error";
  const data = ok ? (resp?.response ?? {}) : { error: String(resp?.error ?? "请求失败") };
  if (id.startsWith(USAGE_PREFIX)) {
    return { ...s, native: { ...s.native, usage: settle(s.native.usage, id, ok, data) }, rateLimits: ok ? { ...s.rateLimits, ...usageLimits(data) } : s.rateLimits };
  }
  if (id.startsWith(CONTEXT_PREFIX)) {
    // 顺便补上窗口大小；新会话还没回复时，用它的估算代替预估值
    const usage = ok ? { ...s.usage, contextWindow: data.maxTokens ?? s.usage.contextWindow, contextUsed: s.usage.contextUsed ?? data.totalTokens ?? null } : s.usage;
    return { ...s, native: { ...s.native, context: settle(s.native.context, id, ok, data) }, usage };
  }
  if (id.startsWith(SETTINGS_PREFIX)) {
    if (!ok) return s;
    return { ...s, native: { ...s.native, applied: data.applied ?? null, configuredModel: data.effective?.model, outputStyle: data.effective?.outputStyle ?? s.native.outputStyle } };
  }
  if (id.startsWith(FLAGS_PREFIX)) return ok ? s : system(s, `设置未生效：${data.error}`, "error");
  return null;
}

/** 启动后的 initialize 请求：id 带固定前缀，失败时能认出来并忽略 */
export function initializeRequest() {
  return { type: "control_request", request_id: INIT_PREFIX + crypto.randomUUID(), request: { subtype: "initialize" } };
}
