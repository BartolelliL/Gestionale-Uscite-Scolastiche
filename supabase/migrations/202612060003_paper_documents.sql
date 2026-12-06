-- Change Request Step (c): Paper-Delivered Documents ('paper_delivered')
-- Idempotent migration depending on 202612050002_events_docs_payments.sql
-- and 202612050003_storage_bucket_and_policies.sql.
-- Does not rewrite any previously applied migration.

-- ---------------------------------------------------------------------------
-- 1. Allow NULL file columns on public.document_uploads when paper_delivered
-- ---------------------------------------------------------------------------

ALTER TABLE public.document_uploads
  ALTER COLUMN file_path DROP NOT NULL,
  ALTER COLUMN file_name DROP NOT NULL,
  ALTER COLUMN mime_type DROP NOT NULL,
  ALTER COLUMN file_size_bytes DROP NOT NULL;

DO $$
DECLARE
  v_con record;
BEGIN
  -- Drop any existing single-column CHECK constraint on public.document_uploads.status
  FOR v_con IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = c.conkey[1]
    WHERE n.nspname = 'public'
      AND t.relname = 'document_uploads'
      AND c.contype = 'c'
      AND pg_catalog.array_length(c.conkey, 1) = 1
      AND a.attname = 'status'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.document_uploads DROP CONSTRAINT %I', v_con.conname);
  END LOOP;
END;
$$;

ALTER TABLE public.document_uploads
  DROP CONSTRAINT IF EXISTS document_uploads_status_check;
ALTER TABLE public.document_uploads
  ADD CONSTRAINT document_uploads_status_check
  CHECK (status IN ('uploaded', 'approved', 'rejected', 'paper_delivered'));

ALTER TABLE public.document_uploads
  DROP CONSTRAINT IF EXISTS document_uploads_file_presence;
ALTER TABLE public.document_uploads
  ADD CONSTRAINT document_uploads_file_presence
  CHECK (
    (
      status = 'paper_delivered'
      AND file_path IS NULL
      AND file_name IS NULL
      AND mime_type IS NULL
      AND file_size_bytes IS NULL
    )
    OR (
      status <> 'paper_delivered'
      AND file_path IS NOT NULL
      AND file_name IS NOT NULL
      AND mime_type IS NOT NULL
      AND file_size_bytes IS NOT NULL
    )
  );

-- ---------------------------------------------------------------------------
-- 2. Update validate_document_upload() trigger function
-- ---------------------------------------------------------------------------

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

  IF NEW.status = 'paper_delivered' THEN
    IF NOT private.is_admin_or_service_caller() THEN
      RAISE EXCEPTION 'Only admin can mark documents as paper delivered'
        USING ERRCODE = '42501';
    END IF;

    IF NEW.file_path IS NOT NULL
       OR NEW.file_name IS NOT NULL
       OR NEW.mime_type IS NOT NULL
       OR NEW.file_size_bytes IS NOT NULL THEN
      RAISE EXCEPTION 'Paper-delivered documents must not include file metadata'
        USING ERRCODE = '22023';
    END IF;

    IF TG_OP = 'INSERT'
       OR OLD.status IS DISTINCT FROM 'paper_delivered'
       OR NEW.review_note IS DISTINCT FROM OLD.review_note THEN
      NEW.reviewed_by := COALESCE(NEW.reviewed_by, auth.uid());
      NEW.reviewed_at := pg_catalog.now();
    ELSE
      NEW.reviewed_by := COALESCE(NEW.reviewed_by, auth.uid());
      NEW.reviewed_at := COALESCE(NEW.reviewed_at, pg_catalog.now());
    END IF;

    RETURN NEW;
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
      IF OLD.status IN ('approved', 'paper_delivered') THEN
        RAISE EXCEPTION 'Approved or paper-delivered documents cannot be modified by member'
          USING ERRCODE = '42501';
      END IF;

      IF NEW.id IS DISTINCT FROM OLD.id
         OR NEW.event_id IS DISTINCT FROM OLD.event_id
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

-- ---------------------------------------------------------------------------
-- 3. Update member UPDATE RLS policy on public.document_uploads
-- ---------------------------------------------------------------------------

DROP POLICY IF EXISTS document_uploads_update_member ON public.document_uploads;
CREATE POLICY document_uploads_update_member
  ON public.document_uploads
  FOR UPDATE
  TO authenticated
  USING (
    public.is_active_user()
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
    public.is_active_user()
    AND member_id = auth.uid()
    AND status = 'uploaded'
    AND review_note IS NULL
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
  );

-- ---------------------------------------------------------------------------
-- 4. Update Storage write helper & admin_storage_summary()
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.can_write_document_object(p_object_name text)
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
  v_requirement_id uuid;
BEGIN
  IF public.is_admin() THEN
    RETURN true;
  END IF;

  IF NOT COALESCE(public.can_access_document_object(p_object_name), false) THEN
    RETURN false;
  END IF;

  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RETURN false;
  END IF;

  v_parts := pg_catalog.string_to_array(p_object_name, '/');
  IF pg_catalog.array_length(v_parts, 1) IS DISTINCT FROM 4
     OR v_parts[3] IS NULL
     OR NOT (v_parts[3] ~* v_uuid_regex) THEN
    RETURN false;
  END IF;

  v_requirement_id := v_parts[3]::uuid;

  RETURN NOT EXISTS (
    SELECT 1
    FROM public.document_uploads du
    WHERE du.requirement_id = v_requirement_id
      AND du.member_id = v_uid
      AND du.status IN ('approved', 'paper_delivered')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.can_write_document_object(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_write_document_object(text) TO authenticated;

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
    pg_catalog.count(du.file_path)::bigint,
    COALESCE(pg_catalog.sum(du.file_size_bytes), 0)::bigint
  FROM public.document_uploads du;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_storage_summary() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_storage_summary() TO authenticated;

NOTIFY pgrst, 'reload schema';
