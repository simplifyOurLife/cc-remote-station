/** 附件卡片（简约主题）：上面文件名、下面类型；输入框里待发的和消息里已发的共用 */
import { ReactNode, useContext, useState } from "react";
import { fileName, lineCount, quoteTitle } from "./chatModel";
import { FileLinkContext } from "./fileLinks";

export function FileCard(p: { name: string; kind: ReactNode; title?: string; className?: string; onClick?: () => void; children?: ReactNode }) {
  return (
    <div className={`file-card ${p.className ?? ""}${p.onClick ? " clickable" : ""}`} title={p.title} onClick={p.onClick}>
      <span className="file-card-name">{p.name}</span>
      <span className="file-card-kind">{p.kind}</span>
      {p.children}
    </div>
  );
}

/** 传到云主机的附件：点开预览 */
export function RemoteFileCard({ path, children }: { path: string; children?: ReactNode }) {
  const links = useContext(FileLinkContext);
  const name = fileName(path);
  const dot = name.lastIndexOf(".");
  return (
    <FileCard name={name} kind={dot > 0 ? name.slice(dot + 1, dot + 6).toUpperCase() : "文件"} title={`${name}\n${path}`} onClick={links ? () => links.open({ path }) : undefined}>
      {children}
    </FileCard>
  );
}

/** 粘贴的大段文字：标题用第一行，看得出是哪段 */
export const pasteCard = (text: string) => ({ name: quoteTitle(text) || "粘贴的文字", kind: `粘贴 · ${lineCount(text)} 行` });

/** 消息里的附件：排成一行卡片；粘贴的文字点开在下面看全文 */
export function MessageFiles({ files, pastes }: { files: string[]; pastes: string[] }) {
  const [open, setOpen] = useState<number | null>(null);
  if (!files.length && !pastes.length) return null;
  return (
    <>
      <div className="attach-cards">
        {files.map((path, i) => (
          <RemoteFileCard key={`f${i}`} path={path} />
        ))}
        {pastes.map((text, i) => (
          <FileCard key={`p${i}`} {...pasteCard(text)} title={open === i ? "收起" : "看全文"} className={open === i ? "on" : ""} onClick={() => setOpen(open === i ? null : i)} />
        ))}
      </div>
      {open !== null && pastes[open] !== undefined && <pre className="paste-full">{pastes[open]}</pre>}
    </>
  );
}
