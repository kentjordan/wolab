// A visualization inside a notebook output, with actions to open it in its own
// window (kept live while the source cell re-runs) or save it as an artifact.
import { memo } from "react";
import { VIZ_LABEL, type VizSpec } from "../../lib/viz";
import { openViz, saveVizArtifact, type VizSource } from "../../state/viz";
import { AppWindow, Save } from "../icons";
import { VizFrame } from "./VizFrame";

export const VizOutput = memo(function VizOutput({ spec, source }: { spec: VizSpec; source?: VizSource }) {
  const open = () => openViz(spec, { source });
  return (
    <div className="viz-output">
      <div onDoubleClick={open}>
        <VizFrame spec={spec} />
      </div>
      {/* Not on the chart, where chart libraries have buttons of their own. */}
      <div className="viz-actions">
        <span className="viz-kind">{VIZ_LABEL[spec.kind]}</span>
        <button className="viz-action" onClick={open} title="Open in a window">
          <AppWindow size={13} /> Open in window
        </button>
        <button
          className="viz-action"
          onClick={() => {
            const id = openViz(spec, { source });
            void saveVizArtifact(id);
          }}
          title="Save as a visualization artifact in .ade/visualizations"
        >
          <Save size={13} />
        </button>
      </div>
    </div>
  );
});
