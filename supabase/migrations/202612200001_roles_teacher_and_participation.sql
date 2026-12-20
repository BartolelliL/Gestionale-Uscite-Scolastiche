-- Roles (Teacher read-only / Student) & Student Event Participation
-- Idempotent migration depending on 202612050001..202612060004.
-- Does not rewrite any previously applied migration.

-- ---------------------------------------------------------------------------
-- 1. Expand public.profiles.role to allow 'teacher' (Docente)
--    ('member' represents Studente; single-admin unique index stays intact)
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  v_con record;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = c.conkey[1]
    WHERE n.nspname = 'public'
      AND t.relname = 'profiles'
      AND c.contype = 'c'
      AND pg_catalog.array_length(c.conkey, 1) = 1
      AND a.attname = 'role'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.profiles DROP CONSTRAINT %I', v_con.conname);
  END LOOP;
END;
$$;

ALTER TABLE public.profiles
  DROP CONSTRAINT IF EXISTS profiles_role_check;
ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_role_check
  CHECK (role IN ('admin', 'member', 'teacher'));

-- ---------------------------------------------------------------------------
-- 2. Role helper functions (SECURITY DEFINER, non-recursive)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.is_teacher()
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
      AND p.role = 'teacher'
      AND p.is_active = true
  );
$$;

REVOKE ALL ON FUNCTION public.is_teacher() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_teacher() TO authenticated;

CREATE OR REPLACE FUNCTION public.is_student()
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
      AND p.role = 'member'
      AND p.is_active = true
  );
$$;

REVOKE ALL ON FUNCTION public.is_student() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_student() TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. Student participation response columns on public.event_members
-- ---------------------------------------------------------------------------

ALTER TABLE public.event_members
  ADD COLUMN IF NOT EXISTS participation_response text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS participation_responded_at timestamptz;

ALTER TABLE public.event_members
  DROP CONSTRAINT IF EXISTS event_members_participation_response_check;
ALTER TABLE public.event_members
  ADD CONSTRAINT event_members_participation_response_check
  CHECK (participation_response IN ('pending', 'attending', 'not_attending'));

-- ---------------------------------------------------------------------------
-- 4. Triggers on public.event_members: role enforcement & update guard
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.validate_event_member_role()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = NEW.member_id
      AND p.role = 'member'
  ) THEN
    RAISE EXCEPTION 'Only student accounts can be assigned to events'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.validate_event_member_role() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS tr_event_members_validate_role ON public.event_members;
CREATE TRIGGER tr_event_members_validate_role
  BEFORE INSERT OR UPDATE ON public.event_members
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_event_member_role();

CREATE OR REPLACE FUNCTION public.guard_event_member_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT private.is_admin_or_service_caller() THEN
    IF NOT (public.is_student() AND OLD.member_id = auth.uid()) THEN
      RAISE EXCEPTION 'Forbidden event membership update'
        USING ERRCODE = '42501';
    END IF;

    IF NEW.event_id IS DISTINCT FROM OLD.event_id
       OR NEW.member_id IS DISTINCT FROM OLD.member_id
       OR NEW.assigned_at IS DISTINCT FROM OLD.assigned_at THEN
      RAISE EXCEPTION 'Event membership identity columns cannot be modified'
        USING ERRCODE = '42501';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.events e
      WHERE e.id = OLD.event_id
        AND e.is_archived = true
    ) THEN
      RAISE EXCEPTION 'Participation cannot be changed for archived events'
        USING ERRCODE = '42501';
    END IF;

    IF NEW.participation_response NOT IN ('attending', 'not_attending') THEN
      RAISE EXCEPTION 'Students may only set participation to attending or not_attending'
        USING ERRCODE = '42501';
    END IF;

    IF NEW.participation_response IS DISTINCT FROM OLD.participation_response THEN
      NEW.participation_responded_at := pg_catalog.now();
    ELSE
      NEW.participation_responded_at := OLD.participation_responded_at;
    END IF;
  ELSE
    IF NEW.participation_response = 'pending' THEN
      NEW.participation_responded_at := NULL;
    ELSIF NEW.participation_response IS DISTINCT FROM OLD.participation_response THEN
      NEW.participation_responded_at := COALESCE(NEW.participation_responded_at, pg_catalog.now());
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_event_member_update() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS tr_event_members_guard_update ON public.event_members;
CREATE TRIGGER tr_event_members_guard_update
  BEFORE UPDATE ON public.event_members
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_event_member_update();

-- ---------------------------------------------------------------------------
-- 5. Expand public.event_email_logs.participation_status CHECK constraint
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  v_con record;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = c.conkey[1]
    WHERE n.nspname = 'public'
      AND t.relname = 'event_email_logs'
      AND c.contype = 'c'
      AND pg_catalog.array_length(c.conkey, 1) = 1
      AND a.attname = 'participation_status'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.event_email_logs DROP CONSTRAINT %I', v_con.conname);
  END LOOP;
END;
$$;

ALTER TABLE public.event_email_logs
  DROP CONSTRAINT IF EXISTS event_email_logs_participation_status_check;
ALTER TABLE public.event_email_logs
  ADD CONSTRAINT event_email_logs_participation_status_check
  CHECK (
    participation_status IS NULL
    OR participation_status IN ('confermato', 'non_confermato', 'non_partecipa')
  );

-- ---------------------------------------------------------------------------
-- 6. RLS policy updates: Teacher read-only, Student participation & mutations
--    (event_emails, event_email_logs, admin_storage_summary remain admin-only)
-- ---------------------------------------------------------------------------

-- public.profiles
DROP POLICY IF EXISTS profiles_select_self_or_admin ON public.profiles;
CREATE POLICY profiles_select_self_or_admin
  ON public.profiles
  FOR SELECT
  TO authenticated
  USING (
    public.is_admin()
    OR (id = auth.uid() AND is_active = true)
    OR (public.is_teacher() AND role = 'member')
  );

-- public.events
DROP POLICY IF EXISTS events_select_admin_or_assigned_member ON public.events;
CREATE POLICY events_select_admin_or_assigned_member
  ON public.events
  FOR SELECT
  TO authenticated
  USING (
    public.is_admin()
    OR public.is_teacher()
    OR (
      public.is_student()
      AND EXISTS (
        SELECT 1
        FROM public.event_members em
        WHERE em.event_id = events.id
          AND em.member_id = auth.uid()
      )
    )
  );

-- public.event_members
DROP POLICY IF EXISTS event_members_select_admin_or_self ON public.event_members;
CREATE POLICY event_members_select_admin_or_self
  ON public.event_members
  FOR SELECT
  TO authenticated
  USING (
    public.is_admin()
    OR public.is_teacher()
    OR (
      public.is_student()
      AND member_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS event_members_update_student ON public.event_members;
CREATE POLICY event_members_update_student
  ON public.event_members
  FOR UPDATE
  TO authenticated
  USING (
    public.is_student()
    AND member_id = auth.uid()
    AND EXISTS (
      SELECT 1
      FROM public.events e
      WHERE e.id = event_members.event_id
        AND e.is_archived = false
    )
  )
  WITH CHECK (
    public.is_student()
    AND member_id = auth.uid()
    AND participation_response IN ('attending', 'not_attending')
  );

-- public.document_requirements
DROP POLICY IF EXISTS document_requirements_select_admin_or_assigned_member ON public.document_requirements;
CREATE POLICY document_requirements_select_admin_or_assigned_member
  ON public.document_requirements
  FOR SELECT
  TO authenticated
  USING (
    public.is_admin()
    OR public.is_teacher()
    OR (
      public.is_student()
      AND EXISTS (
        SELECT 1
        FROM public.event_members em
        WHERE em.event_id = document_requirements.event_id
          AND em.member_id = auth.uid()
      )
    )
  );

-- public.document_uploads
DROP POLICY IF EXISTS document_uploads_select_admin_or_self ON public.document_uploads;
CREATE POLICY document_uploads_select_admin_or_self
  ON public.document_uploads
  FOR SELECT
  TO authenticated
  USING (
    public.is_admin()
    OR public.is_teacher()
    OR (
      public.is_student()
      AND member_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS document_uploads_insert_member ON public.document_uploads;
CREATE POLICY document_uploads_insert_member
  ON public.document_uploads
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_student()
    AND member_id = auth.uid()
    AND status = 'uploaded'
    AND review_note IS NULL
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
    AND EXISTS (
      SELECT 1
      FROM public.event_members em
      WHERE em.event_id = document_uploads.event_id
        AND em.member_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS document_uploads_update_member ON public.document_uploads;
CREATE POLICY document_uploads_update_member
  ON public.document_uploads
  FOR UPDATE
  TO authenticated
  USING (
    public.is_student()
    AND member_id = auth.uid()
    AND status NOT IN ('approved', 'paper_delivered')
    AND EXISTS (
      SELECT 1
      FROM public.event_members em
      WHERE em.event_id = document_uploads.event_id
        AND em.member_id = auth.uid()
    )
  )
  WITH CHECK (
    public.is_student()
    AND member_id = auth.uid()
    AND status = 'uploaded'
    AND review_note IS NULL
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
  );

-- public.payments
DROP POLICY IF EXISTS payments_select_admin_or_self ON public.payments;
CREATE POLICY payments_select_admin_or_self
  ON public.payments
  FOR SELECT
  TO authenticated
  USING (
    public.is_admin()
    OR public.is_teacher()
    OR (
      public.is_student()
      AND member_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS payments_update_member ON public.payments;
CREATE POLICY payments_update_member
  ON public.payments
  FOR UPDATE
  TO authenticated
  USING (
    public.is_student()
    AND member_id = auth.uid()
    AND status = 'to_pay'
    AND method IN ('paypal', 'iban', 'all')
  )
  WITH CHECK (
    public.is_student()
    AND member_id = auth.uid()
    AND status = 'pending'
    AND marked_by IS NULL
    AND marked_at IS NULL
  );

-- ---------------------------------------------------------------------------
-- 7. Restrict Storage access helper to admin or active student (no teacher)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.can_access_document_object(p_object_name text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_parts text[];
  v_uuid_regex constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_event_id uuid;
  v_requirement_id uuid;
BEGIN
  IF public.is_admin() THEN
    RETURN true;
  END IF;

  IF NOT public.is_student() THEN
    RETURN false;
  END IF;

  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RETURN false;
  END IF;

  IF p_object_name IS NULL
     OR pg_catalog.strpos(p_object_name, '..') > 0
     OR pg_catalog.strpos(p_object_name, E'\\') > 0 THEN
    RETURN false;
  END IF;

  v_parts := pg_catalog.string_to_array(p_object_name, '/');
  IF pg_catalog.array_length(v_parts, 1) IS DISTINCT FROM 4 THEN
    RETURN false;
  END IF;

  IF v_parts[1] IS NULL
     OR v_parts[2] IS NULL
     OR v_parts[3] IS NULL
     OR v_parts[4] IS NULL
     OR NOT (v_parts[1] ~* v_uuid_regex)
     OR v_parts[2] IS DISTINCT FROM v_uid::text
     OR NOT (v_parts[3] ~* v_uuid_regex)
     OR NOT (v_parts[4] ~* '^[A-Za-z0-9._-]+\.(pdf|jpg|jpeg|png)$') THEN
    RETURN false;
  END IF;

  v_event_id := v_parts[1]::uuid;
  v_requirement_id := v_parts[3]::uuid;

  RETURN EXISTS (
    SELECT 1
    FROM public.event_members em
    JOIN public.document_requirements dr
      ON dr.event_id = em.event_id
    WHERE em.event_id = v_event_id
      AND em.member_id = v_uid
      AND dr.id = v_requirement_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.can_access_document_object(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_document_object(text) TO authenticated;

NOTIFY pgrst, 'reload schema';