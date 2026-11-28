// A hairline under the navbar that fills as the request moves through its stages: each model
// finishing, then the judge, then the synthesis. Peach, teal and blue (the three models)
// resolve into white at the leading edge.
export function SpectrumBar({ progress, active }: { progress: number; active: boolean }) {
  return (
    <div
      className={`spectrum ${active ? 'on' : ''}`}
      role="progressbar"
      aria-label="Request progress"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(progress)}
    >
      <div className="spectrum-fill" style={{ width: `${progress}%` }} />
    </div>
  )
}
