-- Milestone A: Foundation, Credential Lock & Auth Profiles
-- Idempotent migration (safe on a fresh DB or after 00_credential_lock.sql).

-- ---------------------------------------------------------------------------
-- 1. Private schema & credential-change lock objects
-- ---------------------------------------------------------------------------

CREATE SCHEMA IF NOT EXISTS private;

REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA private TO postgres, service_role;

CREATE TABLE IF NOT EXISTS private.credential_change_grants (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

REVOKE ALL ON TABLE private.credential_change_grants FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE private.credential_change_grants TO postgres, service_role;

DROP FUNCTION IF EXISTS private.assert_service_role_caller();
CREATE OR REPLACE FUNCTION private.assert_service_role_caller()
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_claims_raw text;
  v_jwt_role text;
  v_guc_role text;
BEGIN
  v_claims_raw := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('request.jwt.claims', true)), '');
  v_jwt_role := COALESCE(
    NULLIF(pg_catalog.btrim(pg_catalog.current_setting('request.jwt.claim.role', true)), ''),
    CASE
      WHEN v_claims_raw IS NOT NULL AND pg_catalog.left(v_claims_raw, 1) = '{'
        THEN NULLIF(pg_catalog.btrim(v_claims_raw::jsonb ->> 'role'), '')
      ELSE NULL
    END
  );
  v_guc_role := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('role', true)), '');

  IF v_jwt_role = 'service_role' THEN
    RETURN;
  END IF;

  -- Allow direct SQL Editor / postgres administration when not impersonating anon/authenticated.
  IF v_jwt_role IS NULL AND (
    v_guc_role = 'service_role'
    OR (
      (v_guc_role IS NULL OR v_guc_role IN ('none', 'postgres', 'supabase_admin'))
      AND session_user IN ('postgres', 'supabase_admin', 'service_role')
    )
  ) THEN
    RETURN;
  END IF;

  RAISE EXCEPTION 'Forbidden: service_role privileges required'
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION private.assert_service_role_caller() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.assert_service_role_caller() TO postgres, service_role;

-- Trigger functions are SECURITY DEFINER so supabase_auth_admin does not need privileges on private.*
CREATE OR REPLACE FUNCTION private.enforce_auth_users_credential_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT (
    NEW.encrypted_password IS DISTINCT FROM OLD.encrypted_password
    OR NEW.email IS DISTINCT FROM OLD.email
    OR (NEW.email_change IS DISTINCT FROM OLD.email_change AND NULLIF(NEW.email_change, '') IS NOT NULL)
    OR (NEW.email_change_token_new IS DISTINCT FROM OLD.email_change_token_new AND NULLIF(NEW.email_change_token_new, '') IS NOT NULL)
    OR (NEW.email_change_token_current IS DISTINCT FROM OLD.email_change_token_current AND NULLIF(NEW.email_change_token_current, '') IS NOT NULL)
    OR (NEW.recovery_token IS DISTINCT FROM OLD.recovery_token AND NULLIF(NEW.recovery_token, '') IS NOT NULL)
    OR (NEW.recovery_sent_at IS DISTINCT FROM OLD.recovery_sent_at AND NEW.recovery_sent_at IS NOT NULL)
  ) THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM private.credential_change_grants g
    WHERE g.user_id = NEW.id
      AND g.expires_at > pg_catalog.now()
  ) THEN
    RAISE EXCEPTION 'Credential changes are locked for this account'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.enforce_auth_users_credential_lock() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.enforce_ott_credential_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.token_type::text NOT IN (
    'recovery_token',
    'email_change_token_new',
    'email_change_token_current',
    'reauthentication_token',
    'phone_change_token'
  ) THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM private.credential_change_grants g
    WHERE g.user_id = NEW.user_id
      AND g.expires_at > pg_catalog.now()
  ) THEN
    RAISE EXCEPTION 'Credential token generation is locked for this account'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.enforce_ott_credential_lock() FROM PUBLIC, anon, authenticated;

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

DROP FUNCTION IF EXISTS public.admin_grant_credential_change(uuid, integer);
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
    RAISE EXCEPTION 'p_user_id is required'
      USING ERRCODE = '22023';
  END IF;

  v_ttl := LEAST(GREATEST(COALESCE(p_ttl_seconds, 15), 1), 60);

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

REVOKE ALL ON FUNCTION public.admin_grant_credential_change(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_grant_credential_change(uuid, integer) TO service_role;

DROP FUNCTION IF EXISTS public.admin_clear_credential_change(uuid);
CREATE OR REPLACE FUNCTION public.admin_clear_credential_change(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM private.assert_service_role_caller();

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_user_id is required'
      USING ERRCODE = '22023';
  END IF;

  DELETE FROM private.credential_change_grants
  WHERE user_id = p_user_id
     OR expires_at <= pg_catalog.now();
END;
$$;

REVOKE ALL ON FUNCTION public.admin_clear_credential_change(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_clear_credential_change(uuid) TO service_role;

DROP FUNCTION IF EXISTS public.admin_revoke_user_sessions(uuid);
CREATE OR REPLACE FUNCTION public.admin_revoke_user_sessions(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM private.assert_service_role_caller();

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_user_id is required'
      USING ERRCODE = '22023';
  END IF;

  -- auth.refresh_tokens.user_id is varchar in GoTrue, so compare as text.
  DELETE FROM auth.refresh_tokens
  WHERE user_id::text = p_user_id::text;

  DELETE FROM auth.sessions
  WHERE user_id = p_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_revoke_user_sessions(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_revoke_user_sessions(uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 2. Profiles table, triggers & role helpers
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email text NOT NULL,
  full_name text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(full_name)) BETWEEN 1 AND 120),
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  is_active boolean NOT NULL DEFAULT true,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

CREATE UNIQUE INDEX IF NOT EXISTS profiles_email_lower_uidx
  ON public.profiles (pg_catalog.lower(email));

CREATE UNIQUE INDEX IF NOT EXISTS profiles_single_admin_uidx
  ON public.profiles (role)
  WHERE role = 'admin';

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tr_profiles_set_updated_at ON public.profiles;
CREATE TRIGGER tr_profiles_set_updated_at
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_full_name text;
BEGIN
  v_full_name := pg_catalog.btrim(
    pg_catalog.left(
      COALESCE(
        NULLIF(pg_catalog.btrim(NEW.raw_user_meta_data ->> 'full_name'), ''),
        NULLIF(pg_catalog.btrim(pg_catalog.split_part(COALESCE(NEW.email, ''), '@', 1)), ''),
        'Member'
      ),
      120
    )
  );

  IF NULLIF(v_full_name, '') IS NULL THEN
    v_full_name := 'Member';
  END IF;

  INSERT INTO public.profiles (id, email, full_name, role, is_active)
  VALUES (
    NEW.id,
    pg_catalog.lower(COALESCE(NEW.email, '')),
    v_full_name,
    'member',
    true
  )
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_auth_user() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS tr_on_auth_user_created ON auth.users;
CREATE TRIGGER tr_on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_auth_user();

CREATE OR REPLACE FUNCTION public.is_active_user()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.is_active = true
  );
$$;

REVOKE ALL ON FUNCTION public.is_active_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.role = 'admin'
      AND p.is_active = true
  );
$$;

REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. Profiles RLS & privileges (no FORCE RLS so SECURITY DEFINER helpers avoid recursion)
-- ---------------------------------------------------------------------------

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.profiles FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.profiles FROM authenticated;
GRANT SELECT ON TABLE public.profiles TO authenticated;
GRANT ALL ON TABLE public.profiles TO service_role;

DROP POLICY IF EXISTS profiles_select_self_or_admin ON public.profiles;
CREATE POLICY profiles_select_self_or_admin
  ON public.profiles
  FOR SELECT
  TO authenticated
  USING (public.is_admin() OR (id = auth.uid() AND is_active = true));

NOTIFY pgrst, 'reload schema';
