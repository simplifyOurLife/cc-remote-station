/// <reference types="vite/client" />

/** 各版本的更新说明，新版本在前（vite.config.ts 打包时从标签读） */
declare const __RELEASES__: { version: string; date: string; notes: string }[];
