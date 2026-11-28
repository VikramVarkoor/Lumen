-- Run this ONCE in the Supabase SQL editor on an existing project (a new project gets the same result from schema.sql).
--
-- What was wrong: two INSERT policies had no role restriction and no real check:
--   "Service role can insert"   with check (true)             -> ANY caller with the public anon key could insert any row,
--                                                                 including rows claiming to belong to another user
--   "Anonymous inserts allowed" with check (user_id is null)  -> anyone could insert unlimited ownerless rows
-- The service role bypasses row-level security anyway, so neither policy was needed. The app now saves history with
-- the signed-in user's own token and no longer uses the service-role key.
--
-- Safe order: this script works with BOTH the old and the new app code, so run it any time.

begin;

drop policy if exists "Service role can insert" on public.query_history;
drop policy if exists "Anonymous inserts allowed" on public.query_history;
drop policy if exists "Users can read own history" on public.query_history;

revoke all on public.query_history from anon;

create policy "Users read own history"
  on public.query_history for select to authenticated
  using (auth.uid() = user_id);

create policy "Users insert own history"
  on public.query_history for insert to authenticated
  with check (auth.uid() = user_id);

-- Rows that were inserted anonymously are unreadable by every user. Review them, then delete them if you agree:
--   select count(*) from public.query_history where user_id is null;
--   delete from public.query_history where user_id is null;

alter table public.query_history
  drop constraint if exists query_history_size_check;
alter table public.query_history
  add constraint query_history_size_check check (
    char_length(query) <= 8000
    and char_length(synthesis) <= 60000
    and pg_column_size(responses) <= 200000
    and pg_column_size(agreement_score) <= 20000
    and cardinality(selected_models) <= 10
  ) not valid;   -- NOT VALID: applies to new rows without failing on old ones

commit;

-- Check afterwards (should list exactly two policies, both for role authenticated):
--   select policyname, cmd, roles from pg_policies where tablename = 'query_history';
