import { createHash } from 'crypto'

// One JSON object per line on stdout: trivially greppable, and `docker compose logs`
// or jq can turn it into benchmark data. Never log raw queries or raw IPs.
//
// Everything that is logged passes through redact() first, so a key, a token or a password that ends up
// inside an error message (an upstream error that echoes a header, a connection string in a stack) is
// replaced before it can reach the log. Two layers: the SHAPE of well-known secrets, and the exact VALUES
// of the secrets this process was configured with.

const SHAPES: [RegExp, string][] = [
  [/gsk_[A-Za-z0-9]{16,}/g, '[REDACTED:groq-key]'],
  [/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED:google-key]'],
  [/\bAQ\.[A-Za-z0-9_-]{20,}/g, '[REDACTED:google-key]'],
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED:jwt]'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]'],
  [/(sb_(?:secret|publishable)_)[A-Za-z0-9_-]{10,}/g, '$1[REDACTED]'],
  [/(x-goog-api-key["':\s=]+)[A-Za-z0-9_.-]{12,}/gi, '$1[REDACTED]'],
  [/(:\/\/[^:@/\s]*:)[^@\s/]+@/g, '$1[REDACTED]@'], // a password inside a URL (redis://:pw@host)
]

// Settings that are secret. NEXT_PUBLIC_* values are public by design and are not listed.
const SECRET_ENV = ['GROQ_API_KEY', 'GEMINI_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'METRICS_TOKEN', 'ORIGIN_VERIFY_SECRET', 'REDIS_PASSWORD']

function secretValues(): string[] {
  const out: string[] = []
  for (const name of SECRET_ENV) {
    const v = process.env[name]
    if (v && v.length >= 8) out.push(v)
  }
  // A password carried in REDIS_URL.
  const m = /^[a-z]+:\/\/[^:@/\s]*:([^@\s/]+)@/i.exec(process.env.REDIS_URL ?? '')
  if (m && m[1].length >= 6) out.push(decodeURIComponent(m[1]))
  return out
}

export function redactText(text: string): string {
  let s = text
  for (const v of secretValues()) if (s.includes(v)) s = s.split(v).join('[REDACTED]')
  for (const [re, to] of SHAPES) s = s.replace(re, to)
  return s
}

export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactText(value)
  if (value === null || typeof value !== 'object') return value
  if (depth > 4) return '[depth]'
  if (value instanceof Error) return { name: value.name, message: redactText(value.message) }
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redact(v, depth + 1)
  return out
}

export function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...(redact(fields) as Record<string, unknown>) }))
}

// Short stable hash so we can correlate requests without storing personal data.
export function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12)
}
