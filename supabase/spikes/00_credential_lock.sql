-- Phase 0 Spike: Server-side member credential & recovery lock.
-- Run this directly in the Supabase Dashboard SQL Editor BEFORE building Milestones A-E.
-- Do NOT use ALTER TABLE auth.users; only CREATE TRIGGER is permitted without owning auth.users.

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA private TO postgres, service_role;

CREATE TABLE IF NOT EXISTS private.credential_change_grants (
  user_id uuid PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);
REVOKE ALL ON TABLE private.credential_change_grants FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.assert_service_role_caller()
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_jwt_role text;
  v_claims_raw text;
BEGIN
  v_jwt_role := NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), '');
  v_claims_raw := NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '');

  IF v_jwt_role IS NULL AND v_claims_raw IS NOT NULL THEN
    v_jwt_role := NULLIF(v_claims_raw::pg_catalog.jsonb ->> 'role', '');
  END IF;

  IF v_jwt_role = 'service_role' THEN
    RETURN;
  END IF;

  IF v_jwt_role IS NULL AND (
    session_user IN ('postgres', 'supabase_admin', 'service_role')
    OR pg_catalog.current_setting('role', true) = 'service_role'
  ) THEN
    RETURN;
  END IF;

  RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
END;
$$;

CREATE OR REPLACE FUNCTION private.enforce_auth_users_credential_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_credential_field_changed boolean := false;
BEGIN
  v_credential_field_changed :=
    (NEW.encrypted_password IS DISTINCT FROM OLD.encrypted_password)
    OR (NEW.email IS DISTINCT FROM OLD.email)
    OR (NEW.email_change IS DISTINCT FROM OLD.email_change AND NULLIF(NEW.email_change, '') IS NOT NULL)
    OR (NEW.email_change_token_new IS DISTINCT FROM OLD.email_change_token_new AND NULLIF(NEW.email_change_token_new, '') IS NOT NULL)
    OR (NEW.email_change_token_current IS DISTINCT FROM OLD.email_change_token_current AND NULLIF(NEW.email_change_token_current, '') IS NOT NULL)
    OR (NEW.recovery_token IS DISTINCT FROM OLD.recovery_token AND NULLIF(NEW.recovery_token, '') IS NOT NULL)
    OR (NEW.recovery_sent_at IS DISTINCT FROM OLD.recovery_sent_at AND NEW.recovery_sent_at IS NOT NULL);

  IF v_credential_field_changed THEN
    IF NOT EXISTS (
      SELECT 1
      FROM private.credential_change_grants AS g
      WHERE g.user_id = NEW.id
        AND g.expires_at > pg_catalog.now()
    ) THEN
      RAISE EXCEPTION 'Credential changes are restricted to administrators.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.enforce_ott_credential_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.token_type::text IN (
    'recovery_token',
    'email_change_token_new',
    'email_change_token_current',
    'reauthentication_token',
    'phone_change_token'
  ) THEN
    IF NOT EXISTS (
      SELECT 1
      FROM private.credential_change_grants AS g
      WHERE g.user_id = NEW.user_id
        AND g.expires_at > pg_catalog.now()
    ) THEN
      RAISE EXCEPTION 'Self-service credential recovery and email change are disabled.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tr_enforce_auth_users_credential_lock ON auth.users;
CREATE TRIGGER tr_enforce_auth_users_credential_lock
  BEFORE UPDATE ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_auth_users_credential_lock();

DROP TRIGGER IF EXISTS tr_enforce_ott_credential_lock ON auth.one_time_tokens;
CREATE TRIGGER tr_enforce_ott_credential_lock
  BEFORE INSERT OR UPDATE ON auth.one_time_tokens
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_ott_credential_lock();

CREATE OR REPLACE FUNCTION public.admin_grant_credential_change(
  p_user_id uuid,
  p_ttl_seconds integer DEFAULT 15
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ttl integer;
BEGIN
  PERFORM private.assert_service_role_caller();

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_user_id is required' USING ERRCODE = '22004';
  END IF;

  v_ttl := GREATEST(1, LEAST(COALESCE(p_ttl_seconds, 15), 60));

  DELETE FROM private.credential_change_grants
  WHERE expires_at <= pg_catalog.now();

  INSERT INTO private.credential_change_grants (user_id, expires_at, created_at)
  VALUES (
    p_user_id,
    pg_catalog.now() + pg_catalog.make_interval(secs => v_ttl),
    pg_catalog.now()
  )
  ON CONFLICT (user_id) DO UPDATE
    SET expires_at = EXCLUDED.expires_at,
        created_at = EXCLUDED.created_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_clear_credential_change(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM private.assert_service_role_caller();

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_user_id is required' USING ERRCODE = '22004';
  END IF;

  DELETE FROM private.credential_change_grants
  WHERE user_id = p_user_id
     OR expires_at <= pg_catalog.now();
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_revoke_user_sessions(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM private.assert_service_role_caller();

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_user_id is required' USING ERRCODE = '22004';
  END IF;

  DELETE FROM auth.sessions
  WHERE user_id = p_user_id;
END;
$$;

REVOKE ALL ON FUNCTION private.assert_service_role_caller() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.enforce_auth_users_credential_lock() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.enforce_ott_credential_lock() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.admin_grant_credential_change(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_grant_credential_change(uuid, integer) TO service_role;

REVOKE ALL ON FUNCTION public.admin_clear_credential_change(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_clear_credential_change(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.admin_revoke_user_sessions(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_revoke_user_sessions(uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
