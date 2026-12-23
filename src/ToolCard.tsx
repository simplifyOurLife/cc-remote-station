import { useContext, useState } from "react";
import { agentInfo, isAgentTool, toolSummary } from "./chatModel";
import type { AgentTask, PermissionRequest, SubAgent, ToolResult } from "./chatModel";
import { FileLinkContext, PreviewTarget } from "./fileLinks";
import { kbd } from "./platform";
import { SKILL_ICON, SkillCardBody } from "./Skills";
import { AgentProgress, agentLabel, SubAgentContext } from "./SubAgentPanel";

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
  return (
    <pre className="diff">
      {oldText.split("\n").map((l, i) => (
        <div key={`o${i}`} className="del">
          - {l}
        </div>
      ))}
      {newText.split("\n").map((l, i) => (
        <div key={`n${i}`} className="add">
          + {l}
        </div>
      ))}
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

/** 工具参数的详细展示，常用工具单独排版，其余显示 JSON */
function ToolInput({ name, input }: { name: string; input: Record<string, any> }) {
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
  const links = useContext(FileLinkContext);
  const file = links && fileTarget(name, input);
  // 子代理卡片点了在右侧抽屉看完整过程；后台跑的「已启动」回执不算完成
  const openAgent = useContext(SubAgentContext);
  const agent = isAgentTool(name) && openAgent;
  const info = agent ? agentInfo(result, task) : null;
  const status = info
    ? info.running ? "pending" : info.failed ? "error" : "ok"
    : !result ? "pending" : result.isError ? "error" : "ok";
  return (
    <div className={`tool-card ${status}${agent ? " agent-card" : ""}`}>
      <div className="tool-head" title={agent ? "点击查看子代理的完整过程" : undefined} onClick={() => (agent ? agent(id) : setOpen(!open))}>
        <span className="tool-icon">{icon(name)}</span>
        <b>{name}</b>
        <span className="tool-summary">
          {agent ? (
            agentLabel(input)
          ) : file ? (
            <span
              className="file-link"
              title="点击预览文件"
              onClick={(e) => {
                e.stopPropagation();
                links?.open(file);
              }}
            >
              {file.path}
            </span>
          ) : (
            toolSummary(name, input)
          )}
        </span>
        {info && <AgentProgress sub={sub} info={info} />}
        <span className="tool-status" title={info?.unknown ? "记录里没有结束通知，结果未知" : status === "pending" ? "执行中" : status === "error" ? "失败" : "完成"}>
          {info?.unknown ? "?" : status === "pending" ? "RUN" : status === "error" ? "ERR" : "OK"}
        </span>
      </div>
      {open && (
        <div className="tool-body">
          {name === "Skill" ? (
            <SkillCardBody input={input} doc={result?.skill} hasResult={!!result?.text} />
          ) : (
            <ToolInput name={name} input={input} />
          )}
          {/* 技能说明已收到时结果只是「已加载」的回执，不重复显示；没收到说明就照常显示结果 */}
          {result?.text && !(name === "Skill" && !result.isError && result.skill) && <Clipped text={result.text} />}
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
  const hint = (k: string) => keys && <small className="key-hint">{kbd(k)}</small>;
  return (
    <div className="permission-card">
      <div className="permission-title">
        Claude 请求使用 <b>{req.toolName}</b>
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
