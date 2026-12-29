import { ChatState, modelLabel } from "./chatModel";
import { kbd } from "./platform";
import { Glyph, LineIcon } from "./LineIcon";
import { useMinimal } from "./theme";

interface ModelProps {
  /** 本窗格选的模型，空为默认 */
  model: string;
  /** 云端实际在用的模型 */
  activeModel: string | null;
  models: ChatState["models"];
  /** 打开模型面板 */
  onOpenModel: () => void;
}

/** 当前模型，点开模型面板：霓虹在工具条上，简约在输入框里 */
export function ModelButton(p: ModelProps & { anchor?: React.Ref<HTMLButtonElement>; open?: boolean }) {
  const active = p.activeModel && modelLabel(p.models, p.activeModel);
  return (
    <button
      ref={p.anchor}
      className={`select chat-model${p.open ? " open" : ""}`}
      title={`选择模型和思考强度（/model）${p.activeModel ? `\n当前生效：${p.activeModel}` : ""}`}
      onClick={p.onOpenModel}
    >
      <span className="select-value">{p.model ? modelLabel(p.models, p.model) : active ? `默认 · ${active}` : "默认模型"}</span>
      <span className="select-chevron" aria-hidden="true" />
    </button>
  );
}

/** 对话窗格顶部工具条：会话列表开关、工作目录、模型、MCP 徽标、⌘ 菜单（children）、搜索 / 导出 / 分叉 */
export function ChatToolbar(props: ModelProps & {
  /** 会话标题（简约主题显示） */
  title: string;
  showSessions: boolean;
  onToggleSessions: () => void;
  cwd: string;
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
  const minimal = useMinimal();
  const mcpWarn = mcpServers.some((m) => m.status !== "connected" && m.status !== "disabled");
  const mcpBadge = (
    <button className={`mcp-badge ${mcpWarn ? "warn" : ""}`} title="查看 MCP 服务器（/mcp）" onClick={props.onOpenMcp}>
      MCP {mcpServers.filter((m) => m.status === "connected").length}/{mcpServers.length}
    </button>
  );
  const search = (
    <button className={`act-btn${props.searching ? " on" : ""}`} title={kbd("搜索对话（Ctrl+F，F3 / Shift+F3 下一个 / 上一个）")} onClick={props.onSearch}>
      <i>{minimal ? <LineIcon name="search" /> : "⌕"}</i>
      <span>搜索</span>
    </button>
  );
  // 简约：只留标题、目录和两个图标，其余在「⋯」和输入框里；MCP 有服务器没连上才露出来
  if (minimal)
    return (
      <div className="chat-toolbar">
        <b className="chat-title" title={props.title}>
          {props.title || "新对话"}
        </b>
        <span className="chat-cwd" title={props.cwd}>
          {props.cwd}
        </span>
        {mcpWarn && mcpBadge}
        {search}
        {props.children}
      </div>
    );
  return (
    <div className="chat-toolbar">
      <button
        className={`icon sessions-toggle ${showSessions ? "" : "off"}`}
        title={kbd(showSessions ? "收起会话列表（Alt+1）" : "展开会话列表（Alt+1），Ctrl+E 快速打开最近会话")}
        aria-pressed={showSessions}
        onClick={props.onToggleSessions}
      >
        <Glyph c="☰" />
      </button>
      <span className="chat-cwd" title={props.cwd}>
        {props.cwd}
      </span>
      <ModelButton {...props} />
      {mcpServers.length > 0 && mcpBadge}
      {props.children}
      {search}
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
