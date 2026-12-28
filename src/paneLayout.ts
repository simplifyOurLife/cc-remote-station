/** 标签内窗格的排列：二叉树，叶子是窗格 key，中间节点把一块区域按比例切成两半 */
export type SplitDir = "row" | "col";
export interface Split {
  /** row 左右，col 上下 */
  dir: SplitDir;
  /** 前一半（左 / 上）占的比例 */
  ratio: number;
  a: Layout;
  b: Layout;
}
export type Layout = string | Split;
export type Side = "left" | "right" | "top" | "bottom";

/** 相对整个标签区域的百分比 */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Divider {
  /** 从根到这个切分的路径，如 "ab" */
  path: string;
  dir: SplitDir;
  ratio: number;
  /** 被切开的那块区域 */
  box: Rect;
}

const leaves = (l: Layout): string[] => (typeof l === "string" ? [l] : [...leaves(l.a), ...leaves(l.b)]);

/** 在 target 旁边切一半给 key；target 不在时原样返回 */
export function insertPane(l: Layout, target: string, key: string, side: Side): Layout {
  if (typeof l !== "string") return { ...l, a: insertPane(l.a, target, key, side), b: insertPane(l.b, target, key, side) };
  if (l !== target) return l;
  const first = side === "left" || side === "top";
  return { dir: side === "left" || side === "right" ? "row" : "col", ratio: 0.5, a: first ? key : l, b: first ? l : key };
}

/** 拿掉一个窗格，空出来的地方归它旁边的；拿空了返回 null */
export function removePane(l: Layout, key: string): Layout | null {
  if (typeof l === "string") return l === key ? null : l;
  const a = removePane(l.a, key);
  const b = removePane(l.b, key);
  return a && b ? { ...l, a, b } : (a ?? b);
}

/** 把窗格拖到另一个窗格的某一边；center 为互换位置 */
export function movePane(l: Layout, key: string, target: string, side: Side | "center"): Layout {
  const keys = leaves(l);
  if (key === target || !keys.includes(key) || !keys.includes(target)) return l;
  if (side !== "center") return insertPane(removePane(l, key)!, target, key, side);
  const swap = (n: Layout): Layout =>
    typeof n === "string" ? (n === key ? target : n === target ? key : n) : { ...n, a: swap(n.a), b: swap(n.b) };
  return swap(l);
}

export function setRatio(l: Layout, path: string, ratio: number): Layout {
  if (typeof l === "string") return l;
  if (!path) return { ...l, ratio };
  const side = path[0] as "a" | "b";
  return { ...l, [side]: setRatio(l[side], path.slice(1), ratio) };
}

/** 依次等分 */
const chain = (list: Layout[], dir: SplitDir): Layout =>
  list.length === 1 ? list[0] : { dir, ratio: 1 / list.length, a: list[0], b: chain(list.slice(1), dir) };

/** 均匀网格：2 个左右并排，4 个就是四宫格，除不尽时上面的行多放一个 */
function grid(keys: string[]): Layout {
  const rows = keys.length < 3 ? 1 : Math.round(Math.sqrt(keys.length));
  const out: Layout[] = [];
  for (let r = 0, at = 0; r < rows; r++) {
    const n = Math.ceil((keys.length - at) / (rows - r));
    out.push(chain(keys.slice(at, at + n), "row"));
    at += n;
  }
  return chain(out, "col");
}
export const gridOf = (l: Layout) => grid(leaves(l));

/** 恢复上次的标签时核对：没恢复的窗格从排列里去掉；没有排列记录、或对不上的，排成网格 */
export function restoreLayout(saved: Layout | undefined, keys: string[]): Layout {
  let l: Layout | null = saved ?? null;
  for (const k of l ? leaves(l) : []) if (l && !keys.includes(k)) l = removePane(l, k);
  return l && leaves(l).length === keys.length ? l : grid(keys);
}

/** 算出每个窗格的位置和所有分隔线 */
export function measure(l: Layout) {
  const rects = new Map<string, Rect>();
  const dividers: Divider[] = [];
  const walk = (n: Layout, box: Rect, path: string) => {
    if (typeof n === "string") return void rects.set(n, box);
    const { x, y, w, h } = box;
    const r = n.ratio;
    dividers.push({ path, dir: n.dir, ratio: r, box });
    walk(n.a, n.dir === "row" ? { x, y, w: w * r, h } : { x, y, w, h: h * r }, path + "a");
    walk(n.b, n.dir === "row" ? { x: x + w * r, y, w: w * (1 - r), h } : { x, y: y + h * r, w, h: h * (1 - r) }, path + "b");
  };
  walk(l, { x: 0, y: 0, w: 100, h: 100 }, "");
  return { rects, dividers };
}

export const rectStyle = (r: Rect) => ({ left: `${r.x}%`, top: `${r.y}%`, width: `${r.w}%`, height: `${r.h}%` });
