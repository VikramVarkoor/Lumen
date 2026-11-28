import { describe, it, expect, beforeEach, vi } from 'vitest'
import { startDrain, installSignalHandlers, registerStream, isDraining, activeStreams, resetDrain, drainGraceMs } from '@/lib/drain'
import { metrics } from '@/lib/metrics'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const fast = { pollMs: 5, hardLimitMs: 100 }

beforeEach(() => {
  resetDrain()
  metrics.reset()
})

describe('drain settings', () => {
  it('DRAIN_GRACE_MS defaults to 25 s', () => {
    expect(drainGraceMs()).toBe(25_000)
  })
  it('reads DRAIN_GRACE_MS, accepting 0', () => {
    process.env.DRAIN_GRACE_MS = '4000'
    expect(drainGraceMs()).toBe(4000)
    process.env.DRAIN_GRACE_MS = '0'
    expect(drainGraceMs()).toBe(0)
  })
  it.each(['abc', '-1', ''])('ignores the bad value %j', (v) => {
    process.env.DRAIN_GRACE_MS = v
    expect(drainGraceMs()).toBe(25_000)
  })
})

describe('draining', () => {
  it('is off until started, then on, and the gauge follows', () => {
    expect(isDraining()).toBe(false)
    startDrain({ ...fast, exit: vi.fn() })
    expect(isDraining()).toBe(true)
    expect(metrics.value('lumen_draining')).toBe(1)
  })

  it('with no open streams it exits straight away with code 0', () => {
    const exit = vi.fn()
    startDrain({ ...fast, exit })
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('waits for open streams to finish, then exits (nothing is cut inside the grace period)', async () => {
    const exit = vi.fn()
    const cut = vi.fn()
    const unregister = registerStream(cut)
    startDrain({ ...fast, graceMs: 2000, exit })
    await sleep(60)
    expect(exit).not.toHaveBeenCalled()
    expect(cut).not.toHaveBeenCalled()
    unregister() // the answer finished by itself
    await sleep(40)
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(0)
    expect(cut).not.toHaveBeenCalled()
  })

  it('after the grace period it cuts every stream that is still open, exactly once each', async () => {
    const exit = vi.fn()
    const cuts = [vi.fn(), vi.fn(), vi.fn()]
    cuts.forEach(registerStream)
    startDrain({ ...fast, graceMs: 50, exit })
    await sleep(30)
    expect(cuts.every((c) => c.mock.calls.length === 0)).toBe(true) // not yet
    await sleep(60)
    expect(cuts.map((c) => c.mock.calls.length)).toEqual([1, 1, 1])
    expect(exit).not.toHaveBeenCalled() // streams were told to end; they have not unregistered yet
  })

  it('exits once the cut streams have finished writing', async () => {
    const exit = vi.fn()
    let unregister = () => {}
    unregister = registerStream(() => setTimeout(() => unregister(), 20)) // ends itself shortly after being cut
    startDrain({ ...fast, graceMs: 30, exit, hardLimitMs: 2000 })
    await sleep(150)
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('exits anyway after the hard limit if a stream never ends', async () => {
    const exit = vi.fn()
    registerStream(() => {}) // ignores the cut
    startDrain({ pollMs: 5, graceMs: 20, hardLimitMs: 60, exit })
    await sleep(40)
    expect(exit).not.toHaveBeenCalled()
    await sleep(80)
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('a stream whose cut function throws does not stop the others being cut', async () => {
    const exit = vi.fn()
    const good = vi.fn()
    registerStream(() => {
      throw new Error('boom')
    })
    registerStream(good)
    startDrain({ ...fast, graceMs: 10, exit })
    await sleep(40)
    expect(good).toHaveBeenCalledTimes(1)
  })

  it('starting twice does nothing the second time', () => {
    const exit = vi.fn()
    registerStream(() => {})
    startDrain({ ...fast, graceMs: 5000, exit })
    startDrain({ ...fast, graceMs: 0, exit }) // would cut at once if it took effect
    expect(activeStreams()).toBe(1)
    expect(exit).not.toHaveBeenCalled()
  })

  it('counts open streams', () => {
    const u1 = registerStream(() => {})
    const u2 = registerStream(() => {})
    expect(activeStreams()).toBe(2)
    u1()
    u1() // harmless twice
    expect(activeStreams()).toBe(1)
    u2()
    expect(activeStreams()).toBe(0)
  })
})

describe('signal handling', () => {
  const fakeProcess = () => {
    const handlers: Record<string, () => void> = {}
    return { handlers, proc: { on: (sig: string, fn: () => void) => ((handlers[sig] = fn), process) } as Pick<NodeJS.Process, 'on'> }
  }

  it('listens for SIGTERM and SIGINT', () => {
    const { handlers, proc } = fakeProcess()
    installSignalHandlers(proc, { exit: vi.fn(), ...fast })
    expect(Object.keys(handlers).sort()).toEqual(['SIGINT', 'SIGTERM'])
  })

  it('SIGTERM starts a drain instead of exiting at once', () => {
    const exit = vi.fn()
    registerStream(() => {})
    const { handlers, proc } = fakeProcess()
    installSignalHandlers(proc, { exit, ...fast, graceMs: 5000 })
    handlers.SIGTERM()
    expect(isDraining()).toBe(true)
    expect(exit).not.toHaveBeenCalled()
  })

  it('a second signal exits immediately with a non-zero code (press Ctrl+C twice)', () => {
    const exit = vi.fn()
    registerStream(() => {})
    const { handlers, proc } = fakeProcess()
    installSignalHandlers(proc, { exit, ...fast, graceMs: 5000 })
    handlers.SIGTERM()
    handlers.SIGTERM()
    expect(exit).toHaveBeenCalledWith(1)
  })

  it('installing twice registers the handlers only once', () => {
    const a = fakeProcess()
    const b = fakeProcess()
    installSignalHandlers(a.proc, { exit: vi.fn() })
    installSignalHandlers(b.proc, { exit: vi.fn() })
    expect(Object.keys(a.handlers)).toHaveLength(2)
    expect(Object.keys(b.handlers)).toHaveLength(0)
  })
})
