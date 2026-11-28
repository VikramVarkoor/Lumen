import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'fs'
import { join, relative } from 'path'

// Guards that run on every test run: no secret-shaped string in the source, nothing sensitive uses a NEXT_PUBLIC_
// name (those are copied into the browser bundle), and the files that must stay out of git are listed.
const ROOT = join(__dirname, '..', '..')
const SKIP = new Set(['node_modules', '.next', '.git', 'results', 'coverage', '.vercel'])

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (/\.(ts|tsx|js|mjs|json|md|yml|yaml|sh|sql|css|example)$/.test(name) || name.startsWith('.env.example')) out.push(p)
  }
  return out
}
const files = walk(ROOT).filter((f) => !/package-lock\.json$/.test(f))

const SECRET_SHAPES: [string, RegExp][] = [
  ['Groq key', /gsk_[A-Za-z0-9]{20,}/],
  ['Google API key', /AIza[0-9A-Za-z_-]{30,}/],
  ['new-style Google key', /\bAQ\.[A-Za-z0-9_-]{30,}/],
  ['Anthropic key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI key', /sk-(?:proj-)?[A-Za-z0-9_-]{40,}/],
  ['AWS access key id', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['private key block', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}\b/],
]

describe('no secret-shaped text in the repository files', () => {
  it.each(SECRET_SHAPES)('no %s', (_name, re) => {
    const hits = files.filter((f) => re.test(readFileSync(f, 'utf8'))).map((f) => relative(ROOT, f))
    expect(hits).toEqual([])
  })

  it('no JWT that carries a service_role claim', () => {
    const jwt = /eyJ[A-Za-z0-9_-]{8,}\.([A-Za-z0-9_-]{8,})\.[A-Za-z0-9_-]{8,}/g
    const bad: string[] = []
    for (const f of files) {
      for (const m of readFileSync(f, 'utf8').matchAll(jwt)) {
        try {
          const payload = JSON.parse(Buffer.from(m[1] + '='.repeat(-m[1].length & 3), 'base64url').toString())
          if (payload.role === 'service_role') bad.push(relative(ROOT, f))
        } catch {}
      }
    }
    expect(bad).toEqual([])
  })

  it('.env.example holds placeholders only', () => {
    const text = readFileSync(join(ROOT, '.env.example'), 'utf8')
    const values = text.split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => l.split('=', 2)[1].trim())
    for (const v of values) expect(v.length < 40 || /\.\.\.|your-|example/.test(v)).toBe(true)
  })
})

describe('nothing sensitive is exposed to the browser', () => {
  it('the only NEXT_PUBLIC_ settings are the two public Supabase values', () => {
    const names = new Set<string>()
    for (const f of files.filter((f) => /\.(ts|tsx|js|yml|yaml|sh|example)$/.test(f) || f.includes('Dockerfile'))) {
      for (const m of readFileSync(f, 'utf8').matchAll(/NEXT_PUBLIC_[A-Z0-9_]+/g)) names.add(m[0])
    }
    for (const f of ['Dockerfile']) for (const m of readFileSync(join(ROOT, f), 'utf8').matchAll(/NEXT_PUBLIC_[A-Z0-9_]+/g)) names.add(m[0])
    expect([...names].sort()).toEqual(['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL'])
  })

  it('no client component reads a secret setting', () => {
    const offenders: string[] = []
    for (const f of files.filter((f) => /\.(ts|tsx)$/.test(f) && /^(app|components|lib\/hooks)\//.test(relative(ROOT, f)))) {
      const t = readFileSync(f, 'utf8')
      if (!/^['"]use client['"]/m.test(t)) continue
      if (/process\.env\.(?!NEXT_PUBLIC_|NODE_ENV)/.test(t)) offenders.push(relative(ROOT, f))
    }
    expect(offenders).toEqual([])
  })

  it('source maps for the browser are off', () => {
    expect(readFileSync(join(ROOT, 'next.config.ts'), 'utf8')).toMatch(/productionBrowserSourceMaps:\s*false/)
    expect(readFileSync(join(ROOT, 'next.config.ts'), 'utf8')).toMatch(/poweredByHeader:\s*false/)
  })
})

describe('files that must stay out of git', () => {
  const ignore = readFileSync(join(ROOT, '.gitignore'), 'utf8').split('\n').map((l) => l.trim())
  it.each(['.env', '.env.*', '.next/', 'node_modules'])('%s is ignored', (entry) => {
    expect(ignore.some((l) => l === entry || l === entry.replace(/\/$/, '') || l === `/${entry}`)).toBe(true)
  })
  it('the example file is the one env file that is kept', () => {
    expect(ignore).toContain('!.env.example')
  })
  it('the Docker build context excludes env files and git history', () => {
    const di = readFileSync(join(ROOT, '.dockerignore'), 'utf8')
    expect(di).toMatch(/^\.env$/m)
    expect(di).toMatch(/^\.git$/m)
  })
})
