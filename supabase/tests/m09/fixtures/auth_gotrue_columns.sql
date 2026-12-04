-- Test fixture: the auth.users columns and auth.identities table that
-- migration 065 touches. The local stand-in for auth.users is minimal; this
-- adds the real GoTrue columns the migration writes (names and nullability
-- as read from production, SELECT on information_schema only).
ALTER TABLE auth.users
  ADD COLUMN IF NOT EXISTS raw_user_meta_data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS raw_app_meta_data         jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS updated_at                timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS instance_id                uuid,
  ADD COLUMN IF NOT EXISTS encrypted_password         text,
  ADD COLUMN IF NOT EXISTS banned_until               timestamptz,
  ADD COLUMN IF NOT EXISTS confirmation_token         text,
  ADD COLUMN IF NOT EXISTS recovery_token             text,
  ADD COLUMN IF NOT EXISTS email_change_token_new     text,
  ADD COLUMN IF NOT EXISTS email_change               text,
  ADD COLUMN IF NOT EXISTS email_change_token_current text,
  ADD COLUMN IF NOT EXISTS phone_change               text,
  ADD COLUMN IF NOT EXISTS phone_change_token         text,
  ADD COLUMN IF NOT EXISTS reauthentication_token     text;
CREATE TABLE IF NOT EXISTS auth.identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE
);
