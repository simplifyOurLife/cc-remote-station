import { useEffect, useRef, useState } from "react";
import { LineIcon } from "./LineIcon";
import { Loading } from "./Loading";
import { ask } from "./modal";
import { useMinimal } from "./theme";
import { DialogX } from "./NativePanels";
import { RefreshButton } from "./RefreshButton";
import { hostDateTime, tzLabel, useHostTz } from "./hostTime";
import { api, errorText, Host, TmuxSession } from "./api";

/** 列出主机上 cc-remote-station 建的 tmux 会话，可接回或结束 */
export function TmuxDialog({
  host,
  onAttach,
  onClose,
}: {
  host: Host;
  onAttach: (name: string) => void;
  onClose: () => void;
}) {
  const [sessions, setSessions] = useState<TmuxSession[] | null>(null);
  const [error, setError] = useState("");
  /** 会话跑在云主机上，最后活动时间按主机时区显示 */
  const tz = useHostTz(host.id);

  /** 每次刷新完 +1，作列表 key 让条目重播闪入动画 */
  const [round, setRound] = useState(0);

  /** 结束会话失败的原因：和读列表的错误分开记，读列表成功不会把它擦掉 */
  const [killError, setKillError] = useState("");
  /** 只认最后发起的那次读列表：先发的刷新迟到，不会让刚结束的会话重新出现 */
  const loadSeq = useRef(0);

  const load = () => {
    const my = ++loadSeq.current;
    return api
      .tmuxSessions(host.id)
      .then((list) => {
        if (my !== loadSeq.current) return null;
        setSessions(list);
        setError("");
        return list;
      })
      .catch((e) => {
        if (my === loadSeq.current) setError(errorText(e));
        return null;
      });
  };
  useEffect(() => {
    load();
  }, []);

  const refresh = () => load().then((list) => (list ? `> 已刷新 · ${list.length} 个会话` : false));

  const kill = async (name: string) => {
    const ok = await ask(`结束会话 ${name}？\n里面正在运行的程序会一起停掉，不能恢复。`, { title: "结束会话", kind: "warning", okLabel: "结束" });
    if (!ok) return;
    try {
      await api.tmuxKill(host.id, name);
    } catch (e) {
      // 没结束掉就不刷新，免得读列表成功看起来像结束成功了
      setKillError(`结束 ${name} 失败：${errorText(e)}`);
      return;
    }
    setKillError("");
    load();
  };

  const minimal = useMinimal();
  const info = (s: TmuxSession) => (
    <>
      {s.attached ? "已有终端连着" : "未连接"} · 最后活动 <span title={tzLabel(tz)}>{hostDateTime(s.activity, tz)}</span>
    </>
  );

  return (
    <div className="terminal-overlay" onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <div className="dialog settings">
        <h3>{host.name} 上的保持会话</h3>
        <p className="muted">关掉应用或断网后仍在云主机上运行的会话，可以接回继续用。</p>
        {killError && <p className="form-error">{killError}</p>}
        {error && <p className="form-error">{error}</p>}
        {sessions === null && !error && <Loading text="正在读取保持的会话" />}
        {sessions?.length === 0 && (
          <p key={round} className={`muted ${round ? "refreshed" : ""}`}>
            没有保持中的会话
          </p>
        )}
        <ul className="root-list" key={round}>
          {sessions?.map((s, i) => (
            <li key={s.name} className={round ? "refreshed" : undefined} style={{ animationDelay: `${i * 40}ms` }}>
              {minimal ? (
                <>
                  <button className="tmux-row" title="接回这个会话" onClick={() => onAttach(s.name)}>
                    <code>{s.name}</code>
                    <small>{info(s)}</small>
                    <span className="tmux-go">接回</span>
                  </button>
                  <button className="icon del" title="结束会话" onClick={() => kill(s.name)}>
                    <LineIcon name="trash" />
                  </button>
                </>
              ) : (
                <>
                  <span>
                    <code>{s.name}</code> <span className="muted">{info(s)}</span>
                  </span>
                  <span className="row tmux-actions">
                    <button className="primary" onClick={() => onAttach(s.name)}>
                      接回
                    </button>
                    <button className="danger" onClick={() => kill(s.name)}>
                      结束
                    </button>
                  </span>
                </>
              )}
            </li>
          ))}
        </ul>
        <div className={minimal ? "dialog-tools" : "dialog-actions"}>
          <RefreshButton className={minimal ? "link" : undefined} onClick={refresh} onDone={() => setRound((n) => n + 1)} />
          {minimal ? <DialogX onClose={onClose} /> : <button onClick={onClose}>关闭</button>}
        </div>
      </div>
    </div>
  );
}
