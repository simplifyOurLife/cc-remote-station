import { useMemo, useRef } from "react";
import { api } from "./api";
import { FileLinks } from "./fileLinks";

/** 一次查路径是否存在最多带几个（和后端 preview::exists 的上限一致） */
const EXISTS_BATCH = 200;

/**
 * 正文里像路径的行内代码要远端确认存在：结果按「主机+目录+路径」缓存，同一时刻的查询攒起来，
 * 按主机和目录分组（相对路径要按各自的目录解析）、每组按后端上限分批，一批一次 SSH 调用。
 * open 须是稳定引用（只随主机和目录重建）
 */
export function useFileLinks(hostId: string, cwd: string, open: FileLinks["open"]): FileLinks {
  const existCache = useRef(new Map<string, Promise<boolean>>());
  const existQueue = useRef<{ key: string; hostId: string; dir: string; path: string; resolve: (ok: boolean) => void }[]>([]);
  return useMemo<FileLinks>(() => {
    const flush = () => {
      const groups = new Map<string, typeof existQueue.current>();
      for (const x of existQueue.current) {
        const g = `${x.hostId}\0${x.dir}`;
        groups.set(g, [...(groups.get(g) ?? []), x]);
      }
      existQueue.current = [];
      /** 没查到结果的（没连上、后端没返回这一项）不算「不存在」，不留缓存，下次再查 */
      const unknown = (x: { key: string; resolve: (ok: boolean) => void }) => {
        existCache.current.delete(x.key);
        x.resolve(false);
      };
      for (const list of groups.values())
        for (let i = 0; i < list.length; i += EXISTS_BATCH) {
          const q = list.slice(i, i + EXISTS_BATCH);
          api.filesExist(q[0].hostId, q[0].dir, q.map((x) => x.path)).then(
            (r) => q.forEach((x, j) => (j < r.length ? x.resolve(r[j]) : unknown(x))),
            () => q.forEach(unknown),
          );
        }
    };
    return {
      open,
      exists: (path) => {
        const key = `${hostId}\0${cwd}\0${path}`;
        let p = existCache.current.get(key);
        if (!p) {
          p = new Promise((resolve) => {
            if (!existQueue.current.length) setTimeout(flush, 80);
            existQueue.current.push({ key, hostId, dir: cwd, path, resolve });
          });
          existCache.current.set(key, p);
        }
        return p;
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId, cwd]);
}
