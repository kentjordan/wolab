// What goes with a message: files, lines and cells as chips.
import { attachmentLabel, type Attachment } from "../../lib/attachments";
import { revealNotebookCell } from "../../state/notebookNav";
import { openProjectPath } from "../common/openPath";
import { FileCode, Folder, NotebookPen, X } from "../icons";
import { useRel } from "./scope";

export function AttachmentChip({ attachment: a, onRemove }: { attachment: Attachment; onRemove?: () => void }) {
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
