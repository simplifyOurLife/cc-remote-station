import { useRef, useState } from "react";
import { ChatCachePanel, ChatPrefsPanel } from "./ChatCachePanel";
import { SnippetsPanel, TerminalPrefsPanel } from "./PrefsPanel";
import { UiPrefs } from "./prefs";
import { kbd } from "./platform";
import { SetHead } from "./SetRow";
import { Updater, UpdatePanel } from "./Update";

export type SettingsGroup = "terminal" | "snippets" | "chat" | "about";

const GROUPS: { id: SettingsGroup; icon: string; label: string; desc: string }[] = [
  { id: "terminal", icon: "❯", label: "终端", desc: "字体、配色和输入体验，改了立即作用到所有已打开的终端" },
  { id: "snippets", icon: "⚡", label: "快捷命令", desc: "工作区标签栏 ⚡ 菜单里的命令" },
  { id: "chat", icon: "◈", label: "对话", desc: "对话偏好和历史会话的本机缓存" },
  { id: "about", icon: "ⓘ", label: "关于", desc: "在线升级、版本记录和快捷键" },
];

/** 设置页：左侧分组，右侧只显示当前分组；所有设置改了即时保存 */
export function SettingsPage(p: {
  group: SettingsGroup;
  onGroup: (g: SettingsGroup) => void;
  prefs: UiPrefs;
  onSavePrefs: (p: UiPrefs) => void;
  updater: Updater;
  onShowUpdate: () => void;
  onShortcuts: () => void;
}) {
  const [savedAt, setSavedAt] = useState(0);
  const prefs = useRef(p.prefs);
  prefs.current = p.prefs;
  const saved = () => setSavedAt(Date.now());
  const savePrefs = (patch: Partial<UiPrefs>) => {
    p.onSavePrefs({ ...prefs.current, ...patch });
    saved();
  };
  const cur = GROUPS.find((g) => g.id === p.group)!;
  const updateFound = p.updater.status === "found";

  return (
    <div className="page settings-page">
      <nav className="set-nav">
        <h1>设置</h1>
        {GROUPS.map((g) => (
          <button key={g.id} className={`set-nav-item${g.id === p.group ? " active" : ""}`} onClick={() => p.onGroup(g.id)}>
            <span className="set-nav-icon">{g.icon}</span>
            {g.label}
            {g.id === "about" && updateFound && <span className="rail-count rail-update">新版本</span>}
          </button>
        ))}
        <p className="set-nav-foot muted small">改动即时保存</p>
      </nav>
      <div className="set-body">
        <SetHead tag={`SETTINGS · ${p.group.toUpperCase()}`} label={cur.label} desc={cur.desc} savedAt={savedAt} />
        {p.group === "terminal" && <TerminalPrefsPanel value={p.prefs.terminal} onSave={(terminal) => savePrefs({ terminal })} />}
        {p.group === "snippets" && <SnippetsPanel value={p.prefs.snippets} onSave={(snippets) => savePrefs({ snippets })} />}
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
