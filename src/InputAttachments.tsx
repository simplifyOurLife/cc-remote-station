import { ReactNode } from "react";
import { Glyph, LineIcon } from "./LineIcon";
import { fileName, lineCount, pasteName, quoteTitle } from "./chatModel";
import { FileCard, pasteCard, RemoteFileCard } from "./FileCard";
import { SkillChip } from "./Skills";
import type { NoteDrafts, ReviewNote } from "./review";
import { useMinimal } from "./theme";

/** 一类内容一行：左边固定宽的类型和数量，右边是内容；两个以上时可以整行清空 */
function Row(p: { label: string; count?: number; onClear?: () => void; className: string; children: ReactNode }) {
  return (
    <div className="attach-row">
      <div className="attach-label">
        {p.label}
        {!!p.count && p.count > 1 && <b>{p.count}</b>}
      </div>
      <div className={p.className}>{p.children}</div>
      {!!p.count && p.count > 1 && (
        <button className="link attach-clear" onClick={p.onClear}>
          清空
        </button>
      )}
    </div>
  );
}

function Remove(p: { onClick: () => void }) {
  return (
    <button className="icon attach-remove" title="移除" onClick={(e) => (e.stopPropagation(), p.onClick())}>
      <Glyph c="×" />
    </button>
  );
}

const without = <T,>(list: T[], i: number) => list.filter((_, j) => j !== i);
const clip = (text: string) => `${text.slice(0, 600)}${text.length > 600 ? "\n…" : ""}`;

/** 没传上去的文件：本机路径和原因 */
export type FailedFile = { path: string; error: string };

/** 各会话还没发出的附件，key 同文字草稿（draftKey）。只在本次运行里留着：截图可能很大，不写进本机存储 */
export interface Attached {
  skill: string | null;
  quotes: string[];
  pastes: string[];
  files: string[];
  failed: FailedFile[];
  images: string[];
  /** 「本轮改动」里写好、还没放进输入框的审查意见 */
  notes: ReviewNote[];
  /** 写了一半、还没保存的审查意见 */
  noteDrafts: NoteDrafts;
}
export const NO_ATTACHED: Attached = { skill: null, quotes: [], pastes: [], files: [], failed: [], images: [], notes: [], noteDrafts: {} };
export const attachedBy = new Map<string, Attached>();

/** 输入框上方随下一条消息发出的内容，按类型分行：技能、引用、文件（含粘贴的大段文字）、图片 */
export function InputAttachments(p: {
  skill: string | null;
  onRemoveSkill: () => void;
  /** 引用的内容：发送时放在你的话前面 */
  quotes: string[];
  onQuotes: (quotes: string[]) => void;
  pastes: string[];
  onPastes: (pastes: string[]) => void;
  /** 点粘贴的文字：放回输入框编辑 */
  onEditPaste: (text: string) => void;
  images: string[];
  onImages: (images: string[]) => void;
  onViewImage: (src: string) => void;
  /** 已传到云主机的附件（远端路径） */
  files: string[];
  onFiles: (files: string[]) => void;
  uploading: boolean;
  failed: FailedFile[];
  onFailed: (failed: FailedFile[]) => void;
  onRetry: (path: string) => void;
}) {
  const { skill, quotes, pastes, files, images, failed } = p;
  const minimal = useMinimal();
  if (!skill && !quotes.length && !pastes.length && !files.length && !images.length && !failed.length && !p.uploading) return null;
  // 简约：画在输入框里面，不分行写类型。引用一条一行，图片和文件排成一行卡片，技能紧挨着要打的字
  if (minimal)
    return (
      <div className="attach-tray">
        {quotes.map((text, i) => (
          <div key={`q${i}`} className="attach-quoted" title={clip(text)}>
            <LineIcon name="steer" size={15} />
            <span className="attach-text">{quoteTitle(text)}</span>
            {lineCount(text) > 1 && <span className="muted">{lineCount(text)} 行</span>}
            <Remove onClick={() => p.onQuotes(without(quotes, i))} />
          </div>
        ))}
        {(images.length > 0 || files.length > 0 || pastes.length > 0 || failed.length > 0 || p.uploading) && (
          <div className="attach-cards">
            {images.map((src, i) => (
              <div key={`i${i}`} className="attach-image">
                <img src={src} title="点击查看大图" onClick={() => p.onViewImage(src)} />
                <Remove onClick={() => p.onImages(without(images, i))} />
              </div>
            ))}
            {files.map((path, i) => (
              <RemoteFileCard key={path} path={path}>
                <Remove onClick={() => p.onFiles(without(files, i))} />
              </RemoteFileCard>
            ))}
            {pastes.map((text, i) => (
              <FileCard
                key={`p${i}`}
                {...pasteCard(text)}
                title={`${clip(text)}\n\n点击放回输入框编辑`}
                onClick={() => {
                  p.onEditPaste(text);
                  p.onPastes(without(pastes, i));
                }}
              >
                <Remove onClick={() => p.onPastes(without(pastes, i))} />
              </FileCard>
            ))}
            {failed.map((f, i) => (
              <FileCard
                key={f.path}
                name={f.path.split(/[\\/]/).pop()!}
                title={`${f.path}\n${f.error}`}
                className="failed"
                kind={
                  <>
                    没传上去 ·{" "}
                    <button className="inline-link" disabled={p.uploading} onClick={() => p.onRetry(f.path)}>
                      重试
                    </button>
                  </>
                }
              >
                <Remove onClick={() => p.onFailed(without(failed, i))} />
              </FileCard>
            ))}
            {p.uploading && (
              <div className="file-card uploading">
                <span className="spinner" /> 上传中…
              </div>
            )}
          </div>
        )}
        {skill && <SkillChip name={skill} onRemove={p.onRemoveSkill} />}
      </div>
    );
  return (
    <div className="attach-tray">
      {skill && (
        <Row label="技能" className="attach-line">
          <SkillChip name={skill} onRemove={p.onRemoveSkill} />
        </Row>
      )}
      {quotes.length > 0 && (
        <Row label="引用" count={quotes.length} onClear={() => p.onQuotes([])} className="attach-quotes">
          {quotes.map((text, i) => (
            <div key={i} className="attach-item attach-quote" title={clip(text)}>
              <span className="attach-text">{quoteTitle(text)}</span>
              {lineCount(text) > 1 && <span className="muted">{lineCount(text)} 行</span>}
              <Remove onClick={() => p.onQuotes(without(quotes, i))} />
            </div>
          ))}
        </Row>
      )}
      {(files.length > 0 || pastes.length > 0 || failed.length > 0 || p.uploading) && (
        <Row
          label="文件"
          count={files.length + pastes.length}
          onClear={() => {
            p.onFiles([]);
            p.onPastes([]);
          }}
          className="attach-files"
        >
          {files.map((path, i) => {
            const name = fileName(path);
            const dot = name.lastIndexOf(".");
            return (
              <div key={path} className="attach-item" title={`${name}\n${path}`}>
                <span className="attach-ext">{dot > 0 ? name.slice(dot + 1, dot + 5) : "文件"}</span>
                <span className="attach-text">{name}</span>
                <Remove onClick={() => p.onFiles(without(files, i))} />
              </div>
            );
          })}
          {pastes.map((text, i) => (
            <div key={`p${i}`} className="attach-item" title={`${clip(text)}\n\n点击放回输入框编辑`}>
              <span className="attach-ext">粘贴</span>
              <span
                className="attach-text attach-edit"
                onClick={() => {
                  p.onEditPaste(text);
                  p.onPastes(without(pastes, i));
                }}
              >
                {pasteName(i)}
              </span>
              <span className="muted">{lineCount(text)} 行</span>
              <Remove onClick={() => p.onPastes(without(pastes, i))} />
            </div>
          ))}
          {failed.map((f, i) => (
            <div key={f.path} className="attach-item attach-failed" title={`${f.path}\n${f.error}`}>
              <span className="attach-ext">失败</span>
              <span className="attach-text">{f.path.split(/[\\/]/).pop()}</span>
              <button className="link" disabled={p.uploading} onClick={() => p.onRetry(f.path)}>
                重试
              </button>
              <Remove onClick={() => p.onFailed(without(failed, i))} />
            </div>
          ))}
          {p.uploading && <div className="attach-item muted">上传中…</div>}
        </Row>
      )}
      {images.length > 0 && (
        <Row label="图片" count={images.length} onClear={() => p.onImages([])} className="attach-images">
          {images.map((src, i) => (
            <div key={i} className="attach-image">
              <img src={src} title="点击查看大图" onClick={() => p.onViewImage(src)} />
              <Remove onClick={() => p.onImages(without(images, i))} />
            </div>
          ))}
        </Row>
      )}
    </div>
  );
}
