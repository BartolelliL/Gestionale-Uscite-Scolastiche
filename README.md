# Group Hub

**Group Hub** è un portale privato a costo 0 e autogestibile per coordinare un gruppo con un unico amministratore e i relativi membri. Permette di gestire gli eventi assegnati (con data di svolgimento e scadenza), il caricamento dei documenti richiesti (digitali o consegnati in forma cartacea, con approvazione/rifiuto e archiviazione privata), i pagamenti (PayPal.me, bonifico IBAN, pagamento fisico/in contanti o tutti i metodi insieme) con esportazione CSV e le **email automatiche** via Gmail SMTP porta 465.

## Panoramica dell'architettura

- **Frontend (`docs/`):** HTML5 statico senza fase di build, CSS3 mobile-first e moduli ES nativi ospitati su **GitHub Pages** (`docs/.nojekyll` + routing basato su hash `#/...` affinché il ricaricamento della pagina non generi mai errori 404). Unica dipendenza runtime da CDN (`@supabase/supabase-js@2.120.0` via jsDelivr ESM). Tutto il DOM dinamico è costruito tramite helper sicuri (`textContent`, listener espliciti, `sanitizeHref`, zero `innerHTML`, zero `style=` inline), protetti da una Content Security Policy rigorosa in `docs/index.html`. L'interfaccia è interamente in italiano (`it-IT`, fuso orario `Europe/Rome`).
- **Backend (Supabase Free):**
  - **Postgres + RLS:** Row-Level Security a privilegio minimo su `profiles`, `events`, `event_members`, `document_requirements`, `document_uploads`, `payments`, `event_emails` e `event_email_logs`, con accesso `anon` completamente bloccato sui dati (esposta solo la RPC pubblica `health_ping()` in sola lettura) e trigger lato server che impongono limiti di caricamento, immutabilità delle email già inviate, garanzia at-most-once degli invii automatici e transizioni di stato dei pagamenti.
  - **Auth e blocco credenziali:** Registrazione pubblica disabilitata; trigger lato server su `auth.users` e `auth.one_time_tokens` bloccano direttamente sulle API Auth qualsiasi tentativo dei membri di cambiare password o email oppure avviare il recupero password.
  - **Storage privato:** Bucket non pubblico `event-documents` con limite di **10 MB** per file, allowlist MIME ristretta a `application/pdf`, `image/jpeg` e `image/png`, validazione contro path traversal e controllo UUID, blocco di sovrascrittura sui documenti approvati e URL firmati validi 90 secondi.
  - **Edge Functions (`admin-members` e `send-event-emails`):** Usano `SUPABASE_SERVICE_ROLE_KEY` e i segreti Gmail/Cron esclusivamente lato server (`GMAIL_USER`, `GMAIL_APP_PASSWORD`, `EMAIL_CRON_SECRET`, `SITE_URL`) per gestire membri e inviare email automatiche via Gmail SMTP su porta 465 (TLS implicito). Supportano sia le nuove chiavi `sb_publishable_`/`sb_secret_` sia le chiavi JWT legacy.
  - **Scheduler & Keep-Alive (0 €):** `pg_cron` + `pg_net` + Supabase Vault eseguono `process_due` ogni 5 minuti in UTC; il workflow GitHub Actions [`.github/workflows/keepalive.yml`](.github/workflows/keepalive.yml) chiama ogni 3 giorni `health_ping()` con sola chiave pubblica per ridurre il rischio di pausa dopo 7 giorni di inattività.

## Limiti del piano gratuito e conseguenze pratiche (0 € / senza carta di credito)

| Componente | Servizio | Limiti verificati del piano gratuito | Conseguenza pratica |
| :--- | :--- | :--- | :--- |
| Frontend | GitHub Pages (Free) | Richiede repository pubblico; limite 1 GB per repository/sito; 100 GB/mese di banda (soft); dominio personalizzato gratuito (`CNAME` / `A`+`AAAA`) + HTTPS automatico Let's Encrypt. | Tutti i file in `docs/` (inclusi `SUPABASE_URL` e `SUPABASE_PUBLIC_KEY` in `docs/config.js`) sono pubblici. Nel repository non deve mai entrare alcun segreto; la sicurezza si basa esclusivamente su Postgres RLS, Storage RLS e sulla Edge Function `admin-members`. |
| Backend | Supabase (Free) | 2 progetti attivi; database Postgres da 500 MB; **1 GB di spazio totale per file** (limite piattaforma 50 MB/oggetto); **5 GB/mese di traffico in uscita non in cache** (+ 5 GB in cache); 500.000 invocazioni Edge Function/mese; 50.000 MAU/mese; rate limit IP integrati su Auth (`150 req / 5 min` token, `30 req / 5 min` signup/recover); log conservati 1 giorno; nessun backup giornaliero automatico; **pausa automatica dopo 7 giorni di inattività**. | I dati relazionali occupano meno di 5 MB. Spazio Storage (1 GB) e traffico in uscita (5 GB/mese) sono i vincoli principali, mitigati dal **limite di 10 MB per file**, dalla allowlist PDF/JPG/PNG, dalla barra quota Storage per l'amministratore e dalla possibilità di eliminare file per liberare spazio. **La pausa dopo 7 giorni è accettata così com'è**: l'app mostra un avviso chiaro con il pulsante Riprova. L'amministratore dovrebbe esportare periodicamente i CSV dei pagamenti. |

## Scelte progettuali e perimetro attuale

- **Limite file 10 MB e formati consentiti:** I documenti sono limitati a `10485760` byte (10 MB) e ristretti ai formati `application/pdf`, `image/jpeg` e `image/png` (controllati sia lato client sia lato server su Storage e trigger DB).
- **Amministratore unico:** Imposto a livello di database tramite l'indice unico parziale `profiles_single_admin_uidx` (`WHERE role = 'admin'`). Solo l'amministratore può creare membri, gestire eventi, approvare/rifiutare/eliminare documenti, confermare/ripristinare pagamenti ed esportare CSV.
- **Gestione degli account:** I membri ricevono credenziali generate una sola volta dall'amministratore (Edge Function `admin-members`) e non possono registrarsi autonomamente, cambiare password o email né richiedere il recupero password.
- **Data di svolgimento e scadenza:** Ogni evento distingue la **Data di svolgimento** (con orario opzionale) dalla **Scadenza** per documenti e pagamenti, impedendo di salvare una data di svolgimento precedente alla scadenza senza conferma esplicita dell'amministratore.
- **Pagamenti (valuta predefinita `EUR`):** Valuta configurabile (predefinita `EUR`) e quattro metodi supportati quando il pagamento è attivo (`paypal`, `iban`, `physical`, `all`). Con «Tutti i metodi accettati» (`all`) l'amministratore può compilare PayPal.me e/o IBAN in modo indipendente (accettando anche link completi `https://paypal.me/...`): il membro vede il redirect **Paga con PayPal** e/o il pulsante **Copia IBAN** solo per i canali inseriti, oltre al pagamento di persona. I membri possono cliccare **"Ho pagato"** su eventi PayPal, IBAN o Tutti i metodi per passare da `to_pay` a `pending`; solo l'amministratore può confermare `paid` o riportare lo stato a `to_pay`.
- **Documenti cartacei e regola di partecipazione:** Oltre al caricamento digitale, l'amministratore può segnare un documento richiesto come **Consegnato in forma cartacea** (`paper_delivered`, registrando autore e data/ora) oppure rimuovere tale stato. I documenti `uploaded`, `approved` e `paper_delivered` soddisfano il requisito; il modulo unico [participation.js](docs/js/participation.js) determina lo stato **Confermato** (tutti i documenti obbligatori soddisfatti e pagamento `paid` se previsto; i documenti opzionali non bloccano la partecipazione).
- **Interfaccia italiana e fuso orario:** Tutta l'interfaccia utente, i messaggi di errore, le intestazioni/etichette CSV e le date utilizzano il formato italiano (`it-IT`) e il fuso orario `Europe/Rome`.
- **Email automatiche e regola di partecipazione:** Per ogni evento vengono create 3 email configurabili dal pannello Admin (**Creazione** alla pubblicazione con opzione di invio immediato, **Scadenza** alla scadenza e **Follow-up** predefinito a **+24 ore dopo la scadenza**, tutte modificabili finché non inviate, con 2 varianti Confermato/Non confermato per Scadenza e Follow-up, 10 segnaposto, anteprima con dati di esempio, invio immediato, reinvio al singolo membro con conferma e registro invii). Lo stato **Confermato** / **Non confermato** è calcolato al momento dell'invio da [participation.js](docs/js/participation.js) (identico in Edge Function).
- **Orari e limiti Gmail:** Tutti gli orari in database e `pg_cron` usano **UTC** mentre l'interfaccia visualizza in italiano (`it-IT`) con fuso **Europe/Rome**. Le spedizioni rispettano una soglia di sicurezza di **450 destinatari / 24 ore** (con pausa tra i destinatari e max 3 tentativi automatici).
- **Pausa dopo 7 giorni & Keep-Alive:** Se il progetto Supabase Free entra in pausa dopo 7 giorni di inattività non invia email. Il workflow [`.github/workflows/keepalive.yml`](.github/workflows/keepalive.yml) invoca `health_ping()` ogni 3 giorni (nota: GitHub sospende i workflow `schedule` dopo 60 giorni senza commit); in caso di pausa l'interfaccia mostra un banner informativo in italiano con il pulsante **Riprova**.

## Struttura del repository

```text
.github/
  workflows/
    keepalive.yml
docs/
  .nojekyll
  config.js
  index.html
  styles.css
  js/
    api.js
    app.js
    csv.js
    email-templates.js
    participation.js
    payments.js
    router.js
    supabase.js
    ui.js
    utils.js
    views/
      admin-events.js
      admin-members.js
      login.js
      member-dashboard.js
scripts/
  test-credential-lock.mjs
  verify-rls.mjs
supabase/
  config.toml
  functions/
    admin-members/
      handler.js
      index.ts
    send-event-emails/
      handler.js
      index.ts
      participation.js
      smtp.js
      templates.js
  migrations/
    202612050001_foundation_and_auth.sql
    202612050002_events_docs_payments.sql
    202612050003_storage_bucket_and_policies.sql
    202612060001_event_date_and_payment_all.sql
    202612060002_optional_payment_channels.sql
    202612060003_paper_documents.sql
    202612060004_event_emails.sql
  spikes/
    00_credential_lock.sql
    00_credential_lock_teardown.sql
    01_email_cron_setup.sql
tests/
  admin-members-handler.test.mjs
  credential-lock-script.test.mjs
  document-upload.test.mjs
  event-emails.test.mjs
  events-validation.test.mjs
  participation-and-paper-docs.test.mjs
  payments-and-csv.test.mjs
  router-and-utils.test.mjs
  smtp-client.test.mjs
  verify-rls-script.test.mjs
DECISIONS.md
MANUAL.md
README.md
```

## Verifica locale

Esegui la suite automatica di test unitari e di contratto (Node.js 20+):

```bash
node --test tests/*.test.mjs
```

Verifica la sintassi dei moduli ES su tutti i file JavaScript del frontend:

```bash
for f in docs/config.js docs/js/*.js docs/js/views/*.js; do node --check "$f"; done
```

Avvia un server locale per visualizzare in anteprima la SPA statica in `docs/` (ad esempio con `npx serve docs` oppure `python3 -m http.server 8080 -d docs` — nota: `docs/config.js` deve puntare all'URL e alla chiave pubblica del tuo progetto Supabase per effettuare l'accesso; altrimenti viene mostrato l'avviso di configurazione).

## Documentazione e verifica live

- **[MANUAL.md](./MANUAL.md):** Guida passo-passo per configurare Supabase, applicare le migrazioni, distribuire la Edge Function, attivare GitHub Pages e dominio personalizzato, eseguire le verifiche live del blocco credenziali (`scripts/test-credential-lock.mjs`) e dell'isolamento RLS/Storage (`scripts/verify-rls.mjs`), cambiare la password Admin di emergenza e gestire la pausa di 7 giorni.
- **[DECISIONS.md](./DECISIONS.md):** Scelte architetturali, limiti verificati a 0 €, gestione dual-key (`sb_publishable_` / `sb_secret_` vs JWT legacy) e registro di avanzamento.

## Consigli operativi

- **Backup periodici:** Esporta regolarmente il file CSV dei pagamenti dalla pagina di dettaglio di ciascun evento (pulsante **Esporta CSV pagamenti**) per mantenere copie locali aggiornate.
- **Dominio personalizzato:** Segui il Passo 6 in [MANUAL.md](./MANUAL.md) per associare un dominio personalizzato con HTTPS forzato e aggiornare `Site URL` e `ALLOWED_ORIGIN`.
