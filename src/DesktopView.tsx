import { ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import type RFB from "@novnc/novnc";
import { api, CmdError, ConnState, DesktopSession, errorText, Host } from "./api";
import { ConnectScreen } from "./ConnectScreen";
import { copyText } from "./copy";
import { useMinimal } from "./theme";
import { DesktopIcon } from "./DesktopIcon";
import { LinkAlert, LinkFailure } from "./LinkAlert";
import { ask, message } from "./modal";
import { keychainName, kbd } from "./platform";
import { Select } from "./Select";

/** 后端通道包装成 noVNC 要的 WebSocket 样子：noVNC 自己解析 VNC 协议 */
class SshSocket {
  binaryType = "arraybuffer";
  protocol = "";
  readyState = "connecting";
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  private id: string | null = null;
  /** 服务端先发问候，可能比 open 的返回还早到 */
  private early: ArrayBuffer[] = [];
  /** 断开通知也可能比 open 的返回还早到：先记下 id，拿到自己的 id 时核对 */
  private exits = new Set<string>();
  private out: number[] = [];
  private writing = false;
  /** 累计收到的字节数，用来判断画面还在不在传 */
  received = 0;

  recv(data: ArrayBuffer) {
    this.received += data.byteLength;
    if (this.readyState === "open") this.onmessage?.({ data });
    else if (this.readyState === "connecting") this.early.push(data);
  }
  opened(id: string) {
    // 等返回期间 noVNC 已经放弃了：把刚开的通道关掉，不能又活过来
    if (this.readyState !== "connecting") return void api.terminalClose(id);
    if (this.exits.has(id)) return this.lost();
    this.id = id;
    this.readyState = "open";
    this.onopen?.();
    this.early.splice(0).forEach((data) => this.onmessage?.({ data }));
  }
  /** noVNC 会复用发送缓冲，这里必须复制；一次只写一批，保证顺序 */
  send(data: Uint8Array) {
    for (const b of data) this.out.push(b);
    // 写不进去说明通道断了
    this.flush().catch(() => this.lost());
  }
  private async flush() {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.out.length && this.id) await api.terminalWrite(this.id, Uint8Array.from(this.out.splice(0)));
    } finally {
      this.writing = false;
    }
  }
  close() {
    if (this.id) void api.terminalClose(this.id);
    this.lost();
  }
  lost() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.id = null;
    this.onclose?.({ code: 1000, reason: "" });
  }
  exited(id: string) {
    if (this.id === id) this.lost();
    else if (this.readyState === "connecting") this.exits.add(id);
  }
}

/** 断线重连的退避间隔（秒），用完后一直按最后一档重试 */
const RETRY_DELAYS = [1, 2, 5, 10, 30];

const SIZES = ["1920x1080", "1600x900", "1366x768", "2560x1440"].map((value) => ({ value, label: value.replace("x", " × ") }));

/** 不带 -y：apt 会列出要装什么、占多少空间，由用户在终端里确认。老版本系统没有单独的 tigervnc-tools */
const INSTALL =
  "sudo apt-get update && sudo apt-get install --no-install-recommends tigervnc-standalone-server " +
  "$(apt-cache show tigervnc-tools >/dev/null 2>&1 && echo tigervnc-tools) xfce4 xfce4-terminal dbus-x11 tango-icon-theme fonts-noto-cjk";

/** 「流畅度建议」里开 BBR 的命令，由用户自己去云主机上执行 */
const BBR = `echo tcp_bbr | sudo tee /etc/modules-load.d/bbr.conf
printf 'net.core.default_qdisc = fq\\nnet.ipv4.tcp_congestion_control = bbr\\n' | sudo tee /etc/sysctl.d/99-bbr.conf
sudo modprobe tcp_bbr && sudo sysctl -p /etc/sysctl.d/99-bbr.conf`;

/** 「跟随窗口」存本机，下次打开照旧 */
const FOLLOW_KEY = "ccws.desktopFollow";

/** 跟随窗口（毫秒）：停手多久才改远端分辨率；画面停传多久算刷新完；等新尺寸、等画面各自的上限 */
const SETTLE = 250;
const QUIET = 1000;
/** 换好尺寸后桌面要先自己重画，过一两秒才开始传；一直没传就等这么久 */
const FIRST_PAINT = 3000;
const MAX_WAIT = 8000;
const MAX_PAINT = 10000;
/** 每 100 毫秒收到的数据超过这么多才算在传画面，光标闪烁、时钟这类小更新不算 */
const BUSY_BYTES = 1024;

/** 线条图标：四角、双向箭头、环形箭头、电源 */
const ICONS = {
  full: "M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5",
  exit: "M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5",
  follow: "M3 5h18v14H3zM7 12h10M9.5 9.5L7 12l2.5 2.5M14.5 9.5L17 12l-2.5 2.5",
  reload: "M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 3.5v4h-4",
  power: "M12 3v8M7 6.3a7.5 7.5 0 1 0 10 0",
};

function ToolButton(p: { icon: keyof typeof ICONS; label: string; title: string; on?: boolean; disabled?: boolean; danger?: boolean; onClick: () => void }) {
  return (
    <button className={`act-btn${p.on ? " on" : ""}${p.danger ? " risky" : ""}`} title={p.title} aria-label={p.label} aria-pressed={p.on} disabled={p.disabled} onClick={p.onClick}>
      <svg className="desktop-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d={ICONS[p.icon]} />
      </svg>
      <span>{p.label}</span>
    </button>
  );
}

const XK_CONTROL = 0xffe3;
const XK_SHIFT = 0xffe1;

type Status =
  /** ssh：正在连主机、检测；desktop：正在接入 VNC */
  | { kind: "connecting"; step: "ssh" | "desktop" }
  /** stopped：桌面没在运行，显示启动窗口；off：用户刚点了停止，只安静说明，不弹启动窗口 */
  | { kind: "connected" | "starting" | "stopped" | "stopping" | "off" }
  | { kind: "lost"; retryIn: number }
  /** 缺 VNC 或桌面环境 */
  | { kind: "missing"; apt: boolean; freeMb: number }
  | { kind: "password"; wrong: boolean }
  /** title：不是 SSH 连不上时的标题 */
  | { kind: "error"; failure: LinkFailure; title?: string };

interface Props {
  host: Host;
  visible: boolean;
  focused: boolean;
  onFocus: () => void;
  onConn: (st: ConnState | null) => void;
  /** 新开一个终端标签执行命令（安装要输 sudo 密码、看进度） */
  onRunInTerminal: (command: string) => void;
  onEditHost: () => void;
  /** 标签栏右侧放操作按钮的位置；分屏时只显示当前窗格的 */
  tools: HTMLElement | null;
}

/** 远程桌面窗格：连云主机上的 VNC 会话，没有就引导安装、启动。关掉只是断开，桌面里的程序继续跑 */
export function DesktopView({ host, visible, focused, onFocus, onConn, onRunInTerminal, onEditHost, tools }: Props) {
  const area = useRef<HTMLDivElement>(null);
  /** noVNC 的容器：尺寸由下面的 ResizeObserver 取整后设置 */
  const box = useRef<HTMLDivElement>(null);
  const rfb = useRef<RFB | null>(null);
  const socket = useRef<SshSocket | null>(null);
  /** 跟随窗口时正在换分辨率：painting 表示远端已换好，在等新画面 */
  const [sizing, setSizing] = useState<{ size: string; painting: boolean } | null>(null);
  const [status, setStatus] = useState<Status>({ kind: "connecting", step: "ssh" });
  const [attempt, setAttempt] = useState(0);
  const [password, setPassword] = useState("");
  const [follow, setFollow] = useState(() => localStorage.getItem(FOLLOW_KEY) === "1");
  /** 工具内全屏：盖住标题栏、导航和标签栏 */
  const [full, setFull] = useState(false);
  const [size, setSize] = useState("1920x1080");
  /** 启动窗口里打开了「流畅度建议」 */
  const [tips, setTips] = useState(false);
  const minimal = useMinimal();
  /** 没粘贴成的原因，几秒后自己收起 */
  const [pasteHint, setPasteHint] = useState<string | null>(null);
  useEffect(() => {
    if (!pasteHint) return;
    const timer = setTimeout(() => setPasteHint(null), 5000);
    return () => clearTimeout(timer);
  }, [pasteHint]);
  /** 刚输入、还没验证过的密码：连上了才存 */
  const typed = useRef<string | null>(null);
  /** 正在连的是哪个 VNC 会话：停止、重设密码只对它；主机上有几个时，重连也优先回到它 */
  const session = useRef<DesktopSession | null>(null);
  const retries = useRef(0);
  const fails = useRef(0);
  /** 用户点了停止：随之而来的断开是预期的，不报断线、不重连 */
  const stopping = useRef(false);
  const reconnect = () => setAttempt((n) => n + 1);
  const showError = (message: string, title?: string) =>
    setStatus({ kind: "error", title, failure: { message, fails: ++fails.current, at: Date.now() } });

  useEffect(() => {
    let gone = false;
    let rejected = false;
    let up = false;
    let timer = 0;
    stopping.current = false;
    const sock = new SshSocket();
    socket.current = sock;
    if (!retries.current) setStatus({ kind: "connecting", step: "ssh" });
    const fail = (text: string, title?: string) => !gone && !rejected && showError(text, title);
    const retry = () => {
      if (gone || rejected || stopping.current) return;
      const delay = RETRY_DELAYS[Math.min(retries.current++, RETRY_DELAYS.length - 1)];
      setStatus({ kind: "lost", retryIn: delay });
      // 停止的确认框开着时断过线：这次重连已经排上了，停止后不能再触发
      timer = window.setTimeout(() => !stopping.current && reconnect(), delay * 1000);
    };
    const unlisten = listen<{ id: string }>("terminal-exit", (e) => sock.exited(e.payload.id));

    (async () => {
      const st = await api.desktopStatus(host.id);
      if (gone) return;
      const target = st.sessions.find((s) => s.id === session.current?.id) ?? st.sessions[0] ?? null;
      session.current = target;
      if (!target) {
        retries.current = 0;
        return setStatus(st.installed ? { kind: "stopped" } : { kind: "missing", apt: st.apt, freeMb: st.freeMb });
      }
      if (!retries.current) setStatus({ kind: "connecting", step: "desktop" });
      const pass = typed.current ?? (await api.desktopPassword(host.id));
      const { default: Rfb } = await import("@novnc/novnc");
      if (gone) return;
      const r = new Rfb(box.current!, sock, { credentials: pass ? { password: pass } : {} });
      rfb.current = r;
      r.scaleViewport = true;
      r.background = "transparent";
      r.addEventListener("connect", () => {
        up = true;
        retries.current = 0;
        fails.current = 0;
        setStatus({ kind: "connected" });
        if (typed.current) api.desktopPasswordSave(host.id, typed.current).catch(() => {});
        typed.current = null;
      });
      r.addEventListener("credentialsrequired", () => !gone && setStatus({ kind: "password", wrong: false }));
      r.addEventListener("securityfailure", (e) => {
        typed.current = null;
        retries.current = 0;
        // 连续输错会被 VNC 暂时锁住，这时重输也没用
        const locked = /too many/i.test(e.detail.reason ?? "");
        if (locked) fail("密码错误次数过多，VNC 暂时拒绝登录，请过一会儿再试", "远程桌面拒绝登录");
        else if (!gone) setStatus({ kind: "password", wrong: true });
        rejected = true;
      });
      r.addEventListener("disconnect", () => {
        if (rfb.current === r) rfb.current = null;
        if (up || retries.current) retry();
        else fail("VNC 服务在登录完成前断开了连接", "没能连上远程桌面");
      });
      r.addEventListener("clipboard", (e) => void writeText(e.detail.text).catch(() => {}));

      const channel = new Channel<ArrayBuffer>();
      channel.onmessage = (data) => sock.recv(data);
      await unlisten; // 先听着断开通知再连
      const id = await api.desktopOpen(host.id, target.port, channel);
      if (gone) return void api.terminalClose(id);
      sock.opened(id);
    })().catch((e: CmdError) => {
      // 自动重连中连不上就继续退避；要用户输密码、确认密钥的停下来说明
      if (retries.current && e?.code !== "needSecret" && e?.code !== "hostKeyUnknown") retry();
      else {
        retries.current = 0;
        fail(errorText(e));
      }
      rejected = true;
      sock.lost();
    });

    return () => {
      gone = true;
      clearTimeout(timer);
      unlisten.then((f) => f());
      rfb.current?.disconnect();
      rfb.current = null;
    };
  }, [host.id, attempt]);

  useEffect(() => {
    const k = status.kind;
    onConn(k === "connected" ? "ok" : k === "error" || k === "lost" ? "error" : ["stopped", "stopping", "off", "missing"].includes(k) ? null : "wait");
  }, [status.kind]);
  useEffect(() => () => onConn(null), []);

  // 在终端里装完切回来：自动重新检测
  useEffect(() => {
    if (visible && status.kind === "missing") reconnect();
  }, [visible]);

  // 切走就退出全屏；Ctrl+Alt+Enter 切换（Esc、F11 留给远端程序）
  useEffect(() => {
    if (!visible || !focused) return setFull(false);
    const key = (e: KeyboardEvent) => {
      if (!e.ctrlKey || !e.altKey || e.key !== "Enter") return;
      e.preventDefault();
      e.stopPropagation();
      setFull((f) => !f);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [visible, focused]);
  // 点按钮会把焦点带走，切换后还给桌面
  useEffect(() => rfb.current?.focus(), [full]);

  // 藏在后台时窗格尺寸是 0，不能拿去改远端分辨率
  const following = follow && visible && status.kind === "connected";
  useEffect(() => {
    const el = area.current!;
    const inner = box.current!;
    let timer = 0;
    let last = "";
    const ob = new ResizeObserver(() => {
      const rect = el.getBoundingClientRect();
      // 取整：带小数的尺寸和远端永远对不上，noVNC 会不停地重新请求
      const w = Math.floor(rect.width);
      const h = Math.floor(rect.height);
      if (!w || !h) return;
      inner.style.width = `${w}px`;
      inner.style.height = `${h}px`;
      const r = rfb.current;
      const size = `${w} × ${h}`;
      if (!following || !r || size === last) return;
      last = size;
      clearTimeout(timer);
      const matched = () => {
        const canvas = inner.querySelector("canvas");
        return canvas?.width === w && canvas.height === h;
      };
      if (matched()) {
        r.resizeSession = true;
        return setSizing(null);
      }
      // 拖动途中先只缩放旧画面，停手后才改一次分辨率：每改一次远端都要重传整屏
      r.resizeSession = false;
      setSizing({ size, painting: false });
      timer = window.setTimeout(() => {
        r.resizeSession = true;
        const asked = Date.now();
        let paintFrom = 0;
        let busyAt = 0;
        let bytes = 0;
        const check = () => {
          const now = Date.now();
          const received = socket.current?.received ?? 0;
          if (paintFrom && received - bytes > BUSY_BYTES) busyAt = now;
          if (!paintFrom && matched()) {
            paintFrom = now;
            setSizing({ size, painting: true });
          }
          bytes = received;
          const quiet = busyAt ? now - busyAt > QUIET : now - paintFrom > FIRST_PAINT;
          // 远端不肯改、桌面里一直在放视频时，到上限也收起
          const done = paintFrom ? quiet || now - paintFrom > MAX_PAINT : now - asked > MAX_WAIT;
          if (done) setSizing(null);
          else timer = window.setTimeout(check, 100);
        };
        check();
      }, SETTLE);
    });
    ob.observe(el);
    return () => {
      ob.disconnect();
      clearTimeout(timer);
      setSizing(null);
      if (rfb.current) rfb.current.resizeSession = false;
    };
  }, [following]);
  /** 淡出时还要显示最后的内容 */
  const lastSizing = useRef(sizing);
  if (sizing) lastSizing.current = sizing;

  useEffect(() => {
    if (status.kind === "connected" && visible && focused) rfb.current?.focus();
  }, [status.kind, visible, focused]);

  /** Ctrl+V / Ctrl+Shift+V：先把本机剪贴板同步过去，再补发按键。没同步成就不发：桌面里会贴出上一次的内容 */
  const onKeyDown = (e: React.KeyboardEvent) => {
    const r = rfb.current;
    if (!r || !e.ctrlKey || e.altKey || e.code !== "KeyV") return;
    e.preventDefault();
    e.stopPropagation();
    const shift = e.shiftKey;
    void readText()
      // 剪贴板是空的、只有图片时，插件报的也是错误
      .catch((e) => {
        if (/not available|empty/i.test(errorText(e))) return "";
        setPasteHint(`读取本机剪贴板失败，没有粘贴：${errorText(e)}`);
        return null;
      })
      .then((text) => {
        if (text === "") setPasteHint("本机剪贴板里没有文字，没有粘贴。要贴桌面里复制的内容，用桌面程序的右键菜单");
        if (!text || rfb.current !== r) return;
        setPasteHint(null);
        r.clipboardPasteFrom(text);
        r.sendKey(XK_CONTROL, "ControlLeft", true);
        if (shift) r.sendKey(XK_SHIFT, "ShiftLeft", true);
        r.sendKey(shift ? 0x56 : 0x76, "KeyV");
        if (shift) r.sendKey(XK_SHIFT, "ShiftLeft", false);
        r.sendKey(XK_CONTROL, "ControlLeft", false);
      });
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!password || status.kind !== "password") return;
    typed.current = password;
    setPassword("");
    if (!status.wrong && rfb.current) {
      setStatus({ kind: "connecting", step: "desktop" });
      rfb.current.sendCredentials({ password });
    } else reconnect();
  };

  const start = async () => {
    setStatus({ kind: "starting" });
    try {
      const [w, h] = size.split("x").map(Number);
      await api.desktopStart(host.id, w, h);
      reconnect();
    } catch (e) {
      showError(errorText(e), "桌面没能启动");
    }
  };

  const stop = async () => {
    const target = session.current;
    if (!target) return;
    const ok = await ask(`要停止的是 ${host.name} 上的桌面 ${target.display}。里面打开的程序都会被关掉，没保存的内容会丢失。只是不看了的话，直接关标签就行。`, {
      title: "停止桌面",
      kind: "warning",
      okLabel: "停止桌面",
    });
    if (!ok) return;
    stopping.current = true;
    setStatus({ kind: "stopping" });
    try {
      await api.desktopStop(host.id, target.id);
      retries.current = 0;
      rfb.current?.disconnect();
      setFull(false);
      setStatus({ kind: "off" });
    } catch (e) {
      stopping.current = false;
      // 画面还连着就接着用，已经断了就重连看看桌面还在不在
      if (rfb.current) setStatus({ kind: "connected" });
      else reconnect();
      void message(errorText(e), { title: "没能停止桌面", kind: "error" });
    }
  };

  const resetPassword = async () => {
    const target = session.current;
    if (!target) return;
    const ok = await ask(
      `给 ${host.name} 上正在运行的桌面 ${target.display} 换一个自动生成的新密码，并存到${keychainName}。桌面不会重启；在别处用旧密码连这个桌面的，之后要换成新密码。`,
      { title: "重设 VNC 密码", okLabel: "重设" },
    );
    if (!ok) return;
    try {
      await api.desktopResetPassword(host.id, target.id);
      typed.current = null;
      reconnect();
    } catch (e) {
      void message(errorText(e), { title: "没能重设密码", kind: "error" });
    }
  };

  const card = (title: string, body: ReactNode, actions?: ReactNode) => (
    <div className="pane-overlay">
      <div className="dialog">
        <h3>{title}</h3>
        {body}
        {actions && <div className="dialog-actions">{actions}</div>}
      </div>
    </div>
  );
  const connected = status.kind === "connected";
  const starting = status.kind === "starting";
  const reconnectNow = () => {
    retries.current = 0;
    reconnect();
  };
  const toggleFollow = () => {
    localStorage.setItem(FOLLOW_KEY, follow ? "0" : "1");
    setFollow(!follow);
    rfb.current?.focus();
  };
  const followButton = (
    <ToolButton
      icon="follow"
      label="跟随窗口"
      title={follow ? "桌面分辨率正跟随窗口大小，点击改为固定分辨率、按比例缩放" : "让桌面分辨率跟随窗口大小：铺满、不留黑边，文字更清晰"}
      on={follow}
      onClick={toggleFollow}
    />
  );

  return (
    <div className={`desktop-pane terminal-pane${full ? " full" : ""}`} onMouseDownCapture={onFocus}>
      {tools &&
        visible &&
        focused &&
        createPortal(
          <>
            <ToolButton icon="full" label="全屏" title={kbd("画面铺满整个工具窗口（Ctrl+Alt+Enter）")} disabled={!connected} onClick={() => setFull(true)} />
            {followButton}
            <ToolButton icon="reload" label="重连" title="断开并重新连接，桌面里的程序不受影响" disabled={starting || status.kind === "stopping"} onClick={reconnectNow} />
            <ToolButton icon="power" label="停止" title="结束云主机上的桌面，里面的程序都会关掉" danger disabled={!connected} onClick={stop} />
          </>,
          tools,
        )}
      {full && (
        <div className="desktop-full-bar">
          <span className="desktop-full-name">{host.name}</span>
          {followButton}
          <ToolButton icon="exit" label="退出全屏" title={kbd("Ctrl+Alt+Enter")} onClick={() => setFull(false)} />
        </div>
      )}
      <div className={`desktop-screen${sizing ? " sizing" : ""}`} ref={area} onKeyDownCapture={onKeyDown}>
        <div ref={box} />
      </div>
      <div className={`desktop-sizing${sizing ? " on" : ""}`} aria-hidden={!sizing}>
        <div className="desktop-sizing-info">
          <b>{lastSizing.current?.size}</b>
          <i />
          <span>{lastSizing.current?.painting ? "正在刷新画面" : "正在调整分辨率"}</span>
        </div>
      </div>
      <ConnectScreen
        show={starting || status.kind === "connecting"}
        ok={connected}
        host={host}
        label={starting ? "正在启动桌面" : "正在接入远程桌面"}
        progress={starting ? "启动 XFCE 桌面，约需几秒" : status.kind === "connecting" && status.step === "desktop" ? "接入桌面画面" : "建立 SSH 加密通道"}
      />
      {status.kind === "lost" && (
        <div className="terminal-banner error">
          <span>连接已断开，{status.retryIn} 秒后自动重连</span>
          <button onClick={reconnectNow}>立即重连</button>
        </div>
      )}
      {connected && pasteHint && (
        <div className="terminal-banner">
          <span>{pasteHint}</span>
        </div>
      )}
      {status.kind === "stopping" && (
        <div className="desktop-off">
          <span className="spinner" />
          <p>正在停止桌面…</p>
        </div>
      )}
      {status.kind === "off" && (
        <div className="desktop-off">
          <DesktopIcon size={48} />
          <p>桌面已停止</p>
          <button onClick={() => setStatus({ kind: "stopped" })}>重新启动</button>
        </div>
      )}
      {status.kind === "missing" &&
        (status.apt
          ? card(
              "这台主机还没装远程桌面",
              <>
                <p>需要 TigerVNC、XFCE 桌面和中文字体。全新的系统大约下载 200 MB、占用 650 MB，已经装过的部分会跳过。</p>
                <p className="muted">
                  系统盘还剩 {(status.freeMb / 1024).toFixed(1)} GB。点「去安装」会新开一个终端执行安装命令，按提示确认即可；装完切回这个标签会自动继续。
                </p>
              </>,
              <>
                <button onClick={reconnect}>重新检测</button>
                <button className="primary" onClick={() => onRunInTerminal(INSTALL)}>
                  去安装
                </button>
              </>,
            )
          : card(
              "这台主机还没装远程桌面",
              <p>自动安装目前只支持 Ubuntu / Debian。请先在主机上装好 TigerVNC（vncserver、vncpasswd）和 XFCE 桌面（startxfce4），再重新检测。</p>,
              <button className="primary" onClick={reconnect}>
                重新检测
              </button>,
            ))}
      {status.kind === "stopped" && tips && (
        <div className="pane-overlay">
          <div className="dialog desktop-tips">
            <h3>让远程桌面更流畅</h3>
            <p className="muted">都是可选项，要在云主机上自己调整，应用不会自动改。前两项等桌面启动后在桌面里设置。</p>
            <ol>
              <li>
                <b>换成纯色壁纸</b>
                <p>桌面右键 → 桌面设置（Desktop Settings），样式（Style）选「无」（None），颜色（Color）选「纯色」（Solid color）。调整窗口大小时要重传的画面会少很多。</p>
              </li>
              <li>
                <b>关掉窗口特效</b>
                <p>设置 → 窗口管理器微调（Window Manager Tweaks）→ 合成器（Compositor），取消「启用显示合成」。窗口阴影和半透明效果会没有。</p>
              </li>
              <li>
                <b>线路经常丢包时开启 BBR</b>
                <p>在云主机终端里执行下面的命令，再完全退出应用重新打开。需要 sudo 权限，会影响整台主机的新连接；线路不丢包时作用不大。</p>
                <pre>{BBR}</pre>
                <p className="muted">想恢复：删掉这两个 bbr.conf 文件，再重启云主机。</p>
              </li>
            </ol>
            <div className="dialog-actions">
              <button onClick={() => void copyText(BBR)}>复制 BBR 命令</button>
              <button className="primary" onClick={() => setTips(false)}>
                返回
              </button>
            </div>
          </div>
        </div>
      )}
      {status.kind === "stopped" && !tips && (
        <div className="pane-overlay">
          <div className="dialog host-form">
            <h3>启动远程桌面</h3>
            <label>
              分辨率：
              <Select value={size} options={SIZES} onChange={setSize} />
            </label>
            <p className="muted">密码自动生成并存到{keychainName}，不用记。只监听云主机本机，经 SSH 访问，不需要开放端口。</p>
            {minimal && (
              <p className="muted">
                觉得画面卡，可以看看{" "}
                <button className="inline-link" onClick={() => setTips(true)}>
                  流畅度建议
                </button>
              </p>
            )}
            <div className="dialog-actions">
              {!minimal && (
                <button className="link desktop-tips-open" onClick={() => setTips(true)}>
                  流畅度建议
                </button>
              )}
              <button className="primary" onClick={start}>
                启动
              </button>
            </div>
          </div>
        </div>
      )}
      {status.kind === "password" && (
        <div className="pane-overlay">
          <form className="dialog host-form" onSubmit={submit}>
            <h3>{host.name} 的 VNC 密码</h3>
            {status.wrong && <p className="form-error">密码不正确，请重新输入</p>}
            <label>
              密码：
              <input type="password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
            <p className="muted">是用 vncpasswd 设的那个，不是登录密码。连上后存到{keychainName}，下次不用再输。</p>
            <div className="dialog-actions">
              <button type="button" onClick={resetPassword}>
                忘了，重设一个
              </button>
              <button type="submit" className="primary">
                连接
              </button>
            </div>
          </form>
        </div>
      )}
      {status.kind === "error" && (
        <div className="pane-overlay">
          <LinkAlert
            kind="fail"
            title={status.title}
            hostName={host.name}
            target={`${host.user}@${host.host}:${host.port}`}
            port={host.port}
            failure={status.failure}
            onRetry={reconnect}
            onEditHost={status.title ? undefined : onEditHost}
          />
        </div>
      )}
    </div>
  );
}
