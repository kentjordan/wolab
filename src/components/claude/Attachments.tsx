// What goes with a message: files and folders as chips.
import { attachmentLabel, type Attachment } from "../../lib/attachments";
import { openProjectPath } from "../common/openPath";
import { FileCode, Folder, X } from "../icons";
import { useRel } from "./scope";

export function AttachmentChip({ attachment: a, onRemove }: { attachment: Attachment; onRemove?: () => void }) {
  const rel = useRel();
  const label = attachmentLabel(a);
  const Icon = a.folder ? Folder : FileCode;
  return (
    <span className="cc-chip">
      <button className="cc-chip-label" title={rel(a.path)} onClick={() => void openProjectPath(a.path)}>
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
