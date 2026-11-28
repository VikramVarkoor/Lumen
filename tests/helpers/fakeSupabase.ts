// A stand-in for lib/db/supabase.ts: known tokens map to users, and every saved history row is recorded.
// It enforces ownership the way row-level security does: a user only ever gets their own rows back.

export const TOKENS: Record<string, string> = { 'tok-alice': 'alice', 'tok-bob': 'bob' }

type Saved = { userId?: string; query: string; token?: string; id: string }

export const db = {
  getUserCalls: 0,
  saved: [] as Saved[],
  authDown: false,
}

export function resetFakeSupabase() {
  db.getUserCalls = 0
  db.saved = []
  db.authDown = false
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const supabaseMock = {
  supabase: {
    auth: {
      async getUser(token: string) {
        db.getUserCalls++
        if (db.authDown) throw new Error('supabase unreachable')
        const id = TOKENS[token]
        return { data: { user: id ? { id } : null } }
      },
    },
  },
  isUuid: (s: string) => UUID.test(s),
  // Like the real one: only a signed-in caller (user id + their own token) gets a row; anonymous questions are not stored.
  async saveQueryResult(r: { userId?: string; query: string }, token?: string) {
    if (!r.userId || !token) return null
    const id = `00000000-0000-4000-8000-${String(db.saved.length + 1).padStart(12, '0')}`
    db.saved.push({ ...r, token, id })
    return id
  },
  async getQueryHistory(userId: string, token: string) {
    if (TOKENS[token] !== userId) return []
    return db.saved.filter((r) => r.userId === userId).map((r) => ({ id: r.id, query: r.query, userId: r.userId }))
  },
  async getQueryById(id: string, userId: string, token: string) {
    if (TOKENS[token] !== userId) return null
    const row = db.saved.find((r) => r.id === id && r.userId === userId)
    return row ? { id: row.id, query: row.query, userId: row.userId } : null
  },
}
