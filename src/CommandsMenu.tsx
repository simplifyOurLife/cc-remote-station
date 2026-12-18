import { useRef } from "react";
import { SlashCommand } from "./chatModel";
import { LOCAL_COMMANDS, NativePanel, PANEL_MENU } from "./chatConfig";
import { PopupMenu } from "./PopupMenu";
import { SKILL_ICON } from "./Skills";

/** 工具栏上的「⌘ 命令」按钮和菜单：压缩、清空、原生面板、技能选择和云端的其余斜杠命令。选了哪项都先收起菜单 */
export function CommandsMenu(p: {
  open: boolean;
  onOpen: (open: boolean) => void;
  slashCommands: SlashCommand[];
  skillCount: number;
  skillNames: Set<string>;
  onCompact: () => void;
  onClear: () => void;
  onPanel: (panel: NativePanel) => void;
  onSkills: () => void;
  /** 其余命令：填进输入框 */
  onCommand: (name: string) => void;
}) {
  const btn = useRef<HTMLButtonElement>(null);
  const pick = (run: () => void) => () => {
    p.onOpen(false);
    run();
  };
  return (
    <div className="menu-anchor">
      <button
        ref={btn}
        className={`act-btn${p.open ? " on" : ""}`}
        title="常用命令：压缩上下文、用量、模型、设置等（输入框打 / 也能用）"
        onClick={() => p.onOpen(!p.open)}
      >
        <i>⌘</i>
        <span>命令</span>
      </button>
      {p.open && (
        // 挂到 body 上并按窗口边界定位：原来右对齐向左长，说明一长就把左半边顶出窗格被裁掉
        <PopupMenu anchor={btn} onClose={() => p.onOpen(false)} className="commands-menu">
          <div className="menu-item" onClick={pick(p.onCompact)}>
            <span>压缩上下文</span>
            <code className="muted">/compact</code>
          </div>
          <div className="menu-item" onClick={pick(p.onClear)}>
            <span>清空，开新会话</span>
            <code className="muted">/clear</code>
          </div>
          {PANEL_MENU.map(([name, label]) => (
            <div key={name} className="menu-item" onClick={pick(() => p.onPanel(name))}>
              <span>{label}</span>
              <code className="muted">/{name}</code>
            </div>
          ))}
          {p.skillCount > 0 && (
            <div className="menu-item" onClick={pick(p.onSkills)}>
              <span>{SKILL_ICON} 选择技能…</span>
              <span className="muted menu-hint">共 {p.skillCount} 个，技能不在下面的命令里重复列出</span>
            </div>
          )}
          {p.slashCommands
            .filter((c) => c.name !== "compact" && c.name !== "clear" && !LOCAL_COMMANDS.some((l) => l.name === c.name) && !p.skillNames.has(c.name))
            .map((c) => (
              <div key={c.name} className="menu-item" title={c.description} onClick={pick(() => p.onCommand(c.name))}>
                <code>/{c.name}</code>
                {c.description && <span className="muted menu-hint">{c.description}</span>}
              </div>
            ))}
          {!p.slashCommands.length && <div className="menu-item muted">正在从云端 claude 读取可用命令…</div>}
        </PopupMenu>
      )}
    </div>
  );
}
