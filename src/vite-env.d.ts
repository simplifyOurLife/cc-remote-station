/// <reference types="vite/client" />

/** 各版本的更新说明，新版本在前（vite.config.ts 打包时从标签读） */
declare const __RELEASES__: { version: string; date: string; notes: string }[];

/** noVNC 不带类型，只声明用到的 */
declare module "@novnc/novnc" {
  export default class RFB {
    constructor(target: HTMLElement, channel: object, options?: { credentials?: { password?: string } });
    scaleViewport: boolean;
    resizeSession: boolean;
    background: string;
    addEventListener(type: string, fn: (e: CustomEvent) => void): void;
    sendCredentials(c: { password: string }): void;
    sendKey(keysym: number, code: string, down?: boolean): void;
    clipboardPasteFrom(text: string): void;
    focus(): void;
    disconnect(): void;
  }
}
