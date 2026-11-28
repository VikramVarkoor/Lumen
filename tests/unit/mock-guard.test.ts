import { describe, it, expect } from 'vitest'
import { isMock } from '@/lib/upstream'

const set = (k: string, v?: string) => (v === undefined ? delete (process.env as Record<string, string | undefined>)[k] : ((process.env as Record<string, string | undefined>)[k] = v))

describe('mock mode cannot be switched on by accident in production', () => {
  it('works in development and test with just MOCK_UPSTREAM=1', () => {
    set('MOCK_UPSTREAM', '1')
    set('NODE_ENV', 'development')
    expect(isMock()).toBe(true)
    set('NODE_ENV', 'test')
    expect(isMock()).toBe(true)
  })
  it('in a production build MOCK_UPSTREAM=1 alone does nothing (the X-Mock-User identity header stays ignored)', () => {
    set('NODE_ENV', 'production')
    set('MOCK_UPSTREAM', '1')
    expect(isMock()).toBe(false)
  })
  it('in a production build it needs the second, explicit switch', () => {
    set('NODE_ENV', 'production')
    set('MOCK_UPSTREAM', '1')
    set('ALLOW_MOCK_UPSTREAM', '1')
    expect(isMock()).toBe(true)
  })
  it('off means off everywhere', () => {
    set('MOCK_UPSTREAM', '0')
    set('ALLOW_MOCK_UPSTREAM', '1')
    expect(isMock()).toBe(false)
  })
})
