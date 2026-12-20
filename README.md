# Group Hub

Portale privato gratuito per la gestione scolastica di eventi, consegna documenti, pagamenti ed email automatiche. Frontend statico zero-build in `docs/` (GitHub Pages) + backend **Supabase Free** (Postgres RLS, Storage privato, Edge Functions, `pg_cron` + Gmail SMTP porta 465).

## Ruoli

- **Admin (unico):** Crea e gestisce gli account (**Studente** e **Docente**), crea/modifica/archivia gli eventi, personalizza le email automatiche prima e dopo la creazione, approva/rifiuta/segna cartacei i documenti, conferma i pagamenti ed esporta i CSV.
- **Docente (sola lettura):** Accede a `#/teacher` e consulta esclusivamente la lista completa degli studenti assegnati a ciascun evento con lo stato di partecipazione (`Partecipa` / `Non partecipa` / `In attesa di risposta`), lo stato di consegna dei documenti e lo stato dei pagamenti. Non ha accesso a file Storage, email, creazione/modifica eventi, gestione account o esportazioni.
- **Studente:** Accede a `#/dashboard`, visualizza gli eventi assegnati, dichiara **Partecipo** o **Non partecipo**, carica i documenti richiesti (PDF/JPG/PNG, max 10 MB) e segnala l'avvenuto pagamento (`Ho pagato`).

## Configurazione iniziale rapida

1. **Configura `docs/config.js`:** inserisci **solo** `SUPABASE_URL` e `SUPABASE_PUBLIC_KEY` (chiave pubblica Publishable o `anon`). Non committare mai chiavi `sb_secret_`, `service_role`, App Password Gmail o `EMAIL_CRON_SECRET`.
2. **Applica le migrazioni SQL in ordine** (`supabase/migrations/`) nel **SQL Editor** di Supabase oppure tramite CLI:
   ```bash
   npx supabase login
   npx supabase link --project-ref <PROJECT_REF>
   npx supabase db push
   ```
   Migrazioni:
   - `202612050001_foundation_and_auth.sql`
   - `202612050002_events_docs_payments.sql`
   - `202612050003_storage_bucket_and_policies.sql`
   - `202612060001_event_date_and_payment_all.sql`
   - `202612060002_optional_payment_channels.sql`
   - `202612060003_paper_documents.sql`
   - `202612060004_event_emails.sql`
   - `202612200001_roles_teacher_and_participation.sql`
3. **Crea l'unico account Admin:** crea l'utente in **Authentication → Users** (con *Auto Confirm User*), poi nel SQL Editor:
   ```sql
   UPDATE public.profiles
   SET role = 'admin', full_name = 'Nome Admin'
   WHERE lower(email) = lower('tu@esempio.it');
   ```
4. **Imposta i segreti Supabase (mai nel repository):**
   ```bash
   npx supabase secrets set \
     GMAIL_USER="tua.email@gmail.com" \
     GMAIL_APP_PASSWORD="<app-password-16-caratteri>" \
     EMAIL_CRON_SECRET="<segreto-casuale-hex>" \
     SITE_URL="https://<tuo-sito-github-pages>" \
     ALLOWED_ORIGIN="https://<tua-origine>"
   ```
   *(Per generare `EMAIL_CRON_SECRET`: `openssl rand -hex 32`.)*
5. **Deploy delle Edge Functions (`--no-verify-jwt`, verifica JWT/segreto lato server):**
   ```bash
   npx supabase functions deploy admin-members --no-verify-jwt
   npx supabase functions deploy send-event-emails --no-verify-jwt
   ```
6. **Scheduler email automatiche (`pg_cron` + `pg_net` + Vault):** copia [supabase/spikes/01_email_cron_setup.sql](supabase/spikes/01_email_cron_setup.sql) nel SQL Editor di Supabase, sostituisci **solo lì** `<PROJECT_REF>` e `<EMAIL_CRON_SECRET>`, ed esegui. Non salvare i valori reali nel file.
7. **Pubblica su GitHub Pages:** imposta **Settings → Pages → Deploy from a branch → `main` / `/docs`**.

## Email automatiche e regola di partecipazione

- Ogni evento prevede 3 email: **Creazione**, **Scadenza** e **Follow-up** (predefinito: `+24 ore` dalla scadenza, fuso `Europe/Rome`). Tutte e tre sono **modificabili già in fase di creazione** dell'evento (inclusa la scelta di inviare subito o programmare l'email di creazione) e restano modificabili finché non vengono inviate.
- Le email di **Scadenza** e **Follow-up** saltano automaticamente gli studenti che hanno scelto **Non partecipo**.
- Lo stato **Confermato** richiede: adesione `Partecipo`, tutti i documenti obbligatori in stato `uploaded` / `approved` / `paper_delivered` e pagamento `paid` (se previsto).
- Il workflow [`.github/workflows/keepalive.yml`](.github/workflows/keepalive.yml) chiama `health_ping()` ogni 3 giorni con sola chiave pubblica per ridurre la pausa automatica dopo 7 giorni di inattività (nota: GitHub sospende i cron dopo 60 giorni senza commit).

## Cambio password Admin di emergenza (break-glass)

Il blocco credenziali su `auth.users` impedisce modifiche non autorizzate anche da Dashboard. Per cambiare la password dell'Admin dal SQL Editor di Supabase:

```sql
SELECT public.admin_grant_credential_change('<admin-user-uuid>', 60);
-- Entro 60s aggiorna la password in Authentication -> Users
SELECT public.admin_clear_credential_change('<admin-user-uuid>');
```

## Verifica locale

```bash
node --test tests/*.test.mjs
for f in docs/config.js docs/js/*.js docs/js/views/*.js supabase/functions/*/*.js scripts/*.mjs; do node --check "$f"; done
```

Per una verifica live di RLS, Storage, ruoli Docente/Studente, partecipazione ed email:

```bash
SUPABASE_URL="https://<PROJECT_REF>.supabase.co" \
SUPABASE_PUBLIC_KEY="<publishable-or-anon-key>" \
SUPABASE_SECRET_KEY="<secret-or-service-role-key>" \
node scripts/verify-rls.mjs
```
