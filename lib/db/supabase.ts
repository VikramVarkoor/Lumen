import { createClient } from '@supabase/supabase-js'
import type { QueryResult } from '@/types'
import { redactText } from '@/lib/log'

// createClient() throws on an empty URL. Placeholders are allowed ONLY during `next build`
// (Docker build has no real values) and in mock-benchmark mode, which never calls Supabase.
// In a real runtime a missing URL still fails loudly.
const allowPlaceholder =
  process.env.NEXT_PHASE === 'phase-production-build' || process.env.MOCK_UPSTREAM === '1'
const supabaseUrl =
  process.env.NEXT_PUBLIC_SUPABASE_URL || (allowPlaceholder ? 'http://localhost:54321' : '')
const supabaseAnonKey =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || (allowPlaceholder ? 'placeholder' : '')

// The anon-key client: used by the browser to sign in, and by the server only to ask "who owns this token?".
export const supabase = createClient(supabaseUrl, supabaseAnonKey)

// Every database read and write on the server goes through a client that carries the CALLER'S OWN access token.
// Postgres row-level security then decides what that user may touch, so even a bug in this file cannot return
// another user's rows. There is no service-role (admin) key anywhere in this app any more: nothing here can bypass
// row-level security, and SUPABASE_SERVICE_ROLE_KEY is not needed.
function asUser(accessToken: string) {
  return createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isUuid = (s: string) => UUID.test(s)

function fail(what: string, error: { message?: string; code?: string }) {
  // Redacted, and only the message and code: never the request or the token.
  console.error(`${what}:`, redactText(`${error.code ?? ''} ${error.message ?? ''}`.trim()))
}

type Row = {
  id: string
  query: string
  selected_models: string[]
  responses: QueryResult['responses']
  synthesis: string
  agreement_score: QueryResult['agreementScore']
  created_at: string
  user_id: string
}
const toResult = (row: Row): QueryResult => ({
  id: row.id,
  query: row.query,
  selectedModels: row.selected_models as QueryResult['selectedModels'],
  responses: row.responses,
  synthesis: row.synthesis,
  agreementScore: row.agreement_score,
  createdAt: row.created_at,
  userId: row.user_id,
})

// History is saved only for a signed-in user, with that user's own token. An anonymous question is not stored:
// nobody could read it back (row-level security shows a row only to its owner), so storing it would only let a
// stranger fill the free database.
export async function saveQueryResult(
  result: Omit<QueryResult, 'id' | 'createdAt'>,
  accessToken: string | undefined
): Promise<string | null> {
  if (!result.userId || !accessToken) return null
  const { data, error } = await asUser(accessToken)
    .from('query_history')
    .insert({
      query: result.query,
      selected_models: result.selectedModels,
      responses: result.responses,
      synthesis: result.synthesis,
      agreement_score: result.agreementScore,
      user_id: result.userId,
    })
    .select('id')
    .single()
  if (error) {
    fail('Failed to save query', error)
    return null
  }
  return data?.id ?? null
}

export async function getQueryHistory(userId: string, accessToken: string, limit = 20): Promise<QueryResult[]> {
  const { data, error } = await asUser(accessToken)
    .from('query_history')
    .select('*')
    .eq('user_id', userId) // belt and braces: row-level security already limits this to the caller's rows
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error || !data) return []
  return (data as Row[]).map(toResult)
}

export async function getQueryById(id: string, userId: string, accessToken: string): Promise<QueryResult | null> {
  if (!isUuid(id)) return null
  const { data, error } = await asUser(accessToken)
    .from('query_history')
    .select('*')
    .eq('id', id)
    .eq('user_id', userId) // ownership is part of the query itself, not a check afterwards
    .maybeSingle()
  if (error || !data) return null
  return toResult(data as Row)
}
