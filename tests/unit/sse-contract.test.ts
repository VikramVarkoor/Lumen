import { describe, it, expect } from 'vitest'
import { SseParser, applyChunk, emptyState, type QueryState } from '@/lib/stream'
import type { ModelId, StreamChunk } from '@/types'

// This is the frontend's half of the streaming contract: the exact parser and reducer useQuery.ts runs.

const LLAMA = 'claude-sonnet-4-20250514' as ModelId
const QWEN = 'gpt-4o' as ModelId

const events: StreamChunk[] = [
  { type: 'response_chunk', modelId: LLAMA, content: 'Hello ' },
  { type: 'response_chunk', modelId: QWEN, content: 'Grüße ✓ ' },
  { type: 'response_chunk', modelId: LLAMA, content: '日本語 😀' },
  { type: 'agreement', agreement: { score: 64, label: 'high', breakdown: [] } },
  { type: 'synthesis_chunk', content: '## Title\n\n' },
  { type: 'synthesis_chunk', content: '- point' },
  { type: 'verdict', verdict: { best: LLAMA, reasoning: 'because', scores: [{ modelId: LLAMA, score: 7, critique: 'ok' }] } },
  { type: 'done', queryId: 'q-1' },
]
const wire = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')

function parseAll(pieces: string[]): StreamChunk[] {
  const p = new SseParser()
  return pieces.flatMap((piece) => p.push(piece))
}

describe('SseParser', () => {
  it('parses a whole stream delivered at once', () => {
    expect(parseAll([wire])).toEqual(events)
  })

  it('parses the same events wherever the text is cut (every possible split point)', () => {
    for (let i = 1; i < wire.length; i++) {
      expect(parseAll([wire.slice(0, i), wire.slice(i)])).toEqual(events)
    }
  })

  it('parses the same events when fed one character at a time', () => {
    expect(parseAll([...wire])).toEqual(events)
  })

  it('survives multi-byte characters cut in the middle of their bytes (UTF-8)', () => {
    const bytes = new TextEncoder().encode(wire)
    for (let i = 1; i < bytes.length; i++) {
      const decoder = new TextDecoder()
      const parser = new SseParser()
      const out = [
        ...parser.push(decoder.decode(bytes.slice(0, i), { stream: true })),
        ...parser.push(decoder.decode(bytes.slice(i), { stream: true })),
      ]
      expect(out).toEqual(events)
    }
  })

  it('holds back an incomplete frame until it is finished', () => {
    const p = new SseParser()
    expect(p.push('data: {"type":"done"')).toEqual([])
    expect(p.push(',"queryId":"x"}\n\n')).toEqual([{ type: 'done', queryId: 'x' }])
  })

  it('skips frames that are not data frames, or whose JSON is broken, and keeps going', () => {
    const out = parseAll([': comment\n\n', 'event: ping\n\n', 'data: {not json}\n\n', 'data: {"type":"done"}\n\n'])
    expect(out).toEqual([{ type: 'done' }])
  })
})

describe('applyChunk (the state reducer)', () => {
  const start = (): QueryState => ({
    ...emptyState(),
    isLoading: true,
    modelStates: { [LLAMA]: { content: '', isStreaming: true }, [QWEN]: { content: '', isStreaming: true } } as QueryState['modelStates'],
  })
  const run = (list: StreamChunk[]) => list.reduce((s, e) => applyChunk(s, e, 123), start())

  it('builds the final state from a full stream', () => {
    const s = run(events)
    expect(s.modelStates[LLAMA].content).toBe('Hello 日本語 😀')
    expect(s.modelStates[QWEN].content).toBe('Grüße ✓ ')
    expect(s.agreementScore?.score).toBe(64)
    expect(s.synthesis).toBe('## Title\n\n- point')
    expect(s.verdict?.best).toBe(LLAMA)
    expect(s.queryId).toBe('q-1')
    expect(s.isLoading).toBe(false)
    expect(s.isSynthesizing).toBe(false)
    expect(s.meta.finishedAt).toBe(123)
  })

  it('keeps models streaming until the agreement event, which ends them all and starts synthesis', () => {
    const mid = run(events.slice(0, 3))
    expect(Object.values(mid.modelStates).every((m) => m.isStreaming)).toBe(true)
    const after = run(events.slice(0, 4))
    expect(Object.values(after.modelStates).every((m) => !m.isStreaming)).toBe(true)
    expect(after.isSynthesizing).toBe(true)
  })

  it('an error event stops only that model and records its message', () => {
    const s = run([{ type: 'error', modelId: QWEN, content: 'upstream down' }])
    expect(s.modelStates[QWEN]).toMatchObject({ isStreaming: false, error: 'upstream down' })
    expect(s.modelStates[LLAMA].isStreaming).toBe(true)
  })

  it('ignores events it does not understand', () => {
    const before = start()
    expect(applyChunk(before, { type: 'surprise' } as unknown as StreamChunk)).toBe(before)
  })

  it('a done event without a queryId leaves queryId null', () => {
    expect(run([{ type: 'done' }]).queryId).toBeNull()
  })
})

describe('notice event (additive, Stage 2.5a)', () => {
  it('stores the message without touching anything else', () => {
    const before = applyChunk(emptyState(), { type: 'synthesis_chunk', content: 'hi' })
    const after = applyChunk(before, { type: 'notice', content: 'Summary unavailable.' })
    expect(after.notice).toBe('Summary unavailable.')
    expect(after.synthesis).toBe('hi')
    expect(after.error).toBeNull()
  })

  it('ignores an empty notice, and old state has no notice', () => {
    expect(emptyState().notice).toBeNull()
    expect(applyChunk(emptyState(), { type: 'notice' }).notice).toBeNull()
  })

  it('parses through the SSE parser like any other event', () => {
    const chunks = new SseParser().push('data: {"type":"notice","content":"x"}\n\n')
    expect(chunks).toEqual([{ type: 'notice', content: 'x' }])
  })
})
