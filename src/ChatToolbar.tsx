import { ChatState, modelLabel } from "./chatModel";
import { kbd } from "./platform";

/** 对话窗格顶部工具条：会话列表开关、工作目录、模型、MCP 徽标、⌘ 菜单（children）、搜索 / 导出 / 分叉 */
export function ChatToolbar(props: {
  showSessions: boolean;
  onToggleSessions: () => void;
  cwd: string;
  /** 本窗格选的模型，空为默认 */
  model: string;
  /** 云端实际在用的模型 */
  activeModel: string | null;
  models: ChatState["models"];
  /** 打开模型面板 */
  onOpenModel: () => void;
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
  const active = props.activeModel && modelLabel(props.models, props.activeModel);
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
      <button
        className="select chat-model"
        title={`选择模型和思考强度（/model）${props.activeModel ? `\n当前生效：${props.activeModel}` : ""}`}
        onClick={props.onOpenModel}
      >
        <span className="select-value">{props.model ? modelLabel(props.models, props.model) : active ? `默认 · ${active}` : "默认模型"}</span>
        <span className="select-chevron" aria-hidden="true" />
      </button>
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
