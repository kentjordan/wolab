import type { ComponentType } from "react";

/** Props every file viewer receives. Viewers are read-only: they never modify the file. */
export interface PreviewProps {
  /** Absolute path of the file inside the open project. */
  path: string;
  /** Streaming asset-protocol URL for the file (supports range requests), cache-busted by `version`. */
  url: string;
  /** Increments whenever the file changes on disk; reload when it changes. */
  version: number;
}

export interface PreviewEntry {
  id: string;
  label: string;
  extensions: string[];
  load: () => Promise<{ default: ComponentType<PreviewProps> }>;
  /** The file is text and can also be opened in the code editor ("Source"). */
  editable: boolean;
  /** Open the preview (rather than the source) when the file is opened. */
  previewByDefault: boolean;
}
