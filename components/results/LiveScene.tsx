'use client'

import { MODELS } from '@/types'
import type { ModelId } from '@/types'
import type { ModelState } from '@/lib/hooks/useQuery'
import { PrismScene, type BeamActivity, type ScenePhase } from '@/components/fx/PrismScene'

// The prism, driven by a real request: each beam belongs to one model (MODELS order), sends a
// photon whenever that model streams more text, and dims once that model has finished.
export function LiveScene({ modelStates, phase }: { modelStates: Record<ModelId, ModelState>; phase: ScenePhase }) {
  const beams: BeamActivity[] = MODELS.map((m) => {
    const s = modelStates[m.id]
    return { selected: !!s, active: !!s?.isStreaming, len: s?.content.length ?? 0 }
  })
  return <PrismScene mode="live" beams={beams} phase={phase} />
}
