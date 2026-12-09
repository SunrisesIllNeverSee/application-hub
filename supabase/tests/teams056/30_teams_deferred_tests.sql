-- ============================================================
-- P0 closeout: Teams deferred write lock (056 + 057)
-- ============================================================
-- LOCAL THROWAWAY POSTGRES ONLY. Requires 00-03 loaded, 054/055 applied,
-- and p0.phase set. Run by run_056_local.sh.
-- 'pre'  = after 055, before 056/057: direct client writes to team tables. Only
--          INSERT into teams succeeds today; the rest already fail on the
--          self-referential team policies (42P17), which 056/057 do not touch.
-- 'post' = after 056 + 057: team INSERT refused (42501); the others still stop at
--          42P17 (planning precedes the privilege check) and TD-10 proves
--          the write privileges are gone, so fixing the policies later
--          cannot reopen writes. service_role and the RPC are unaffected.
-- a2 is a signed-in user with no team (free tier); a1 owns team T.
-- ============================================================
\set a1 '00000000-0000-0000-0000-0000000000a1'
\set a2 '00000000-0000-0000-0000-0000000000a2'

SELECT p0.test('TD-1','user without Team plan creates a team directly (PostgREST return=minimal)',
 'rows=1','error:42501','authenticated',:'a2',
 $q$INSERT INTO teams (name, slug, owner_id) VALUES ('Direct','direct-td1','00000000-0000-0000-0000-0000000000a2')$q$,
 $q$SELECT current_setting('p0.last')$q$);

SELECT p0.test('TD-2','team owner adds an arbitrary user to team_members directly',
 'error:42P17','error:42P17','authenticated',:'a1',
 $q$INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ('aaaaaaaa-0000-0000-0000-000000000001','00000000-0000-0000-0000-0000000000a2','member',now())$q$,
 $q$SELECT current_setting('p0.last')$q$);

SELECT p0.test('TD-3','team owner creates an invite directly',
 'error:42P17','error:42P17','authenticated',:'a1',
 $q$INSERT INTO team_invites (team_id, email, token, role, invited_by, expires_at) VALUES ('aaaaaaaa-0000-0000-0000-000000000001','x@example.test','tok-td3','member','00000000-0000-0000-0000-0000000000a1', now() + interval '1 day')$q$,
 $q$SELECT current_setting('p0.last')$q$);

SELECT p0.test('TD-4','team owner renames own team directly',
 'error:42P17','error:42P17','authenticated',:'a1',
 $q$UPDATE teams SET name='Renamed' WHERE owner_id='00000000-0000-0000-0000-0000000000a1'$q$,
 $q$SELECT current_setting('p0.last')$q$);

SELECT p0.test('TD-5','team owner deletes own team directly',
 'error:42P17','error:42P17','authenticated',:'a1',
 $q$DELETE FROM teams WHERE owner_id='00000000-0000-0000-0000-0000000000a1'$q$,
 $q$SELECT current_setting('p0.last')$q$);

SELECT p0.test('TD-6','anon creates a team',
 'error:42501','error:42501','anon',NULL,
 $q$INSERT INTO teams (name, slug, owner_id) VALUES ('Anon','anon-td6','00000000-0000-0000-0000-0000000000a2')$q$,
 $q$SELECT current_setting('p0.last')$q$);

SELECT p0.test('TD-7','service_role (server/admin) can still create a team',
 'rows=1','rows=1','service_role',NULL,
 $q$INSERT INTO teams (name, slug, owner_id) VALUES ('Svc','svc-td7','00000000-0000-0000-0000-0000000000a2')$q$,
 $q$SELECT current_setting('p0.last')$q$);

SELECT p0.test('TD-8','accept_team_invite RPC (SECURITY DEFINER) still works for an existing invite',
 'joined','joined','authenticated','00000000-0000-0000-0000-0000000000a3',
 $q$SELECT public.accept_team_invite('tok-valid')::text$q$,
 $q$SELECT coalesce((current_setting('p0.last')::jsonb)->>'status',(current_setting('p0.last')::jsonb)->>'error')$q$,
 'scalar', 'invitee@example.test');

SELECT p0.test('TD-9','read privilege unchanged: user SELECT on teams not refused by grants',
 'ok','ok','authenticated',:'a2',
 $q$SELECT CASE WHEN has_table_privilege('authenticated','public.teams','SELECT') THEN 'ok' ELSE 'revoked' END$q$,
 $q$SELECT current_setting('p0.last')$q$,
 'scalar');

SELECT p0.test('TD-10','client roles hold no table or column INSERT/UPDATE/DELETE/TRUNCATE on team tables',
 'present','none','authenticated',:'a2',
 $q$SELECT CASE WHEN EXISTS (SELECT 1 FROM unnest(ARRAY['teams','team_members','team_invites','team_answers']) t, unnest(ARRAY['anon','authenticated']) r WHERE has_table_privilege(r, 'public.'||t, 'INSERT') OR has_table_privilege(r, 'public.'||t, 'UPDATE') OR has_table_privilege(r, 'public.'||t, 'DELETE') OR has_table_privilege(r, 'public.'||t, 'TRUNCATE') OR has_any_column_privilege(r, 'public.'||t, 'INSERT') OR has_any_column_privilege(r, 'public.'||t, 'UPDATE')) THEN 'present' ELSE 'none' END$q$,
 $q$SELECT current_setting('p0.last')$q$,
 'scalar');

SELECT p0.report();
