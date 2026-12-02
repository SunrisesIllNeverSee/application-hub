-- ============================================================
-- 065 — System curator + contributor attribution (catalog intake)
-- ============================================================
-- STATUS: PREPARED — DO NOT APPLY without separate owner production
-- authorization. Requires 058 (catalog_candidates, catalog_curators,
-- catalog_submit_candidate). Forward-only, additive, transactional,
-- idempotent (safe to re-run).
--
-- Adds:
--   1. A dedicated system identity, "AQUA system curator", used by
--      steward-run imports as the importing / curating account. It is an
--      auth.users row that cannot sign in: no password, no auth.identities
--      row, an undeliverable reserved address (.invalid), never confirmed,
--      and banned indefinitely. Its fixed id is
--      a0a0a0a0-0000-4000-8000-000000000001 so tooling can default to it.
--   2. A catalog_curators row for it (service-side use only; nobody can
--      authenticate as it).
--   3. catalog_candidates.contributor_ref (nullable jsonb): who actually
--      found the candidate, kept apart from submitted_by (the importing
--      account). Set once, never changed.
--   4. catalog_import_candidate(...): catalog_submit_candidate plus the
--      contributor, in one transaction. service_role only.
--
-- RLS / privileges: unchanged for every table. catalog_candidates keeps its
-- 058 policy (a signed-in user reads only rows where submitted_by is their
-- own id), so contributor_ref is readable only by the importing account,
-- which cannot sign in. anon has no access. No write policy is added.
--
-- Side effect to expect: the three signup triggers on auth.users
-- (free subscription, profile row, starter question unlocks) fire for the
-- new row, as they do for any new user. They are inert for this account.
--
-- ROLLBACK (forward-only; use only if nothing has been imported with it):
--   DROP FUNCTION IF EXISTS public.catalog_import_candidate(uuid, jsonb, jsonb, jsonb);
--   DROP TRIGGER IF EXISTS catalog_candidates_contributor_guard ON public.catalog_candidates;
--   DROP FUNCTION IF EXISTS public.guard_catalog_candidate_contributor();
--   ALTER TABLE public.catalog_candidates DROP COLUMN IF EXISTS contributor_ref;
--   DELETE FROM public.catalog_curators WHERE user_id = 'a0a0a0a0-0000-4000-8000-000000000001';
--   DELETE FROM auth.users WHERE id = 'a0a0a0a0-0000-4000-8000-000000000001'
--     AND NOT EXISTS (SELECT 1 FROM public.catalog_candidates WHERE submitted_by = 'a0a0a0a0-0000-4000-8000-000000000001');
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- 1. The system identity (cannot sign in)
-- ------------------------------------------------------------
INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at, banned_until,
  confirmation_token, recovery_token, email_change_token_new, email_change,
  email_change_token_current, phone_change, phone_change_token, reauthentication_token
)
SELECT
  '00000000-0000-0000-0000-000000000000',
  'a0a0a0a0-0000-4000-8000-000000000001',
  'authenticated', 'authenticated',
  'aqua-system-curator@system.invalid',
  NULL,
  '{"provider":"system","providers":[]}'::jsonb,
  '{"system_account":true,"display_name":"AQUA system curator"}'::jsonb,
  now(), now(), 'infinity',
  '', '', '', '', '', '', '', ''
WHERE NOT EXISTS (
  SELECT 1 FROM auth.users WHERE id = 'a0a0a0a0-0000-4000-8000-000000000001');

-- ------------------------------------------------------------
-- 2. Curator row (service-side use only)
-- ------------------------------------------------------------
INSERT INTO public.catalog_curators (user_id, granted_by, note)
SELECT 'a0a0a0a0-0000-4000-8000-000000000001', NULL,
       'AQUA system curator: no login; used by steward-run imports'
WHERE EXISTS (SELECT 1 FROM auth.users WHERE id = 'a0a0a0a0-0000-4000-8000-000000000001')
ON CONFLICT (user_id) DO NOTHING;

-- ------------------------------------------------------------
-- 3. Contributor attribution, separate from submitted_by
-- ------------------------------------------------------------
ALTER TABLE public.catalog_candidates
  ADD COLUMN IF NOT EXISTS contributor_ref jsonb
  CHECK (contributor_ref IS NULL
         OR (jsonb_typeof(contributor_ref) = 'object' AND pg_column_size(contributor_ref) <= 2048));

CREATE OR REPLACE FUNCTION public.guard_catalog_candidate_contributor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.contributor_ref IS NOT NULL AND NEW.contributor_ref IS DISTINCT FROM OLD.contributor_ref THEN
    RAISE EXCEPTION 'candidate contributor is set once' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS catalog_candidates_contributor_guard ON public.catalog_candidates;
CREATE TRIGGER catalog_candidates_contributor_guard
  BEFORE UPDATE ON public.catalog_candidates
  FOR EACH ROW EXECUTE FUNCTION public.guard_catalog_candidate_contributor();

-- ------------------------------------------------------------
-- 4. Import entry point: submit + contributor in one transaction
-- ------------------------------------------------------------
-- p_submitted_by must be a catalog curator (the importing account).
-- p_contributor is an object with only these keys, string values of at most
-- 200 characters: kind ('exchange' | 'free_text'), label, receipt_id,
-- actor_id, attempt_id, handle, signal. kind is required.
CREATE OR REPLACE FUNCTION public.catalog_import_candidate(
  p_submitted_by uuid,
  p_source       jsonb,
  p_payload      jsonb,
  p_contributor  jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_bad text;
  v_res jsonb;
BEGIN
  IF p_submitted_by IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.catalog_curators k WHERE k.user_id = p_submitted_by) THEN
    RAISE EXCEPTION 'importing account must be a catalog curator' USING ERRCODE = '42501';
  END IF;
  IF p_contributor IS NULL OR jsonb_typeof(p_contributor) <> 'object' THEN
    RAISE EXCEPTION 'contributor must be an object' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_bad FROM jsonb_object_keys(p_contributor) k
   WHERE k NOT IN ('kind','label','receipt_id','actor_id','attempt_id','handle','signal')
   LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'unknown contributor field: %', v_bad USING ERRCODE = '22023';
  END IF;
  IF coalesce(p_contributor->>'kind', '') NOT IN ('exchange', 'free_text') THEN
    RAISE EXCEPTION 'contributor kind must be exchange or free_text' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_each(p_contributor) e
              WHERE jsonb_typeof(e.value) <> 'string' OR length(e.value #>> '{}') > 200) THEN
    RAISE EXCEPTION 'contributor values must be strings of at most 200 characters' USING ERRCODE = '22023';
  END IF;

  v_res := public.catalog_submit_candidate(p_submitted_by, p_source, p_payload, false);
  UPDATE public.catalog_candidates SET contributor_ref = p_contributor
   WHERE id = (v_res->>'id')::uuid;
  RETURN v_res || jsonb_build_object('contributor_ref', p_contributor);
END;
$fn$;

REVOKE EXECUTE ON FUNCTION public.catalog_import_candidate(uuid, jsonb, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.guard_catalog_candidate_contributor()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.catalog_import_candidate(uuid, jsonb, jsonb, jsonb) TO service_role;

COMMIT;

-- ============================================================
-- Post-apply read-only verification (owner-run):
--   SELECT id, email, encrypted_password IS NULL AS no_password, banned_until, email_confirmed_at
--     FROM auth.users WHERE id = 'a0a0a0a0-0000-4000-8000-000000000001';
--   SELECT count(*) FROM auth.identities WHERE user_id = 'a0a0a0a0-0000-4000-8000-000000000001';  -- 0
--   SELECT user_id, note FROM catalog_curators ORDER BY granted_at;                               -- 3 rows
--   SELECT column_name, data_type, is_nullable FROM information_schema.columns
--     WHERE table_name = 'catalog_candidates' AND column_name = 'contributor_ref';
--   SELECT has_function_privilege('anon',          'public.catalog_import_candidate(uuid,jsonb,jsonb,jsonb)', 'EXECUTE') AS anon,
--          has_function_privilege('authenticated', 'public.catalog_import_candidate(uuid,jsonb,jsonb,jsonb)', 'EXECUTE') AS auth,
--          has_function_privilege('service_role',  'public.catalog_import_candidate(uuid,jsonb,jsonb,jsonb)', 'EXECUTE') AS svc;
--   SELECT policyname, cmd FROM pg_policies WHERE tablename IN ('catalog_candidates','catalog_curators'); -- unchanged
--   SELECT count(*) FROM catalog_candidates WHERE contributor_ref IS NOT NULL;                     -- 0 until an import
-- ============================================================
