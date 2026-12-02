-- ============================================================
-- M09 system curator + contributor attribution tests (065)
-- ============================================================
-- LOCAL THROWAWAY POSTGRES ONLY. Run by run_local.sh / full_chain.sh after
-- the 058 suite, with 065 applied. Same p0.test() harness; all data synthetic.
-- ============================================================
\set a2 '00000000-0000-0000-0000-0000000000a2'
\set sys 'a0a0a0a0-0000-4000-8000-000000000001'

SELECT p0.test('SC-1','the system curator exists, cannot sign in (no password, no identity, banned) and is a curator',
 'n/a','pw_null=true identities=0 banned=true confirmed=false curator=true','postgres',NULL, $q$SELECT 'x'$q$,
 $q$SELECT 'pw_null='||(u.encrypted_password IS NULL)
        ||' identities='||(SELECT count(*) FROM auth.identities i WHERE i.user_id = u.id)
        ||' banned='||(u.banned_until = 'infinity')
        ||' confirmed='||(u.email_confirmed_at IS NOT NULL)
        ||' curator='||EXISTS (SELECT 1 FROM catalog_curators k WHERE k.user_id = u.id)
      FROM auth.users u WHERE u.id = 'a0a0a0a0-0000-4000-8000-000000000001'$q$,
 'scalar');

SELECT p0.test('SC-2','import records the importing account and the contributor separately',
 'n/a','importer_is_system=true receipt=rcpt_sc_1 actor=actor_sc_1 kind=exchange','service_role',NULL,
 $q$SELECT catalog_import_candidate(
      p_submitted_by => 'a0a0a0a0-0000-4000-8000-000000000001',
      p_source => '{"url":"https://apply.example.test/sc-2","capture_method":"public_paste"}',
      p_payload => '{"program":{"name":"SC-2 Program","organization":"SC Org","kind":"vc"},"questions":[]}',
      p_contributor => '{"kind":"exchange","receipt_id":"rcpt_sc_1","actor_id":"actor_sc_1","signal":"aqua-program-discovery"}')::text$q$,
 $q$SELECT 'importer_is_system='||(c.submitted_by = 'a0a0a0a0-0000-4000-8000-000000000001')
        ||' receipt='||(c.contributor_ref->>'receipt_id')
        ||' actor='||(c.contributor_ref->>'actor_id')
        ||' kind='||(c.contributor_ref->>'kind')
      FROM catalog_candidates c WHERE c.id = (current_setting('p0.last')::jsonb->>'id')::uuid$q$,
 'scalar');

SELECT p0.test('SC-3','an importing account that is not a curator is refused, nothing written',
 'n/a','error:42501 rows=0','service_role',NULL,
 $q$SELECT catalog_import_candidate(
      '00000000-0000-0000-0000-0000000000a2',
      '{"url":"https://apply.example.test/sc-3","capture_method":"public_paste"}',
      '{"program":{"name":"SC-3"},"questions":[]}',
      '{"kind":"free_text","label":"x"}')::text$q$,
 $q$SELECT current_setting('p0.last')||' rows='||(SELECT count(*) FROM catalog_sources WHERE url='https://apply.example.test/sc-3')$q$,
 'scalar');

SELECT p0.test('SC-4','an unknown contributor field is refused, nothing written',
 'n/a','error:22023 rows=0','service_role',NULL,
 $q$SELECT catalog_import_candidate(
      'a0a0a0a0-0000-4000-8000-000000000001',
      '{"url":"https://apply.example.test/sc-4","capture_method":"public_paste"}',
      '{"program":{"name":"SC-4"},"questions":[]}',
      '{"kind":"exchange","email":"a@b.test"}')::text$q$,
 $q$SELECT current_setting('p0.last')||' rows='||(SELECT count(*) FROM catalog_sources WHERE url='https://apply.example.test/sc-4')$q$,
 'scalar');

SELECT p0.test('SC-5','a bad contributor kind is refused',
 'n/a','error:22023','service_role',NULL,
 $q$SELECT catalog_import_candidate(
      'a0a0a0a0-0000-4000-8000-000000000001',
      '{"url":"https://apply.example.test/sc-5","capture_method":"public_paste"}',
      '{"program":{"name":"SC-5"},"questions":[]}',
      '{"kind":"someone"}')::text$q$,
 $q$SELECT current_setting('p0.last')$q$, 'scalar');

SELECT p0.test('SC-6','contributor_ref is set once: changing it is refused',
 'n/a','error:42501','service_role',NULL,
 $q$UPDATE catalog_candidates SET contributor_ref = '{"kind":"free_text","label":"other"}'
      WHERE contributor_ref->>'receipt_id' = 'rcpt_sc_6'$q$,
 $q$SELECT current_setting('p0.last')$q$, 'dml', NULL,
 $q$SELECT catalog_import_candidate('a0a0a0a0-0000-4000-8000-000000000001',
      '{"url":"https://apply.example.test/sc-6","capture_method":"public_paste"}',
      '{"program":{"name":"SC-6"},"questions":[]}',
      '{"kind":"exchange","receipt_id":"rcpt_sc_6"}')$q$);

SELECT p0.test('SC-7','client roles cannot EXECUTE the import RPC; service_role can',
 'n/a','anon=false auth=false svc=true','postgres',NULL, $q$SELECT 'x'$q$,
 $q$SELECT 'anon='||has_function_privilege('anon','public.catalog_import_candidate(uuid,jsonb,jsonb,jsonb)','EXECUTE')
        ||' auth='||has_function_privilege('authenticated','public.catalog_import_candidate(uuid,jsonb,jsonb,jsonb)','EXECUTE')
        ||' svc='||has_function_privilege('service_role','public.catalog_import_candidate(uuid,jsonb,jsonb,jsonb)','EXECUTE')$q$,
 'scalar');

SELECT p0.test('SC-8','another signed-in user sees none of the imported candidates or their contributor',
 'n/a','0 of 1','authenticated',:'a2',
 $q$SELECT count(*)::text FROM catalog_candidates WHERE contributor_ref IS NOT NULL$q$,
 $q$SELECT current_setting('p0.last')||' of '||(SELECT count(*) FROM catalog_candidates WHERE contributor_ref IS NOT NULL)$q$, 'scalar', NULL,
 $q$SELECT catalog_import_candidate('a0a0a0a0-0000-4000-8000-000000000001',
      '{"url":"https://apply.example.test/sc-8","capture_method":"public_paste"}',
      '{"program":{"name":"SC-8"},"questions":[]}',
      '{"kind":"exchange","receipt_id":"rcpt_sc_8"}')$q$);

SELECT p0.test('SC-9','anon has no access to candidates',
 'n/a','error:42501','anon',NULL,
 $q$SELECT count(*)::text FROM catalog_candidates$q$,
 $q$SELECT current_setting('p0.last')$q$, 'scalar');

-- Signup-trigger side effects are removed (tables may be absent in the minimal fixture: counted as 0)
SELECT p0.test('SC-10','the system curator has no subscription, profile or question unlocks',
 'n/a','user_profiles=0 user_question_unlocks=0 user_subscriptions=0','postgres',NULL, $q$SELECT 'x'$q$,
 $q$SELECT string_agg(t||'='||CASE WHEN to_regclass('public.'||t) IS NULL THEN '0'
          ELSE (xpath('/row/c/text()', query_to_xml(format('select count(*) c from public.%I where user_id = %L', t, 'a0a0a0a0-0000-4000-8000-000000000001'), false, true, '')))[1]::text END, ' ' ORDER BY t)
      FROM unnest(ARRAY['user_subscriptions','user_profiles','user_question_unlocks']) t$q$,
 'scalar');

SELECT p0.test('SC-11','an update that leaves contributor_ref unchanged is allowed',
 'n/a','kept=true unchanged=false','service_role',NULL,
 $q$UPDATE catalog_candidates SET contributor_ref = contributor_ref, state = state WHERE contributor_ref->>'receipt_id' = 'rcpt_sc_11'$q$,
 $q$SELECT 'kept='||((SELECT contributor_ref->>'kind' FROM catalog_candidates WHERE contributor_ref->>'receipt_id' = 'rcpt_sc_11') = 'exchange')
        ||' unchanged='||(current_setting('p0.last') <> 'rows=1')$q$, 'dml', NULL,
 $q$SELECT catalog_import_candidate('a0a0a0a0-0000-4000-8000-000000000001',
      '{"url":"https://apply.example.test/sc-11","capture_method":"public_paste"}',
      '{"program":{"name":"SC-11"},"questions":[]}',
      '{"kind":"exchange","receipt_id":"rcpt_sc_11"}')$q$);

SELECT p0.report();
