import { useRef } from "react";
import { Channel } from "@tauri-apps/api/core";
import { api, ConnState, errorText, PermissionMode } from "./api";
import { contextRequest, flagsRequest, initializeRequest, settingsRequest, usageRequest } from "./chatModel";
import { STALE } from "./chatConfig";
import { promptSuggestionsOn } from "./prefs";

/**
 * 没缓存的会话在读历史时已提前按它启动了进程：事件先攒着，切过去后再回放（不然会落进旧对话的状态）。
 * 启动参数存在这里，不读 ref：预热期间界面还是原会话，重新渲染会把 ref 写回原会话的值。
 * id：按它起来的进程，切过去时只复用这个进程
 */
export interface EarlyStart {
  sessionId: string;
  cwd: string;
  mode: PermissionMode;
  model: string;
  events: Record<string, any>[];
  id?: string;
}

export interface ProcessArgs {
  cwd: string;
  resume: string | null;
  model: string;
  mode: PermissionMode;
}

/**
 * 云端 claude 进程的起停：一个窗格同一时刻只有一个进程，按「代」丢掉迟到的启动结果和旧进程的事件。
 * args：当前会话的启动参数（切换会话后立刻预热，此时 state 还没刷新，要读 ref）
 */
export function useChatProcess(o: {
  hostId: string;
  args: () => ProcessArgs;
  onEvent: (e: Record<string, any>) => void;
  onConn: (st: ConnState) => void;
  /** 进程起好了：mode 是启动时用的权限模式；early 为另一个会话预热的（界面还是原会话） */
  onStarted: (mode: PermissionMode, early: boolean) => void;
  /** write 失败（进程还是当前进程时） */
  onWriteError: (message: string) => void;
}) {
  const chatIdRef = useRef<string | null>(null);
  const early = useRef<EarlyStart | null>(null);
  /** 第几代进程：切会话、关窗格时加一，迟到的启动结果和旧进程的事件按代丢掉 */
  const genRef = useRef(0);
  /** 正在进行的启动 */
  const startingRef = useRef<Promise<string> | null>(null);
  /**
   * 从哪个会话分叉出来的：接着它启动时带 --fork-session，存到新会话。
   * 启动过也不清：拿到新会话 id 之前启动失败、断线重来，还是要分叉，不能接回原会话。换会话时才清（switchTo）
   */
  const forkRef = useRef<string | null>(null);
  /** 用户在本窗格选过的会话级设置（思考强度、输出风格）：进程重启（换会话、分叉）后重新应用 */
  const flagsRef = useRef<Record<string, string>>({});

  /** 拿当前进程；还没有就启动，启动中（预热时就发消息）共用同一次，不重复起进程。
   * 拿到 id 后还要发完初始化控制消息才算好：这期间 chatIdRef 已有值（停止要用），但仍等启动的 Promise */
  const ensureStarted = (): Promise<string> => {
    if (startingRef.current) return startingRef.current;
    if (chatIdRef.current) return Promise.resolve(chatIdRef.current);
    const p: Promise<string> = startChat(genRef.current).finally(() => {
      if (startingRef.current === p) startingRef.current = null;
    });
    startingRef.current = p;
    return p;
  };

  /** 起一个进程；gen 是发起时的代，期间切了会话或关了窗格就作废：迟到的进程关掉，它的事件不再分发 */
  const startChat = async (gen: number) => {
    const stale = () => genRef.current !== gen;
    o.onConn("wait");
    const channel = new Channel<Record<string, any>>();
    const buf = early.current;
    channel.onmessage = (e) => {
      if (stale()) return;
      if (buf && early.current === buf) buf.events.push(e);
      else o.onEvent(e);
    };
    const args = buf ? { cwd: buf.cwd, resume: buf.sessionId, model: buf.model, mode: buf.mode } : o.args();
    const fork = !buf && !!args.resume && args.resume === forkRef.current;
    const id = await api
      .chatStart(
        {
          hostId: o.hostId,
          cwd: args.cwd,
          resume: args.resume,
          fork,
          model: args.model || null,
          permissionMode: args.mode,
          promptSuggestions: promptSuggestionsOn(),
        },
        channel,
      )
      .catch((e) => {
        if (stale()) throw STALE;
        o.onConn("error");
        throw e;
      });
    if (stale()) {
      api.chatStop(id);
      throw STALE;
    }
    chatIdRef.current = id;
    if (buf) buf.id = id;
    try {
      // 和 Agent SDK 一样先发 initialize：不用等第一条消息就能拿到命令列表和可选模型
      await api.chatSend(id, initializeRequest());
      // 额度不用等第一次回复：启动就查一次（不进对话、不耗 token）；再读实际生效的模型和思考强度
      if (Object.keys(flagsRef.current).length) await api.chatSend(id, flagsRequest(flagsRef.current));
      await api.chatSend(id, usageRequest());
      await api.chatSend(id, settingsRequest());
      // 继续的会话最后是压缩点时记录里没有压缩后的用量：查一次补上（只在 contextUsed 为空时生效）
      if (args.resume) await api.chatSend(id, contextRequest());
    } catch (e) {
      throw stale() ? STALE : e;
    }
    // 最后一条初始化消息发完时已经切走了：这个进程 stopChat 已经关掉，别当成可用的返回
    if (stale()) throw STALE;
    o.onStarted(args.mode, !!buf);
    return id;
  };

  /** 结束当前进程，正在进行的启动作废（起来就关掉），旧进程的事件不再进来 */
  const stopChat = () => {
    genRef.current++;
    startingRef.current = null;
    if (chatIdRef.current) api.chatStop(chatIdRef.current);
    chatIdRef.current = null;
  };

  /** 返回：sent 发出去了；failed 没发出去（已提示），进程还在，可以重试；gone 这个会话的进程不在了，没有地方可发 */
  const write = async (message: unknown): Promise<"sent" | "failed" | "gone"> => {
    const id = chatIdRef.current;
    // 正在为另一个历史会话预热：进程已是那个会话的，界面上原会话的权限、模型等操作不能发给它
    if (!id || early.current) return "gone";
    try {
      await api.chatSend(id, message);
      return "sent";
    } catch (e) {
      // 失败时已经换了进程（切了会话）就不提示，免得旧进程的错误写进新会话
      if (chatIdRef.current !== id) return "gone";
      o.onWriteError(errorText(e));
      return "failed";
    }
  };

  return { chatIdRef, early, genRef, startingRef, forkRef, flagsRef, ensureStarted, stopChat, write };
}

export type ChatProcess = ReturnType<typeof useChatProcess>;
