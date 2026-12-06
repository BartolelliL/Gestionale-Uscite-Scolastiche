# Group Hub — Guida manuale di configurazione e gestione

Questa guida descrive tutti i passaggi manuali esterni al codice: configurazione di Supabase, esecuzione delle 7 migrazioni SQL, creazione dell'unico account Amministratore, deploy delle Edge Function `admin-members` e `send-event-emails`, configurazione di `docs/config.js`, pubblicazione su GitHub Pages (con eventuale dominio personalizzato), verifica live dell'isolamento RLS, configurazione email Gmail SMTP / scheduler `pg_cron` / keep-alive anti-pausa, cambio password di emergenza dell'Amministratore e gestione della pausa di 7 giorni.

---

## Passo 0 (Completato / Ripetibile): Creare il progetto Supabase e verificare il blocco credenziali live

Questa verifica dimostra che Supabase consente i trigger su `auth.users` e `auth.one_time_tokens` e respinge direttamente sulle API Auth qualsiasi tentativo dei membri di modificare password o email oppure avviare il recupero password.

1. **Crea un account e un progetto Supabase gratuiti**
   - Vai su [supabase.com](https://supabase.com/) e crea un progetto sul piano **Free** (**0 €/mese**, nessuna carta di credito richiesta).
   - Scegli la regione più vicina al tuo gruppo e salva la password del database nel tuo password manager.

2. **Disabilita la registrazione pubblica**
   - Nella Dashboard di Supabase apri **Authentication** -> **Providers** -> **Email** (oppure **Sign In / Providers**).
   - Disattiva (**OFF**) **Allow new users to sign up**, mantenendo attivo il provider **Email** così che gli account creati dall'amministratore possano accedere.
   - Clicca su **Save**.

3. **Esegui lo script SQL di verifica del blocco credenziali**
   - Apri **SQL Editor** nella Dashboard di Supabase, incolla l'intero contenuto di `supabase/spikes/00_credential_lock.sql` e clicca su **Run**.
   - *(Nota: la migrazione `supabase/migrations/202612050001_foundation_and_auth.sql` del Passo 1 è idempotente e può essere eseguita in sicurezza sia sopra questo spike sia su un progetto nuovo. Se vuoi rimuovere solo gli oggetti dello spike, usa `supabase/spikes/00_credential_lock_teardown.sql`.)*

4. **Individua le credenziali API (non committare mai segreti)**
   - Vai su **Project Settings** -> **API Keys** (oppure **API**):
     - **Project URL**: `https://<project-ref>.supabase.co`
     - **Publishable key** (`sb_publishable_...`) oppure chiave pubblica **anon** legacy (`eyJ...`)
     - **Secret key** (`sb_secret_...`) oppure chiave **service_role** legacy (`eyJ...`)
   - Non scrivere mai la Secret key / `service_role` in `docs/` e non committarla mai su Git.

5. **Esegui lo script live di verifica del blocco credenziali (8 controlli)**
   - Dalla cartella principale del repository, lancia il comando passando le variabili d'ambiente solo per questa esecuzione:
     ```bash
     SUPABASE_URL="https://<project-ref>.supabase.co" \
     SUPABASE_PUBLIC_KEY="<publishable-or-anon-key>" \
     SUPABASE_SECRET_KEY="<secret-or-service-role-key>" \
     node scripts/test-credential-lock.mjs
     ```
   - Verifica che l'output termini con `Result: ALL 8 CHECKS PASSED` (codice di uscita `0`). Lo script elimina sempre l'utente di test temporaneo nel blocco `finally`.

---

## Passo 1: Eseguire le 7 migrazioni SQL nell'ordine esatto

Tutte le migrazioni sono idempotenti. Eseguile **nell'ordine esatto** nel **SQL Editor** di Supabase (copia/incolla ogni file e clicca su **Run**), oppure tramite `npx supabase db push` dopo aver collegato il progetto al Passo 3. *(Se avevi già applicato le migrazioni precedenti, esegui solo le nuove migrazioni successive, senza riscrivere quelle già eseguite.)*

1. `supabase/migrations/202612050001_foundation_and_auth.sql` — Grant temporanei e trigger del blocco credenziali in schema `private`, RPC `admin_*`, tabella `public.profiles` (indice per amministratore unico, `handle_new_auth_user` con ruolo predefinito `'member'`), funzioni `is_active_user()` e `is_admin()`, policy RLS sui profili.
2. `supabase/migrations/202612050002_events_docs_payments.sql` — Tabelle `events`, `event_members`, `document_requirements`, `document_uploads`, `payments`, trigger di sincronizzazione pagamenti e controllo stati/timestamp, trigger di validazione upload (limite 10 MB), RPC `admin_storage_summary()` e policy RLS a privilegio minimo.
3. `supabase/migrations/202612050003_storage_bucket_and_policies.sql` — Bucket Storage privato `event-documents` (`public = false`, limite **10 MB** `10485760` byte, allowlist `application/pdf`, `image/jpeg`, `image/png`), funzioni `can_access_document_object()` e `can_write_document_object()`, blocco di sovrascrittura sui documenti approvati e policy RLS su `storage.objects`.
4. `supabase/migrations/202612060001_event_date_and_payment_all.sql` — Colonne `event_date` e `event_time` (Data di svolgimento) su `public.events`, estensione dei vincoli CHECK, del trigger `guard_payment_update()` e della policy `payments_update_member` per il quarto metodo di pagamento `'all'` («Tutti i metodi accettati»).
5. `supabase/migrations/202612060002_optional_payment_channels.sql` — Rende PayPal e IBAN compilabili in modo indipendente/opzionale sugli eventi con metodo `'all'` (`events_paypal_fields` e `events_iban_fields`).
6. `supabase/migrations/202612060003_paper_documents.sql` — Supporto ai documenti consegnati in forma cartacea (`status = 'paper_delivered'`, colonne file nullable quando cartaceo, impostazione/rimozione riservata all'amministratore con registrazione di chi e quando, blocco modifiche da parte del membro e aggiornamento di `admin_storage_summary()`).
7. `supabase/migrations/202612060004_event_emails.sql` — Tabelle `event_emails` e `event_email_logs` (RLS riservato all'amministratore, blocco modifiche dopo l'invio, indice univoco parziale per invio automatico al più una volta per membro), creazione automatica delle 3 email predefinite su ogni evento (creazione, scadenza, follow-up **+24 ore dopo la scadenza**) e RPC pubblica in sola lettura `public.health_ping()`.

Se preferisci usare la CLI di Supabase invece dell'SQL Editor:

```bash
npx supabase login
npx supabase link --project-ref <project-ref>
npx supabase db push
```

---

## Passo 2: Creare l'unico utente Amministratore e promuoverne il ruolo

Group Hub consente un solo amministratore attivo (`profiles_single_admin_uidx` permette una sola riga con `role = 'admin'`).

1. Nella Dashboard di Supabase apri **Authentication** -> **Users**.
2. Clicca su **Add user** -> **Create new user**.
3. Inserisci l'email dell'amministratore e una password robusta, assicurati che **Auto Confirm User** sia selezionato e clicca su **Create user**.
4. Apri **SQL Editor** ed esegui esattamente la query seguente (sostituendo `'Nome Admin'` e `'tu@esempio.it'` con il tuo nome e la tua email):

```sql
UPDATE public.profiles SET role = 'admin', full_name = 'Nome Admin' WHERE lower(email) = lower('tu@esempio.it');
```

Verifica facoltativa in SQL Editor (deve restituire 1 riga con `role = 'admin'`):

```sql
SELECT id, email, full_name, role, is_active FROM public.profiles WHERE role = 'admin';
```

---

## Passo 3: Distribuire la Edge Function `admin-members`

La Edge Function `admin-members` gestisce la creazione dei membri (generando password casuali robuste una tantum), la modifica di nome/email, il reset della password e la disattivazione/riattivazione degli account. Esegui il deploy con `--no-verify-jwt` (coerentemente con `supabase/config.toml`) perché la funzione verifica esplicitamente il JWT del chiamante e il ruolo amministratore tramite `supabaseAdmin.auth.getUser(token)` e supporta le nuove chiavi `sb_publishable_`.

Esegui dalla cartella principale del repository:

```bash
npx supabase login
npx supabase link --project-ref <project-ref>
npx supabase functions deploy admin-members --no-verify-jwt
```

`SUPABASE_URL` e `SUPABASE_SERVICE_ROLE_KEY` vengono iniettate automaticamente da Supabase.

*(Opzionale — consigliato una volta definito l'URL finale del frontend)* Limita CORS esattamente all'origine del tuo sito GitHub Pages o dominio personalizzato:

```bash
npx supabase secrets set ALLOWED_ORIGIN="https://<tua-origine-sito>"
```

Esempi di origine:
- Sito GitHub Pages di progetto: `https://<tuo-username-github>.github.io`
- Dominio personalizzato: `https://hub.tuodominio.it`

---

## Passo 4: Configurare `docs/config.js`

Apri `docs/config.js` e sostituisci solo i due valori segnaposto con il tuo **Project URL** e la tua chiave pubblica (**Publishable key** o **anon key**):

```js
export const CONFIG = {
  APP_NAME: 'Group Hub',
  SUPABASE_URL: 'https://<project-ref>.supabase.co',
  SUPABASE_PUBLIC_KEY: '<publishable-or-anon-key>',
  MAX_FILE_SIZE_BYTES: 10 * 1024 * 1024, // 10 MB
  ALLOWED_MIME_TYPES: ['application/pdf', 'image/jpeg', 'image/png'],
  DEFAULT_CURRENCY: 'EUR',
  STORAGE_BUCKET: 'event-documents',
  STORAGE_QUOTA_BYTES: 1024 * 1024 * 1024, // 1 GB Free Tier
  SIGNED_URL_TTL_SECONDS: 90,
};
```

> **Regola di sicurezza:** Inserisci in `docs/config.js` **SOLO** `SUPABASE_URL` e `SUPABASE_PUBLIC_KEY` (la chiave pubblica Publishable o `anon`). Non inserire mai `SUPABASE_SECRET_KEY` o chiavi `service_role` in `docs/` o nella cronologia Git.

Finché `docs/config.js` contiene `'YOUR_SUPABASE_URL'` o `'YOUR_SUPABASE_PUBLIC_KEY'`, il frontend mostra un avviso di configurazione senza inviare richieste API.

---

## Passo 5: Pubblicare su un repository GitHub pubblico e attivare GitHub Pages

GitHub Pages sul piano gratuito richiede un repository **pubblico**.

1. Esegui il commit del repository (inclusi `docs/.nojekyll`, `docs/config.js`, `docs/index.html`, `docs/styles.css` e `docs/js/`) e il push su `main`:
   ```bash
   git add .
   git commit -m "Deploy Group Hub"
   git push -u origin main
   ```
2. Nel tuo repository GitHub apri **Settings** -> **Pages**.
3. Alla voce **Build and deployment**:
   - **Source:** `Deploy from a branch`
   - **Branch:** `main`, cartella: `/docs`
4. Clicca su **Save** e attendi 1–2 minuti per la pubblicazione. Il sito sarà raggiungibile su `https://<tuo-username-github>.github.io/<nome-repo>/`.
5. Nella Dashboard di Supabase apri **Authentication** -> **URL Configuration** e imposta **Site URL** con il tuo URL HTTPS pubblicato.

---

## Passo 6 (Opzionale): Dominio personalizzato e DNS

### Opzione A — Sottodominio (consigliata, es. `hub.tuodominio.it`)

Presso il tuo provider DNS crea un record `CNAME`:

| Tipo | Nome / Host | Destinazione / Valore |
| :--- | :--- | :--- |
| `CNAME` | `hub` | `<tuo-username-github>.github.io` |

### Opzione B — Dominio radice / apex (es. `tuodominio.it`)

Presso il tuo provider DNS crea quattro record `A` che puntano `@` agli indirizzi IPv4 ufficiali di GitHub Pages:

| Tipo | Nome / Host | Valore |
| :--- | :--- | :--- |
| `A` | `@` | `185.199.108.153` |
| `A` | `@` | `185.199.109.153` |
| `A` | `@` | `185.199.110.153` |
| `A` | `@` | `185.199.111.153` |

Facoltativamente aggiungi anche i quattro record IPv6 `AAAA` di GitHub:

| Tipo | Nome / Host | Valore |
| :--- | :--- | :--- |
| `AAAA` | `@` | `2606:50c0:8000::153` |
| `AAAA` | `@` | `2606:50c0:8001::153` |
| `AAAA` | `@` | `2606:50c0:8002::153` |
| `AAAA` | `@` | `2606:50c0:8003::153` |

### Collegare il dominio in GitHub Pages e Supabase

1. Nel repository GitHub vai su **Settings** -> **Pages** -> **Custom domain**, inserisci `hub.tuodominio.it` (oppure `tuodominio.it`) e clicca su **Save** (GitHub crea automaticamente il file `docs/CNAME`).
2. Attendi la propagazione DNS e l'emissione automatica del certificato TLS Let's Encrypt (di solito pochi minuti, fino a 24 ore), quindi attiva **Enforce HTTPS**.
3. Aggiorna in Supabase Dashboard -> **Authentication** -> **URL Configuration** -> **Site URL** il valore con `https://hub.tuodominio.it` (oppure `https://tuodominio.it`).
4. Se hai configurato `ALLOWED_ORIGIN` al Passo 3, aggiornalo con la nuova origine del dominio personalizzato (`npx supabase secrets set ALLOWED_ORIGIN="https://hub.tuodominio.it"`).

---

## Passo 7: Email automatiche (Gmail + App Password a 16 caratteri), scheduler `pg_cron` e keep-alive

Questo passo configura l'invio gratuito delle 3 email automatiche per evento (**Creazione**, **Scadenza** e **Follow-up a +24 ore dopo la scadenza** per i soli membri attivi assegnati) tramite il tuo account Gmail personale su porta SMTP **465 (TLS implicito)**.

### 7.1 Attiva la Verifica in due passaggi su Gmail e genera l'App Password a 16 caratteri

1. Accedi al tuo account Google su [myaccount.google.com/security](https://myaccount.google.com/security).
2. Nella sezione **Come accedi a Google**, attiva **Verifica in due passaggi** se non è già attiva.
3. Torna in **Sicurezza** -> **Verifica in due passaggi** -> scorri in fondo fino a **Password per le app** (oppure visita [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords)).
4. Inserisci un nome per l'app (es. `Group Hub`) e clicca su **Crea**.
5. Google mostra una password casuale di **16 caratteri** (es. `abcd efgh ijkl mnop`). Copiala in un posto sicuro: **non committarla mai su Git** e non inserirla in `docs/` o nel database.

### 7.2 Salva i segreti SOLO su Supabase (mai nel repository)

1. Genera un segreto casuale per autorizzare le chiamate dello scheduler `pg_cron` verso la Edge Function:
   ```bash
   openssl rand -hex 32
   ```
   Annota temporaneamente il valore generato (`<EMAIL_CRON_SECRET>`): ti servirà anche al punto 7.5 nello SQL Editor (senza salvarlo nei file del repository).
2. Imposta i segreti nella Dashboard/CLI di Supabase (sostituendo con i tuoi valori reali; `SITE_URL` è l'URL pubblico HTTPS del tuo sito GitHub Pages o dominio personalizzato):
   ```bash
   npx supabase secrets set \
     GMAIL_USER="tua.email@gmail.com" \
     GMAIL_APP_PASSWORD="abcdefghijklmnop" \
     EMAIL_CRON_SECRET="<EMAIL_CRON_SECRET>" \
     SITE_URL="https://<tuo-username-github>.github.io/<nome-repo>/"
   ```
   *(Puoi copiare l'App Password con o senza spazi: la funzione rimuove automaticamente gli spazi prima dell'autenticazione SMTP e non registra mai credenziali nei log o negli errori.)*

### 7.3 Distribuisci la Edge Function `send-event-emails`

Assicurati di aver prima eseguito la migrazione 7 (`202612060004_event_emails.sql` del Passo 1), quindi esegui il deploy dalla cartella del repository:

```bash
npx supabase functions deploy send-event-emails --no-verify-jwt
```

> Il flag `--no-verify-jwt` è intenzionale (coerente con `supabase/config.toml`) perché l'autenticazione viene verificata lato server dentro la funzione: `x-cron-secret` a tempo costante per lo scheduler oppure JWT verificato + profilo admin attivo per gli invii dal pannello.

### 7.4 TEST OBBLIGATORIO LIVE SU PORTA 465 (dalla funzione deployata, NON in locale)

> **Avviso importante:** Supabase Edge Functions blocca il traffico SMTP in uscita sulle porte 25 e 587. Esegui **questo test dalla funzione appena deployata** PRIMA di abilitare `pg_cron`:

```bash
curl -i -X POST "https://<project-ref>.supabase.co/functions/v1/send-event-emails" \
  -H "apikey: <publishable-or-anon-key>" \
  -H "x-cron-secret: <EMAIL_CRON_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{"action":"test_smtp","to":"tua.email@gmail.com"}'
```

- **Se risponde `HTTP 200` con `{"ok":true,"host":"smtp.gmail.com","port":465,...}`** e ricevi l'email di prova (controlla anche la cartella Spam al primo invio): la porta **465** è raggiungibile — procedi pure con il punto **7.5**.
- **Se la chiamata va in timeout, restituisce errore `HTTP 502` o la porta 465 risulta bloccata/inaffidabile:** **FERMATI QUI**, non attivare ancora lo scheduler e riporta il messaggio di errore esatto per decidere se passare al fallback via HTTPS (Google Apps Script).

### 7.5 Abilita lo scheduler gratuito (`pg_cron` + `pg_net` + Vault)

1. Apri `supabase/spikes/01_email_cron_setup.sql` **solo in locale / negli appunti** (non committare i segreti sostituiti nel repository!).
2. Copia il contenuto nel **SQL Editor** di Supabase, sostituisci `<PROJECT_REF>` con il riferimento del tuo progetto (`https://<project-ref>.supabase.co`) e `<EMAIL_CRON_SECRET>` con lo stesso segreto salvato al punto 7.2, poi clicca su **Run**.
3. Verifica nella risposta SQL che risultino attivi due job (`active = true`):
   - `group-hub-send-due-emails` (`*/5 * * * *` — controlla ogni 5 minuti in UTC le email dovute e gestisce fino a 3 tentativi in caso di errore temporaneo);
   - `group-hub-cleanup-cron-history` (`0 3 * * 0` — pulisce ogni settimana i log `cron.job_run_details` più vecchi di 7 giorni per non riempire i 500 MB del piano Free).

**Limiti verificati dello scheduler gratuito:**
- `pg_cron`, `pg_net` e Vault sono disponibili sul piano **Supabase Free (0 €)**.
- Tutti i cron girano in **UTC** con granularità di **5 minuti** (`*/5 * * * *`), quindi le email programmate partono con uno scarto di 0–5 minuti rispetto all'orario impostato.
- Per rispettare il limite giornaliero degli account Gmail gratuiti (~500 destinatari/giorno), `send-event-emails` applica una pausa tra gli invii (~350 ms) e blocca nuovi invii se nelle ultime 24 ore risultano già spedite **450 email**, mostrando l'avviso chiaro nella scheda dell'evento.

### 7.6 Keep-alive anti-pausa dopo 7 giorni (`.github/workflows/keepalive.yml`)

- Un progetto Supabase Free che entra in pausa dopo 7 giorni di inattività **non esegue più `pg_cron` né invia email**, e gli job interni `pg_cron` da soli non garantiscono che il progetto resti sveglio.
- Il workflow GitHub Actions [`.github/workflows/keepalive.yml`](.github/workflows/keepalive.yml) effettua automaticamente ogni **3 giorni** (`0 8 */3 * *`) una chiamata pubblica in sola lettura `POST /rest/v1/rpc/health_ping` usando **unicamente** URL e chiave pubblica letti da `docs/config.js` (nessun segreto in GitHub Actions).
- Verifica su GitHub in **Settings -> Actions -> General** che i workflow siano abilitati e fai un primo test dalla scheda **Actions -> Supabase Keep-Alive -> Run workflow**.
- **Nota operativa importante:** GitHub disattiva automaticamente i workflow pianificati (`schedule`) se un repository resta **60 giorni consecutivi senza commit**. In tal caso GitHub invia un'email di notifica e puoi riattivare il workflow con un clic dalla scheda **Actions** (oppure fare un piccolo commit).

---

## Passo 8: Verifica live RLS, cambio password Admin di emergenza e pausa di 7 giorni

### 1. Eseguire lo script live di verifica RLS, Storage ed Email (17 controlli)

Esegui dalla cartella principale del repository con variabili d'ambiente temporanee inline:

```bash
SUPABASE_URL="https://<project-ref>.supabase.co" \
SUPABASE_PUBLIC_KEY="<publishable-or-anon-key>" \
SUPABASE_SECRET_KEY="<secret-or-service-role-key>" \
ADMIN_EMAIL="<admin-email>" \
ADMIN_PASSWORD="<admin-password>" \
node scripts/verify-rls.mjs
```

- **`ADMIN_EMAIL` e `ADMIN_PASSWORD` sono facoltative.** Poiché `profiles_single_admin_uidx` impone un solo account amministratore, se l'amministratore del Passo 2 esiste già e ometti `ADMIN_EMAIL` / `ADMIN_PASSWORD`, il controllo `10a` salta in modo pulito le asserzioni di lettura/scrittura con JWT Admin, mentre vengono comunque eseguiti tutti i controlli su utenti anonimi, isolamento tra membri, validazione MIME/percorsi Storage, blocco di sovrascrittura dei file approvati, blocco delle tabelle email (`event_emails`/`event_email_logs`), `health_ping()`, disattivazione immediata dei membri e Edge Function `admin-members` + `send-event-emails`, con pulizia garantita nel blocco `finally`.
- Passa `ADMIN_EMAIL` e `ADMIN_PASSWORD` se desideri che il controllo `10a` verifichi attivamente anche approvazione documenti e conferma pagamenti con JWT Admin su un evento di test temporaneo.
- Risultato atteso: codice di uscita `0` e `ALL ... ACTIVE CHECKS PASSED`.

### 2. Cambio password di emergenza dell'Amministratore (break-glass)

Poiché il trigger `tr_enforce_auth_users_credential_lock` blocca qualsiasi modifica non autorizzata di `encrypted_password` su `auth.users` (anche dalla Dashboard Auth di Supabase), se l'Amministratore dovesse cambiare la propria password:

1. Recupera l'UUID dell'amministratore in **Authentication -> Users** oppure esegui in **SQL Editor**:
   ```sql
   SELECT id, email FROM public.profiles WHERE role = 'admin';
   ```
2. Concedi una finestra temporanea (massimo 60 secondi) di modifica credenziali in **SQL Editor**:
   ```sql
   SELECT public.admin_grant_credential_change('<admin-user-uuid>', 60);
   ```
3. Entro 60 secondi aggiorna la password dell'Amministratore in Supabase Dashboard -> **Authentication** -> **Users**.
4. Revoca immediatamente il permesso in **SQL Editor**:
   ```sql
   SELECT public.admin_clear_credential_change('<admin-user-uuid>');
   ```
   *(Opzionale)* Per revocare subito anche tutti i refresh token e le sessioni esistenti di quell'utente:
   ```sql
   SELECT public.admin_revoke_user_sessions('<admin-user-uuid>');
   ```

### 3. Ripristino dopo la pausa di 7 giorni e backup (piano Supabase Free)

- **Ripristinare un progetto in pausa:** I progetti Supabase sul piano gratuito entrano automaticamente in pausa dopo 7 giorni senza traffico (tutti i dati del database e i file su Storage restano intatti). Quando il progetto è in pausa, Group Hub mostra un banner chiaro in italiano invitando l'utente a chiedere all'amministratore di riattivare il servizio e riprovare. Apri il progetto nella Dashboard di Supabase, clicca su **Restore project**, attendi 1–2 minuti il ripristino e clicca su **Riprova** in Group Hub.
- **Backup CSV periodici:** Il piano Supabase Free non include backup giornalieri automatici. Usa regolarmente il pulsante **Esporta CSV pagamenti** nella pagina di dettaglio di ogni evento per conservare copie locali leggere dello stato dei pagamenti.
