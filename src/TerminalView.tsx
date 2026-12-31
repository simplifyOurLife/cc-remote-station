import { useEffect, useRef, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import "@xterm/xterm/css/xterm.css";
import { Glyph } from "./LineIcon";
import { api, CmdError, ConnState, errorText, Host, NeedSecret, TrustedKey } from "./api";
import { isMac, kbd, keychainName, modKey } from "./platform";
import { openMenu } from "./ContextMenu";
import { copyText } from "./copy";
import { TerminalPrefs, terminalTheme } from "./prefs";
import { getUiTheme, useUiTheme } from "./theme";
import { CliStatus, STATUS_REPLY } from "./cliStatus";
import { ConnectScreen } from "./ConnectScreen";
import { LinkAlert } from "./LinkAlert";
import { TypeAhead } from "./typeahead";

type Status =
  | { kind: "connecting" }
  | { kind: "hostKey"; key: TrustedKey }
  | { kind: "secret"; need: NeedSecret }
  | { kind: "connected" }
  | { kind: "error"; message: string }
  | { kind: "exited"; code: number }
  | { kind: "lost"; retryIn: number };

/** 断线重连的退避间隔（秒），用完后一直按最后一档重试 */
const RETRY_DELAYS = [1, 2, 5, 10, 30];
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 终端窗格对应的远端 tmux 会话名；没用 tmux 为 null。窗格 key 不变（含重启后恢复的）就接回同一个 */
export const tmuxSession = (host: Host, p: { session?: string; paneKey: string }) => p.session ?? (host.tmux ? `ccws-${p.paneKey.slice(0, 8)}` : null);

/** 父组件通过它往窗格里发文字（快捷命令）或拿焦点 */
export interface PaneControl {
  send: (text: string) => void;
  focus: () => void;
}

interface Props {
  host: Host;
  /** 窗格唯一键，开启 tmux 时用来生成稳定的远端会话名，重连时接回同一个会话 */
  paneKey: string;
  /** 接回已有 tmux 会话时指定会话名 */
  session?: string;
  /** 第一次连上后自动输入并执行的命令（如「在终端中继续」对话的 claude --resume）；重连不再执行 */
  command?: string;
  /** 所在标签是否在前台 */
  visible: boolean;
  /** 是否是标签内当前窗格 */
  focused: boolean;
  prefs: TerminalPrefs;
  onTitle: (title: string) => void;
  /** 远端响铃 / 发通知且用户没在看这个窗格 */
  onAttention: () => void;
  /** 里面的命令行 Claude 开始/结束干活、开始/不再等你处理，标签据此显示 */
  onRunning: (running: boolean) => void;
  onNeeds: (needs: boolean) => void;
  onFocus: () => void;
  onSplit: (dir: "row" | "col") => void;
  onClose: () => void;
  /** 窗格卸载（关闭）时调用，done 为远端程序是否确认已结束（见 api.terminalClose）；没连着时按之前是否已正常退出算 */
  onClosed?: (done: Promise<boolean>) => void;
  onControl: (ctl: PaneControl | null) => void;
  /** 连接状态变化（主机页的状态灯用）；null = 已退出或窗格关闭 */
  onConn: (st: ConnState | null) => void;
  /** 连接失败卡片上的「编辑主机」 */
  onEditHost?: () => void;
}

export function TerminalView(props: Props) {
  const { host, visible, focused, prefs } = props;
  const uiTheme = useUiTheme();
  const boxRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const idRef = useRef<string | null>(null);
  /** 远端程序已正常退出（收到退出码），重新连上后清掉 */
  const exitedRef = useRef(false);
  const webglLost = useRef(false);
  const reloadWebgl = useRef<() => void>(() => {});
  /** 最近一次尚未收到输出的按键时间（诊断回显延迟用） */
  const keyAt = useRef(0);
  /** 预测回显：高延迟时先在本地画出输入的字 */
  const typeAheadRef = useRef<TypeAhead | null>(null);
  /** 在这个时间点之前不回答终端型号查询（见 onData） */
  const quietUntil = useRef(0);
  // xterm 的回调只在初始化时注册一次，用 ref 读最新的 props
  const propsRef = useRef(props);
  propsRef.current = props;
  const cliRef = useRef<CliStatus | null>(null);
  const retryRef = useRef({ count: 0, timer: 0 });
  const commandSent = useRef(false);
  const [status, setStatus] = useState<Status>({ kind: "connecting" });
  const [attempt, setAttempt] = useState(0);
  /** 连续连接失败次数和最近一次的时间：同一个错误反复出现时，用户也能看出重连确实试过了 */
  const [fails, setFails] = useState({ n: 0, at: 0 });
  const [trust, setTrust] = useState<TrustedKey | null>(null);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  // 连接状态报给主机页的状态灯；窗格关掉时撤掉
  useEffect(() => {
    const k = status.kind;
    propsRef.current.onConn(k === "connected" ? "ok" : k === "lost" || k === "error" ? "error" : k === "exited" ? null : "wait");
  }, [status.kind]);
  useEffect(() => () => propsRef.current.onConn(null), []);
  const [remember, setRemember] = useState(true);
  const [secretInput, setSecretInput] = useState("");
  const [search, setSearch] = useState<string | null>(null);
  const session = tmuxSession(host, props);

  // xterm 实例跟随组件生命周期，重连时复用同一块屏幕
  useEffect(() => {
    const term = new Terminal({
      fontFamily: prefs.fontFamily,
      fontSize: prefs.fontSize,
      scrollback: prefs.scrollback,
      theme: terminalTheme(prefs.theme, getUiTheme()),
      cursorBlink: true,
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    const searchAddon = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(searchAddon);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    term.loadAddon(new WebLinksAddon((_e, uri) => openUrl(uri)));
    term.open(boxRef.current!);
    // WebGL 上下文会被浏览器回收（长时间隐藏、GPU 重置、开太多画布）：不处理的话画面停住不动，按键没回显。
    // 丢失时释放它退回 DOM 渲染，重新可见时再试着装回去
    reloadWebgl.current = () => {
      try {
        const gl = new WebglAddon();
        gl.onContextLoss(() => {
          gl.dispose();
          webglLost.current = true;
          term.refresh(0, term.rows - 1);
        });
        term.loadAddon(gl);
        webglLost.current = false;
      } catch {
        // WebGL 不可用时退回 DOM 渲染
      }
    };
    reloadWebgl.current();
    fit.fit();
    const typeAhead = new TypeAhead(term, () => terminalTheme(propsRef.current.prefs.theme, getUiTheme()));
    typeAhead.enabled = prefs.predictiveEcho;
    typeAheadRef.current = typeAhead;

    /** 窗格已关闭，迟到的粘贴不再写 */
    let closed = false;
    const send = (data: Uint8Array) => {
      if (!idRef.current) return;
      if (!keyAt.current) keyAt.current = performance.now();
      const id = idRef.current;
      api.terminalWrite(id, data).catch(() => writeFailed(id));
    };

    // 剪贴板走 Tauri 插件，WebView 原生 copy/paste 在这里不可靠
    const copySelection = () => {
      const sel = term.getSelection();
      if (!sel) return false;
      // 去掉每行行尾填充空格，粘贴到编辑器里不脏
      copyText(sel.split("\n").map((l) => l.trimEnd()).join("\n"));
      term.clearSelection();
      return true;
    };
    // 优先粘文本；剪贴板里是复制的文件或图片时传到远端，插入远端路径交给 Claude Code 读取。
    // 只粘进按下粘贴时的那个连接：读剪贴板、上传期间断线重连过，可能已是另一个 shell，不能往里打字
    const paste = async () => {
      const id = idRef.current;
      if (!id) return;
      const put = (text: string) => {
        if (closed) return false;
        if (idRef.current === id) term.paste(text);
        else term.write("\r\n\x1b[33m[粘贴期间连接断开过，没有粘贴，请重新粘贴]\x1b[0m\r\n");
        return idRef.current === id;
      };
      const text = await readText().catch(() => "");
      if (text) return void put(text);
      try {
        const files = await api.clipboardFiles();
        for (const f of files) if (!put((await api.chatUpload(host.id, f)) + " ")) return;
        if (files.length) return;
        const path = await api.terminalPasteImage(id);
        if (path) put(path + " ");
      } catch (e) {
        if (!closed) term.write(`\r\n\x1b[31m[粘贴失败：${errorText(e)}]\x1b[0m\r\n`);
      }
    };
    // 强制重绘：缩一列再还原，远端收到两次 SIGWINCH 会整屏重画，清掉 TUI 残影
    const redraw = () => {
      const { cols, rows } = term;
      term.resize(Math.max(cols - 1, 2), rows);
      setTimeout(() => term.resize(cols, rows), 60);
    };

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      const key = e.key.toLowerCase();
      // 快捷键主修饰键：Windows 是 Ctrl，macOS 是 ⌘（Mac 上 Ctrl 留给终端自己，如 ^C）
      const mod = modKey(e);
      const ctrlShift = mod && e.shiftKey && !e.altKey;
      // Shift+Enter 发 LF：Claude Code 视为换行而不是提交；bash 里 LF 等同回车，无副作用
      if (e.key === "Enter" && e.shiftKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        send(encoder.encode("\n"));
        return false;
      }
      // Ctrl+C：有选区就复制（同 Windows Terminal），否则照常发 ^C；Ctrl+Shift+C 始终复制。
      // macOS：⌘C 始终复制（和系统终端一致），Ctrl+C 始终是 ^C
      if (mod && !e.altKey && key === "c" && (isMac || e.shiftKey || term.hasSelection())) {
        e.preventDefault();
        copySelection();
        return false;
      }
      // Ctrl+V / Ctrl+Shift+V（macOS ⌘V）粘贴（term.paste 自带 bracketed paste）
      if (mod && !e.altKey && key === "v") {
        e.preventDefault();
        paste();
        return false;
      }
      // Ctrl+Shift+：R 重绘 / F 搜索 / D 向右分屏 / E 向下分屏 / W 关闭窗格
      const shortcuts: Record<string, () => void> = {
        r: redraw,
        f: () => setSearch((s) => s ?? ""),
        d: () => propsRef.current.onSplit("row"),
        e: () => propsRef.current.onSplit("col"),
        w: () => propsRef.current.onClose(),
      };
      if (ctrlShift && shortcuts[key]) {
        e.preventDefault();
        shortcuts[key]();
        return false;
      }
      return true;
    });
    // 右键：有选区复制，否则粘贴（PuTTY / Windows Terminal 习惯）；Shift+右键弹完整菜单
    boxRef.current!.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!e.shiftKey) {
        if (!copySelection()) paste();
        return;
      }
      openMenu(e, [
        { label: "复制", hint: kbd("Ctrl+Shift+C"), disabled: !term.hasSelection(), onClick: copySelection },
        { label: "粘贴", hint: kbd("Ctrl+V"), onClick: paste },
        { label: "全选", onClick: () => term.selectAll() },
        { label: "清屏", onClick: () => term.clear() },
        { label: "搜索", hint: kbd("Ctrl+Shift+F"), onClick: () => setSearch((s) => s ?? "") },
        { label: "重绘", hint: kbd("Ctrl+Shift+R"), onClick: redraw },
        "sep",
        { label: "向右分屏", hint: kbd("Ctrl+Shift+D"), onClick: () => propsRef.current.onSplit("row") },
        { label: "向下分屏", hint: kbd("Ctrl+Shift+E"), onClick: () => propsRef.current.onSplit("col") },
        { label: "关闭窗格", hint: kbd("Ctrl+Shift+W"), danger: true, onClick: () => propsRef.current.onClose() },
      ]);
    });
    term.textarea?.addEventListener("focus", () => propsRef.current.onFocus());

    // 通知：用户没在看这个窗格（窗口失焦、切到别的标签或窗格）时才打扰
    const notify = (body: string) => {
      const p = propsRef.current;
      if (document.hasFocus() && p.visible && p.focused) return;
      p.onAttention();
      api
        .notify(p.host.name, body)
        .catch((e) => term.write(`\r\n\x1b[31m[系统通知失败：${errorText(e)}]\x1b[0m\r\n`));
      getCurrentWindow().requestUserAttention(UserAttentionType.Informational);
    };
    const cli = new CliStatus(notify, (running, needs) => {
      propsRef.current.onRunning(running);
      propsRef.current.onNeeds(needs);
    });
    cliRef.current = cli;
    // OSC 7501：命令行 Claude 的运行状态；收到询问就应答，它才会上报
    term.parser.registerOscHandler(7501, (data) => {
      if (data === "?") {
        cli.reset(); // 新起的程序，上一个没来得及清掉的状态作废
        send(encoder.encode(STATUS_REPLY));
      } else cli.report(data);
      return true;
    });
    term.onBell(() => cli.active || notify("终端响铃，可能在等你输入"));
    // OSC 9：iTerm2 风格通知（Claude Code preferredNotifChannel=iterm2 时使用）；9;4 是进度条，忽略
    term.parser.registerOscHandler(9, (data) => {
      if (!data.startsWith("4;")) notify(data);
      return true;
    });
    // OSC 777;notify;标题;正文（rxvt / Ghostty 风格）
    term.parser.registerOscHandler(777, (data) => {
      const [kind, title, body] = data.split(";");
      if (kind === "notify") notify(body ? `${title}：${body}` : title);
      return true;
    });
    // OSC 52：远端程序写本地剪贴板（Claude Code / tmux / vim 的复制）。只允许写，拒绝读取请求
    term.parser.registerOscHandler(52, (data) => {
      const b64 = data.slice(data.indexOf(";") + 1);
      if (b64 && b64 !== "?") {
        try {
          writeText(decoder.decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
        } catch {
          // 非法 base64 直接忽略
        }
      }
      return true;
    });
    term.onTitleChange((t) => {
      const title = cli.title(t);
      if (title !== null) propsRef.current.onTitle(title);
    });

    term.onData((s) => {
      // tmux 接入时会问外层终端型号（DA 查询），xterm 自动应答 ESC[?1;2c / ESC[>0;276;0c。
      // 应答要绕网络一圈，晚到时 tmux 已不再等，会被当成键盘输入出现在命令行（"1;2c0;276;0"）。
      // 刚连上的几秒里丢掉这类应答，tmux 收不到就按默认能力工作
      if (performance.now() < quietUntil.current && /^(\x1b\[[?>][\d;]*c)+$/.test(s)) return;
      send(encoder.encode(s));
      if (idRef.current) typeAhead.onInput(s);
    });
    term.onBinary((s) => send(Uint8Array.from(s, (c) => c.charCodeAt(0))));
    term.onResize(({ cols, rows }) => idRef.current && api.terminalResize(idRef.current, cols, rows));

    const observer = new ResizeObserver(() => boxRef.current?.offsetParent && fit.fit());
    observer.observe(boxRef.current!);
    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = searchAddon;
    propsRef.current.onControl({ send: (text) => send(encoder.encode(text)), focus: () => term.focus() });
    return () => {
      propsRef.current.onControl(null);
      observer.disconnect();
      clearTimeout(retryRef.current.timer);
      // 用户关窗格/标签：顺带结束远端 tmux 会话。
      // 没连着（重连中、已退出）的：普通终端远端报过退出才算结束；tmux 脱离后会话可能还在，不算
      const done = idRef.current
        ? api.terminalClose(idRef.current, true).catch(() => false)
        : Promise.resolve(exitedRef.current && !session);
      propsRef.current.onClosed?.(done);
      closed = true;
      cli.reset();
      idRef.current = null;
      typeAhead.dispose();
      term.dispose();
    };
  }, []);

  // 终端设置、界面主题变化时实时生效
  useEffect(() => {
    const term = termRef.current!;
    term.options.fontFamily = prefs.fontFamily;
    term.options.fontSize = prefs.fontSize;
    term.options.scrollback = prefs.scrollback;
    term.options.theme = terminalTheme(prefs.theme, uiTheme);
    fitRef.current?.fit();
    if (typeAheadRef.current) {
      typeAheadRef.current.enabled = prefs.predictiveEcho;
      if (!prefs.predictiveEcho) typeAheadRef.current.clear();
    }
  }, [prefs, uiTheme]);

  // 断线后按退避间隔自动重连
  const scheduleRetry = () => {
    const r = retryRef.current;
    const delay = RETRY_DELAYS[Math.min(r.count, RETRY_DELAYS.length - 1)];
    r.count++;
    setStatus({ kind: "lost", retryIn: delay });
    clearTimeout(r.timer);
    r.timer = window.setTimeout(() => setAttempt((n) => n + 1), delay * 1000);
  };

  const onExit = (code: number | null) => {
    idRef.current = null;
    // tmux 断线后里面的 claude 还在跑：留着断开前的状态，重连后发现已做完的照样通知
    if (!session || code != null) cliRef.current?.reset();
    if (code == null) {
      termRef.current!.write("\r\n\x1b[33m[连接已断开，正在重连…]\x1b[0m\r\n");
      scheduleRetry();
    } else {
      exitedRef.current = true;
      setStatus({ kind: "exited", code });
    }
  };
  /** 写不进去说明已经断开。退出通知通常紧跟着到（带退出码，正常退出不重连），等一下还没到就按断线处理 */
  const writeFailed = (id: string) => setTimeout(() => idRef.current === id && onExit(null), 1000);

  useEffect(() => {
    const term = termRef.current!;
    let cancelled = false;
    /** 连接还没返回 id 就先到的断开通知（id → 退出码），拿到 id 时核对 */
    const earlyExits = new Map<string, number | null>();
    const unlisten = listen<{ id: string; exitCode: number | null }>("terminal-exit", (e) => {
      const { id, exitCode } = e.payload;
      if (cancelled) return;
      if (id === idRef.current) onExit(exitCode);
      else if (!idRef.current) earlyExits.set(id, exitCode);
    });
    setStatus({ kind: "connecting" });
    quietUntil.current = Infinity;
    const channel = new Channel<ArrayBuffer>();
    channel.onmessage = (buf) => {
      // 诊断：按键后超过 1.5 秒才有输出，记下当时的渲染状态，分辨是本机画不出来还是云端没响应
      if (keyAt.current) {
        const ms = performance.now() - keyAt.current;
        if (ms > 1500) console.warn(`[终端 ${host.name}] 按键后 ${Math.round(ms)}ms 才收到输出（WebGL ${webglLost.current ? "已丢失，用 DOM 渲染" : "正常"}）`);
        keyAt.current = 0;
      }
      const ta = typeAheadRef.current;
      ta?.onOutput();
      term.write(new Uint8Array(buf), ta?.afterWrite);
    };
    // 先订阅好断开通知再连接：反过来的话，刚连上就断的通知会漏掉，一直显示已连接
    unlisten
      .then(() => (cancelled ? null : api.terminalOpen(host.id, term.cols, term.rows, { trust, secrets, remember, session }, channel)))
      .then((id) => {
        if (id === null) return;
        if (cancelled) return api.terminalClose(id);
        if (earlyExits.has(id)) {
          onExit(earlyExits.get(id)!);
          return;
        }
        idRef.current = id;
        exitedRef.current = false;
        quietUntil.current = performance.now() + 5000;
        retryRef.current.count = 0;
        setFails({ n: 0, at: 0 });
        setStatus({ kind: "connected" });
        if (propsRef.current.focused) term.focus();
        // shell 还没起来也没关系：输入先进 PTY 缓冲，shell 就绪后读到
        const cmd = propsRef.current.command;
        if (cmd && !commandSent.current) {
          commandSent.current = true;
          api.terminalWrite(id, new TextEncoder().encode(cmd + "\r")).catch(() => {
            commandSent.current = false; // 没写进去，重连后再执行
            writeFailed(id);
          });
        }
      })
      .catch((e: CmdError) => {
        if (cancelled) return;
        if (e?.code === "hostKeyUnknown") setStatus({ kind: "hostKey", key: e });
        else if (e?.code === "needSecret") {
          setSecretInput("");
          setStatus({ kind: "secret", need: e });
        } else if (retryRef.current.count > 0) scheduleRetry(); // 自动重连中又失败：继续退避
        else {
          setFails((f) => ({ n: f.n + 1, at: Date.now() }));
          setStatus({ kind: "error", message: errorText(e) });
        }
      });
    return () => {
      cancelled = true;
      unlisten.then((f) => f()).catch(() => {});
    };
  }, [host.id, attempt, trust, secrets]);

  // 成为前台当前窗格时拿回焦点
  useEffect(() => {
    if (visible && focused) termRef.current?.focus();
  }, [visible, focused]);

  // 切回前台：WebGL 在后台丢了就装回去，并整屏重画一次
  useEffect(() => {
    const term = termRef.current;
    if (!visible || !term) return;
    if (webglLost.current) reloadWebgl.current();
    term.refresh(0, term.rows - 1);
  }, [visible]);

  useEffect(() => {
    if (search !== null) searchInputRef.current?.focus();
  }, [search !== null]);

  const reconnectNow = () => {
    clearTimeout(retryRef.current.timer);
    setAttempt((n) => n + 1);
  };

  const submitSecret = (need: NeedSecret) => {
    if (!secretInput) return;
    setSecrets((s) => ({ ...s, [need.secretKey]: secretInput }));
    setAttempt((n) => n + 1);
  };

  const closeSearch = () => {
    setSearch(null);
    searchRef.current?.clearDecorations();
    termRef.current?.focus();
  };

  return (
    <div className={`terminal-pane ${focused ? "focused" : ""}`} onMouseDown={props.onFocus}>
      <div ref={boxRef} className="terminal-box" />
      {search !== null && (
        <div className="search-bar">
          <input
            ref={searchInputRef}
            value={search}
            placeholder="搜索（Enter 下一个，Shift+Enter 上一个，Esc 关闭）"
            onChange={(e) => {
              setSearch(e.target.value);
              searchRef.current?.findNext(e.target.value, { incremental: true });
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") closeSearch();
              if (e.key === "Enter" && search) {
                if (e.shiftKey) searchRef.current?.findPrevious(search);
                else searchRef.current?.findNext(search);
              }
            }}
          />
          <button className="icon" onClick={closeSearch}>
            <Glyph c="×" />
          </button>
        </div>
      )}
      <ConnectScreen show={status.kind === "connecting"} ok={status.kind === "connected"} host={host} />
      {status.kind === "lost" && (
        <div className="terminal-banner error">
          <span>连接已断开，{status.retryIn} 秒后自动重连</span>
          <button onClick={reconnectNow}>立即重连</button>
        </div>
      )}
      {status.kind === "hostKey" && (
        <div className="pane-overlay">
          <div className="dialog">
            <h3>首次连接这台主机</h3>
            <p>
              {status.key.host}:{status.key.port} 的主机密钥指纹：
            </p>
            <code className="fingerprint">{status.key.fingerprint}</code>
            <p className="muted">确认与服务器上 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 的输出一致后再信任。</p>
            <div className="dialog-actions">
              <button onClick={() => setStatus({ kind: "error", message: "已取消连接" })}>取消</button>
              <button className="primary" onClick={() => setTrust(status.key)}>
                信任并连接
              </button>
            </div>
          </div>
        </div>
      )}
      {status.kind === "secret" && (
        <div className="pane-overlay">
          <form
            className="dialog host-form"
            onSubmit={(e) => {
              e.preventDefault();
              submitSecret(status.need);
            }}
          >
            <h3>
              {status.need.hostName} 的{status.need.kind === "password" ? "登录密码" : "私钥口令"}
            </h3>
            {status.need.wrong && <p className="form-error">刚才的{status.need.kind === "password" ? "密码" : "口令"}不正确，请重新输入</p>}
            <label>
              {status.need.kind === "password" ? "密码" : "口令"}：
              <input type="password" autoFocus value={secretInput} onChange={(e) => setSecretInput(e.target.value)} />
            </label>
            <label className="checkbox">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              记住（保存到{keychainName}）
            </label>
            <div className="dialog-actions">
              <button type="button" onClick={() => setStatus({ kind: "error", message: "已取消连接" })}>
                取消
              </button>
              <button type="submit" className="primary">
                连接
              </button>
            </div>
          </form>
        </div>
      )}
      {(status.kind === "error" || status.kind === "exited") && (
        <div className="pane-overlay">
          <LinkAlert
            kind={status.kind === "error" ? "fail" : "exited"}
            hostName={host.name}
            target={`${host.user}@${host.host}:${host.port}`}
            port={host.port}
            failure={status.kind === "error" ? { message: status.message, fails: fails.n, at: fails.at } : null}
            exitCode={status.kind === "exited" ? status.code : null}
            onRetry={reconnectNow}
            onEditHost={props.onEditHost}
          />
        </div>
      )}
    </div>
  );
}
