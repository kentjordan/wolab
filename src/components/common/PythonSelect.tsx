/** The versions that uv installs and for which marimo and Jupyter have ready-made packages. */
export const PYTHON_VERSIONS = ["3.14", "3.13", "3.12", "3.11", "3.10"];
/** Also the one that wolab's own helpers run on (PYTHON in sidecar.rs). */
export const RECOMMENDED_PYTHON = "3.13";

export function PythonSelect({ value, onChange, disabled }: { value: string; onChange: (version: string) => void; disabled?: boolean }) {
  return (
    <select className="text-input" value={value} disabled={disabled} aria-label="Python version" onChange={(e) => onChange(e.target.value)}>
      {PYTHON_VERSIONS.map((v) => (
        <option key={v} value={v}>
          {v === RECOMMENDED_PYTHON ? `${v} (recommended)` : v}
        </option>
      ))}
    </select>
  );
}
