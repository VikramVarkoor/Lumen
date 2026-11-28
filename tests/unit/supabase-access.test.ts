import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

// The server's database access: every call carries the CALLER'S token, ownership is part of each query, and there is
// no admin key anywhere. The Supabase client is replaced by a recorder so nothing here touches a network.
type Call = { method: string; args: unknown[] }
const clients: { url: string; key: string; opts: any; calls: Call[] }[] = []
let result: { data: unknown; error: unknown } = { data: null, error: null }

vi.mock('@supabase/supabase-js', () => ({
  createClient: (url: string, key: string, opts: any) => {
    const rec = { url, key, opts, calls: [] as Call[] }
    clients.push(rec)
    const chain: any = new Proxy({}, {
      get: (_t, method: string) => {
        if (method === 'then') return (res: (v: unknown) => unknown) => res(result)
        return (...args: unknown[]) => (rec.calls.push({ method, args }), chain)
      },
    })
    return { from: (t: string) => (rec.calls.push({ method: 'from', args: [t] }), chain), auth: {} }
  },
}))

const load = async () => {
  vi.resetModules()
  return import('@/lib/db/supabase')
}
const sample = { query: 'q', selectedModels: ['gpt-4o'] as never, responses: [], synthesis: 's', agreementScore: { score: 1 } as never }
const ID = '123e4567-e89b-42d3-a456-426614174000'

beforeEach(() => {
  clients.length = 0
  result = { data: null, error: null }
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://abc.supabase.co'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key-public'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-SHOULD-NEVER-BE-USED'
})

describe('saving history', () => {
  it('uses the caller\'s own token and the public key, never the service-role key, even if one is configured', async () => {
    const m = await load()
    result = { data: { id: 'row-1' }, error: null }
    expect(await m.saveQueryResult({ ...sample, userId: 'u1' }, 'user-token')).toBe('row-1')
    const c = clients.at(-1)!
    expect(c.key).toBe('anon-key-public')
    expect(c.opts.global.headers.Authorization).toBe('Bearer user-token')
    expect(c.opts.auth).toMatchObject({ persistSession: false, autoRefreshToken: false })
    expect(clients.every((x) => x.key !== 'service-role-SHOULD-NEVER-BE-USED')).toBe(true)
  })

  it('writes the row as the caller (user_id comes from the verified user, never from the request)', async () => {
    const m = await load()
    result = { data: { id: 'r' }, error: null }
    await m.saveQueryResult({ ...sample, userId: 'u1' }, 'tok')
    const insert = clients.at(-1)!.calls.find((c) => c.method === 'insert')!
    expect((insert.args[0] as { user_id: string }).user_id).toBe('u1')
  })

  it('stores nothing for an anonymous caller, and opens no connection at all', async () => {
    const m = await load()
    expect(await m.saveQueryResult({ ...sample }, undefined)).toBeNull()
    expect(await m.saveQueryResult({ ...sample, userId: 'u1' }, undefined)).toBeNull()
    expect(await m.saveQueryResult({ ...sample }, 'tok')).toBeNull()
    expect(clients.filter((c) => c.calls.length)).toHaveLength(0)
  })

  it('a failed save returns null and logs only a short redacted message, not the token or the row', async () => {
    const m = await load()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    result = { data: null, error: { code: '42501', message: 'permission denied for table, token eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoieCJ9.abcdefghijklmnop' } }
    expect(await m.saveQueryResult({ ...sample, userId: 'u1' }, 'tok')).toBeNull()
    const printed = spy.mock.calls.flat().join(' ')
    expect(printed).toContain('42501')
    expect(printed).not.toContain('eyJhbGci')
    expect(printed).not.toContain('"query"')
    spy.mockRestore()
  })
})

describe('reading history', () => {
  it('lists only the caller\'s rows: their token, and the owner filter in the query itself', async () => {
    const m = await load()
    result = { data: [], error: null }
    await m.getQueryHistory('u1', 'user-token')
    const c = clients.at(-1)!
    expect(c.opts.global.headers.Authorization).toBe('Bearer user-token')
    expect(c.calls).toContainEqual({ method: 'eq', args: ['user_id', 'u1'] })
  })

  it('fetching one row by id filters by id AND owner in the same query', async () => {
    const m = await load()
    result = { data: null, error: null }
    expect(await m.getQueryById(ID, 'u1', 'tok')).toBeNull()
    const eqs = clients.at(-1)!.calls.filter((c) => c.method === 'eq').map((c) => c.args)
    expect(eqs).toEqual([['id', ID], ['user_id', 'u1']])
  })

  it('a malformed id never reaches the database', async () => {
    const m = await load()
    for (const bad of ['', '1', "' or '1'='1", '../../etc/passwd', ID + 'x', 'not-a-uuid']) expect(await m.getQueryById(bad, 'u1', 'tok')).toBeNull()
    expect(clients.filter((c) => c.calls.length)).toHaveLength(0) // (the one public client made at import never ran a query)
  })

  it('maps a row to the app\'s shape', async () => {
    const m = await load()
    result = { data: { id: ID, query: 'q', selected_models: ['gpt-4o'], responses: [], synthesis: 's', agreement_score: {}, created_at: 'now', user_id: 'u1' }, error: null }
    expect(await m.getQueryById(ID, 'u1', 'tok')).toMatchObject({ id: ID, userId: 'u1', selectedModels: ['gpt-4o'], createdAt: 'now' })
  })

  it('errors give an empty list or null, never an exception that could leak details', async () => {
    const m = await load()
    result = { data: null, error: { message: 'boom' } }
    expect(await m.getQueryHistory('u1', 'tok')).toEqual([])
    expect(await m.getQueryById(ID, 'u1', 'tok')).toBeNull()
  })
})

describe('the admin key is gone from the code', () => {
  const src = (f: string) => readFileSync(join(__dirname, '..', '..', f), 'utf8')
  it('lib/db/supabase.ts never reads SUPABASE_SERVICE_ROLE_KEY (except in a comment saying so)', () => {
    const code = src('lib/db/supabase.ts').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
    expect(code).not.toMatch(/SERVICE_ROLE/)
    expect(code).not.toMatch(/getSupabaseAdmin/)
  })
  it('no route or library file uses it', () => {
    for (const f of ['app/api/query/route.ts', 'app/api/history/route.ts', 'lib/cache.ts', 'lib/ratelimit.ts']) expect(src(f)).not.toMatch(/SERVICE_ROLE/)
  })
})

describe('the database schema', () => {
  const sql = readFileSync(join(__dirname, '..', '..', 'supabase', 'schema.sql'), 'utf8')
  const migration = readFileSync(join(__dirname, '..', '..', 'supabase', 'migrations', '20261123_tighten_query_history_rls.sql'), 'utf8')
  const live = (t: string) => t.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')

  it.each([['schema.sql', sql], ['the migration', migration]])('%s enables RLS and has no open insert policy', (_n, text) => {
    const code = live(text)
    expect(code).not.toMatch(/with check \(true\)/i)
    expect(code).not.toMatch(/with check \(user_id is null\)/i)
    expect(code).toMatch(/revoke all on public\.query_history from anon/i)
    expect(code).toMatch(/for select\s+to authenticated\s+using \(auth\.uid\(\) = user_id\)/i)
    expect(code).toMatch(/for insert\s+to authenticated\s+with check \(auth\.uid\(\) = user_id\)/i)
  })
  it('there is no update or delete policy for users', () => {
    expect(live(sql)).not.toMatch(/for (update|delete|all)/i)
  })
  it('the old open policies are dropped by the migration', () => {
    expect(migration).toMatch(/drop policy if exists "Service role can insert"/i)
    expect(migration).toMatch(/drop policy if exists "Anonymous inserts allowed"/i)
  })
  it('row sizes are bounded', () => {
    for (const t of [sql, migration]) expect(live(t)).toMatch(/char_length\(query\) <= 8000/)
  })
})
