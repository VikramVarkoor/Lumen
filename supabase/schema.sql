-- ============================================================
-- Lumen — Supabase Schema
-- Run this in the Supabase SQL editor
-- ============================================================

-- Enable UUID extension
create extension if not exists "uuid-ossp";

-- Query history table
create table if not exists public.query_history (
  id uuid primary key default uuid_generate_v4(),
  created_at timestamptz default now() not null,

  user_id uuid references auth.users(id) on delete cascade,
  query text not null,
  selected_models text[] not null default '{}',

  -- Full response objects stored as JSONB
  responses jsonb not null default '[]',
  synthesis text not null default '',
  agreement_score jsonb not null default '{}'
);

-- Indexes
create index if not exists query_history_user_id_idx
  on public.query_history (user_id, created_at desc);

-- Row Level Security
alter table public.query_history enable row level security;

-- The anonymous (public) key must never touch this table at all.
revoke all on public.query_history from anon;

-- A signed-in user can read ONLY their own rows...
create policy "Users read own history"
  on public.query_history
  for select
  to authenticated
  using (auth.uid() = user_id);

-- ...and write only rows that belong to themselves. The server saves history with the caller's own token, so
-- there is no service-role key in the app and no policy that lets anyone insert for someone else.
create policy "Users insert own history"
  on public.query_history
  for insert
  to authenticated
  with check (auth.uid() = user_id);

-- No update or delete policy: history is append-only for users.

-- Size limits, so a signed-in user cannot fill the free database through the API directly.
alter table public.query_history
  add constraint query_history_size_check check (
    char_length(query) <= 8000
    and char_length(synthesis) <= 60000
    and pg_column_size(responses) <= 200000
    and pg_column_size(agreement_score) <= 20000
    and cardinality(selected_models) <= 10
  );
