-- Group Hub — Passo 8: Configurazione scheduler automatico pg_cron + pg_net + Vault
-- Esegui questo script nel SQL Editor di Supabase SOLO DOPO aver:
--   1) applicato tutte le migrazioni fino a 202612060004_event_emails.sql,
--   2) salvato i segreti GMAIL_USER, GMAIL_APP_PASSWORD, EMAIL_CRON_SECRET, SITE_URL,
--   3) deployato la Edge Function send-event-emails --no-verify-jwt,
--   4) verificato che il test live SMTP porta 465 (`action: "test_smtp"`) funzioni!
--
-- Sostituisci i due segnaposto qui sotto prima di cliccare Run:
--   <PROJECT_REF>       -> es. abcdefghijklmnopqrst
--   <EMAIL_CRON_SECRET> -> esattamente lo stesso segreto salvato in EMAIL_CRON_SECRET su Supabase

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

DO $$
DECLARE
  v_project_url text := 'https://jeghgkfbtdjicugguyux.supabase.co';
  v_cron_secret text := 'ab2772e06e3761a03e840f45b14e3b15c763a9b3361dcc9e7809a74dc58a1421';
  v_existing_url_id uuid;
  v_existing_secret_id uuid;
BEGIN
  IF v_project_url LIKE '%<PROJECT_REF>%' OR v_cron_secret LIKE '%<EMAIL_CRON_SECRET>%' THEN
    RAISE EXCEPTION 'Sostituisci <PROJECT_REF> e <EMAIL_CRON_SECRET> nello script prima di eseguirlo.';
  END IF;

  IF length(btrim(v_cron_secret)) < 16 THEN
    RAISE EXCEPTION 'EMAIL_CRON_SECRET deve avere almeno 16 caratteri casuali.';
  END IF;

  SELECT id INTO v_existing_url_id
  FROM vault.secrets
  WHERE name = 'group_hub_project_url'
  LIMIT 1;

  IF v_existing_url_id IS NULL THEN
    PERFORM vault.create_secret(
      v_project_url,
      'group_hub_project_url',
      'URL pubblico del progetto Supabase per il cron email di Group Hub'
    );
  ELSE
    PERFORM vault.update_secret(
      v_existing_url_id,
      v_project_url,
      'group_hub_project_url',
      'URL pubblico del progetto Supabase per il cron email di Group Hub'
    );
  END IF;

  SELECT id INTO v_existing_secret_id
  FROM vault.secrets
  WHERE name = 'group_hub_email_cron_secret'
  LIMIT 1;

  IF v_existing_secret_id IS NULL THEN
    PERFORM vault.create_secret(
      v_cron_secret,
      'group_hub_email_cron_secret',
      'Segreto condiviso x-cron-secret per send-event-emails'
    );
  ELSE
    PERFORM vault.update_secret(
      v_existing_secret_id,
      v_cron_secret,
      'group_hub_email_cron_secret',
      'Segreto condiviso x-cron-secret per send-event-emails'
    );
  END IF;
END;
$$;

-- Rimuovi eventuali job precedenti con lo stesso nome (idempotente)
SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname IN ('group-hub-send-due-emails', 'group-hub-cleanup-cron-history');

-- 1) Controlla le email in scadenza ogni 5 minuti (tutti gli orari pg_cron sono in UTC)
SELECT cron.schedule(
  'group-hub-send-due-emails',
  '*/5 * * * *',
  $$
  SELECT net.http_post(
    url := (
      SELECT decrypted_secret
      FROM vault.decrypted_secrets
      WHERE name = 'group_hub_project_url'
      LIMIT 1
    ) || '/functions/v1/send-event-emails',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (
        SELECT decrypted_secret
        FROM vault.decrypted_secrets
        WHERE name = 'group_hub_email_cron_secret'
        LIMIT 1
      )
    ),
    body := '{"action":"process_due"}'::jsonb,
    timeout_milliseconds := 25000
  ) AS request_id;
  $$
);

-- 2) Pulizia settimanale della cronologia cron.job_run_details (> 7 giorni) per preservare i 500 MB Free
SELECT cron.schedule(
  'group-hub-cleanup-cron-history',
  '0 3 * * 0',
  $$
  DELETE FROM cron.job_run_details
  WHERE end_time < now() - interval '7 days';
  $$
);

-- Verifica i job pianificati
SELECT jobid, jobname, schedule, active
FROM cron.job
WHERE jobname LIKE 'group-hub-%'
ORDER BY jobname;
