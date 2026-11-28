import http from 'http'
import type { AddressInfo } from 'net'

// A local stand-in for api.groq.com, speaking the same HTTP/SSE format. The REAL groq-sdk talks to it
// (via GROQ_BASE_URL), so these tests cover the SDK's actual request, streaming and error handling, which
// a vi.mock of our own functions never touches.

export type Step =
  | { kind: 'ok'; chunks?: string[]; text?: string; gapMs?: number }
  | { kind: 'status'; status: number; headers?: Record<string, string> }
  | { kind: 'breakAfter'; chunks: string[]; n: number } // send n chunks, then kill the connection
  | { kind: 'stallAfter'; chunks: string[]; n: number } // send n chunks, then go silent
  | { kind: 'hang' } // accept the request and never answer

export interface FakeGroq {
  url: string
  requests: number
  clientAborts: number // requests the client hung up on before we finished
  inflight: number
  peak: number
  bodies: unknown[]
  auth: (string | undefined)[]
  paths: string[]
  behave: (n: number, body: any) => Step // n starts at 1
  close: () => Promise<void>
}

const sse = (text: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function startFakeGroq(): Promise<FakeGroq> {
  const sockets = new Set<import('net').Socket>()
  const fake: FakeGroq = {
    url: '',
    requests: 0,
    clientAborts: 0,
    inflight: 0,
    peak: 0,
    bodies: [],
    auth: [],
    paths: [],
    behave: () => ({ kind: 'ok' }),
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy()
        server.close(() => resolve())
      }),
  }

  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const body = raw ? JSON.parse(raw) : {}
    const n = ++fake.requests
    fake.bodies.push(body)
    fake.auth.push(req.headers.authorization)
    fake.paths.push(req.url ?? '')
    fake.inflight++
    let killedByUs = false
    fake.peak = Math.max(fake.peak, fake.inflight)
    res.on('close', () => {
      fake.inflight--
      if (!res.writableEnded && !killedByUs) fake.clientAborts++
    })

    const step = fake.behave(n, body)
    if (step.kind === 'status') {
      res.writeHead(step.status, { 'content-type': 'application/json', ...step.headers })
      res.end(JSON.stringify({ error: { message: `fake ${step.status}`, type: 'fake_error' } }))
      return
    }
    if (step.kind === 'hang') return

    if (!body.stream) {
      const text = step.kind === 'ok' ? step.text ?? 'fake answer' : 'fake answer'
      if (step.kind === 'ok' && step.gapMs) await sleep(step.gapMs)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: text } }] }))
      return
    }

    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const chunks = step.kind === 'ok' ? step.chunks ?? ['Hello ', 'from ', 'fake.'] : step.chunks
    const limit = step.kind === 'breakAfter' || step.kind === 'stallAfter' ? step.n : chunks.length
    for (let i = 0; i < limit; i++) {
      if (res.destroyed) return
      res.write(sse(chunks[i]))
      if (step.kind === 'ok' && step.gapMs) await sleep(step.gapMs)
      else await sleep(1)
    }
    if (step.kind === 'breakAfter') {
      killedByUs = true // our own doing, not the client hanging up
      return void req.socket.destroy()
    }
    if (step.kind === 'stallAfter') return
    res.end('data: [DONE]\n\n')
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return fake
}
