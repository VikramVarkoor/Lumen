import { describe, it, expect } from 'vitest'
import { NextRequest } from 'next/server'
import { clientIp } from '@/lib/ratelimit'

const req = (xff?: string) =>
  new NextRequest('http://localhost/api/query', { headers: xff ? { 'x-forwarded-for': xff } : {} })

describe('clientIp', () => {
  it('with no trusted proxy, ignores X-Forwarded-For entirely (everyone is "unknown")', () => {
    delete process.env.TRUSTED_PROXY_HOPS
    expect(clientIp(req('203.0.113.9'))).toBe('unknown')
    process.env.TRUSTED_PROXY_HOPS = '0'
    expect(clientIp(req('203.0.113.9'))).toBe('unknown')
  })

  it('with one trusted proxy, uses the LAST entry (the one our own proxy added)', () => {
    process.env.TRUSTED_PROXY_HOPS = '1'
    expect(clientIp(req('198.51.100.7'))).toBe('198.51.100.7')
    expect(clientIp(req('1.1.1.1, 198.51.100.7'))).toBe('198.51.100.7')
  })

  it('cannot be spoofed by putting a fake address on the left of the header', () => {
    process.env.TRUSTED_PROXY_HOPS = '1'
    expect(clientIp(req('6.6.6.6, 7.7.7.7, 198.51.100.7'))).toBe('198.51.100.7')
  })

  it('with two trusted proxies, reads the second entry from the right', () => {
    process.env.TRUSTED_PROXY_HOPS = '2'
    expect(clientIp(req('6.6.6.6, 198.51.100.7, 10.0.0.2'))).toBe('198.51.100.7')
  })

  it('falls back to "unknown" when the header is missing or shorter than the hop count', () => {
    process.env.TRUSTED_PROXY_HOPS = '1'
    expect(clientIp(req())).toBe('unknown')
    process.env.TRUSTED_PROXY_HOPS = '3'
    expect(clientIp(req('198.51.100.7'))).toBe('unknown')
  })

  it('trims whitespace around entries', () => {
    process.env.TRUSTED_PROXY_HOPS = '1'
    expect(clientIp(req('  1.1.1.1 ,   198.51.100.7  '))).toBe('198.51.100.7')
  })
})
