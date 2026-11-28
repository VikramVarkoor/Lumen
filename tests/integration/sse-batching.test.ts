import { describe, it, expect, beforeEach, vi } from 'vitest'
import { POST } from '@/app/api/query/route'
import { resetMemoryLimiter } from '@/lib/ratelimit'
import { resetRedis } from '@/lib/redis'
import { metrics } from '@/lib/metrics'
import { SseParser } from '@/lib/stream'
import { ask } from '../helpers/route'
import { ai, resetFakeAi } from '../helpers/fakeAi'
import { resetFakeSupabase } from '../helpers/fakeSupabase'

// SSE write batching (SSE_FLUSH_MS): fewer socket writes, but the page must receive exactly the same events,
// the first one and the end must not wait, and no frame may ever be split.
vi.mock('@/lib/ai/anthropic', async () => (await import('../helpers/fakeAi')).anthropicMock)
vi.mock('@/lib/ai/openai', async () => (await import('../helpers/fakeAi')).openaiMock)
vi.mock('@/lib/ai/gemini', async () => (await import('../helpers/fakeAi')).geminiMock)
vi.mock('@/lib/db/supabase', async () => (await import('../helpers/fakeSupabase')).supabaseMock)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeEach(async () => {
  delete process.env.MOCK_UPSTREAM
  delete process.env.REDIS_URL
  process.env.TRUSTED_PROXY_HOPS = '1'
  await resetRedis()
  resetMemoryLimiter()
  resetFakeAi()
  resetFakeSupabase()
  metrics.reset()
})

// Reads the response chunk by chunk, exactly as the network hands it over.
async function readChunks(res: Response) {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  const chunks: string[] = []
  const times: number[] = []
  const t0 = performance.now()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(decoder.decode(value))
    times.push(performance.now() - t0)
  }
  return { chunks, times, text: chunks.join('') }
}

const run = async (flushMs: string, opts: { gap?: number; query?: string } = {}) => {
  process.env.SSE_FLUSH_MS = flushMs
  ai.chunkGapMs = opts.gap ?? 4
  ai.delayMs = 10
  return readChunks(await ask(POST, { query: opts.query ?? 'batching probe' }))
}
const events = (text: string) => new SseParser().push(text).map((e) => (e.type === 'done' ? { ...e, queryId: undefined } : e))

describe('batching changes how the bytes are grouped, never what they say', () => {
  it('the page receives exactly the same events with and without batching', async () => {
    const off = await run('0')
    const on = await run('30')
    expect(events(on.text)).toEqual(events(off.text))
    expect(events(on.text).length).toBeGreaterThan(20) // a real stream, not a trivial one
  })

  it('order is preserved: every answer chunk of a model arrives in order, then agreement, synthesis, verdict, done', async () => {
    const on = await run('30')
    const types = events(on.text).map((e) => e.type)
    expect(types.at(-1)).toBe('done')
    expect(types.lastIndexOf('response_chunk')).toBeLessThan(types.indexOf('agreement'))
    expect(types.indexOf('agreement')).toBeLessThan(types.indexOf('synthesis_chunk'))
    expect(types.lastIndexOf('synthesis_chunk')).toBeLessThan(types.indexOf('verdict'))
    expect(types.indexOf('verdict')).toBeLessThan(types.indexOf('done'))
  })

  it('no frame is ever split between chunks: each chunk is a whole number of frames', async () => {
    for (const flush of ['0', '30', '200']) {
      const r = await run(flush)
      for (const c of r.chunks) {
        expect(c.endsWith('\n\n')).toBe(true)
        expect(new SseParser().push(c).length).toBe(c.split('\n\n').length - 1) // every frame parses on its own
      }
    }
  })

  it('multi-byte text survives batching (frames carry non-ASCII answer text)', async () => {
    const on = await run('30')
    expect(on.text).toContain('ünïcode')
    expect(events(on.text).every((e) => e.type !== undefined)).toBe(true)
  })
})

describe('batching actually reduces the number of writes', () => {
  it('far fewer chunks reach the socket with batching on', async () => {
    const off = await run('0')
    const on = await run('30')
    expect(off.chunks.length).toBeGreaterThan(20) // one per event before
    expect(on.chunks.length).toBeLessThan(off.chunks.length * 0.6)
  })

  it('a longer interval batches more', async () => {
    const a = await run('30')
    const b = await run('150')
    expect(b.chunks.length).toBeLessThan(a.chunks.length)
  })

  it('an unset, empty, negative or non-numeric SSE_FLUSH_MS means the 30 ms default (not "off")', async () => {
    const off = await run('0')
    for (const v of ['abc', '-5', '']) {
      const r = await run(v)
      expect(r.chunks.length).toBeLessThan(off.chunks.length * 0.6)
    }
    delete process.env.SSE_FLUSH_MS
    ai.chunkGapMs = 4
    ai.delayMs = 10
    const unset = await readChunks(await ask(POST, { query: 'unset' }))
    expect(unset.chunks.length).toBeLessThan(off.chunks.length * 0.6)
  })
})

describe('batching never makes anything wait', () => {
  it('the first event is sent at once, not after the interval', async () => {
    process.env.SSE_FLUSH_MS = '600'
    ai.delayMs = 5
    ai.chunkGapMs = 0
    const r = await readChunks(await ask(POST, { query: 'first byte' }))
    expect(r.times[0]).toBeLessThan(200)
  })

  it('the end of the stream is not held back for the interval: the last events leave when the stream closes', async () => {
    process.env.SSE_FLUSH_MS = '600'
    ai.delayMs = 5
    ai.chunkGapMs = 0
    const t = performance.now()
    const r = await readChunks(await ask(POST, { query: 'prompt end' }))
    expect(performance.now() - t).toBeLessThan(450) // would be 600+ if close waited for the timer
    expect(events(r.text).at(-1)?.type).toBe('done')
  })

  it('other event kinds are sent at once: the agreement score does not wait for the batching timer', async () => {
    process.env.SSE_FLUSH_MS = '900'
    ai.delayMs = 200 // the judges take ~200 ms after the agreement score is known
    ai.chunkGapMs = 0
    const r = await readChunks(await ask(POST, { query: 'structural now' }))
    const at = r.chunks.findIndex((c) => c.includes('"type":"agreement"'))
    expect(at).toBeGreaterThanOrEqual(0)
    const total = r.times.at(-1)!
    expect(r.times[at]).toBeLessThan(total - 100) // it left well before the end, not with it
  })

  it('answer text still waiting in the buffer goes out BEFORE the structural events that follow it', async () => {
    process.env.SSE_FLUSH_MS = '600'
    ai.delayMs = 5
    ai.chunkGapMs = 0
    const r = await readChunks(await ask(POST, { query: 'flush order' }))
    const types = events(r.text).map((e) => e.type)
    expect(types.lastIndexOf('response_chunk')).toBeLessThan(types.indexOf('agreement'))
    // and every model's text is complete
    const text = events(r.text).filter((e) => e.type === 'response_chunk').map((e) => e.content).join('')
    expect(text).toContain('Answer from claude-sonnet-4-20250514')
    expect(text).toContain('Answer from gemini-2.0-flash')
  })
})

describe('batching and a client that leaves', () => {
  it('closing the connection while text is buffered stops cleanly: no error, no late write, the models are cancelled', async () => {
    process.env.SSE_FLUSH_MS = '300'
    ai.delayMs = 10
    ai.chunkGapMs = 30
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    const res = await ask(POST, { query: 'leave while buffered' })
    const reader = res.body!.getReader()
    await reader.read()
    await sleep(80) // text is now sitting in the buffer, timer pending
    await reader.cancel()
    await sleep(500) // long enough for the flush timer to have fired
    process.off('unhandledRejection', unhandled)
    expect(unhandled).not.toHaveBeenCalled()
    expect(ai.aborted).toBe(3)
    expect(ai.judge).toBe(0)
    expect(metrics.value('lumen_client_disconnects_total')).toBe(1)
    expect(metrics.value('lumen_inflight_streams')).toBe(0)
  })
})
