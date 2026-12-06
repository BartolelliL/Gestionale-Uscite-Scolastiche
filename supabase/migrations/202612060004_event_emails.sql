-- Change Request Step (d): Automatic Event Emails, Delivery Logs & Keep-Alive RPC
-- Idempotent migration depending on 202612050001_foundation_and_auth.sql
-- and 202612050002_events_docs_payments.sql.
-- Does not rewrite any previously applied migration.

-- ---------------------------------------------------------------------------
-- 1. Tables & Indexes
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.event_emails (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  email_type text NOT NULL CHECK (email_type IN ('creation', 'deadline', 'followup')),
  enabled boolean NOT NULL DEFAULT true,
  send_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'sending', 'sent', 'failed')),
  subject text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(subject)) BETWEEN 1 AND 200),
  body_text text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(body_text)) BETWEEN 1 AND 10000),
  body_unconfirmed_text text CHECK (
    body_unconfirmed_text IS NULL
    OR pg_catalog.char_length(pg_catalog.btrim(body_unconfirmed_text)) BETWEEN 1 AND 10000
  ),
  sent_at timestamptz,
  sending_started_at timestamptz,
  last_error text CHECK (last_error IS NULL OR pg_catalog.char_length(last_error) <= 1000),
  retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0 AND retry_count <= 20),
  next_retry_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT event_emails_event_type_uniq UNIQUE (event_id, email_type),
  CONSTRAINT event_emails_unconfirmed_body_required CHECK (
    (email_type = 'creation' AND body_unconfirmed_text IS NULL)
    OR (email_type IN ('deadline', 'followup') AND body_unconfirmed_text IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS event_emails_event_id_idx
  ON public.event_emails (event_id);

CREATE INDEX IF NOT EXISTS event_emails_due_idx
  ON public.event_emails (send_at ASC)
  WHERE enabled = true AND status IN ('scheduled', 'failed', 'sending');

CREATE TABLE IF NOT EXISTS public.event_email_logs (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  event_email_id uuid NOT NULL REFERENCES public.event_emails(id) ON DELETE CASCADE,
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  member_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  email_type text NOT NULL CHECK (email_type IN ('creation', 'deadline', 'followup')),
  recipient_email text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(recipient_email)) BETWEEN 3 AND 254),
  recipient_name text NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(recipient_name) <= 140),
  participation_status text CHECK (
    participation_status IS NULL
    OR participation_status IN ('confermato', 'non_confermato')
  ),
  status text NOT NULL CHECK (status IN ('sent', 'failed')),
  is_manual_resend boolean NOT NULL DEFAULT false,
  attempt_number integer NOT NULL DEFAULT 1 CHECK (attempt_number >= 1),
  error_message text CHECK (error_message IS NULL OR pg_catalog.char_length(error_message) <= 1000),
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

-- Guarantees at-most-once automatic delivery per (email, member) across repeated/overlapping cron runs.
CREATE UNIQUE INDEX IF NOT EXISTS event_email_logs_auto_sent_uidx
  ON public.event_email_logs (event_email_id, member_id)
  WHERE is_manual_resend = false AND status = 'sent';

-- Supports fast 24-hour Gmail quota aggregation.
CREATE INDEX IF NOT EXISTS event_email_logs_sent_24h_idx
  ON public.event_email_logs (sent_at DESC)
  WHERE status = 'sent';

CREATE INDEX IF NOT EXISTS event_email_logs_event_created_idx
  ON public.event_email_logs (event_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 2. Triggers: updated_at, sent-email immutability guard, and default seeding
-- ---------------------------------------------------------------------------

DROP TRIGGER IF EXISTS tr_event_emails_set_updated_at ON public.event_emails;
CREATE TRIGGER tr_event_emails_set_updated_at
  BEFORE UPDATE ON public.event_emails
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION public.guard_event_email_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_claims_raw text;
  v_jwt_role text;
  v_guc_role text;
  v_is_service boolean := false;
  v_is_admin_retry_reset boolean := false;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.email_type IS DISTINCT FROM OLD.email_type
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Event email identity columns cannot be modified'
      USING ERRCODE = '42501';
  END IF;

  -- Once sent, subject, bodies, schedule, enabled state, and status are permanently locked.
  IF OLD.status = 'sent' THEN
    RAISE EXCEPTION 'Sent emails cannot be modified'
      USING ERRCODE = '42501';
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
    v_is_service := true;
  ELSIF v_jwt_role IS NULL AND (
    v_guc_role = 'service_role'
    OR (
      (v_guc_role IS NULL OR v_guc_role IN ('none', 'postgres', 'supabase_admin'))
      AND session_user IN ('postgres', 'supabase_admin', 'service_role')
    )
  ) THEN
    v_is_service := true;
  END IF;

  IF NOT v_is_service THEN
    IF OLD.status = 'sending' THEN
      RAISE EXCEPTION 'Email is currently being sent'
        USING ERRCODE = '42501';
    END IF;

    IF NEW.status IN ('sending', 'sent') THEN
      RAISE EXCEPTION 'Only backend sender can set sending or sent status'
        USING ERRCODE = '42501';
    END IF;

    IF NEW.sent_at IS DISTINCT FROM OLD.sent_at
       OR NEW.sending_started_at IS DISTINCT FROM OLD.sending_started_at THEN
      RAISE EXCEPTION 'Delivery timestamps cannot be modified by admin'
        USING ERRCODE = '42501';
    END IF;

    v_is_admin_retry_reset := (
      OLD.status = 'failed'
      AND NEW.status = 'scheduled'
      AND NEW.retry_count = 0
      AND NEW.last_error IS NULL
      AND NEW.next_retry_at IS NULL
      AND NEW.sent_at IS NULL
      AND NEW.sending_started_at IS NULL
    );

    IF NOT v_is_admin_retry_reset AND (
      NEW.status IS DISTINCT FROM OLD.status
      OR NEW.retry_count IS DISTINCT FROM OLD.retry_count
      OR NEW.last_error IS DISTINCT FROM OLD.last_error
      OR NEW.next_retry_at IS DISTINCT FROM OLD.next_retry_at
    ) THEN
      RAISE EXCEPTION 'Delivery state fields cannot be modified directly'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_event_email_update() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS tr_event_emails_guard_update ON public.event_emails;
CREATE TRIGGER tr_event_emails_guard_update
  BEFORE UPDATE ON public.event_emails
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_event_email_update();

CREATE OR REPLACE FUNCTION public.seed_default_event_emails()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_creation_body text := $tpl_creation$Ciao {{member_name}},

è stato pubblicato un nuovo evento a cui sei assegnato:

Evento: {{event_title}}
Data di svolgimento: {{event_date}}
Scadenza documenti e pagamento: {{deadline}}

Descrizione:
{{event_description}}

Documenti richiesti:
{{required_documents}}

Pagamento:
{{payment_instructions}}

Accedi al portale per completare quanto richiesto:
{{site_url}}$tpl_creation$;

  v_deadline_confirmed_body text := $tpl_dc$Ciao {{member_name}},

è arrivata la scadenza per l'evento "{{event_title}}" ({{event_date}}).

Stato partecipazione: {{participation_status}}

Tutto risulta in regola: tutti i documenti obbligatori e l'eventuale pagamento sono stati completati.

Dettagli evento sul portale:
{{site_url}}$tpl_dc$;

  v_deadline_unconfirmed_body text := $tpl_du$Ciao {{member_name}},

è arrivata la scadenza per l'evento "{{event_title}}" ({{event_date}}).

Stato partecipazione: {{participation_status}}

Elementi ancora mancanti o da completare:
{{missing_items}}

Pagamento:
{{payment_instructions}}

Completa quanto mancante o contatta l'amministratore dal portale:
{{site_url}}$tpl_du$;

  v_followup_confirmed_body text := $tpl_fc$Ciao {{member_name}},

ecco il riepilogo aggiornato della tua partecipazione per l'evento "{{event_title}}" ({{event_date}}).

Stato partecipazione: {{participation_status}}

Tutti i requisiti risultano completati.

Dettagli evento sul portale:
{{site_url}}$tpl_fc$;

  v_followup_unconfirmed_body text := $tpl_fu$Ciao {{member_name}},

ecco il riepilogo aggiornato per l'evento "{{event_title}}" ({{event_date}}).

Stato partecipazione: {{participation_status}}

Risultano ancora mancanti i seguenti elementi:
{{missing_items}}

Pagamento:
{{payment_instructions}}

Accedi al portale o contatta l'amministratore:
{{site_url}}$tpl_fu$;
BEGIN
  INSERT INTO public.event_emails (
    event_id,
    email_type,
    enabled,
    send_at,
    status,
    subject,
    body_text,
    body_unconfirmed_text
  )
  VALUES
    (
      NEW.id,
      'creation',
      true,
      pg_catalog.now() + interval '1 minute',
      'scheduled',
      'Nuovo evento: {{event_title}}',
      v_creation_body,
      NULL
    ),
    (
      NEW.id,
      'deadline',
      true,
      NEW.deadline,
      'scheduled',
      'Esito partecipazione: {{event_title}}',
      v_deadline_confirmed_body,
      v_deadline_unconfirmed_body
    ),
    (
      NEW.id,
      'followup',
      true,
      NEW.deadline + interval '24 hours',
      'scheduled',
      'Aggiornamento partecipazione: {{event_title}}',
      v_followup_confirmed_body,
      v_followup_unconfirmed_body
    )
  ON CONFLICT (event_id, email_type) DO NOTHING;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.seed_default_event_emails() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS tr_events_seed_default_emails ON public.events;
CREATE TRIGGER tr_events_seed_default_emails
  AFTER INSERT ON public.events
  FOR EACH ROW
  EXECUTE FUNCTION public.seed_default_event_emails();

-- Backfill pre-existing events idempotently without sending creation emails retroactively.
INSERT INTO public.event_emails (
  event_id,
  email_type,
  enabled,
  send_at,
  status,
  subject,
  body_text,
  body_unconfirmed_text
)
SELECT
  e.id,
  'creation',
  false,
  e.created_at,
  'scheduled',
  'Nuovo evento: {{event_title}}',
  $tpl_creation$Ciao {{member_name}},

è stato pubblicato un nuovo evento a cui sei assegnato:

Evento: {{event_title}}
Data di svolgimento: {{event_date}}
Scadenza documenti e pagamento: {{deadline}}

Descrizione:
{{event_description}}

Documenti richiesti:
{{required_documents}}

Pagamento:
{{payment_instructions}}

Accedi al portale per completare quanto richiesto:
{{site_url}}$tpl_creation$,
  NULL
FROM public.events e
ON CONFLICT (event_id, email_type) DO NOTHING;

INSERT INTO public.event_emails (
  event_id,
  email_type,
  enabled,
  send_at,
  status,
  subject,
  body_text,
  body_unconfirmed_text
)
SELECT
  e.id,
  'deadline',
  (NOT e.is_archived AND e.deadline > pg_catalog.now()),
  e.deadline,
  'scheduled',
  'Esito partecipazione: {{event_title}}',
  $tpl_dc$Ciao {{member_name}},

è arrivata la scadenza per l'evento "{{event_title}}" ({{event_date}}).

Stato partecipazione: {{participation_status}}

Tutto risulta in regola: tutti i documenti obbligatori e l'eventuale pagamento sono stati completati.

Dettagli evento sul portale:
{{site_url}}$tpl_dc$,
  $tpl_du$Ciao {{member_name}},

è arrivata la scadenza per l'evento "{{event_title}}" ({{event_date}}).

Stato partecipazione: {{participation_status}}

Elementi ancora mancanti o da completare:
{{missing_items}}

Pagamento:
{{payment_instructions}}

Completa quanto mancante o contatta l'amministratore dal portale:
{{site_url}}$tpl_du$
FROM public.events e
ON CONFLICT (event_id, email_type) DO NOTHING;

INSERT INTO public.event_emails (
  event_id,
  email_type,
  enabled,
  send_at,
  status,
  subject,
  body_text,
  body_unconfirmed_text
)
SELECT
  e.id,
  'followup',
  (NOT e.is_archived AND (e.deadline + interval '24 hours') > pg_catalog.now()),
  e.deadline + interval '24 hours',
  'scheduled',
  'Aggiornamento partecipazione: {{event_title}}',
  $tpl_fc$Ciao {{member_name}},

ecco il riepilogo aggiornato della tua partecipazione per l'evento "{{event_title}}" ({{event_date}}).

Stato partecipazione: {{participation_status}}

Tutti i requisiti risultano completati.

Dettagli evento sul portale:
{{site_url}}$tpl_fc$,
  $tpl_fu$Ciao {{member_name}},

ecco il riepilogo aggiornato per l'evento "{{event_title}}" ({{event_date}}).

Stato partecipazione: {{participation_status}}

Risultano ancora mancanti i seguenti elementi:
{{missing_items}}

Pagamento:
{{payment_instructions}}

Accedi al portale o contatta l'amministratore:
{{site_url}}$tpl_fu$
FROM public.events e
ON CONFLICT (event_id, email_type) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 3. RLS & Privileges (no FORCE ROW LEVEL SECURITY)
-- ---------------------------------------------------------------------------

ALTER TABLE public.event_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_email_logs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.event_emails FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.event_emails TO authenticated;
GRANT ALL ON TABLE public.event_emails TO service_role;

REVOKE ALL ON TABLE public.event_email_logs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.event_email_logs TO authenticated;
GRANT ALL ON TABLE public.event_email_logs TO service_role;

DROP POLICY IF EXISTS event_emails_select_admin ON public.event_emails;
CREATE POLICY event_emails_select_admin
  ON public.event_emails
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS event_emails_insert_admin ON public.event_emails;
CREATE POLICY event_emails_insert_admin
  ON public.event_emails
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_admin()
    AND status = 'scheduled'
    AND sent_at IS NULL
    AND sending_started_at IS NULL
    AND retry_count = 0
    AND last_error IS NULL
    AND next_retry_at IS NULL
  );

DROP POLICY IF EXISTS event_emails_update_admin ON public.event_emails;
CREATE POLICY event_emails_update_admin
  ON public.event_emails
  FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS event_email_logs_select_admin ON public.event_email_logs;
CREATE POLICY event_email_logs_select_admin
  ON public.event_email_logs
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

-- ---------------------------------------------------------------------------
-- 4. Keep-Alive Health Ping RPC (read-only boolean, zero sensitive data)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.health_ping()
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT true;
$$;

REVOKE ALL ON FUNCTION public.health_ping() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.health_ping() TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
