import { ChatState } from "./chatModel";
import { MODELS } from "./chatConfig";
import { kbd } from "./platform";
import { Combo } from "./Select";

/** 对话窗格顶部工具条：会话列表开关、工作目录、模型、MCP 徽标、⌘ 菜单（children）、搜索 / 导出 / 分叉 */
export function ChatToolbar(props: {
  showSessions: boolean;
  onToggleSessions: () => void;
  cwd: string;
  /** 本窗格选的模型（输入中） */
  model: string;
  /** 云端实际在用的模型，留空时作占位 */
  activeModel: string | null;
  models: ChatState["models"];
  onModelInput: (m: string) => void;
  /** 失焦时生效 */
  onModelCommit: (m: string) => void;
  mcpServers: ChatState["mcpServers"];
  onOpenMcp: () => void;
  searching: boolean;
  onSearch: () => void;
  canExport: boolean;
  onExport: () => void;
  canFork: boolean;
  onFork: () => void;
  children?: React.ReactNode;
}) {
  const { showSessions, mcpServers } = props;
  return (
    <div className="chat-toolbar">
      <button
        className={`icon sessions-toggle ${showSessions ? "" : "off"}`}
        title={kbd(showSessions ? "收起会话列表（Alt+1）" : "展开会话列表（Alt+1），Ctrl+E 快速打开最近会话")}
        aria-pressed={showSessions}
        onClick={props.onToggleSessions}
      >
        ☰
      </button>
      <span className="chat-cwd" title={props.cwd}>
        {props.cwd}
      </span>
      <Combo
        className="chat-model"
        value={props.model}
        placeholder={props.activeModel ?? "默认模型"}
        onChange={props.onModelInput}
        onBlur={(v) => props.onModelCommit(v.trim())}
        title="模型（留空为默认）"
        options={(props.models.length ? props.models : MODELS.filter(Boolean).map((m) => ({ value: m, label: m }))).map((m) => ({
          value: m.value,
          hint: m.label && m.label !== m.value ? String(m.label) : undefined,
        }))}
      />
      {mcpServers.length > 0 && (
        <button
          className={`mcp-badge ${mcpServers.some((m) => m.status !== "connected" && m.status !== "disabled") ? "warn" : ""}`}
          title="查看 MCP 服务器（/mcp）"
          onClick={props.onOpenMcp}
        >
          MCP {mcpServers.filter((m) => m.status === "connected").length}/{mcpServers.length}
        </button>
      )}
      {props.children}
      <button className={`act-btn${props.searching ? " on" : ""}`} title={kbd("搜索对话（Ctrl+F，F3 / Shift+F3 下一个 / 上一个）")} onClick={props.onSearch}>
        <i>⌕</i>
        <span>搜索</span>
      </button>
      <button className="act-btn" title="把当前对话导出为 Markdown 文件" disabled={!props.canExport} onClick={props.onExport}>
        <i>⇩</i>
        <span>导出</span>
      </button>
      <button
        className="act-btn"
        title={props.canFork ? "分叉：新开标签，在新会话里接着当前对话聊，原会话不变（会先确认）" : "发过消息后才能分叉"}
        disabled={!props.canFork}
        onClick={props.onFork}
      >
        <i>⑂</i>
        <span>分叉</span>
      </button>
    </div>
  );
}
