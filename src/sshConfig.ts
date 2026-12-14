/** 解析 ~/.ssh/config（导入主机用）：后端已把 Include 原地展开（src-tauri/src/ssh_config.rs） */

export interface Entry {
  alias: string;
  hostName: string;
  /** 配置里（含通配块）没写 User 时为空：OpenSSH 会用本机登录名，这里不猜，让用户填 */
  user: string;
  port: number;
  identityFile: string | null;
  proxyJump: string | null;
  /** 导入不了的原因（ProxyCommand、HostName 里不认识的 % 记号）：列表里标出、默认不勾，勾了提交时报出来 */
  unsupported: string[];
}

/** 去掉行尾注释：引号外、行首或空白后的 # 起到行尾（和 ssh -G 一致），引号里的 # 保留 */
function stripComment(line: string): string {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    else if (c === "#" && !quoted && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

/** Host 模式（* ? 通配，不区分大小写）转正则 */
const globRe = (p: string) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");

interface Block {
  patterns: string[];
  /** 后端展开 Include 时补的 CcwsWithin：外层 Host 块的模式，要同时匹配 */
  within: string[][];
  /** 外层是 Match 块（不解析）：整块不生效 */
  never?: boolean;
  opts: [string, string][];
}

/** 解析 ~/.ssh/config：列出 Host 行里的具体别名（不含通配符），关键字不区分大小写。
 *  每个别名按 OpenSSH 的规则从上到下套用所有匹配它的 Host 块（含 Host * 等通配块、! 排除），每个选项取第一次出现的值；
 *  第一个 Host 之前的选项对所有主机生效，Match 块不解析 */
export function parseSshConfig(text: string): Entry[] {
  const blocks: Block[] = [{ patterns: ["*"], within: [], opts: [] }];
  let current: Block | null = blocks[0];
  /** 最近一个 Host 行开的块：CcwsWithin 跟在它后面 */
  let last: Block | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = stripComment(raw).trim();
    if (!line) continue;
    const m = line.match(/^(\S+?)(?:\s*=\s*|\s+)(.+)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim().replace(/^"(.*)"$/, "$1");
    if (key === "host") blocks.push((current = last = { patterns: value.split(/\s+/), within: [], opts: [] }));
    else if (key === "match") current = last = null;
    else if (key === "ccwswithin") {
      const [, k, rest] = /^(\S+)\s*(.*)$/.exec(value) ?? [];
      if (last && k?.toLowerCase() === "host") last.within.push(rest.split(/\s+/));
      else if (last) last.never = true;
    } else current?.opts.push([key, value]);
  }
  const hit = (alias: string, patterns: string[]) =>
    patterns.some((p) => !p.startsWith("!") && globRe(p).test(alias)) &&
    !patterns.some((p) => p.startsWith("!") && globRe(p.slice(1)).test(alias));
  const matches = (alias: string, b: Block) => !b.never && hit(alias, b.patterns) && b.within.every((w) => hit(alias, w));
  // 别名只取它所在块真能生效的（套在别的 Host 块里、自己又对不上外层条件的不算）
  const aliases = [...new Set(blocks.slice(1).flatMap((b) => b.patterns.filter((a) => !/[*?!]/.test(a) && matches(a, b))))];
  return aliases.map((alias) => {
    const o = new Map<string, string>();
    for (const b of blocks.filter((b) => matches(alias, b))) for (const [k, v] of b.opts) if (!o.has(k)) o.set(k, v);
    const unsupported: string[] = [];
    // HostName 里 %h 是别名、%% 是百分号，其它记号这里展不开
    const hostName = (o.get("hostname") ?? alias).replace(/%(.)/g, (t, c) => {
      if (c === "h") return alias;
      if (c === "%") return "%";
      unsupported.push(`HostName 里的 ${t}`);
      return t;
    });
    const proxyCommand = o.get("proxycommand");
    if (proxyCommand && proxyCommand.toLowerCase() !== "none") unsupported.push("ProxyCommand");
    const jump = o.get("proxyjump");
    return {
      alias,
      hostName,
      user: o.get("user") ?? "",
      port: Number(o.get("port")) || 22,
      identityFile: o.get("identityfile") ?? null,
      // 多级跳板整条保留（逗号分隔，最后一段是直接跳到目标的那台），导入时校验能否对上应用里的跳板链
      proxyJump: !jump || jump.toLowerCase() === "none" ? null : jump.replace(/\s+/g, ""),
      unsupported,
    };
  });
}
