// A simple radiating spark used as the Claude Code mark in the panel.
export function ClaudeMark({ size = 16, className }: { size?: number; className?: string }) {
  const rays = 10;
  return (
    <svg width={size} height={size} viewBox="-12 -12 24 24" className={`claude-mark ${className ?? ""}`} aria-hidden="true">
      <g stroke="currentColor" strokeWidth={2.3} strokeLinecap="round">
        {Array.from({ length: rays }, (_, i) => {
          const a = (i * Math.PI * 2) / rays + Math.PI / 2;
          const inner = i % 2 ? 3.2 : 2.4;
          const outer = i % 2 ? 8.6 : 10.5;
          return <line key={i} x1={Math.cos(a) * inner} y1={Math.sin(a) * inner} x2={Math.cos(a) * outer} y2={Math.sin(a) * outer} />;
        })}
      </g>
    </svg>
  );
}
