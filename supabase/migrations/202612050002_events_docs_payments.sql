-- Milestone B: Events, Event Members, Document Requirements/Uploads, and Payments
-- Idempotent migration depending on 202612050001_foundation_and_auth.sql.

-- ---------------------------------------------------------------------------
-- 1. Tables & Constraints
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.events (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  title text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(title)) BETWEEN 1 AND 160),
  description text NOT NULL DEFAULT '' CHECK (pg_catalog.length(description) <= 4000),
  deadline timestamptz NOT NULL,
  payment_enabled boolean NOT NULL DEFAULT false,
  payment_method text CHECK (payment_method IN ('paypal', 'iban', 'physical')),
  payment_amount_cents integer CHECK (payment_amount_cents IS NULL OR payment_amount_cents > 0),
  payment_currency text NOT NULL DEFAULT 'EUR' CHECK (payment_currency ~ '^[A-Z]{3}$'),
  payment_paypal_handle text,
  payment_iban_holder text,
  payment_iban text,
  payment_reference_prefix text CHECK (payment_reference_prefix IS NULL OR pg_catalog.length(payment_reference_prefix) <= 80),
  is_archived boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT events_payment_consistency CHECK (
    (payment_enabled = false AND payment_method IS NULL AND payment_amount_cents IS NULL)
    OR (
      payment_enabled = true
      AND payment_method IS NOT NULL
      AND payment_amount_cents IS NOT NULL
      AND payment_amount_cents > 0
    )
  ),
  CONSTRAINT events_paypal_fields CHECK (
    payment_method IS DISTINCT FROM 'paypal'
    OR (
      payment_paypal_handle IS NOT NULL
      AND pg_catalog.length(pg_catalog.btrim(payment_paypal_handle)) > 0
    )
  ),
  CONSTRAINT events_iban_fields CHECK (
    payment_method IS DISTINCT FROM 'iban'
    OR (
      payment_iban_holder IS NOT NULL
      AND pg_catalog.length(pg_catalog.btrim(payment_iban_holder)) > 0
      AND payment_iban IS NOT NULL
      AND pg_catalog.length(pg_catalog.btrim(payment_iban)) >= 15
    )
  )
);

CREATE TABLE IF NOT EXISTS public.event_members (
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  member_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  assigned_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (event_id, member_id)
);

CREATE INDEX IF NOT EXISTS event_members_member_event_idx
  ON public.event_members (member_id, event_id);

CREATE TABLE IF NOT EXISTS public.document_requirements (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(name)) BETWEEN 1 AND 160),
  is_required boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS document_requirements_event_sort_idx
  ON public.document_requirements (event_id, sort_order, created_at);

CREATE TABLE IF NOT EXISTS public.document_uploads (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  requirement_id uuid NOT NULL REFERENCES public.document_requirements(id) ON DELETE CASCADE,
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  member_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  file_path text NOT NULL UNIQUE,
  file_name text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(file_name)) BETWEEN 1 AND 255),
  mime_type text NOT NULL CHECK (mime_type IN ('application/pdf', 'image/jpeg', 'image/png')),
  file_size_bytes integer NOT NULL CHECK (file_size_bytes > 0 AND file_size_bytes <= 10485760),
  status text NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded', 'approved', 'rejected')),
  review_note text CHECK (review_note IS NULL OR pg_catalog.length(review_note) <= 1000),
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  uploaded_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  UNIQUE (requirement_id, member_id)
);

CREATE INDEX IF NOT EXISTS document_uploads_event_member_idx
  ON public.document_uploads (event_id, member_id);

CREATE TABLE IF NOT EXISTS public.payments (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  member_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  method text NOT NULL CHECK (method IN ('paypal', 'iban', 'physical')),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  currency text NOT NULL DEFAULT 'EUR' CHECK (currency ~ '^[A-Z]{3}$'),
  status text NOT NULL DEFAULT 'to_pay' CHECK (status IN ('to_pay', 'pending', 'paid')),
  member_marked_pending_at timestamptz,
  marked_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  marked_at timestamptz,
  note text CHECK (note IS NULL OR pg_catalog.length(note) <= 500),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  UNIQUE (event_id, member_id)
);

CREATE INDEX IF NOT EXISTS payments_event_status_idx
  ON public.payments (event_id, status);

-- ---------------------------------------------------------------------------
-- 2. Helper & Trigger Functions
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.is_admin_or_service_caller()
RETURNS boolean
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
  IF public.is_admin() THEN
    RETURN true;
  END IF;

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
    RETURN true;
  END IF;

  -- Allow direct SQL Editor / postgres administration when not impersonating anon/authenticated.
  IF v_jwt_role IS NULL AND (
    v_guc_role = 'service_role'
    OR (
      (v_guc_role IS NULL OR v_guc_role IN ('none', 'postgres', 'supabase_admin'))
      AND session_user IN ('postgres', 'supabase_admin', 'service_role')
    )
  ) THEN
    RETURN true;
  END IF;

  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION private.is_admin_or_service_caller() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.is_admin_or_service_caller() TO postgres, service_role;

DROP TRIGGER IF EXISTS tr_events_set_updated_at ON public.events;
CREATE TRIGGER tr_events_set_updated_at
  BEFORE UPDATE ON public.events
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS tr_document_uploads_set_updated_at ON public.document_uploads;
CREATE TRIGGER tr_document_uploads_set_updated_at
  BEFORE UPDATE ON public.document_uploads
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS tr_payments_set_updated_at ON public.payments;
CREATE TRIGGER tr_payments_set_updated_at
  BEFORE UPDATE ON public.payments
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION public.validate_document_upload()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_segments text[];
  v_filename text;
  v_ext text;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.document_requirements dr
    WHERE dr.id = NEW.requirement_id
      AND dr.event_id = NEW.event_id
  ) THEN
    RAISE EXCEPTION 'Document requirement does not belong to event'
      USING ERRCODE = '23503';
  END IF;

  IF NEW.file_path IS NULL OR pg_catalog.strpos(NEW.file_path, '..') > 0 THEN
    RAISE EXCEPTION 'Invalid document file_path'
      USING ERRCODE = '22023';
  END IF;

  v_segments := pg_catalog.string_to_array(NEW.file_path, '/');
  IF pg_catalog.array_length(v_segments, 1) IS DISTINCT FROM 4 THEN
    RAISE EXCEPTION 'Document file_path must have 4 path segments'
      USING ERRCODE = '22023';
  END IF;

  IF v_segments[1] IS DISTINCT FROM NEW.event_id::text
     OR v_segments[2] IS DISTINCT FROM NEW.member_id::text
     OR v_segments[3] IS DISTINCT FROM NEW.requirement_id::text THEN
    RAISE EXCEPTION 'Document file_path segments do not match event_id, member_id, and requirement_id'
      USING ERRCODE = '22023';
  END IF;

  v_filename := v_segments[4];
  IF v_filename IS NULL
     OR NOT (v_filename ~* '^[A-Za-z0-9._-]+\.(pdf|jpg|jpeg|png)$') THEN
    RAISE EXCEPTION 'Invalid document filename in file_path'
      USING ERRCODE = '22023';
  END IF;

  v_ext := pg_catalog.lower(pg_catalog.regexp_replace(v_filename, '^.*\.', ''));
  IF NOT (
    (NEW.mime_type = 'application/pdf' AND v_ext = 'pdf')
    OR (NEW.mime_type = 'image/jpeg' AND v_ext IN ('jpg', 'jpeg'))
    OR (NEW.mime_type = 'image/png' AND v_ext = 'png')
  ) THEN
    RAISE EXCEPTION 'Document extension does not match mime_type'
      USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_admin_or_service_caller() THEN
    IF TG_OP = 'UPDATE' THEN
      IF OLD.status = 'approved' THEN
        RAISE EXCEPTION 'Approved documents cannot be modified by member'
          USING ERRCODE = '42501';
      END IF;

      IF NEW.event_id IS DISTINCT FROM OLD.event_id
         OR NEW.member_id IS DISTINCT FROM OLD.member_id
         OR NEW.requirement_id IS DISTINCT FROM OLD.requirement_id THEN
        RAISE EXCEPTION 'Document scope columns cannot be modified by member'
          USING ERRCODE = '42501';
      END IF;
    END IF;

    IF NEW.status IS DISTINCT FROM 'uploaded'
       OR NEW.review_note IS NOT NULL
       OR NEW.reviewed_by IS NOT NULL
       OR NEW.reviewed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Members cannot set document review fields or non-uploaded status'
        USING ERRCODE = '42501';
    END IF;

    NEW.uploaded_at := pg_catalog.now();
  ELSE
    IF NEW.status IN ('approved', 'rejected') THEN
      IF TG_OP = 'UPDATE' AND (
        NEW.status IS DISTINCT FROM OLD.status
        OR NEW.review_note IS DISTINCT FROM OLD.review_note
      ) THEN
        NEW.reviewed_by := COALESCE(NEW.reviewed_by, auth.uid());
        NEW.reviewed_at := pg_catalog.now();
      ELSE
        NEW.reviewed_by := COALESCE(NEW.reviewed_by, auth.uid());
        NEW.reviewed_at := COALESCE(NEW.reviewed_at, pg_catalog.now());
      END IF;
    ELSIF NEW.status = 'uploaded' THEN
      NEW.reviewed_by := NULL;
      NEW.reviewed_at := NULL;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.validate_document_upload() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS tr_validate_document_upload ON public.document_uploads;
CREATE TRIGGER tr_validate_document_upload
  BEFORE INSERT OR UPDATE ON public.document_uploads
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_document_upload();

CREATE OR REPLACE FUNCTION public.sync_payment_on_event_member_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_event public.events%ROWTYPE;
BEGIN
  SELECT *
  INTO v_event
  FROM public.events e
  WHERE e.id = NEW.event_id;

  IF v_event.payment_enabled = true THEN
    INSERT INTO public.payments (
      event_id,
      member_id,
      method,
      amount_cents,
      currency,
      status
    )
    VALUES (
      NEW.event_id,
      NEW.member_id,
      v_event.payment_method,
      v_event.payment_amount_cents,
      v_event.payment_currency,
      'to_pay'
    )
    ON CONFLICT (event_id, member_id) DO NOTHING;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_payment_on_event_member_insert() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS tr_sync_payment_on_event_member_insert ON public.event_members;
CREATE TRIGGER tr_sync_payment_on_event_member_insert
  AFTER INSERT ON public.event_members
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_payment_on_event_member_insert();

CREATE OR REPLACE FUNCTION public.sync_payment_on_event_member_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.payments p
  WHERE p.event_id = OLD.event_id
    AND p.member_id = OLD.member_id
    AND p.status <> 'paid';

  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_payment_on_event_member_delete() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS tr_sync_payment_on_event_member_delete ON public.event_members;
CREATE TRIGGER tr_sync_payment_on_event_member_delete
  AFTER DELETE ON public.event_members
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_payment_on_event_member_delete();

CREATE OR REPLACE FUNCTION public.sync_payments_on_event_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.payment_enabled = true THEN
    INSERT INTO public.payments (
      event_id,
      member_id,
      method,
      amount_cents,
      currency,
      status
    )
    SELECT
      NEW.id,
      em.member_id,
      NEW.payment_method,
      NEW.payment_amount_cents,
      NEW.payment_currency,
      'to_pay'
    FROM public.event_members em
    WHERE em.event_id = NEW.id
    ON CONFLICT (event_id, member_id) DO NOTHING;

    UPDATE public.payments p
    SET method = NEW.payment_method,
        amount_cents = NEW.payment_amount_cents,
        currency = NEW.payment_currency
    WHERE p.event_id = NEW.id
      AND p.status <> 'paid'
      AND (
        p.method IS DISTINCT FROM NEW.payment_method
        OR p.amount_cents IS DISTINCT FROM NEW.payment_amount_cents
        OR p.currency IS DISTINCT FROM NEW.payment_currency
      );
  ELSE
    DELETE FROM public.payments p
    WHERE p.event_id = NEW.id
      AND p.status <> 'paid';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_payments_on_event_update() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS tr_sync_payments_on_event_update ON public.events;
CREATE TRIGGER tr_sync_payments_on_event_update
  AFTER UPDATE ON public.events
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_payments_on_event_update();

CREATE OR REPLACE FUNCTION public.guard_payment_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT private.is_admin_or_service_caller() THEN
    IF NOT (
      OLD.status = 'to_pay'
      AND NEW.status = 'pending'
      AND OLD.method IN ('paypal', 'iban')
    ) THEN
      RAISE EXCEPTION 'Forbidden payment status transition'
        USING ERRCODE = '42501';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.event_id IS DISTINCT FROM OLD.event_id
       OR NEW.member_id IS DISTINCT FROM OLD.member_id
       OR NEW.method IS DISTINCT FROM OLD.method
       OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.marked_by IS DISTINCT FROM OLD.marked_by
       OR NEW.marked_by IS NOT NULL
       OR NEW.marked_at IS DISTINCT FROM OLD.marked_at
       OR NEW.marked_at IS NOT NULL
       OR NEW.note IS DISTINCT FROM OLD.note
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Members may only transition eligible payment status to pending'
        USING ERRCODE = '42501';
    END IF;

    NEW.member_marked_pending_at := pg_catalog.now();
  ELSE
    IF NEW.status = 'paid' THEN
      NEW.marked_by := COALESCE(NEW.marked_by, auth.uid());
      NEW.marked_at := COALESCE(NEW.marked_at, pg_catalog.now());
    ELSIF NEW.status IN ('to_pay', 'pending') THEN
      NEW.marked_by := NULL;
      NEW.marked_at := NULL;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_payment_update() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS tr_payments_guard_update ON public.payments;
CREATE TRIGGER tr_payments_guard_update
  BEFORE UPDATE ON public.payments
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_payment_update();

-- ---------------------------------------------------------------------------
-- 3. Admin RPC
-- ---------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.admin_storage_summary();
CREATE OR REPLACE FUNCTION public.admin_storage_summary()
RETURNS TABLE (
  file_count bigint,
  total_bytes bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Forbidden'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    pg_catalog.count(*)::bigint,
    COALESCE(pg_catalog.sum(du.file_size_bytes), 0)::bigint
  FROM public.document_uploads du;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_storage_summary() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_storage_summary() TO authenticated;

-- ---------------------------------------------------------------------------
-- 4. RLS & Privileges (no FORCE RLS)
-- ---------------------------------------------------------------------------

ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_requirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.events FROM PUBLIC, anon;
REVOKE ALL ON TABLE public.event_members FROM PUBLIC, anon;
REVOKE ALL ON TABLE public.document_requirements FROM PUBLIC, anon;
REVOKE ALL ON TABLE public.document_uploads FROM PUBLIC, anon;
REVOKE ALL ON TABLE public.payments FROM PUBLIC, anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.events TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.event_members TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.document_requirements TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.document_uploads TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.payments TO authenticated;

GRANT ALL ON TABLE public.events TO service_role;
GRANT ALL ON TABLE public.event_members TO service_role;
GRANT ALL ON TABLE public.document_requirements TO service_role;
GRANT ALL ON TABLE public.document_uploads TO service_role;
GRANT ALL ON TABLE public.payments TO service_role;

-- public.events policies
DROP POLICY IF EXISTS events_select_admin_or_assigned_member ON public.events;
CREATE POLICY events_select_admin_or_assigned_member
  ON public.events
  FOR SELECT
  TO authenticated
  USING (
    public.is_admin()
    OR (
      public.is_active_user()
      AND EXISTS (
        SELECT 1
        FROM public.event_members em
        WHERE em.event_id = events.id
          AND em.member_id = auth.uid()
      )
    )
  );

DROP POLICY IF EXISTS events_insert_admin ON public.events;
CREATE POLICY events_insert_admin
  ON public.events
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS events_update_admin ON public.events;
CREATE POLICY events_update_admin
  ON public.events
  FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS events_delete_admin ON public.events;
CREATE POLICY events_delete_admin
  ON public.events
  FOR DELETE
  TO authenticated
  USING (public.is_admin());

-- public.event_members policies
DROP POLICY IF EXISTS event_members_select_admin_or_self ON public.event_members;
CREATE POLICY event_members_select_admin_or_self
  ON public.event_members
  FOR SELECT
  TO authenticated
  USING (
    public.is_admin()
    OR (
      public.is_active_user()
      AND member_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS event_members_insert_admin ON public.event_members;
CREATE POLICY event_members_insert_admin
  ON public.event_members
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS event_members_update_admin ON public.event_members;
CREATE POLICY event_members_update_admin
  ON public.event_members
  FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS event_members_delete_admin ON public.event_members;
CREATE POLICY event_members_delete_admin
  ON public.event_members
  FOR DELETE
  TO authenticated
  USING (public.is_admin());

-- public.document_requirements policies
DROP POLICY IF EXISTS document_requirements_select_admin_or_assigned_member ON public.document_requirements;
CREATE POLICY document_requirements_select_admin_or_assigned_member
  ON public.document_requirements
  FOR SELECT
  TO authenticated
  USING (
    public.is_admin()
    OR (
      public.is_active_user()
      AND EXISTS (
        SELECT 1
        FROM public.event_members em
        WHERE em.event_id = document_requirements.event_id
          AND em.member_id = auth.uid()
      )
    )
  );

DROP POLICY IF EXISTS document_requirements_insert_admin ON public.document_requirements;
CREATE POLICY document_requirements_insert_admin
  ON public.document_requirements
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS document_requirements_update_admin ON public.document_requirements;
CREATE POLICY document_requirements_update_admin
  ON public.document_requirements
  FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS document_requirements_delete_admin ON public.document_requirements;
CREATE POLICY document_requirements_delete_admin
  ON public.document_requirements
  FOR DELETE
  TO authenticated
  USING (public.is_admin());

-- public.document_uploads policies
DROP POLICY IF EXISTS document_uploads_select_admin_or_self ON public.document_uploads;
CREATE POLICY document_uploads_select_admin_or_self
  ON public.document_uploads
  FOR SELECT
  TO authenticated
  USING (
    public.is_admin()
    OR (
      public.is_active_user()
      AND member_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS document_uploads_insert_admin ON public.document_uploads;
CREATE POLICY document_uploads_insert_admin
  ON public.document_uploads
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS document_uploads_insert_member ON public.document_uploads;
CREATE POLICY document_uploads_insert_member
  ON public.document_uploads
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_active_user()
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

DROP POLICY IF EXISTS document_uploads_update_admin ON public.document_uploads;
CREATE POLICY document_uploads_update_admin
  ON public.document_uploads
  FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS document_uploads_update_member ON public.document_uploads;
CREATE POLICY document_uploads_update_member
  ON public.document_uploads
  FOR UPDATE
  TO authenticated
  USING (
    public.is_active_user()
    AND member_id = auth.uid()
    AND status <> 'approved'
    AND EXISTS (
      SELECT 1
      FROM public.event_members em
      WHERE em.event_id = document_uploads.event_id
        AND em.member_id = auth.uid()
    )
  )
  WITH CHECK (
    public.is_active_user()
    AND member_id = auth.uid()
    AND status = 'uploaded'
    AND review_note IS NULL
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
  );

DROP POLICY IF EXISTS document_uploads_delete_admin ON public.document_uploads;
CREATE POLICY document_uploads_delete_admin
  ON public.document_uploads
  FOR DELETE
  TO authenticated
  USING (public.is_admin());

-- public.payments policies
DROP POLICY IF EXISTS payments_select_admin_or_self ON public.payments;
CREATE POLICY payments_select_admin_or_self
  ON public.payments
  FOR SELECT
  TO authenticated
  USING (
    public.is_admin()
    OR (
      public.is_active_user()
      AND member_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS payments_insert_admin ON public.payments;
CREATE POLICY payments_insert_admin
  ON public.payments
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS payments_update_admin ON public.payments;
CREATE POLICY payments_update_admin
  ON public.payments
  FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS payments_update_member ON public.payments;
CREATE POLICY payments_update_member
  ON public.payments
  FOR UPDATE
  TO authenticated
  USING (
    public.is_active_user()
    AND member_id = auth.uid()
    AND status = 'to_pay'
    AND method IN ('paypal', 'iban')
  )
  WITH CHECK (
    public.is_active_user()
    AND member_id = auth.uid()
    AND status = 'pending'
    AND marked_by IS NULL
    AND marked_at IS NULL
  );

DROP POLICY IF EXISTS payments_delete_admin ON public.payments;
CREATE POLICY payments_delete_admin
  ON public.payments
  FOR DELETE
  TO authenticated
  USING (public.is_admin());

NOTIFY pgrst, 'reload schema';
