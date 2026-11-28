import { describe, it, expect } from 'vitest'
import { buildCacheKey, replayEvents, type CachedResult } from '@/lib/cache'
import type { ModelId } from '@/types'

const [LLAMA, QWEN, OSS] = ['claude-sonnet-4-20250514', 'gpt-4o', 'gemini-2.0-flash'] as ModelId[]

describe('buildCacheKey', () => {
  it('has the shape lumen:cache:<64 hex>', () => {
    expect(buildCacheKey('hello', [LLAMA])).toMatch(/^lumen:cache:[0-9a-f]{64}$/)
  })

  it('ignores model order and duplicates', () => {
    const a = buildCacheKey('hello', [LLAMA, QWEN, OSS])
    expect(buildCacheKey('hello', [OSS, LLAMA, QWEN])).toBe(a)
    expect(buildCacheKey('hello', [LLAMA, LLAMA, QWEN, OSS, OSS])).toBe(a)
  })

  it('ignores whitespace around the query', () => {
    expect(buildCacheKey('  hello \n', [LLAMA])).toBe(buildCacheKey('hello', [LLAMA]))
  })

  it('does NOT ignore case or inner whitespace (they can change the meaning)', () => {
    const base = buildCacheKey('Hello world', [LLAMA])
    expect(buildCacheKey('hello world', [LLAMA])).not.toBe(base)
    expect(buildCacheKey('Hello  world', [LLAMA])).not.toBe(base)
  })

  it('differs when the set of models differs', () => {
    expect(buildCacheKey('hello', [LLAMA])).not.toBe(buildCacheKey('hello', [LLAMA, QWEN]))
  })

  it('differs when the query differs', () => {
    expect(buildCacheKey('hello', [LLAMA])).not.toBe(buildCacheKey('hello!', [LLAMA]))
  })

  it('is stable: the same input gives the same key every time', () => {
    const keys = new Set(Array.from({ length: 20 }, () => buildCacheKey('same', [LLAMA, QWEN])))
    expect(keys.size).toBe(1)
  })
})

describe('mock mode and the cache key', () => {
  it('uses a separate prefix, so a mock result can never be served as a real one', () => {
    const real = buildCacheKey('hello', [LLAMA])
    process.env.MOCK_UPSTREAM = '1'
    const mock = buildCacheKey('hello', [LLAMA])
    expect(real.startsWith('lumen:cache:')).toBe(true)
    expect(real.startsWith('lumen:cache:mock:')).toBe(false)
    expect(mock).toMatch(/^lumen:cache:mock:[0-9a-f]{64}$/)
  })

  it('also hashes a different upstream fingerprint, so the hashes differ too', () => {
    const real = buildCacheKey('hello', [LLAMA]).split(':').pop()
    process.env.MOCK_UPSTREAM = '1'
    const mock = buildCacheKey('hello', [LLAMA]).split(':').pop()
    expect(mock).not.toBe(real)
  })
})

describe('replayEvents', () => {
  const entry: CachedResult = {
    responses: [
      { modelId: LLAMA, content: 'L'.repeat(100), durationMs: 5 },
      { modelId: QWEN, content: 'Q'.repeat(41), durationMs: 6 },
    ],
    agreement: { score: 64, label: 'high', breakdown: [{ modelA: LLAMA, modelB: QWEN, similarity: 64 }] },
    synthesis: 'S'.repeat(90),
    verdict: { best: LLAMA, reasoning: 'why', scores: [{ modelId: LLAMA, score: 7, critique: 'c' }] },
  }

  it('emits events in the order the browser expects', () => {
    const types = replayEvents(entry).map((e) => e.type)
    const firstOf = (t: string) => types.indexOf(t as never)
    expect(types.filter((t) => t === 'agreement')).toHaveLength(1)
    expect(types.at(-1)).toBe('verdict')
    expect(firstOf('response_chunk')).toBe(0)
    expect(firstOf('response_chunk')).toBeLessThan(firstOf('agreement'))
    expect(firstOf('agreement')).toBeLessThan(firstOf('synthesis_chunk'))
    expect(firstOf('synthesis_chunk')).toBeLessThan(firstOf('verdict'))
    // all model text comes before the agreement event
    expect(types.lastIndexOf('response_chunk')).toBeLessThan(firstOf('agreement'))
  })

  it('reassembles to exactly the stored text, per model and for the synthesis', () => {
    const events = replayEvents(entry)
    const text = (modelId: string) => events.filter((e) => e.type === 'response_chunk' && e.modelId === modelId).map((e) => e.content).join('')
    expect(text(LLAMA)).toBe(entry.responses[0].content)
    expect(text(QWEN)).toBe(entry.responses[1].content)
    expect(events.filter((e) => e.type === 'synthesis_chunk').map((e) => e.content).join('')).toBe(entry.synthesis)
  })

  it('keeps every piece at 40 characters or fewer', () => {
    for (const e of replayEvents(entry)) if (e.content) expect(e.content.length).toBeLessThanOrEqual(40)
  })

  it('omits the verdict event when there is no verdict', () => {
    expect(replayEvents({ ...entry, verdict: null }).some((e) => e.type === 'verdict')).toBe(false)
  })

  it('carries the agreement object through unchanged', () => {
    expect(replayEvents(entry).find((e) => e.type === 'agreement')?.agreement).toEqual(entry.agreement)
  })
})
