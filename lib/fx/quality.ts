// A rough "is this a weak device" check, used to start the heavy visuals (shader, prism canvas)
// at a lower resolution. Not exact: it only looks at core count and, where the browser exposes it, memory.
export function isLowEnd(): boolean {
  if (typeof navigator === 'undefined') return false
  const nav = navigator as Navigator & { deviceMemory?: number }
  return (nav.hardwareConcurrency ?? 8) <= 4 || (nav.deviceMemory ?? 8) <= 4
}
