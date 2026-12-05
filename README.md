# Group Hub
cli_leonardobartolelli@Mac.wind3.hub_1796500051
**Group Hub** is a $0-cost, self-hostable group coordination portal for one administrator and group members. It tracks event assignments, required document uploads (with admin approval/rejection and private file access), and event payments (PayPal.me, IBAN bank transfer, or physical/cash) with CSV export.

## Architecture Overview

- **Frontend (`docs/`):** Zero-build static HTML5, mobile-first CSS3, and native ES modules hosted on **GitHub Pages** (`docs/.nojekyll` + hash routing `#/...` so refreshes never 404). Single runtime CDN dependency (`@supabase/supabase-js@2.120.0` via jsDelivr ESM). All dynamic DOM is built via safe element helpers (`textContent`, explicit event listeners, `sanitizeHref`, zero `innerHTML`, zero inline `style=`), protected by a strict Content Security Policy in `docs/index.html`.
- **Backend (Supabase Free):**
  - **Postgres + RLS:** Least-privilege Row-Level Security across `profiles`, `events`, `event_members`, `document_requirements`, `document_uploads`, and `payments`, with zero `anon` read/write access and server-side triggers enforcing upload limits and payment state transitions.
  - **Auth & Credential Lock:** Public self-signups disabled; server-side triggers on `auth.users` and `auth.one_time_tokens` block member self-service password/email changes and recovery calls directly at the Auth API.
  - **Private Storage:** Non-public `event-documents` bucket enforcing a **10 MB** per-file limit, `application/pdf` / `image/jpeg` / `image/png` MIME allowlist, path-traversal/UUID validation, approved-document overwrite locking, and 90-second signed URLs.
  - **Edge Function (`admin-members`):** Uses `SUPABASE_SERVICE_ROLE_KEY` exclusively server-side to create members with CSPRNG passwords, update member details, reset passwords (with session revocation), and deactivate/reactivate accounts. Supports both modern `sb_publishable_`/`sb_secret_` and legacy JWT keys.

## Free-Tier Limits & Practical Consequences ($0 / No Credit Card)

| Component | Service | Verified Free-Tier Limits | Practical Consequence |
| :--- | :--- | :--- | :--- |
| Frontend | GitHub Pages (Free) | Public repository required; 1 GB repo/site limit; 100 GB/month soft bandwidth; free custom domain (`CNAME` / `A`+`AAAA`) + automatic Let's Encrypt HTTPS. | All files in `docs/` (including `SUPABASE_URL` and `SUPABASE_PUBLIC_KEY` in `docs/config.js`) are public. Zero secrets may enter the repo; security relies strictly on Postgres RLS, Storage RLS, and the `admin-members` Edge Function. |
| Backend | Supabase (Free) | 2 active projects; 500 MB Postgres DB; **1 GB total file storage** (50 MB platform max/object); **5 GB/month uncached egress** (+ 5 GB cached); 500k Edge Function invocations/month; 50k MAU/month; built-in IP Auth rate limits (`150 req / 5 min` token, `30 req / 5 min` signup/recover); 1-day logs; no automatic daily backups; **auto-pauses after 7 days of inactivity**. | Relational data fits well under 5 MB. Storage (1 GB) and egress (5 GB/mo) are the main constraints, mitigated by a **10 MB per-file cap** and PDF/JPG/PNG allowlist (plus admin storage quota bar & delete-to-free-space). **7-day pause is accepted as-is** (no keep-alive cron; app shows a calm paused banner with Retry). Admin should periodically export event payment CSVs. |

## Assumptions & Scope Decisions

- **10 MB Upload Cap & Allowlist:** Document uploads are capped at `10485760` bytes (10 MB) and restricted to `application/pdf`, `image/jpeg`, and `image/png` (both client-side and server-side in Storage + DB triggers).
- **Single Admin:** Enforced at the database layer via `profiles_single_admin_uidx` (`WHERE role = 'admin'`). Only the admin can create members, manage events, approve/reject/delete documents, confirm/revert payments, and export CSVs.
- **Account Management:** Members receive credentials generated once by the admin (`admin-members` Edge Function) and cannot sign up, change passwords/emails, or trigger forgot-password recovery.
- **Payments (`EUR` Default):** Configurable currency (defaults to `EUR`) and three mutually exclusive methods when enabled (`paypal`, `iban`, `physical`). PayPal generates prefilled `paypal.me/<handle>/<amount><currency>` links plus a copyable reference (`<Prefix or Event> - <Member Name>`). Members can click **"I've paid"** on PayPal/IBAN events to transition `to_pay -> pending`; only the admin can confirm `paid` or revert to `to_pay`.
- **Email Out of Scope:** Email notifications/reminders are intentionally excluded from this release; the schema retains `profiles.email`, `events.deadline`, and normalized upload/payment statuses for future additions.
- **7-Day Pause Accepted:** If Supabase Free pauses after 7 days of inactivity, the UI surfaces a calm banner with a **Retry** action until the admin restores the project from the Supabase Dashboard.

## Repository Layout

```text
docs/
  .nojekyll
  config.js
  index.html
  styles.css
  js/
    api.js
    app.js
    csv.js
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
  migrations/
    202612050001_foundation_and_auth.sql
    202612050002_events_docs_payments.sql
    202612050003_storage_bucket_and_policies.sql
  spikes/
    00_credential_lock.sql
    00_credential_lock_teardown.sql
tests/
  admin-members-handler.test.mjs
  credential-lock-script.test.mjs
  document-upload.test.mjs
  events-validation.test.mjs
  payments-and-csv.test.mjs
  router-and-utils.test.mjs
  verify-rls-script.test.mjs
DECISIONS.md
MANUAL.md
README.md
```

## Local Verification

Run the automated unit and contract test suite (Node.js 20+):

```bash
node --test tests/*.test.mjs
```

Verify ES module syntax across all frontend JavaScript files:

```bash
for f in docs/config.js docs/js/*.js docs/js/views/*.js; do node --check "$f"; done
```

Serve `docs/` locally to preview the static SPA (for example with `npx serve docs` or `python3 -m http.server 8080 -d docs` — note `docs/config.js` must point to your Supabase URL and public key to sign in, otherwise the setup notice renders cleanly).

## Documentation & Live Verification

- **[MANUAL.md](./MANUAL.md):** Step-by-step setup, migrations, Edge Function deployment, GitHub Pages + custom DNS setup, live credential-lock (`scripts/test-credential-lock.mjs`) & live RLS/Storage (`scripts/verify-rls.mjs`) verification commands, break-glass admin password reset, and 7-day pause recovery.
- **[DECISIONS.md](./DECISIONS.md):** Architecture choices, verified $0 limits, dual-key handling (`sb_publishable_` / `sb_secret_` vs legacy JWTs), and milestone audit trail.

## Practical Next Steps

- **Email Reminders (Future):** Add a scheduled Supabase Edge Function + Resend or Brevo calling on existing `profiles.email`, `events.deadline`, `document_uploads.status`, and `payments.status` — zero schema rewrites required.
- **Periodic Backups:** Export event payment CSVs from the Admin Event Detail page regularly to keep offline copies.
- **Custom Domain:** Follow Step 6 in [MANUAL.md](./MANUAL.md) to bind a custom domain with enforced HTTPS and update `Site URL` + `ALLOWED_ORIGIN`.
