-- Change Request Step (b): Event Date (Data di svolgimento) and 'all' Payment Method
-- Idempotent migration depending on 202612050002_events_docs_payments.sql.
-- Does not rewrite any previously applied migration.

-- ---------------------------------------------------------------------------
-- 1. Add event_date (date) and optional event_time (time) to public.events
-- ---------------------------------------------------------------------------

ALTER TABLE public.events
  ADD COLUMN IF NOT EXISTS event_date date,
  ADD COLUMN IF NOT EXISTS event_time time;

ALTER TABLE public.events
  DROP CONSTRAINT IF EXISTS events_event_time_requires_date;
ALTER TABLE public.events
  ADD CONSTRAINT events_event_time_requires_date
  CHECK (event_time IS NULL OR event_date IS NOT NULL);

-- ---------------------------------------------------------------------------
-- 2. Expand payment_method / method CHECK constraints to include 'all'
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  v_con record;
BEGIN
  -- Drop single-column CHECK constraint(s) on public.events.payment_method (unnamed in 0002)
  FOR v_con IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = c.conkey[1]
    WHERE n.nspname = 'public'
      AND t.relname = 'events'
      AND c.contype = 'c'
      AND pg_catalog.array_length(c.conkey, 1) = 1
      AND a.attname = 'payment_method'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.events DROP CONSTRAINT %I', v_con.conname);
  END LOOP;

  -- Drop single-column CHECK constraint(s) on public.payments.method (unnamed in 0002)
  FOR v_con IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = c.conkey[1]
    WHERE n.nspname = 'public'
      AND t.relname = 'payments'
      AND c.contype = 'c'
      AND pg_catalog.array_length(c.conkey, 1) = 1
      AND a.attname = 'method'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.payments DROP CONSTRAINT %I', v_con.conname);
  END LOOP;
END;
$$;

ALTER TABLE public.events
  DROP CONSTRAINT IF EXISTS events_payment_method_check;
ALTER TABLE public.events
  ADD CONSTRAINT events_payment_method_check
  CHECK (payment_method IN ('paypal', 'iban', 'physical', 'all'));

ALTER TABLE public.events
  DROP CONSTRAINT IF EXISTS events_paypal_fields;
ALTER TABLE public.events
  ADD CONSTRAINT events_paypal_fields
  CHECK (
    payment_method IS NULL
    OR payment_method NOT IN ('paypal', 'all')
    OR (
      payment_paypal_handle IS NOT NULL
      AND pg_catalog.length(pg_catalog.btrim(payment_paypal_handle)) > 0
    )
  );

ALTER TABLE public.events
  DROP CONSTRAINT IF EXISTS events_iban_fields;
ALTER TABLE public.events
  ADD CONSTRAINT events_iban_fields
  CHECK (
    payment_method IS NULL
    OR payment_method NOT IN ('iban', 'all')
    OR (
      payment_iban_holder IS NOT NULL
      AND pg_catalog.length(pg_catalog.btrim(payment_iban_holder)) > 0
      AND payment_iban IS NOT NULL
      AND pg_catalog.length(pg_catalog.btrim(payment_iban)) >= 15
    )
  );

ALTER TABLE public.payments
  DROP CONSTRAINT IF EXISTS payments_method_check;
ALTER TABLE public.payments
  ADD CONSTRAINT payments_method_check
  CHECK (method IN ('paypal', 'iban', 'physical', 'all'));

-- ---------------------------------------------------------------------------
-- 3. Update guard_payment_update() and member RLS policy to allow 'all'
-- ---------------------------------------------------------------------------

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
      AND OLD.method IN ('paypal', 'iban', 'all')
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

DROP POLICY IF EXISTS payments_update_member ON public.payments;
CREATE POLICY payments_update_member
  ON public.payments
  FOR UPDATE
  TO authenticated
  USING (
    public.is_active_user()
    AND member_id = auth.uid()
    AND status = 'to_pay'
    AND method IN ('paypal', 'iban', 'all')
  )
  WITH CHECK (
    public.is_active_user()
    AND member_id = auth.uid()
    AND status = 'pending'
    AND marked_by IS NULL
    AND marked_at IS NULL
  );

NOTIFY pgrst, 'reload schema';
