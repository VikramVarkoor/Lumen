import { describe, it, expect, vi } from 'vitest'
import { log, redact, redactText } from '@/lib/log'

const lastLine = () => String(vi.mocked(console.log).mock.calls.at(-1)?.[0])

describe('log redaction: well-known secret shapes', () => {
  it.each([
    ['a Groq key', 'upstream said: invalid key gsk_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4'],
    ['a Google API key', 'error for key AIza' + 'SyA1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6'],
    ['a newer Google key', 'x-goog-api-key: AQ.' + 'Ab8RN6Kq1B2c3D4e5F6g7H8i9J0k1L2m'],
    ['a JWT', 'token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoieCJ9.abcdEFGHijkl1234567890'],
    ['a bearer header', 'headers: { authorization: "Bearer abcdefghijklmnop1234567890" }'],
    ['a Redis password in a URL', 'connect failed redis://:s3cretpassw0rd@10.0.0.5:6379'],
  ])('removes %s', (_name, text) => {
    const out = redactText(text)
    expect(out).toContain('REDACTED')
    expect(out).not.toMatch(/gsk_a1B2|AIzaSyA1|AQ\.Ab8RN6|eyJhbGci|abcdefghijklmnop1234|s3cretpassw0rd/)
  })

  it('leaves ordinary text alone', () => {
    const t = 'Gemini HTTP 503 overloaded after 3 attempts (modelId gpt-4o)'
    expect(redactText(t)).toBe(t)
  })
})

describe('log redaction: the exact secrets this process was configured with', () => {
  it('replaces the configured values even when they have no recognisable shape', () => {
    process.env.METRICS_TOKEN = 'plain-looking-token-value-123'
    process.env.GROQ_API_KEY = 'not-in-the-usual-format-0000'
    const out = redactText('scrape used plain-looking-token-value-123 and key not-in-the-usual-format-0000 twice: plain-looking-token-value-123')
    expect(out).not.toContain('plain-looking-token-value-123')
    expect(out).not.toContain('not-in-the-usual-format-0000')
    expect(out.match(/REDACTED/g)).toHaveLength(3)
  })

  it('catches the password inside REDIS_URL', () => {
    process.env.REDIS_URL = 'redis://:hunter2hunter2@redis:6379'
    expect(redactText('ECONNREFUSED hunter2hunter2')).not.toContain('hunter2hunter2')
  })

  it('ignores very short values, so ordinary words are not blanked', () => {
    process.env.GROQ_API_KEY = 'abc'
    expect(redactText('abc def')).toBe('abc def')
  })
})

describe('log(): everything passes through the scrubber', () => {
  it('scrubs nested fields, arrays and Error objects before the line is written', () => {
    process.env.GEMINI_API_KEY = 'AIza' + 'SyConfiguredKey0123456789abcdefghij'
    log('model_failed', {
      requestId: 'r1',
      message: 'bad key ' + process.env.GEMINI_API_KEY,
      nested: { deep: ['ok', 'Bearer abcdefghijklmnop1234567890'] },
      err: new Error('failed with gsk_' + 'a1B2c3D4e5F6g7H8i9J0k1L2'),
    })
    const line = lastLine()
    expect(line).not.toContain('SyConfiguredKey')
    expect(line).not.toContain('abcdefghijklmnop1234')
    expect(line).not.toContain('gsk_a1B2')
    const parsed = JSON.parse(line)
    expect(parsed.requestId).toBe('r1') // other fields untouched
    expect(parsed.event).toBe('model_failed')
  })

  it('still writes one valid JSON line', () => {
    log('query', { cache: 'HIT', totalMs: 12 })
    expect(JSON.parse(lastLine())).toMatchObject({ event: 'query', cache: 'HIT', totalMs: 12 })
  })

  it('does not choke on circular or deep objects', () => {
    const a: Record<string, unknown> = { name: 'a' }
    a.self = a
    expect(() => redact(a)).not.toThrow()
  })
})
