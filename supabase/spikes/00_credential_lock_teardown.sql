-- Teardown / rollback for Phase 0 credential-lock spike.

DROP TRIGGER IF EXISTS tr_enforce_auth_users_credential_lock ON auth.users;
DROP TRIGGER IF EXISTS tr_enforce_ott_credential_lock ON auth.one_time_tokens;

DROP FUNCTION IF EXISTS public.admin_grant_credential_change(uuid, integer);
DROP FUNCTION IF EXISTS public.admin_clear_credential_change(uuid);
DROP FUNCTION IF EXISTS public.admin_revoke_user_sessions(uuid);

DROP SCHEMA IF EXISTS private CASCADE;
