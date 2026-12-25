// Hosts the viewer for a file: resolves it from the registry, loads it lazily,
// and isolates viewer failures behind an error boundary.
import { Component, Suspense, lazy, useMemo, type ComponentType, type ReactNode } from "react";
import { assetUrl } from "../../lib/fileUrl";
import { errorMessage } from "../../lib/ipc";
import { previewById } from "./PreviewRegistry";
import { PreviewMessage } from "./PreviewToolbar";
import UnsupportedPreview from "./UnsupportedPreview";
import type { PreviewProps } from "./types";
import "./preview.css";

const lazyCache = new Map<string, ComponentType<PreviewProps>>();

function viewerFor(id: string): ComponentType<PreviewProps> | null {
  const entry = previewById(id);
  if (!entry) return null;
  let component = lazyCache.get(id);
  if (!component) {
    component = lazy(entry.load);
    lazyCache.set(id, component);
  }
  return component;
}

class ViewerBoundary extends Component<{ path: string; children: ReactNode }, { error: unknown }> {
  state: { error: unknown } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  componentDidUpdate(prev: { path: string }) {
    if (prev.path !== this.props.path && this.state.error) this.setState({ error: null });
  }
  render() {
    if (this.state.error) return <UnsupportedPreview path={this.props.path} reason={`Could not render this file: ${errorMessage(this.state.error)}`} />;
    return this.props.children;
  }
}

export function FilePreview({ path, previewId, version }: { path: string; previewId?: string; version: number }) {
  const Viewer = useMemo(() => (previewId ? viewerFor(previewId) : null), [previewId]);
  const url = useMemo(() => assetUrl(path, version), [path, version]);
  return (
    <div className="pv-host">
      <ViewerBoundary path={path}>
        <Suspense fallback={<PreviewMessage title="Loading viewer…" />}>
          {Viewer ? <Viewer path={path} url={url} version={version} /> : <UnsupportedPreview path={path} />}
        </Suspense>
      </ViewerBoundary>
    </div>
  );
}
