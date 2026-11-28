// A stand-in for everything the app talks to over the internet, for the abuse test: Groq, Gemini and Supabase Auth,
// all in one tiny server (no dependencies). It answers fast and counts what it was asked, so the test can show how
// much abuse reached the model providers and the sign-in service (it should be none, or very little).
//   GET /_stats  -> counts        POST /_reset -> zero the counts
const http = require('http')
const counts = { groq: 0, gemini_stream: 0, gemini_judge: 0, supabase_auth: 0, supabase_rest: 0, other: 0 }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const body = (req) => new Promise((res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => res(b)) })

http.createServer(async (req, res) => {
  const url = req.url || ''
  if (url === '/_stats') return res.end(JSON.stringify(counts))
  if (url === '/_reset') { for (const k of Object.keys(counts)) counts[k] = 0; return res.end('ok') }
  const raw = await body(req)

  if (url.startsWith('/auth/v1/user')) {            // Supabase: every token is invalid
    counts.supabase_auth++
    res.writeHead(401, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ code: 401, msg: 'invalid JWT' }))
  }
  if (url.startsWith('/rest/v1/')) { counts.supabase_rest++; res.writeHead(200, { 'content-type': 'application/json' }); return res.end('[]') }

  if (url.includes('/chat/completions')) {           // Groq (OpenAI-compatible)
    counts.groq++
    let stream = false
    try { stream = JSON.parse(raw).stream === true } catch {}
    if (!stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ choices: [{ message: { content: '{"synthesis":"## Fake\\n\\nFake synthesis.","agreementScore":60}' } }] })) }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const t of ['A fake ', 'answer ', 'from ', 'Groq. ', 'Second ', 'sentence.']) { res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`); await sleep(40) }
    return res.end('data: [DONE]\n\n')
  }
  if (url.includes(':streamGenerateContent')) {      // Gemini, streamed
    counts.gemini_stream++
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const t of ['A fake ', 'answer ', 'from ', 'Gemini.']) { res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: t }] } }] })}\r\n\r\n`); await sleep(40) }
    return res.end()
  }
  if (url.includes(':generateContent')) {            // Gemini, the judge
    counts.gemini_judge++
    let isVerdict = false
    try { isVerdict = String(JSON.parse(raw).contents[0].parts[0].text).includes('strict but fair AI judge') } catch {}
    const text = isVerdict
      ? JSON.stringify({ best: 'claude-sonnet-4-20250514', reasoning: 'fake', scores: [] })
      : JSON.stringify({ synthesis: '## Fake\n\nFake synthesis.', agreementScore: 60 })
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }))
  }
  counts.other++
  res.writeHead(404); res.end()
}).listen(4010, '0.0.0.0', () => console.log('fake upstreams on :4010'))
