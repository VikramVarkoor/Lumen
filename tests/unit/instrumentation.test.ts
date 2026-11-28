import { describe, it, expect, beforeEach, vi } from 'vitest'
import { register } from '@/instrumentation'
import { resetDrain } from '@/lib/drain'
import { loggedEvents } from '../helpers/route'

const setEnv = (k: string, v: string | undefined) => {
  if (v === undefined) delete (process.env as Record<string, string | undefined>)[k]
  else (process.env as Record<string, string | undefined>)[k] = v
}
const events = () => loggedEvents().map((e) => e.event)

beforeEach(() => {
  resetDrain()
  setEnv('NEXT_RUNTIME', 'nodejs')
  setEnv('NODE_ENV', 'test')
  setEnv('METRICS_TOKEN', undefined)
  setEnv('NEXT_MANUAL_SIG_HANDLE', undefined)
})

describe('startup checks (instrumentation.ts)', () => {
  it('a production server without METRICS_TOKEN says so loudly at startup (and still starts)', async () => {
    setEnv('NODE_ENV', 'production')
    await expect(register()).resolves.toBeUndefined()
    const line = loggedEvents().find((e) => e.event === 'metrics_disabled')
    expect(line).toBeTruthy()
    expect(String(line!.message)).toMatch(/METRICS_TOKEN/)
  })

  it('with a token set it stays quiet', async () => {
    setEnv('NODE_ENV', 'production')
    setEnv('METRICS_TOKEN', 'x'.repeat(32))
    await register()
    expect(events()).not.toContain('metrics_disabled')
  })

  it('in development it stays quiet (open metrics are allowed there)', async () => {
    await register()
    expect(events()).not.toContain('metrics_disabled')
  })

  it('installs the shutdown handlers only when Next.js has been told to step aside (NEXT_MANUAL_SIG_HANDLE)', async () => {
    // Recorded but not really installed: a real SIGTERM handler would hijack the test runner's own.
    const on = vi.spyOn(process, 'on').mockImplementation(() => process)
    await register()
    expect(on.mock.calls.filter(([s]) => s === 'SIGTERM')).toHaveLength(0) // default: Next.js keeps Ctrl+C working
    setEnv('NEXT_MANUAL_SIG_HANDLE', 'true')
    await register()
    expect(on.mock.calls.filter(([s]) => s === 'SIGTERM')).toHaveLength(1)
    expect(on.mock.calls.filter(([s]) => s === 'SIGINT')).toHaveLength(1)
    on.mockRestore()
  })

  it('does nothing outside the Node.js runtime', async () => {
    setEnv('NEXT_RUNTIME', 'edge')
    setEnv('NODE_ENV', 'production')
    await register()
    expect(events()).not.toContain('metrics_disabled')
  })
})
