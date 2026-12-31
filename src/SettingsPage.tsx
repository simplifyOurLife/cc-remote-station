import { useRef, useState } from "react";
import { Glyph, IconName } from "./LineIcon";
import { ChatCachePanel, ChatPrefsPanel } from "./ChatCachePanel";
import { SnippetsPanel, TerminalPrefsPanel } from "./PrefsPanel";
import { api, errorText } from "./api";
import { ask, message } from "./modal";
import { UiPrefs } from "./prefs";
import { kbd } from "./platform";
import { SetHead } from "./SetRow";
import { setUiTheme, UiTheme, useUiTheme } from "./theme";
import { Updater, UpdatePanel } from "./Update";

export type SettingsGroup = "appearance" | "terminal" | "snippets" | "chat" | "about";

const GROUPS: { id: SettingsGroup; icon: string; line: IconName; label: string; desc: string }[] = [
  { id: "appearance", icon: "◐", line: "contrast", label: "外观", desc: "整个界面的风格，点一下立即切换，打开的终端和对话不受影响" },
  { id: "terminal", icon: "❯", line: "terminal", label: "终端", desc: "字体、配色和输入体验，改了立即作用到所有已打开的终端" },
  { id: "snippets", icon: "⚡", line: "bolt", label: "快捷命令", desc: "工作区标签栏「快捷命令」菜单里的命令" },
  { id: "chat", icon: "◈", line: "chat", label: "对话", desc: "对话偏好和历史会话的本机缓存" },
  { id: "about", icon: "ⓘ", line: "info", label: "关于", desc: "在线升级、版本记录和快捷键" },
];

const THEMES: { id: UiTheme; label: string; desc: string }[] = [
  { id: "minimal", label: "简约", desc: "暖灰底、少量点缀色，没有光效；会话列表并入左侧导航，模型和权限模式放进输入框" },
  { id: "neon", label: "霓虹", desc: "紫黑底、青与品红的霓虹光效，带扫描线和动画" },
];

/** 设置页：左侧分组，右侧只显示当前分组；所有设置改了即时保存 */
export function SettingsPage(p: {
  group: SettingsGroup;
  onGroup: (g: SettingsGroup) => void;
  prefs: UiPrefs;
  /** 返回存成了没有（设置还没读到时不存） */
  onSavePrefs: (p: UiPrefs) => Promise<boolean>;
  /** 改动没写进文件的原因，null 是都存好了 */
  prefsUnsaved: string | null;
  /** 终端和快捷命令的设置：null 已读到，空串在读，否则是读取失败的原因 */
  prefsError: string | null;
  onReloadPrefs: () => void;
  updater: Updater;
  onShowUpdate: () => void;
  onShortcuts: () => void;
}) {
  const [savedAt, setSavedAt] = useState(0);
  const prefs = useRef(p.prefs);
  prefs.current = p.prefs;
  const saved = () => setSavedAt(Date.now());
  const savePrefs = async (patch: Partial<UiPrefs>) => {
    if (await p.onSavePrefs({ ...prefs.current, ...patch })) saved();
  };
  const resetPrefs = async () => {
    if (!(await ask("终端设置和快捷命令恢复成默认值？读不出来的 ui.json 会改名留在原处，不删。", { title: "恢复默认", kind: "warning", okLabel: "恢复默认" }))) return;
    await api.uiPrefsReset().catch((e) => message(errorText(e), { title: "恢复默认", kind: "error" }));
    p.onReloadPrefs();
  };
  const needPrefs = p.group === "terminal" || p.group === "snippets";
  const cur = GROUPS.find((g) => g.id === p.group)!;
  const updateFound = p.updater.status === "found";
  const theme = useUiTheme();

  return (
    <div className="page settings-page">
      <nav className="set-nav">
        <h1>设置</h1>
        {GROUPS.map((g) => (
          <button key={g.id} className={`set-nav-item${g.id === p.group ? " active" : ""}`} onClick={() => p.onGroup(g.id)}>
            <span className="set-nav-icon"><Glyph c={g.icon} icon={g.line} /></span>
            {g.label}
            {g.id === "about" && updateFound && <span className="rail-count rail-update">新版本</span>}
          </button>
        ))}
        <p className="set-nav-foot muted small">改动即时保存</p>
      </nav>
      <div className="set-body">
        <SetHead tag={`SETTINGS · ${p.group.toUpperCase()}`} label={cur.label} desc={cur.desc} savedAt={savedAt} />
        {p.group === "appearance" && (
          <section className="page-card">
            <h3 className="dup">界面主题</h3>
            <div className="theme-list">
              {THEMES.map((t) => (
                <button
                  key={t.id}
                  className={`theme-card${t.id === theme ? " active" : ""}`}
                  aria-pressed={t.id === theme}
                  onClick={() => {
                    setUiTheme(t.id);
                    saved();
                  }}
                >
                  <span className={`theme-swatch ${t.id}`} aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                  <b>{t.label}</b>
                  <span className="muted">{t.desc}</span>
                </button>
              ))}
            </div>
          </section>
        )}
        {/* 没读到就不给改：显示的是默认值，存回去会盖掉原来的 */}
        {needPrefs && p.prefsError && (
          <section className="page-card">
            <p className="form-error">设置没读出来，现在用的是默认值，读到之前不能修改：{p.prefsError}</p>
            <div className="row">
              <button onClick={p.onReloadPrefs}>重新读取</button>
              <button onClick={resetPrefs}>恢复默认…</button>
            </div>
          </section>
        )}
        {needPrefs && p.prefsUnsaved !== null && (
          <section className="page-card">
            <p className="form-error">改动现在有效，但没有存进文件，重启后会丢：{p.prefsUnsaved}</p>
            <div className="row">
              <button onClick={() => savePrefs({})}>重试</button>
            </div>
          </section>
        )}
        {p.group === "terminal" && p.prefsError === null && <TerminalPrefsPanel value={p.prefs.terminal} onSave={(terminal) => savePrefs({ terminal })} />}
        {p.group === "snippets" && p.prefsError === null && <SnippetsPanel value={p.prefs.snippets} onSave={(snippets) => savePrefs({ snippets })} />}
        {p.group === "chat" && (
          <>
            <ChatPrefsPanel onSaved={saved} />
            <ChatCachePanel />
          </>
        )}
        {p.group === "about" && (
          <>
            <UpdatePanel updater={p.updater} onShow={p.onShowUpdate} />
            <section className="page-card">
              <h3>快捷键</h3>
              <div className="row set-keys">
                <span className="muted">
                  随时按 <kbd>F1</kbd> 或 <kbd>{kbd("Ctrl+Shift+A")}</kbd> 查看全部快捷键
                </span>
                <div className="grow" />
                <button onClick={p.onShortcuts}>查看快捷键</button>
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
