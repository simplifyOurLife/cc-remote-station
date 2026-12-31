/**
 * 输入法选字时的按键（Enter 上屏、Esc 取消、方向键翻候选）只归输入法：在窗口最外层拦下，界面上的快捷键、
 * 弹窗的 Esc 关闭、各输入框的 onKeyDown 都收不到，不用每处各自判断。只拦传播不拦默认行为，输入法照常工作。
 * keyCode 229：有的输入法、macOS 确认候选字的那次 Enter 没有 isComposing，只有它。
 * 终端除外：xterm 自己处理组词，要收到这些按键
 */
export function installImeGuard() {
  window.addEventListener(
    "keydown",
    (e) => {
      if (!e.isComposing && e.keyCode !== 229) return;
      const t = e.target;
      if (t instanceof Element && t.matches("input, textarea, [contenteditable]") && !t.closest(".xterm")) e.stopImmediatePropagation();
    },
    true,
  );
}
