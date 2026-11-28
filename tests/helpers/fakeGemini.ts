import http from 'http'
import type { AddressInfo } from 'net'
import type { Step } from './fakeGroq'

// A local stand-in for generativelanguage.googleapis.com (streamGenerateContent with alt=sse). The real
// lib/ai/gemini.ts talks real HTTP to it via GEMINI_BASE_URL. Same steps as the fake Groq.

export interface FakeGemini {
  url: string
  requests: number
  clientAborts: number
  bodies: unknown[]
  paths: string[]
  keys: (string | string[] | undefined)[]
  behave: (n: number, body: any, path: string) => Step
  close: () => Promise<void>
}

const frame = (text: string, thought = false) =>
  `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [thought ? { text, thought: true } : { text }] } }] })}\r\n\r\n`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function startFakeGemini(): Promise<FakeGemini> {
  const sockets = new Set<import('net').Socket>()
  const fake: FakeGemini = {
    url: '',
    requests: 0,
    clientAborts: 0,
    bodies: [],
    paths: [],
    keys: [],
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
    fake.paths.push(req.url ?? '')
    fake.keys.push(req.headers['x-goog-api-key'])
    let killedByUs = false
    res.on('close', () => {
      if (!res.writableEnded && !killedByUs) fake.clientAborts++
    })

    const path = req.url ?? ''
    const step = fake.behave(n, body, path)
    if (step.kind === 'status') {
      res.writeHead(step.status, { 'content-type': 'application/json', ...step.headers })
      res.end(JSON.stringify({ error: { code: step.status, message: `fake ${step.status}`, status: 'FAKE' } }))
      return
    }
    if (step.kind === 'hang') return

    // Non-streaming call (the judge): one JSON document.
    if (!path.includes(':streamGenerateContent')) {
      const text = step.kind === 'ok' ? step.text ?? 'fake judge answer' : ''
      if (step.kind === 'ok' && step.gapMs) await sleep(step.gapMs)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts: text ? [{ text }] : [] } }] }))
      return
    }

    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const chunks = step.kind === 'ok' ? step.chunks ?? ['Hello ', 'from ', 'gemini.'] : step.chunks
    const limit = step.kind === 'breakAfter' || step.kind === 'stallAfter' ? step.n : chunks.length
    for (let i = 0; i < limit; i++) {
      if (res.destroyed) return
      res.write(frame(chunks[i]))
      if (step.kind === 'ok' && step.gapMs) await sleep(step.gapMs)
      else await sleep(1)
    }
    if (step.kind === 'breakAfter') {
      killedByUs = true
      return void req.socket.destroy()
    }
    if (step.kind === 'stallAfter') return
    res.end()
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return fake
}

export { frame as geminiFrame }
