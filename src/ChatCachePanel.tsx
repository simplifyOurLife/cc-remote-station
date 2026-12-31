import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { ask } from "./modal";
import { hud } from "./copy";
import { api, ChatCacheInfo, errorText } from "./api";
import { coldNoticeOn, limitAction, promptSuggestionsOn, sendKey, setColdNotice, setLimitAction, setPromptSuggestions, setSendKey } from "./prefs";
import { Select } from "./Select";
import { SetRow, SetSwitch } from "./SetRow";
import { useMinimal } from "./theme";

const size = (b: number) => (b >= 1 << 30 ? `${(b / (1 << 30)).toFixed(1)} GB` : b >= 1 << 20 ? `${(b / (1 << 20)).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);

/** 设置页「对话」：本机的对话偏好，改了即时保存 */
export function ChatPrefsPanel({ onSaved }: { onSaved: () => void }) {
  const [suggest, setSuggest] = useState(promptSuggestionsOn);
  const [limit, setLimit] = useState(limitAction);
  const [key, setKey] = useState(sendKey);
  const [cold, setCold] = useState(coldNoticeOn);
  return (
    <section className="page-card host-form">
      <h3>偏好</h3>
      <SetRow label="发送键" hint="按 Ctrl+Enter 发送时，Enter 和 Shift+Enter 都是换行，不会一换行就误发出去">
        <Select
          value={key}
          onChange={(v) => {
            setKey(v);
            setSendKey(v);
            onSaved();
          }}
          options={[
            { value: "enter", label: "Enter 发送", hint: "Shift+Enter 换行" },
            { value: "ctrl", label: "Ctrl+Enter 发送", hint: "Enter 换行" },
          ]}
        />
      </SetRow>
      <SetSwitch
        label="预测下一步"
        hint="每轮回复后，输入框里用灰字给出预测的下一句（如「按方案 B 调整」）：Tab 填入后可修改，Enter 直接发送，打字即忽略。每轮多一次很小的请求（和对话共用缓存）"
        checked={suggest}
        onChange={(on) => {
          setSuggest(on);
          setPromptSuggestions(on);
          onSaved();
        }}
      />
      <SetSwitch
        label="冷启动提醒"
        hint="缓存过期（闲置超过 1 小时）后继续上下文超过 5 万 token 的会话时，先给出提醒卡：预计额度消耗、可先压缩成摘要（约省一半）或新开会话，第一次按发送会被拦下。关掉后直接发送，不再提醒"
        checked={cold}
        onChange={(on) => {
          setCold(on);
          setColdNotice(on);
          onSaved();
        }}
      />
      <SetRow
        label="额度用完时"
        hint="回复因额度用完中断时怎么办。「每次询问」在对话里弹出选项（等重置后自动继续 / 停下 / 换模型继续），和 Claude Code 命令行一样；选项卡上勾「以后都这样」会改这里。自动继续是等额度重置（再多等约 1 分钟）后让 Claude 从中断处接着做，有排队的消息就改发排队的；需要工具和这个对话标签一直开着，那时缓存早已过期，这一轮会按完整上下文重新计费"
      >
        <Select
          value={limit}
          onChange={(v) => {
            setLimit(v);
            setLimitAction(v);
            onSaved();
          }}
          options={[
            { value: "ask", label: "每次询问" },
            { value: "wait", label: "等重置后自动继续" },
            { value: "stop", label: "停下" },
          ]}
        />
      </SetRow>
    </section>
  );
}

/** 设置页「会话缓存」：历史会话在本机的缓存目录、占用和清空 */
export function ChatCachePanel() {
  const minimal = useMinimal();
  const [info, setInfo] = useState<ChatCacheInfo | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.chatCacheInfo().then(setInfo).catch((e) => setError(errorText(e)));
  }, []);

  /** problem：操作返回了、但没做完整时的说明 */
  const run = async (job: () => Promise<ChatCacheInfo>, done: string, problem?: (i: ChatCacheInfo) => string | false) => {
    setBusy(true);
    setError("");
    try {
      const next = await job();
      setInfo(next);
      const p = problem?.(next);
      if (p) setError(p);
      hud(p ? "> 没有全部完成 ✕" : `> ${done}`, !p);
    } catch (e) {
      setError(errorText(e));
      hud("> 操作失败 ✕", false);
    } finally {
      setBusy(false);
    }
  };

  const pick = async () => {
    const dir = await open({ directory: true, multiple: false, defaultPath: info?.dir });
    if (typeof dir === "string") run(() => api.chatCacheSetDir(dir), "缓存目录已更换");
  };

  const clear = async () => {
    if (!(await ask(`删除 ${info?.sessions ?? 0} 个会话的本机缓存？之后再打开这些会话会重新从云端读取。`, { title: "清空会话缓存", kind: "warning", okLabel: "清空" })))
      return;
    run(
      () => api.chatCacheClear(),
      "已清空会话缓存",
      (i) =>
        i.unreadable
          ? `缓存目录里有读不了的内容，无法确认是否清空${i.sessions ? `，至少还剩 ${i.sessions} 个会话` : ""}`
          : i.sessions > 0 && `还有 ${i.sessions} 个会话的缓存没删掉（可能正被占用），稍后再试`,
    );
  };

  const custom = info && info.dir !== info.defaultDir;
  return (
    <section className="page-card host-form">
      <h3>会话缓存</h3>
      <p className="muted small">
        打开过的会话在本机存一份，再打开时只拉新增部分。内容是明文，超过 500 MB 自动删掉最久没打开的。
      </p>
      {info && (
        <div className="row cache-row">
          <code className="grow cache-dir" title={info.dir}>
            {info.dir}
          </code>
          <span className="muted">
            {info.sessions} 个会话 · {size(info.bytes)}
            {info.unreadable && "（有读不了的内容，数字不全）"}
          </span>
        </div>
      )}
      {error && <p className="form-error">{error}</p>}
      <div className="row">
        <button disabled={busy || !info} onClick={pick}>
          更换目录…
        </button>
        {custom && (
          <button disabled={busy} onClick={() => run(() => api.chatCacheSetDir(null), "已恢复默认目录")}>
            恢复默认目录
          </button>
        )}
        <div className="grow" />
        <button className={minimal ? "" : "danger"} disabled={busy || !(info?.sessions || info?.unreadable)} onClick={clear}>
          清空缓存
        </button>
      </div>
      {custom && <p className="muted small">缓存放在所选目录的 cc-remote-station-cache 子目录里，清理只动这里面的。换目录后原目录里的缓存留在原地，不搬也不删；需要的话可以先清空再换。v0.14.0 及以前直接放在所选目录下的旧缓存不再使用，可以手动删掉。</p>}
    </section>
  );
}
