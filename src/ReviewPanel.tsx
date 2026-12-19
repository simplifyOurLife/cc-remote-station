import { Fragment, useEffect, useMemo, useState } from "react";
import { api, errorText, FileDiff } from "./api";
import { Loading } from "./Loading";
import { DiffRow, FileChange, notesMessage, parseUnified, ReviewNote, toolRows } from "./review";
import { useDrawerWidth } from "./useDrawerWidth";

/**
 * 「本轮改动」审查抽屉：左边改了哪些文件，右边 diff。在 git 仓库里取真实的 git diff（相对 HEAD，Bash 改的也算），
 * 不在仓库里的用工具调用的片段拼。点一行写评论，评论攒够了「放进输入框」整理成一条消息，你确认后再发（进行中可以插话）
 */
export function ReviewPanel(p: {
  hostId: string;
  cwd: string;
  files: FileChange[];
  notes: ReviewNote[];
  onNotes: (notes: ReviewNote[]) => void;
  onClose: () => void;
  /** 评论整理好的消息放进输入框 */
  onSend: (text: string) => void;
  /** 在文件预览里打开 */
  onOpenFile: (path: string) => void;
}) {
  const [diffs, setDiffs] = useState<FileDiff[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cur, setCur] = useState(p.files[0]?.path ?? "");
  /** 正在写评论的行：文件 + 行在 rows 里的下标 */
  const [editing, setEditing] = useState<{ idx: number; text: string } | null>(null);
  const { width, startResize, resetWidth } = useDrawerWidth("ccws.reviewWidth", () => Math.min(760, innerWidth * 0.6));

  const base = p.cwd.replace(/\/+$/, "");
  const shown = (path: string) => (path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path);

  // 文件列表每次渲染都是新数组：按路径变没变决定要不要重取
  const pathKey = p.files.map((f) => f.path).join("\n");
  useEffect(() => {
    let alive = true;
    setDiffs(null);
    setError(null);
    api.fileDiffs(p.hostId, p.cwd, pathKey.split("\n")).then(
      (d) => alive && setDiffs(d),
      (e) => alive && setError(errorText(e)),
    );
    return () => {
      alive = false;
    };
  }, [p.hostId, p.cwd, pathKey]);

  const file = p.files.find((f) => f.path === cur) ?? p.files[0];
  const gd = diffs?.find((d) => d.path === file?.path);
  /** 用 git 的结果还是退回工具调用片段，以及给用户的说明 */
  const view = useMemo((): { rows: DiffRow[]; note: string } => {
    if (!file) return { rows: [], note: "" };
    if (gd && (gd.status === "git" || gd.status === "untracked") && gd.diff.trim())
      return { rows: parseUnified(gd.diff), note: gd.status === "untracked" ? "新文件（未加入 git）" : "相对 git HEAD 的全部未提交改动" };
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

  const fileNotes = p.notes.filter((n) => n.path === file?.path);
  // 重新取到 diff 后行对象会换新：按内容和行号认
  const noteAt = (row: DiffRow) => fileNotes.filter((n) => n.row.kind === row.kind && n.row.text === row.text && n.row.new === row.new && n.row.old === row.old);

  const saveNote = () => {
    if (!editing || !file || !editing.text.trim()) return setEditing(null);
    const row = view.rows[editing.idx];
    p.onNotes([...p.notes, { id: `${Date.now()}-${Math.random()}`, path: file.path, row, text: editing.text }]);
    setEditing(null);
  };

  return (
    <aside
      className="file-preview review-panel"
      style={{ width }}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || editing) return;
        e.stopPropagation();
        p.onClose();
      }}
    >
      <div className="file-preview-resize" title="拖动调整宽度 · 双击恢复默认" onPointerDown={startResize} onDoubleClick={resetWidth} />
      <div className="file-preview-head">
        <div className="file-preview-title">
          <b>本轮改动</b>
          <span className="muted">
            {p.files.length} 个文件 · 点一行写审查意见，攒好后放进输入框发给 Claude
          </span>
        </div>
        <button className="icon" title="关闭（Esc）" onClick={p.onClose}>
          ×
        </button>
      </div>
      <div className="review-body">
        <ul className="review-files">
          {p.files.map((f) => {
            const n = p.notes.filter((x) => x.path === f.path).length;
            return (
              <li key={f.path} className={f.path === file?.path ? "active" : undefined} title={f.path} onClick={() => setCur(f.path)}>
                <span className="review-file-name">{shown(f.path)}</span>
                <span className="review-stat">
                  <span className="add">+{f.add}</span> <span className="del">−{f.del}</span>
                  {n > 0 && <span className="review-note-count">✎{n}</span>}
                </span>
              </li>
            );
          })}
        </ul>
        <div className="review-diff">
          {file && (
            <div className="review-diff-head">
              <span className="muted">{view.note}</span>
              <button className="link" onClick={() => p.onOpenFile(file.path)}>
                打开文件
              </button>
            </div>
          )}
          {!diffs && !error ? (
            <Loading text="正在取 git diff" className="pad" />
          ) : (
            <div className="review-rows">
              {view.rows.map((r, i) => (
                <Fragment key={i}>
                  <div
                    className={`review-row ${r.kind}`}
                    title={r.kind === "hunk" ? undefined : "点击写审查意见"}
                    onClick={() => r.kind !== "hunk" && setEditing({ idx: i, text: "" })}
                  >
                    <span className="no">{r.old ?? ""}</span>
                    <span className="no">{r.new ?? ""}</span>
                    <span className="sign">{r.kind === "add" ? "+" : r.kind === "del" ? "−" : r.kind === "hunk" ? "" : " "}</span>
                    <span className="code">{r.text}</span>
                  </div>
                  {noteAt(r).map((n) => (
                    <div key={n.id} className="review-note">
                      <span>✎ {n.text}</span>
                      <button className="icon" title="删除这条意见" onClick={() => p.onNotes(p.notes.filter((x) => x.id !== n.id))}>
                        ×
                      </button>
                    </div>
                  ))}
                  {editing?.idx === i && (
                    <div className="review-note-edit">
                      <textarea
                        autoFocus
                        rows={3}
                        value={editing.text}
                        placeholder="这一行要怎么改（Ctrl+Enter 保存，Esc 取消）"
                        onChange={(e) => setEditing({ idx: i, text: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            e.stopPropagation();
                            setEditing(null);
                          } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                            e.preventDefault();
                            saveNote();
                          }
                        }}
                      />
                      <div className="dialog-actions">
                        <button onClick={() => setEditing(null)}>取消</button>
                        <button className="primary" disabled={!editing.text.trim()} onClick={saveNote}>
                          保存
                        </button>
                      </div>
                    </div>
                  )}
                </Fragment>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="review-foot">
        <span className="muted">{p.notes.length ? `共 ${p.notes.length} 条审查意见` : "还没有审查意见"}</span>
        <div className="grow" />
        {p.notes.length > 0 && <button onClick={() => p.onNotes([])}>清空</button>}
        <button
          className="primary"
          disabled={!p.notes.length}
          onClick={() => {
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
