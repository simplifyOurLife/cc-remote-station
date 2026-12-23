import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";
// @ts-expect-error type error without @types/node package
import { execFileSync } from "node:child_process";
const host = process.env.TAURI_DEV_HOST;

/** 各版本的更新说明，取自 v* 标签（和升级弹窗同一份），打包时写进应用。新版本在前 */
function releases() {
  try {
    const out: string = execFileSync(
      "git",
      ["for-each-ref", "refs/tags/v*", "--sort=-v:refname", "--format=%(refname:short)%1f%(creatordate:short)%1f%(contents)%1e"],
      { encoding: "utf8" },
    );
    const list = out
      .split("\x1e")
      .filter((r) => r.trim())
      .map((r) => {
        const [tag, date, notes] = r.trim().split("\x1f");
        return { version: tag.slice(1), date, notes: notes.trim() };
      });
    // 构建没成、换个版本号重发的，两版说明一样，只留新的
    const body = (r: (typeof list)[number]) => r.notes.replace(`v${r.version}`, "").trim();
    return list.filter((r, i) => !i || body(r) !== body(list[i - 1]));
  } catch (e) {
    console.warn("读取版本标签失败，「版本记录」会是空的：", e);
    return [];
  }
}

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react()],
  define: { __RELEASES__: JSON.stringify(releases()) },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    // 避开 cc-bridge 开发服务占用的 1420/1421
    port: 1430,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1431,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**", "**/.ref/**"],
    },
  },
}));
