import { Dispatch, Fragment, SetStateAction, useEffect, useMemo, useState } from "react";
import { Glyph } from "./LineIcon";
import { api, errorText, FileDiff } from "./api";
import { Loading } from "./Loading";
import { ask, message } from "./modal";
import { changesHint, changesLabel, DiffRow, fileKey, locateRow, NoteDraft, NoteDrafts, notesMessage, parseUnified, ReviewNote, sameRow, toolRows, TurnChanges, writtenDrafts } from "./review";
import { useDrawerWidth } from "./useDrawerWidth";

const NO_DRAFTS: NoteDraft[] = [];

/**
 * 「本轮改动」审查抽屉：左边改了哪些文件，右边 diff。本机的文件在本机取，云主机的到云端取。在 git 仓库里取真实的 git diff（相对 HEAD），
 * 不在仓库里的用工具调用的片段拼。点一行写评论，评论攒够了「放进输入框」整理成一条消息，你确认后再发（进行中可以插话）
 */
export function ReviewPanel(p: {
  hostId: string;
  cwd: string;
  changes: TurnChanges;
  notes: ReviewNote[];
  onNotes: (notes: ReviewNote[]) => void;
  /** 还没保存的意见。由对话窗格按会话留着：关抽屉、被文件预览或子代理换掉、切会话，再打开都还在 */
  drafts: NoteDrafts;
  onDrafts: Dispatch<SetStateAction<NoteDrafts>>;
  onClose: () => void;
  /** 评论整理好的消息放进输入框 */
  onSend: (text: string) => void;
  /** 在文件预览里打开 */
  onOpenFile: (path: string) => void;
}) {
  const { files } = p.changes;
  const [diffs, setDiffs] = useState<(FileDiff & { local: boolean })[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 正在看的文件（fileKey） */
  const [cur, setCur] = useState("");
  // 上次点了行、一个字没写的不用再打开
  useEffect(() => p.onDrafts(writtenDrafts), []);
  const { width, startResize, resetWidth } = useDrawerWidth("ccws.reviewWidth", () => Math.min(760, innerWidth * 0.6));

  const base = p.cwd.replace(/\/+$/, "");
  const shown = ({ path, local }: { path: string; local: boolean }) => (!local && path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path);

  // 文件列表每次渲染都是新数组：按路径变没变决定要不要重取
  const pathKey = JSON.stringify([files.filter((f) => f.local).map((f) => f.path), files.filter((f) => !f.local).map((f) => f.path)]);
  useEffect(() => {
    let alive = true;
    setDiffs(null);
    setError(null);
    const [local, cloud]: string[][] = JSON.parse(pathKey);
    // 两边各取各的：一边失败，另一边照样能看
    const load = async (isLocal: boolean, paths: string[]) => {
      if (!paths.length) return [];
      try {
        const list = await (isLocal ? api.localDiffs(paths) : api.fileDiffs(p.hostId, p.cwd, paths));
        return list.map((d) => ({ ...d, local: isLocal }));
      } catch (e) {
        if (alive) setError(errorText(e));
        return [];
      }
    };
    Promise.all([load(true, local), load(false, cloud)]).then((r) => alive && setDiffs(r.flat()));
    return () => {
      alive = false;
    };
  }, [p.hostId, p.cwd, pathKey]);

  const file = files.find((f) => fileKey(f) === cur) ?? files[0];
  const curKey = file ? fileKey(file) : "";
  const drafts = p.drafts[curKey] ?? NO_DRAFTS;
  const setDrafts = (change: (d: NoteDraft[]) => NoteDraft[]) => p.onDrafts((all) => ({ ...all, [curKey]: change(all[curKey] ?? []) }));
  const dropDraft = (id: string) => setDrafts((l) => l.filter((d) => d.id !== id));
  const gd = diffs?.find((d) => d.path === file?.path && d.local === file.local);
  /** 用 git 的结果还是退回工具调用片段，以及给用户的说明 */
  const view = useMemo((): { rows: DiffRow[]; note: string } => {
    if (!file) return { rows: [], note: "" };
    if (gd && (gd.status === "git" || gd.status === "untracked") && gd.diff.trim())
      return {
        rows: parseUnified(gd.diff),
        note:
          (gd.status === "untracked" ? "新文件（未加入 git）" : `相对 git HEAD 的${gd.truncated ? "" : "全部"}未提交改动`) +
          (gd.truncated ? "。内容太长，只显示前 300 KB，后面的改动没有列出" : ""),
      };
    const why =
      !diffs || !gd
        ? error
          ? `取 git diff 失败（${error}），下面是按工具调用拼的`
          : ""
        : gd.status === "git"
          ? "相对 HEAD 没有未提交的改动（可能已提交），下面是这一轮工具调用的片段"
          : gd.status === "missing"
            ? "文件已不存在，下面是这一轮工具调用的片段"
            : "不在 git 仓库里，下面是按工具调用拼的（没有行号）";
    return { rows: toolRows(file), note: why };
  }, [file, gd, diffs, error]);

  /** 正在写的意见现在各挂在第几行；-1：那一行变了或没了，要重新选 */
  const placed = useMemo(() => drafts.map((d) => ({ ...d, at: locateRow(d.rows, d.idx, view.rows) })), [drafts, view.rows]);
  const lost = placed.filter((d) => d.at < 0);

  const fileNotes = p.notes.filter((n) => fileKey(n) === curKey);
  /** 存好的意见，原来那一行在现在的 diff 里找不到了 */
  const lostNotes = fileNotes.filter((n) => !view.rows.some((r) => sameRow(n.row, r)));

  /** 点一行：有找不到原位的先挂过来，否则新写一条。那行已经在写就不动，写了字的其他行留着 */
  const clickRow = (idx: number) => {
    if (placed.some((d) => d.at === idx)) return;
    const moved = lost[0];
    setDrafts((l) => [...l.filter((d) => d.text.trim() && d.id !== moved?.id), { id: crypto.randomUUID(), rows: view.rows, idx, text: moved?.text ?? "" }]);
  };
  const saveNote = (d: NoteDraft, at: number) => {
    if (file && d.text.trim()) p.onNotes([...p.notes, { id: d.id, path: file.path, local: file.local, row: view.rows[at], text: d.text }]);
    dropDraft(d.id);
  };
  /** 存好的意见拿回来重新选行 */
  const rehang = (n: ReviewNote) => {
    p.onNotes(p.notes.filter((x) => x.id !== n.id));
    setDrafts((l) => [...l, { id: n.id, rows: [n.row], idx: 0, text: n.text }]);
  };

  /** 这个文件写了字还没保存的条数 */
  const unsaved = (key: string) => (p.drafts[key] ?? NO_DRAFTS).filter((d) => d.text.trim()).length;
  const writing = files.reduce((n, f) => n + unsaved(fileKey(f)), 0);

  return (
    <aside
      className="file-preview review-panel"
      style={{ width }}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        p.onClose();
      }}
    >
      <div className="file-preview-resize" title="拖动调整宽度 · 双击恢复默认" onPointerDown={startResize} onDoubleClick={resetWidth} />
      <div className="file-preview-head">
        <div className="file-preview-title">
          <b>本轮改动</b>
          <span className="muted">
            {changesLabel(files)} · 点一行写审查意见，攒好后放进输入框发给 Claude
          </span>
          {changesHint(p.changes) && <span className="muted">{changesHint(p.changes)}</span>}
        </div>
        <button className="icon" title="关闭（Esc）" onClick={p.onClose}>
          <Glyph c="×" />
        </button>
      </div>
      <div className="review-body">
        <ul className="review-files">
          {files.map((f, i) => {
            const n = p.notes.filter((x) => fileKey(x) === fileKey(f)).length;
            const w = unsaved(fileKey(f));
            return (
              <Fragment key={fileKey(f)}>
              {f.local !== files[i - 1]?.local && <li className="review-group">{f.local ? "本机" : "云主机"}</li>}
              <li className={f === file ? "active" : undefined} title={f.path} onClick={() => setCur(fileKey(f))}>
                {/* 省略开头、留住文件名靠 rtl；bdi 让路径本身仍按从左到右排 */}
                <span className="review-file-name"><bdi>{shown(f)}</bdi></span>
                <span className="review-stat">
                  <span className="add">+{f.add}</span> <span className="del">−{f.del}</span>
                  {n + w > 0 && (
                    <span className="review-note-count" title={w ? `${w} 条意见写了没保存` : undefined}>
                      <Glyph c="✎" size={12} />
                      {n || ""}
                      {w > 0 && "…"}
                    </span>
                  )}
                  {f.note === "已删除" && <span className="review-gone">已删除</span>}
                </span>
              </li>
              </Fragment>
            );
          })}
        </ul>
        <div className="review-diff">
          {file && (
            <div className="review-diff-head">
              <span className="muted">{view.note}</span>
              <button
                className="link"
                onClick={() =>
                  file.local ? api.localReveal(file.path).catch((e) => message(errorText(e), { title: "打开所在文件夹" })) : p.onOpenFile(file.path)
                }
              >
                {file.local ? "打开所在文件夹" : "打开文件"}
              </button>
            </div>
          )}
          {!diffs ? (
            <Loading text="正在取 git diff" className="pad" />
          ) : (
            <div className="review-rows">
              {lost.map((d) => (
                <div key={d.id} className="review-note-edit">
                  <p>你写意见的那一行（{d.rows[d.idx].text.trim() || "空行"}）已经变了，点下面的一行重新挂上去。</p>
                  <p>{d.text}</p>
                  <div className="dialog-actions">
                    <button onClick={() => dropDraft(d.id)}>不要了</button>
                  </div>
                </div>
              ))}
              {lostNotes.map((n) => (
                <div key={n.id} className="review-note">
                  <span>
                    <Glyph c="✎" size={13} /> {n.text} <span className="muted">（原来那一行变了：{n.row.text.trim() || "空行"}）</span>{" "}
                    <button className="link" onClick={() => rehang(n)}>
                      重新选行
                    </button>
                  </span>
                  <button className="icon" title="删除这条意见" onClick={() => p.onNotes(p.notes.filter((x) => x.id !== n.id))}>
                    <Glyph c="×" icon="trash" />
                  </button>
                </div>
              ))}
              {view.rows.map((r, i) => (
                <Fragment key={i}>
                  <div
                    className={`review-row ${r.kind}`}
                    title={r.kind === "hunk" ? undefined : "点击写审查意见"}
                    onClick={() => r.kind !== "hunk" && clickRow(i)}
                  >
                    <span className="no">{r.old ?? ""}</span>
                    <span className="no">{r.new ?? ""}</span>
                    <span className="sign">{r.kind === "add" ? "+" : r.kind === "del" ? "−" : r.kind === "hunk" ? "" : " "}</span>
                    <span className="code">{r.text}</span>
                  </div>
                  {fileNotes.filter((n) => sameRow(n.row, r)).map((n) => (
                    <div key={n.id} className="review-note">
                      <span><Glyph c="✎" size={13} /> {n.text}</span>
                      <button className="icon" title="删除这条意见" onClick={() => p.onNotes(p.notes.filter((x) => x.id !== n.id))}>
                        <Glyph c="×" icon="trash" />
                      </button>
                    </div>
                  ))}
                  {placed.filter((d) => d.at === i).map((d) => (
                    <div key={d.id} className="review-note-edit">
                      <textarea
                        autoFocus
                        rows={3}
                        value={d.text}
                        placeholder="这一行要怎么改（Ctrl+Enter 保存，Esc 取消）"
                        onChange={(e) => {
                          const text = e.target.value;
                          setDrafts((l) => l.map((x) => (x.id === d.id ? { ...x, text } : x)));
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            e.stopPropagation();
                            dropDraft(d.id);
                          } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                            e.preventDefault();
                            saveNote(d, i);
                          }
                        }}
                      />
                      <div className="dialog-actions">
                        <button onClick={() => dropDraft(d.id)}>取消</button>
                        <button className="primary" disabled={!d.text.trim()} onClick={() => saveNote(d, i)}>
                          保存
                        </button>
                      </div>
                    </div>
                  ))}
                </Fragment>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="review-foot">
        <span className="muted">
          {p.notes.length ? `共 ${p.notes.length} 条审查意见` : "还没有审查意见"}
          {writing > 0 && ` · ${writing} 条还没保存`}
        </span>
        <div className="grow" />
        {p.notes.length > 0 && <button onClick={() => p.onNotes([])}>清空</button>}
        <button
          className="primary"
          disabled={!p.notes.length}
          onClick={async () => {
            if (writing && !(await ask(`还有 ${writing} 条意见写了没保存，这次不会放进去，下次打开还在。`, { title: "本轮改动", okLabel: "只放已保存的" }))) return;
            p.onSend(notesMessage(p.notes, shown));
            p.onNotes([]);
            p.onClose();
          }}
        >
          放进输入框
        </button>
      </div>
    </aside>
  );
}
