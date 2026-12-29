/** 技能：目录合并、输入框上方的技能选择器、消息里的技能标签、Skill 工具卡片的说明 */
import { createContext, RefObject, useContext, useMemo, useState } from "react";
import { Glyph } from "./LineIcon";
import type { SkillFile } from "./api";
import type { SkillDoc, SlashCommand } from "./chatModel";
import { FileLinkContext } from "./fileLinks";
import { Loading } from "./Loading";
import { Markdown } from "./Markdown";
import { PopupMenu } from "./PopupMenu";
import { useMinimal } from "./theme";

export const SKILL_ICON = "✺";

export interface Skill {
  name: string;
  description?: string;
  /** 分组名：项目 / 个人 / 插件 / 云端同步 / 内置 */
  group: string;
  /** SKILL.md 在云端的路径，内置技能没有 */
  path?: string;
  /** CLI 也认的别名（消息里的「/别名」同样认作这个技能） */
  aliases: string[];
}

const GROUPS: Record<string, string> = { project: "项目", user: "个人", plugin: "插件", synced: "云端同步" };
const ORDER = ["项目", "个人", "插件", "云端同步", "内置"];

/**
 * 上次在这台主机、这个工作目录看到的技能名：新会话第一轮开始前 CLI 还没报 skills，先用它。
 * 按目录分开存：项目技能只在各自目录下有，别的项目的名单不能拿来当候选
 */
const cacheKey = (hostId: string, cwd: string) => `ccws.skills.${hostId}:${cwd}`;
export function cachedSkillNames(hostId: string, cwd: string): string[] {
  try {
    return JSON.parse(localStorage.getItem(cacheKey(hostId, cwd)) ?? "[]");
  } catch {
    return [];
  }
}
/** CLI 报了名单就记下，空名单也记（技能都删了，旧名单不能再当候选）；null 是还没报，不动缓存 */
export function cacheSkillNames(hostId: string, cwd: string, names: string[] | null) {
  if (names) localStorage.setItem(cacheKey(hostId, cwd), JSON.stringify(names));
}

/** 只有一份时返回它；零份或多份（有歧义）都当找不到，不给可能错的预览 */
const only = (hits: SkillFile[]) => (new Set(hits.map((f) => f.path)).size === 1 ? hits[0] : undefined);

/**
 * 按技能的全部身份（正式名和 CLI 报的别名）找 SKILL.md。全名对得上的优先；对上不止一份就不确定，不给预览。
 * 插件技能的文件名本身带「插件名:」，必须全名一致，不拿别的插件或项目、个人里同名的顶替；
 * 任一身份带前缀时，不带前缀的文件一律不算全名命中。
 * 只有云端同步的技能文件名不带前缀：全名都对不上时，带前缀的身份才按冒号后的短名在同步技能里找，同样要唯一
 */
function fileOf(ids: string[], files: SkillFile[]): SkillFile | undefined {
  // 身份里带命名空间（插件或同步技能，CLI 可能把它归一到不带前缀的正式名）：只认同样带前缀的文件，
  // 不带前缀的项目、个人同名文件不能确认是它，宁可不给预览
  const namespaced = ids.some((n) => n.includes(":"));
  const exact = files.filter((f) => ids.includes(f.name) && (!namespaced || f.name.includes(":")));
  // 工作目录和上级目录里同名的项目技能：扫描从近到远，取最近的（和 CLI 一致），不算歧义
  if (exact.length && exact.every((f) => f.source === "project")) return exact[0];
  if (exact.length) return only(exact);
  const shorts = ids.filter((n) => n.includes(":")).map((n) => n.split(":").pop()!);
  return shorts.length ? only(files.filter((f) => f.source === "synced" && shorts.includes(f.name))) : undefined;
}

/**
 * 技能目录：名单以 CLI 报的 skills 为准（还没报时用缓存的名单加扫到的文件），
 * 说明取 CLI 解析好的命令说明，来源和路径取扫到的 SKILL.md
 */
export function buildCatalog(skills: string[] | null, cached: string[], commands: SlashCommand[], files: SkillFile[]): Skill[] {
  const raw = skills ?? [...cached, ...files.map((f) => f.name)];
  // 同一个技能可能以正式名或别名出现（init 报别名、扫到的文件是短名）：统一成 initialize 里的正式名再去重
  const commandOf = (n: string) => commands.find((c) => c.name === n || c.aliases?.includes(n));
  const names = [...new Set(raw.map((n) => commandOf(n)?.name ?? n))];
  return names
    .map((name) => {
      const c = commandOf(name);
      const f = fileOf([name, ...(c?.aliases ?? [])], files);
      return {
        name,
        description: c?.description,
        group: f ? (GROUPS[f.source] ?? "个人") : "内置",
        path: f?.path,
        aliases: c?.aliases ?? [],
      };
    })
    .sort((a, b) => ORDER.indexOf(a.group) - ORDER.indexOf(b.group) || a.name.localeCompare(b.name));
}

/** 消息开头的「/技能名 」拆出来；不是已知技能就返回 null */
export function splitSkill(text: string, names: Set<string>): { name: string; rest: string } | null {
  const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m && names.has(m[1]) ? { name: m[1], rest: m[2] ?? "" } : null;
}

/** 对话窗格提供：已知技能名、打开某个技能的 SKILL.md */
export interface SkillLinks {
  names: Set<string>;
  open: (name: string) => void;
}
export const SkillContext = createContext<SkillLinks | null>(null);

export function SkillChip({ name, onRemove }: { name: string; onRemove?: () => void }) {
  const links = useContext(SkillContext);
  const minimal = useMinimal();
  return (
    <span className="skill-chip">
      <span className="skill-chip-name" title="查看技能说明" onClick={() => links?.open(name)}>
        <Glyph c={SKILL_ICON} size={13} /> {!minimal && "技能 "}<b>{name}</b>
      </span>
      {onRemove && (
        <button className="icon" title="不用这个技能" onClick={onRemove}>
          <Glyph c="×" />
        </button>
      )}
    </span>
  );
}

/** 技能选择器：搜索、按来源分组；点一项选中，点「说明」预览 SKILL.md */
export function SkillPicker(p: {
  anchor: RefObject<HTMLElement | null>;
  catalog: Skill[];
  loading: boolean;
  /** 扫描技能文件失败（如 SSH 断了）：显示原因和重试 */
  error?: string;
  onRetry?: () => void;
  onPick: (name: string) => void;
  onDetail: (s: Skill) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const shown = useMemo(() => {
    const k = q.trim().toLowerCase();
    return k ? p.catalog.filter((s) => s.name.toLowerCase().includes(k) || s.description?.toLowerCase().includes(k)) : p.catalog;
  }, [q, p.catalog]);
  return (
    <PopupMenu anchor={p.anchor} onClose={p.onClose} className="skill-menu">
      {/* 搜索框里点击、打字不关菜单 */}
      <div className="skill-search" onClick={(e) => e.stopPropagation()}>
        <input
          autoFocus
          value={q}
          placeholder="搜索技能名或说明"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            // 输入法组词中的 Enter 是确认字词，交给输入法
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter" && shown.length) {
              e.preventDefault();
              p.onPick(shown[0].name);
              p.onClose();
            }
          }}
        />
      </div>
      {shown.map((s, i) => (
        <div key={s.name}>
          {(i === 0 || shown[i - 1].group !== s.group) && <div className="skill-group">{s.group}</div>}
          <div className="menu-item skill-item" title={s.description} onClick={() => p.onPick(s.name)}>
            <code>{s.name}</code>
            <span className="muted menu-hint">{s.description}</span>
            <button
              className="link"
              disabled={!s.path}
              title={s.path ? "预览这个技能的 SKILL.md" : "内置技能，没有可预览的文件"}
              onClick={(e) => {
                e.stopPropagation();
                p.onDetail(s);
                p.onClose();
              }}
            >
              说明
            </button>
          </div>
        </div>
      ))}
      {p.error && (
        <div className="menu-item muted" onClick={(e) => e.stopPropagation()}>
          读取云端技能失败：{p.error}
          {p.onRetry && (
            <button className="link" onClick={p.onRetry}>
              重试
            </button>
          )}
        </div>
      )}
      {!shown.length &&
        !p.error &&
        (p.loading ? <Loading text="正在读取云端技能" className="skill-loading" /> : <div className="menu-item muted">{q ? "没有匹配的技能" : "云端没有可用的技能"}</div>)}
    </PopupMenu>
  );
}

/** Skill 工具卡片的内容：参数 + 加载的技能说明（可在预览里打开 SKILL.md） */
export function SkillCardBody({ input, doc, hasResult }: { input: Record<string, any>; doc?: SkillDoc; hasResult?: boolean }) {
  const links = useContext(FileLinkContext);
  return (
    <>
      {input.args && <pre className="tool-output">{String(input.args)}</pre>}
      {doc ? (
        <details className="paste-block skill-doc">
          <summary>
            已加载技能说明 <span className="muted">· {doc.text.split("\n").length} 行</span>
            {links && (
              <button
                className="link"
                onClick={(e) => {
                  e.preventDefault();
                  links.open({ path: `${doc.dir.replace(/\/+$/, "")}/SKILL.md` });
                }}
              >
                在预览中打开
              </button>
            )}
          </summary>
          <div className="skill-doc-body">
            <Markdown text={doc.text} />
          </div>
        </details>
      ) : (
        !hasResult && <div className="muted small-text">技能说明尚未加载</div>
      )}
    </>
  );
}
