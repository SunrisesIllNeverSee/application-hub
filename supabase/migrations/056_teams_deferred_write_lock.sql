-- ============================================================
-- 056 — Teams deferred: client write lock on team tables (P0 closeout)
-- ============================================================
-- STATUS: PREPARED — DO NOT APPLY without separate owner
-- prod-exec-auth. Forward-only, idempotent (REVOKE is a no-op when the
-- privilege is already absent). Touches no data rows and changes NO RLS
-- policy, function or table definition.
--
-- Problem: Teams are deferred ("Coming soon"), but the team tables still
-- accept direct PostgREST writes from signed-in users. teams_owner_all is
-- FOR ALL USING (owner_id = auth.uid()) with no separate WITH CHECK, and
-- anon/authenticated hold INSERT/UPDATE/DELETE (Supabase default grants),
-- so any user can create a team for themselves, bypassing the Team-plan
-- check in /api/teams. See supabase/tests/p0/30_teams_deferred_tests.sql.
--
-- Fix: remove client write privileges on the four team tables. Reads are
-- unchanged (RLS still applies). service_role (server/admin) and the
-- SECURITY DEFINER accept_team_invite RPC (055, owned by postgres) keep
-- working; with no client-created teams or invites the RPC has nothing to
-- accept. Production at prepare time: 0 teams, 0 members, 0 invites.
--
-- Reverse when Teams launch (together with tightened team policies):
--   GRANT INSERT, UPDATE, DELETE ON public.teams, public.team_members,
--     public.team_invites, public.team_answers TO authenticated;
-- ============================================================

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.teams        FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.team_members FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.team_invites FROM anon, authenticated;

DO $$
BEGIN
  -- team_answers (025) exists in production; guarded so the local harness,
  -- whose live-baseline schema omits it, can apply this file unchanged.
  IF to_regclass('public.team_answers') IS NOT NULL THEN
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.team_answers FROM anon, authenticated';
  END IF;
END $$;
