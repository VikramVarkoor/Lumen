// Small request-hardening helpers shared by the API routes and the middleware.

// ---- bounded request bodies -------------------------------------------------------------------------------
// req.json() reads a body of any size into memory. This stops at maxBytes (and checks Content-Length first),
// so a client cannot make the server buffer megabytes or gigabytes before validation even starts.
export type BodyResult = { ok: true; value: unknown } | { ok: false; status: 400 | 413; reason: 'too_large' | 'bad_json' }

export async function readJsonLimited(req: Request, maxBytes: number): Promise<BodyResult> {
  const declared = Number(req.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, status: 413, reason: 'too_large' }
  const reader = req.body?.getReader()
  if (!reader) return { ok: false, status: 400, reason: 'bad_json' }
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      return { ok: false, status: 413, reason: 'too_large' }
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    bytes.set(c, at)
    at += c.byteLength
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) }
  } catch {
    return { ok: false, status: 400, reason: 'bad_json' }
  }
}

// ---- which origins may call the API from a browser ------------------------------------------------------------
// The app serves its own pages and API from one host, so the browser never needs cross-origin access: no CORS
// headers are ever sent. This check refuses browser requests that CLAIM to come from another site. A request
// with no Origin header (curl, a server, a health check) is not a browser cross-site request and passes.
// ALLOWED_ORIGINS (comma separated, exact origins) lists extra hosts that may call, for example the CloudFront
// address when the proxy changes the Host header.
export function originAllowed(req: Request): boolean {
  const origin = req.headers.get('origin')
  if (!origin) return true
  const allowed = (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean)
  if (allowed.includes(origin.replace(/\/$/, ''))) return true
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host')
  try {
    return new URL(origin).host === host
  } catch {
    return false // "null" and malformed origins
  }
}
