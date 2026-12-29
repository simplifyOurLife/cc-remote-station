import { useRef, useState } from "react";
import { api, errorText, PermissionMode } from "./api";
import {
  ChatState,
  contextRequest,
  FLAGS_PREFIX,
  flagsRequest,
  MCP_ACTION_PREFIX,
  mcpActionRequest,
  mcpStatusRequest,
  settingsRequest,
  usageRequest,
} from "./chatModel";
import { NativePanel, STALE } from "./chatConfig";
import { HostTz } from "./hostTime";
import { McpPanel } from "./McpPanel";
import { AgentsPanel, ConfigPanel, ContextPanel, ModelPanel, OutputStylePanel, StatusPanel, UsagePanel } from "./NativePanels";
import { ChatProcess } from "./useChatProcess";

/** 原生命令面板（/usage /context /model /status …）和 MCP 面板：打开、刷新、等回执、超时 */
export function useChatPanels(o: {
  proc: ChatProcess;
  native: ChatState["native"];
  setState: React.Dispatch<React.SetStateAction<ChatState>>;
  startFailed: (e: unknown) => void;
}) {
  const { proc, setState } = o;
  /** 打开中的原生命令面板（/usage /context /model /status） */
  const [panel, setPanel] = useState<NativePanel | null>(null);
  const panelRef = useRef(panel);
  panelRef.current = panel;
  const [showMcp, setShowMcp] = useState(false);
  /** 正在重连/启停的 MCP 服务器 */
  const [mcpPending, setMcpPending] = useState<string | null>(null);
  /** 面板刷新在等的请求 id 和超时计时；回执到了、切会话、关窗格时清掉 */
  const panelReq = useRef<Record<string, string>>({});
  const [waiting, setWaiting] = useState<Record<string, string>>({});
  const panelTimers = useRef<Record<string, number>>({});

  /** 打开原生命令面板：每次打开都重新取一次数据（没启动就先启动）；/config 由面板自己经 SSH 读 */
  const openPanel = (p: NativePanel) => {
    setPanel(p);
    if (p === "config") return;
    if (p === "usage" || p === "context") return refreshPanel(p);
    proc
      .ensureStarted()
      .then(() => proc.write(settingsRequest()))
      .catch((e) => o.startFailed(e));
  };
  /**
   * 重新取用量 / 上下文：上次的结果标 stale 照常显示（面板变淡、刷新按钮转），新回执到了整体替换；上次失败的直接清空。
   * 在等哪次请求另记在 panelReq / waiting 里：面板原来没数据、别的回执（如启动时顺带查的）先到了，也照样等自己那次。
   * 发不出去或 20 秒没回执就换成错误，刷新按钮恢复可点
   */
  const refreshPanel = (p: "usage" | "context") => {
    // 正在为另一个会话预热：不发给它，切过去时 switchTo 会为开着的面板重新取
    if (proc.early.current) return;
    const req = p === "usage" ? usageRequest() : contextRequest();
    const id = req.request_id;
    setState((s) => {
      const old = s.native[p];
      return { ...s, native: { ...s.native, [p]: old && !old.error ? { ...old, stale: id } : null } };
    });
    panelReq.current[p] = id;
    setWaiting({ ...panelReq.current });
    const fail = (error: string) => {
      if (panelReq.current[p] !== id) return; // 已有回执、又刷新了一次，或切了会话
      delete panelReq.current[p];
      setWaiting({ ...panelReq.current });
      setState((s) => ({ ...s, native: { ...s.native, [p]: { error } } }));
    };
    clearTimeout(panelTimers.current[p]);
    panelTimers.current[p] = window.setTimeout(() => fail("云端 20 秒没有回应"), 20000);
    proc
      .ensureStarted()
      .then((chat) => (panelReq.current[p] === id ? api.chatSend(chat, req) : undefined))
      .catch((e) => e !== STALE && fail(errorText(e)));
  };
  const cancelPanels = () => {
    Object.values(panelTimers.current).forEach(clearTimeout);
    panelTimers.current = {};
    panelReq.current = {};
    setWaiting({});
  };
  /** 给面板的数据：还在等自己那次回执时，已有的数据（可能是别的回执带来的）标成 stale，刷新按钮接着转 */
  const panelData = (p: "usage" | "context") => {
    const d = o.native[p];
    return d && waiting[p] && !d.stale ? { ...d, stale: waiting[p] } : d;
  };

  /** 会话级设置：立即应用，并记下来供进程重启后重新应用 */
  const applyFlag = (key: "effortLevel" | "outputStyle", value: string) => {
    proc.flagsRef.current = { ...proc.flagsRef.current, [key]: value };
    proc
      .ensureStarted()
      .then(() => proc.write(flagsRequest({ [key]: value })))
      .catch((err) => o.startFailed(err));
  };
  const changeEffort = (e: string) => applyFlag("effortLevel", e);

  const openMcp = () => {
    setShowMcp(true);
    proc
      .ensureStarted()
      .then(() => proc.write(mcpStatusRequest()))
      .catch((e) => o.startFailed(e));
  };

  const mcpAction = (name: string, enabled?: boolean) => {
    setMcpPending(name);
    proc.write(mcpActionRequest(name, enabled));
  };

  /** 控制回执里和面板相关的部分（在 reduce 之前调用） */
  const onEvent = (e: Record<string, any>) => {
    if (e.type !== "control_response") return;
    const rid = String(e.response?.request_id ?? "");
    // MCP 重连/启停有了结果：成功就重新查状态，失败由 reduce 在对话里提示
    if (rid.startsWith(MCP_ACTION_PREFIX)) {
      setMcpPending(null);
      if (e.response.subtype !== "error") proc.write(mcpStatusRequest());
    }
    // 面板刷新等的那次回执到了：不再算超时
    for (const [p, id] of Object.entries(panelReq.current)) {
      if (id !== rid) continue;
      delete panelReq.current[p];
      clearTimeout(panelTimers.current[p]);
      setWaiting({ ...panelReq.current });
    }
    // 思考强度设置成功：重读实际生效的值
    if (e.response?.subtype !== "error" && rid.startsWith(FLAGS_PREFIX)) proc.write(settingsRequest());
  };

  return {
    panel,
    setPanel,
    panelRef,
    showMcp,
    setShowMcp,
    mcpPending,
    openPanel,
    refreshPanel,
    cancelPanels,
    panelData,
    applyFlag,
    changeEffort,
    openMcp,
    mcpAction,
    onEvent,
  };
}

export type ChatPanelsState = ReturnType<typeof useChatPanels>;

/** 面板本体：同一时刻最多一个原生面板，MCP 面板单独开关 */
export function ChatPanels(props: {
  p: ChatPanelsState;
  state: ChatState;
  hostId: string;
  cwd: string;
  mode: PermissionMode;
  model: string;
  tz: HostTz | null;
  /** 简约：模型在这个按钮上弹出小菜单，不开弹窗 */
  modelAnchor?: React.RefObject<HTMLButtonElement | null>;
  onSendText: (text: string) => void;
  onChangeModel: (m: string) => void;
  /** 子代理面板：把起草的指令放进输入框 */
  onDraft: (text: string) => void;
}) {
  const { p, state, hostId, cwd } = props;
  const close = () => p.setPanel(null);
  return (
    <>
      {p.showMcp && (
        <McpPanel
          servers={state.mcpServers}
          tools={state.tools}
          loading={!state.sessionId && state.mcpServers.length === 0}
          pending={p.mcpPending}
          onReconnect={(n) => p.mcpAction(n)}
          onToggle={(n, enabled) => p.mcpAction(n, enabled)}
          onClose={() => p.setShowMcp(false)}
        />
      )}
      {p.panel === "usage" && (
        <UsagePanel
          data={p.panelData("usage")}
          tz={props.tz}
          onRefresh={() => p.refreshPanel("usage")}
          onSend={(t) => {
            close();
            props.onSendText(t);
          }}
          onOpenMcp={() => {
            close();
            p.openMcp();
          }}
          onClose={close}
        />
      )}
      {p.panel === "context" && (
        <ContextPanel
          data={p.panelData("context")}
          running={state.running}
          onRefresh={() => p.refreshPanel("context")}
          onCompact={() => {
            close();
            props.onSendText("/compact");
          }}
          onClose={close}
        />
      )}
      {p.panel === "model" && (
        <ModelPanel
          anchor={props.modelAnchor}
          models={state.models}
          model={props.model}
          applied={state.native.applied}
          configured={state.native.configuredModel}
          onModel={props.onChangeModel}
          onEffort={p.changeEffort}
          onClose={close}
        />
      )}
      {p.panel === "status" && <StatusPanel state={state} cwd={cwd} mode={props.mode} mcpServers={state.mcpServers} onClose={close} />}
      {p.panel === "output-style" && (
        <OutputStylePanel
          hostId={hostId}
          cwd={cwd}
          styles={state.native.outputStyles}
          current={state.native.outputStyle}
          onPick={(s) => p.applyFlag("outputStyle", s)}
          onClose={close}
        />
      )}
      {p.panel === "agents" && (
        <AgentsPanel
          agents={state.native.agents}
          onDraft={(t) => {
            close();
            props.onDraft(t);
          }}
          onClose={close}
        />
      )}
      {p.panel === "config" && <ConfigPanel hostId={hostId} cwd={cwd} onClose={close} />}
    </>
  );
}
