-- Change Request Step (b.1): Optional PayPal and/or IBAN for method = 'all'
-- Idempotent migration depending on 202612060001_event_date_and_payment_all.sql.
-- Does not rewrite any previously applied migration.

-- Allow method = 'all' events to omit PayPal and/or IBAN independently.
-- Single-method 'paypal' still strictly requires payment_paypal_handle.
-- Single-method 'iban' still strictly requires payment_iban_holder + payment_iban.
-- For 'all', IBAN fields are all-or-nothing (either both NULL or both populated).

ALTER TABLE public.events
  DROP CONSTRAINT IF EXISTS events_paypal_fields;
ALTER TABLE public.events
  ADD CONSTRAINT events_paypal_fields
  CHECK (
    payment_method IS DISTINCT FROM 'paypal'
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
    (
      payment_method IS DISTINCT FROM 'iban'
      OR (
        payment_iban_holder IS NOT NULL
        AND pg_catalog.length(pg_catalog.btrim(payment_iban_holder)) > 0
        AND payment_iban IS NOT NULL
        AND pg_catalog.length(pg_catalog.btrim(payment_iban)) >= 15
      )
    )
    AND (
      payment_method IS DISTINCT FROM 'all'
      OR (
        (payment_iban_holder IS NULL AND payment_iban IS NULL)
        OR (
          payment_iban_holder IS NOT NULL
          AND pg_catalog.length(pg_catalog.btrim(payment_iban_holder)) > 0
          AND payment_iban IS NOT NULL
          AND pg_catalog.length(pg_catalog.btrim(payment_iban)) >= 15
        )
      )
    )
  );

NOTIFY pgrst, 'reload schema';
