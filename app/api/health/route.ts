import { redisState } from '@/lib/redis'
import { isMock } from '@/lib/upstream'
import { isDraining } from '@/lib/drain'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Used by the Docker HEALTHCHECK. It reports Redis state but does NOT fail when Redis is
// down: the app degrades gracefully, so restarting it would not help and would only make
// an outage worse.
//
// It DOES answer 503 while the server is shutting down (draining): a load balancer then stops sending new
// traffic here while the answers already running finish. The body says why, so it is not mistaken for a fault.
export async function GET() {
  const draining = isDraining()
  return Response.json(
    { status: draining ? 'draining' : 'ok', draining, redis: await redisState(), mock: isMock() },
    { status: draining ? 503 : 200 }
  )
}
