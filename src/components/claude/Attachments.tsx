// What goes with a message: files, lines and cells as chips, pictures as thumbnails.
import { useState } from "react";
import { attachmentLabel, type Attachment } from "../../lib/attachments";
import { assetUrl } from "../../lib/fileUrl";
import { revealNotebookCell } from "../../state/notebookNav";
import { openProjectPath } from "../common/openPath";
import { FileCode, Folder, NotebookPen, X } from "../icons";
import { useRel } from "./scope";

export function AttachmentChip({ attachment: a, onRemove }: { attachment: Exclude<Attachment, { kind: "picture" }>; onRemove?: () => void }) {
  const rel = useRel();
  const label = attachmentLabel(a);
  const Icon = a.kind === "cell" ? NotebookPen : a.folder ? Folder : FileCode;
  return (
    <span className="cc-chip">
      <button
        className="cc-chip-label"
        title={rel(a.path)}
        onClick={() => void (a.kind === "cell" ? revealNotebookCell(a.path, a.cell) : openProjectPath(a.path, a.lines?.[0]))}
      >
        <Icon size={11} />
        <span>{label}</span>
      </button>
      {onRemove && (
        <button className="cc-chip-remove" onClick={onRemove} aria-label={`Remove ${label}`} title="Remove">
          <X size={10} />
        </button>
      )}
    </span>
  );
}

/** A picture in the prompt. */
export function PictureThumb({ path, onRemove }: { path: string; onRemove: () => void }) {
  return (
    <span className="cc-picture">
      <img src={assetUrl(path)} alt="Picture for Claude" />
      <button onClick={onRemove} aria-label="Remove this picture" title="Remove">
        <X size={10} />
      </button>
    </span>
  );
}

/** A picture in the chat. A click makes it larger. */
export function Picture({ path }: { path: string }) {
  const [large, setLarge] = useState(false);
  const [gone, setGone] = useState(false);
  if (gone) return <div className="msg-context">The picture is no longer stored here</div>;
  return (
    <button className={`msg-picture${large ? " large" : ""}`} onClick={() => setLarge(!large)} title={large ? "Smaller" : "Larger"}>
      <img src={assetUrl(path)} alt="Picture for Claude" onError={() => setGone(true)} />
    </button>
  );
}
