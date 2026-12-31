import { draftKey } from "./chatShared";

/** 正开着的新对话占着哪个草稿 key：key → 窗格。同一目录可以同时开几个新对话，各占一个 */
const taken = new Map<string, object>();

/**
 * 同一目录第 n 个新对话的 key。第一个就是「目录」；之后的换前缀、序号写在目录前面，和名字里带 #2 之类的目录不会撞。
 * 名字本身以 #数字 结尾的目录，第一个也用新写法：旧的「目录#2」分不清是它的，还是「目录」的第二个新对话留下的，不自动填、也不删
 */
const slotKey = (hostId: string, dir: string, n: number) =>
  n === 1 && !/#\d+$/.test(dir) ? draftKey(hostId, dir) : `ccws.draftn.${hostId}.${n}.${dir}`;

/** key 是这个目录的第几个，不是它的返回 0 */
function slotOf(key: string, hostId: string, dir: string): number {
  if (key === slotKey(hostId, dir, 1)) return 1;
  const n = Number(/^\d+(?=\.)/.exec(key.slice(`ccws.draftn.${hostId}.`.length))?.[0]);
  return n > 1 && key === slotKey(hostId, dir, n) ? n : 0;
}

/**
 * 还没有会话 id 的新对话用的草稿 key，同一窗格在同一目录总拿到同一个。
 * 重启、关掉重开后窗格都是新的，靠固定的 key 找回文字，所以优先拿留有文字的，没有就拿最小的空位（不设上限）
 */
export function newDraftKey(owner: object, hostId: string, dir: string): string {
  for (const [k, o] of taken) if (o === owner && slotOf(k, hostId, dir)) return k;
  const saved = savedKeys()
    .filter((k) => slotOf(k, hostId, dir) && !taken.has(k))
    .sort((a, b) => slotOf(a, hostId, dir) - slotOf(b, hostId, dir));
  let n = 1;
  while (taken.has(slotKey(hostId, dir, n))) n++;
  const key = saved[0] ?? slotKey(hostId, dir, n);
  taken.set(key, owner);
  return key;
}

/** 让出草稿 key：对话拿到会话 id 时让出那一个，关窗格时全部。返回让出的 */
export function releaseDrafts(owner: object, only?: string): string[] {
  const keys = [...taken].filter(([k, o]) => o === owner && (!only || k === only)).map(([k]) => k);
  keys.forEach((k) => taken.delete(k));
  return keys;
}

/** 留有文字的草稿（没文字时 key 会删掉） */
function savedKeys(): string[] {
  try {
    return Object.keys(localStorage).filter((k) => k.startsWith("ccws.draft") && localStorage.getItem(k));
  } catch {
    return []; // 存储不可用时只是没有草稿
  }
}
