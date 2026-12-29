import { useContext, useState } from "react";
import { Caret, Glyph } from "./LineIcon";
import { agentInfo, isAgentTool, toolSummary } from "./chatModel";
import type { AgentTask, PermissionRequest, SubAgent, ToolResult } from "./chatModel";
import { FileLinkContext, PreviewTarget } from "./fileLinks";
import { kbd } from "./platform";
import { count } from "./review";
import { SKILL_ICON, SkillCardBody } from "./Skills";
import { AgentProgress, agentLabel, SubAgentContext } from "./SubAgentPanel";
import { useMinimal } from "./theme";
import { callText } from "./toolText";

const ICONS: Record<string, string> = {
  Bash: "❯",
  Read: "📄",
  Write: "✎",
  Edit: "✎",
  MultiEdit: "✎",
  Glob: "⌕",
  Grep: "⌕",
  WebFetch: "🌐",
  WebSearch: "🌐",
  TodoWrite: "☑",
  Task: "✦",
  Agent: "✦",
  Skill: SKILL_ICON,
};

function icon(name: string) {
  if (name.startsWith("mcp__")) return "⧉";
  return ICONS[name] ?? "⚙";
}

/** 右侧状态标：霓虹是 RUN / ERR / OK，简约只在运行中、失败时显示 */
export function ToolStatus({ status, unknown, title }: { status: "pending" | "error" | "ok"; unknown?: boolean; title?: string }) {
  const minimal = useMinimal();
  if (minimal && status === "ok" && !unknown) return null;
  const text = unknown ? "?" : status === "pending" ? (minimal ? "运行中" : "RUN") : status === "error" ? (minimal ? "失败" : "ERR") : "OK";
  return (
    <span className="tool-status" title={title}>
      {text}
    </span>
  );
}

/** 改动行数「+12 −3」，为 0 的不写 */
function LineStat({ add, del }: { add: number; del: number }) {
  return (
    <span className="tool-stat">
      {add > 0 && <span className="add">+{add}</span>}
      {del > 0 && <span className="del">−{del}</span>}
    </span>
  );
}

/** 读写文件的工具：摘要里的路径可点开预览。Read 高亮读的行，Edit 默认看改动 */
function fileTarget(name: string, input: Record<string, any>): PreviewTarget | null {
  const path = input.file_path ?? input.notebook_path;
  if (typeof path !== "string" || !["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"].includes(name)) return null;
  if (name === "Read" && input.offset) return { path, line: input.offset, endLine: input.limit ? input.offset + input.limit - 1 : input.offset };
  const edits = name === "Edit" ? [input] : name === "MultiEdit" ? (input.edits ?? []) : [];
  if (edits.length) return { path, edits: edits.map((e: any) => ({ oldText: e.old_string ?? "", newText: e.new_string ?? "" })) };
  return { path };
}

/** 简易 diff：旧内容标红、新内容标绿（Edit 的 old/new 片段本来就不长） */
export function Diff({ oldText, newText }: { oldText: string; newText: string }) {
  const minimal = useMinimal();
  let a = oldText.split("\n");
  let b = newText.split("\n");
  let head: string[] = [];
  let tail: string[] = [];
  // 简约：首尾没改的行不标色，和标题上的 +N −N 对得上
  if (minimal) {
    const [add] = count(oldText, newText);
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    const end = i + add;
    head = b.slice(0, i);
    tail = b.slice(end);
    a = a.slice(i, a.length - tail.length);
    b = b.slice(i, end);
  }
  const same = (rows: string[], k: string) => rows.map((l, i) => <div key={k + i}>{`  ${l}`}</div>);
  return (
    <pre className="diff">
      {same(head, "h")}
      {a.map((l, i) => (
        <div key={`o${i}`} className="del">
          - {l}
        </div>
      ))}
      {b.map((l, i) => (
        <div key={`n${i}`} className="add">
          + {l}
        </div>
      ))}
      {same(tail, "t")}
    </pre>
  );
}

function Clipped({ text, limit = 3000 }: { text: string; limit?: number }) {
  const [all, setAll] = useState(false);
  const long = text.length > limit;
  return (
    <>
      <pre className="tool-output">{all || !long ? text : text.slice(0, limit) + "…"}</pre>
      {long && (
        <button className="link" onClick={() => setAll(!all)}>
          {all ? "收起" : `展开全部（${text.length} 字符）`}
        </button>
      )}
    </>
  );
}

/** 经 MCP 用的工具（简约主题）：改文件画红绿差异，跑命令显示命令行，其余一行一个参数；参数里有对象的才显示 JSON */
function McpInput({ name, input }: { name: string; input: Record<string, any> }) {
  const t = callText(name, input);
  const path = t.paths.length > 0 && <div className="tool-path">{t.full}</div>;
  if (t.edits.length)
    return (
      <>
        {path}
        {t.edits.map((e, i) => (
          <Diff key={i} {...e} />
        ))}
      </>
    );
  if (t.written !== null)
    return (
      <>
        {path}
        <Clipped text={t.written} limit={2000} />
      </>
    );
  if (t.act === "run" && typeof input.command === "string")
    return (
      <>
        {input.cwd && <div className="tool-path">{input.cwd}</div>}
        <pre className="tool-output">$ {input.command}</pre>
      </>
    );
  const rows = Object.entries(input);
  if (!rows.length) return null;
  if (rows.some(([, v]) => v && typeof v === "object")) return <pre className="tool-output">{JSON.stringify(input, null, 2)}</pre>;
  return <pre className="tool-output">{rows.map(([k, v]) => `${k}: ${v}`).join("\n")}</pre>;
}

/** 工具参数的详细展示，常用工具单独排版，其余显示 JSON */
function ToolInput({ name, input }: { name: string; input: Record<string, any> }) {
  const minimal = useMinimal();
  if (minimal && name.startsWith("mcp__")) return <McpInput name={name} input={input} />;
  if (name === "Edit") return <Diff oldText={input.old_string ?? ""} newText={input.new_string ?? ""} />;
  if (name === "MultiEdit")
    return (
      <>
        {(input.edits ?? []).map((e: any, i: number) => (
          <Diff key={i} oldText={e.old_string ?? ""} newText={e.new_string ?? ""} />
        ))}
      </>
    );
  if (name === "Write") return <Clipped text={input.content ?? ""} limit={2000} />;
  if (name === "Bash") return <pre className="tool-output">$ {input.command}</pre>;
  if (name === "TodoWrite")
    return (
      <ul className="todos">
        {(input.todos ?? []).map((t: any, i: number) => (
          <li key={i} className={t.status}>
            {t.status === "completed" ? "☑" : t.status === "in_progress" ? "◔" : "☐"} {t.content}
          </li>
        ))}
      </ul>
    );
  return <pre className="tool-output">{JSON.stringify(input, null, 2)}</pre>;
}

export function ToolCard({
  id,
  name,
  input,
  result,
  sub,
  task,
}: {
  id: string;
  name: string;
  input: Record<string, any>;
  result?: ToolResult;
  /** 子代理（Agent 工具）的对话和后台状态 */
  sub?: SubAgent;
  task?: AgentTask;
}) {
  // 待办清单和改文件默认展开（用户最关心），其余默认折叠
  const [open, setOpen] = useState(name === "TodoWrite" || name === "Edit" || name === "MultiEdit");
  const minimal = useMinimal();
  const links = useContext(FileLinkContext);
  const file = links && fileTarget(name, input);
  // 子代理卡片点了在右侧抽屉看完整过程；后台跑的「已启动」回执不算完成
  const openAgent = useContext(SubAgentContext);
  const agent = isAgentTool(name) && openAgent;
  const info = agent ? agentInfo(result, task) : null;
  const status = info
    ? info.running ? "pending" : info.failed ? "error" : "ok"
    : !result ? "pending" : result.isError ? "error" : "ok";
  // 简约主题：说人话，路径只留文件名（悬停看完整的），改文件的带行数
  const plain = minimal ? callText(name, input) : null;
  const doing = !!plain && !agent && status === "pending";
  const changed = !!plain && (plain.edits.length > 0 || plain.written !== null);
  return (
    <div className={`tool-card ${status}${agent ? " agent-card" : ""}`}>
      <div className="tool-head" title={agent ? "点击查看子代理的完整过程" : undefined} onClick={() => (agent ? agent(id) : setOpen(!open))}>
        <span className="tool-icon">{minimal && !agent ? <Caret open={open} /> : <Glyph c={icon(name)} size={14} />}</span>
        <b title={plain ? name : undefined}>{plain ? `${doing ? "正在" : ""}${plain.verb}` : name}</b>
        <span className="tool-summary" title={plain && !file && !agent ? plain.full : undefined}>
          {agent ? (
            agentLabel(input)
          ) : file ? (
            <span
              className="file-link"
              title={plain ? `${file.path}\n点击预览文件` : "点击预览文件"}
              onClick={(e) => {
                e.stopPropagation();
                links?.open(file);
              }}
            >
              {plain ? plain.target : file.path}
            </span>
          ) : (
            plain ? plain.target : toolSummary(name, input)
          )}
        </span>
        {plain && changed && status === "ok" && <LineStat add={plain.add} del={plain.del} />}
        {info && <AgentProgress sub={sub} info={info} />}
        {/* 已写「正在…」，不再重复「运行中」 */}
        {!doing && (
          <ToolStatus
            status={status}
            unknown={info?.unknown}
            title={info?.unknown ? "记录里没有结束通知，结果未知" : status === "pending" ? "执行中" : status === "error" ? "失败" : "完成"}
          />
        )}
      </div>
      {open && (
        <div className="tool-body">
          {name === "Skill" ? (
            <SkillCardBody input={input} doc={result?.skill} hasResult={!!result?.text} />
          ) : (
            <ToolInput name={name} input={input} />
          )}
          {/* 技能说明已收到时结果只是「已加载」的回执，不重复显示；没收到说明就照常显示结果 */}
          {/* 简约：改文件成功的回执（「已修改…」）看差异就够了，也不重复显示 */}
          {result?.text && !(name === "Skill" && !result.isError && result.skill) && !(changed && !result.isError) && <Clipped text={result.text} />}
        </div>
      )}
    </div>
  );
}

export function PermissionCard({
  req,
  keys,
  onDecide,
}: {
  req: PermissionRequest;
  /** 快捷键作用在这张卡上，按钮上标出来 */
  keys: boolean;
  onDecide: (decision: "allow" | "always" | "deny") => void;
}) {
  const minimal = useMinimal();
  const hint = (k: string) => keys && <small className="key-hint">{kbd(k)}</small>;
  return (
    <div className="permission-card">
      <div className="permission-title">
        Claude 请求使用 <b title={req.toolName}>{minimal && req.toolName.startsWith("mcp__") ? req.toolName.slice(5).replace("__", " · ") : req.toolName}</b>
      </div>
      {req.reason && <div className="muted">{req.reason}</div>}
      <ToolInput name={req.toolName} input={req.input} />
      <div className="dialog-actions">
        <button onClick={() => onDecide("deny")}>拒绝{hint("Alt+N")}</button>
        {req.suggestions && req.suggestions.length > 0 && (
          <button onClick={() => onDecide("always")}>本次会话都允许{hint("Alt+A")}</button>
        )}
        <button className="primary" onClick={() => onDecide("allow")}>
          允许{hint("Alt+Y")}
        </button>
      </div>
    </div>
  );
}
