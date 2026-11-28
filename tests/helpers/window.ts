// Rate-limit windows are aligned to the wall clock: a new one starts every 60 seconds. The limiter
// estimates the count as (previous window x its remaining weight) + current, so a test that counts
// requests across a window boundary can legitimately see ONE extra request allowed (the algorithm's
// known approximation, see tests/unit/ratelimit-memory.test.ts). Tests that count requests through the
// route call this first: if a boundary is near, it waits it out so the whole test sits inside one window.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function awaitSafeWindow(windowMs = 60_000, needMs = 8_000): Promise<void> {
  const elapsed = Date.now() % windowMs
  if (elapsed > windowMs - needMs) await sleep(windowMs - elapsed + 300)
  else if (elapsed < 300) await sleep(300 - elapsed)
}
