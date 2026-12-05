-- Milestone C: Private Storage Bucket & RLS Policies
-- Idempotent migration depending on 202612050001_foundation_and_auth.sql
-- and 202612050002_events_docs_payments.sql.

-- ---------------------------------------------------------------------------
-- 1. Private storage bucket for event documents
-- ---------------------------------------------------------------------------

INSERT INTO storage.buckets (
  id,
  name,
  public,
  file_size_limit,
  allowed_mime_types
)
VALUES (
  'event-documents',
  'event-documents',
  false,
  10485760,
  ARRAY['application/pdf', 'image/jpeg', 'image/png']
)
ON CONFLICT (id) DO UPDATE
SET name = EXCLUDED.name,
    public = false,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

-- ---------------------------------------------------------------------------
-- 2. Storage object path & authorization helpers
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

  IF NOT public.is_active_user() THEN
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
      AND du.status = 'approved'
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Function execution privilege lockdown
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.can_access_document_object(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_document_object(text) TO authenticated;

REVOKE ALL ON FUNCTION public.can_write_document_object(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_write_document_object(text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 4. RLS policies on storage.objects
-- ---------------------------------------------------------------------------

DROP POLICY IF EXISTS event_documents_select ON storage.objects;
CREATE POLICY event_documents_select
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'event-documents'
    AND public.can_access_document_object(name)
  );

DROP POLICY IF EXISTS event_documents_insert ON storage.objects;
CREATE POLICY event_documents_insert
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'event-documents'
    AND public.can_write_document_object(name)
  );

DROP POLICY IF EXISTS event_documents_update ON storage.objects;
CREATE POLICY event_documents_update
  ON storage.objects
  FOR UPDATE
  TO authenticated
  USING (
    bucket_id = 'event-documents'
    AND public.can_write_document_object(name)
  )
  WITH CHECK (
    bucket_id = 'event-documents'
    AND public.can_write_document_object(name)
  );

DROP POLICY IF EXISTS event_documents_delete ON storage.objects;
CREATE POLICY event_documents_delete
  ON storage.objects
  FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'event-documents'
    AND public.can_write_document_object(name)
  );

NOTIFY pgrst, 'reload schema';
