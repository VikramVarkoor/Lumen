import { afterEach, beforeEach, vi } from 'vitest'

// The Supabase client is created when lib/db/supabase.ts is imported and it refuses an empty URL.
// Nothing here talks to Supabase (tests either run in mock mode or replace the module), so any
// well-formed placeholder will do.
process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'http://localhost:54321'
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'test-anon-key'

// The integration tests should not depend on how busy the machine is. On a starved CPU a healthy Redis can
// miss the production timeouts (150ms per command, 400ms to connect), the app then correctly falls back to
// memory, and a test that expected Redis fails for no fault of the code. So the tests run with generous
// timeouts. The tests that are ABOUT the timeouts set their own values.
process.env.REDIS_COMMAND_TIMEOUT_MS ??= '3000'
process.env.REDIS_READY_WAIT_MS ??= '4000'

// Every test starts from the same environment: whatever a test sets is undone afterwards.
const baseline = { ...process.env }
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in baseline)) delete process.env[k]
  for (const [k, v] of Object.entries(baseline)) process.env[k] = v
})

// The app logs one JSON line per request. Keep the test output quiet, but let tests read the lines.
beforeEach(() => {
  const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
  spy.mockClear()
})
afterEach(() => {
  vi.mocked(console.log).mockRestore?.()
})
