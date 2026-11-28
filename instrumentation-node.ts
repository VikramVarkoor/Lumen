// Startup work that needs Node.js (loaded by instrumentation.ts, only in the Node.js runtime).
import { installSignalHandlers } from '@/lib/drain'
import { log } from '@/lib/log'

export function startup() {
  // Next.js only leaves SIGTERM to us when NEXT_MANUAL_SIG_HANDLE is set (the Dockerfile sets it).
  // In `next dev` Ctrl+C keeps its normal instant exit.
  if (process.env.NEXT_MANUAL_SIG_HANDLE) installSignalHandlers()

  // A production server with no METRICS_TOKEN refuses to serve /api/metrics (it would otherwise publish
  // internals to anyone). Say so loudly at startup rather than at the first scrape. It is not a startup
  // failure: `next build` also runs with NODE_ENV=production, and the app itself works without metrics.
  if (process.env.NODE_ENV === 'production' && !process.env.METRICS_TOKEN) {
    log('metrics_disabled', {
      message: 'METRICS_TOKEN is not set: /api/metrics will answer 503 until it is. Set METRICS_TOKEN to enable it.',
    })
  }
}
