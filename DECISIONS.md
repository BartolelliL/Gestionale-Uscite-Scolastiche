# Group Hub — Running Decisions Log

Date started: 2026-12-05

## Hosting & Free-Tier Verification ($0 / No Credit Card)

| Component | Service | Verified Free-Tier Limits | Practical Consequence |
| :--- | :--- | :--- | :--- |
| Frontend | GitHub Pages (Free) | Public repository required; 1 GB repo/site limit; 100 GB/month soft bandwidth; free custom domain (`CNAME` / `A`+`AAAA`) + automatic Let's Encrypt HTTPS. | All frontend code and `SUPABASE_URL` + public key are public. Zero secrets may ever enter the repository. Security relies strictly on Postgres RLS, Storage RLS, and Edge Functions. (Fallback: Cloudflare Pages if a private repo is later desired.) |
| Backend | Supabase (Free) | 2 active projects; 500 MB Postgres DB; 1 GB total file storage (50 MB platform max per object); 5 GB/month egress (+ 5 GB cached); 500k Edge Function invocations/month; 50k MAU/month; built-in IP rate limits on Auth (`150 req / 5 min` token, `30 req / 5 min` signup/recover); 1-day logs; no automatic daily backups; **auto-pauses after 7 days of inactivity**. | Relational data fits easily (<5 MB). Storage (1 GB) and uncached egress (5 GB/mo) are the main bottlenecks, mitigated by a 10 MB per-file cap and PDF/JPG/PNG allowlist. **7-day pause accepted as-is** (friendly UI message when unreachable; no keep-alive workflow). Admin should periodically export event payment CSVs. |

## Confirmed Product & Architecture Decisions

- **Frontend architecture:** Zero-build static HTML5 + mobile-first CSS3 + native ES modules in `docs/` with `.nojekyll` and hash-based routing (`#/...`) so refreshing on GitHub Pages never produces a 404. Single CDN dependency (`@supabase/supabase-js` v2 pinned via jsDelivr ESM).
- **File uploads:** Private Supabase Storage bucket (`event-documents`), **10 MB max per file** (updated from initial 5 MB proposal per user directive), MIME allowlist restricted to `application/pdf`, `image/jpeg`, `image/png`.
- **Payments:** Default currency `EUR` (configurable per event). Three mutually exclusive methods when payment is enabled for an event:
  - `paypal`: `paypal.me/<handle>/<amount><currency>` prefilled link + one-click copyable reference (`<Event> - <Member Name>`).
  - `iban`: account holder, IBAN, and copyable reference/causale (`<Event> - <Member Name>`).
  - `physical`: offline/cash collection; marked paid manually by admin.
  - Members may click *"I've paid"* on PayPal/IBAN events to transition `to_pay -> pending`; only the admin can mark payments `paid`.
- **Email sending:** Explicitly out of scope for this build. Schema retains canonical `profiles.email`, `events.deadline`, and normalized upload/payment statuses so reminder jobs can be added later via a standalone Edge Function without schema changes.

## Technical Decisions

### D-01: Server-Side Member Credential Lock — **VERIFIED LIVE (2026-12-05)**
- **Context:** Members must not be able to change their own password or email, nor trigger self-service password recovery, even by calling Supabase Auth endpoints directly with their session JWT.
- **Design:**
  - `private.credential_change_grants(user_id, expires_at, created_at)` holds short-lived (default 15s, max 60s) admin grants, inaccessible to `anon` and `authenticated`.
  - `BEFORE UPDATE ON auth.users` (`private.enforce_auth_users_credential_lock`) blocks any change to `encrypted_password`, `email`, or non-empty `email_change` / `email_change_token_*` / `recovery_token` / `recovery_sent_at` unless a valid unexpired grant exists for `NEW.id`.
  - `BEFORE INSERT OR UPDATE ON auth.one_time_tokens` (`private.enforce_ott_credential_lock`) blocks `recovery_token`, `email_change_token_new`, `email_change_token_current`, `reauthentication_token`, and `phone_change_token` unless a valid unexpired grant exists for `NEW.user_id`.
  - Three `SECURITY DEFINER` RPCs in `public` (`admin_grant_credential_change`, `admin_clear_credential_change`, `admin_revoke_user_sessions`) are revoked from `PUBLIC`, `anon`, and `authenticated`, granted only to `service_role`, and guarded internally.
- **Live Verification:** Passed all 8/8 checks on the live Supabase project (`scripts/test-credential-lock.mjs` against `supabase/spikes/00_credential_lock.sql`): member password change (`500`), email change (`400`), recovery (`400`), and RPC call (`403`) rejected; admin password reset (`200`), old refresh token revocation (`400`), post-clear rejection (`500`), and ungranted ban (`200`) succeeded.

### D-02: Dual Compatibility for Modern (`sb_publishable_` / `sb_secret_`) and Legacy JWT Supabase Keys
- **Context:** Newer Supabase projects issue opaque `sb_publishable_...` and `sb_secret_...` keys instead of JWT `anon` and `service_role` keys; sending an opaque `sb_secret_` key in `Authorization: Bearer` triggers `401 Invalid JWT`.
- **Decision:** Client/admin HTTP helpers send project API keys in the `apikey` header, and only attach `Authorization: Bearer` when supplying an actual JWT (a user session token or a legacy JWT API key). Edge Functions will deploy with `verify_jwt = false` and validate user JWTs explicitly via `supabaseAdmin.auth.getUser(token)`.

## Milestone Log

- **Milestone A (Auth & Member Management) — COMPLETE (2026-12-05):**
  - Implemented `supabase/migrations/202612050001_foundation_and_auth.sql` (`public.profiles`, `handle_new_auth_user` hardcoding `role = 'member'`, `is_active_user`/`is_admin` non-recursive RLS helpers, idempotent credential-lock integration), `supabase/config.toml` (`verify_jwt = false`), and `supabase/functions/admin-members/` (`generateSecurePassword` using `crypto.getRandomValues` rejection sampling, `create_member`, `update_member`, `reset_password`, `set_member_active`).
  - Implemented zero-build frontend auth, hash router, safe DOM helpers (`el()`, strict CSP, no `innerHTML`), login view, and admin member management UI in `docs/`.
  - QA & Security Review caught and resolved a frontend/backend action mismatch (`set_member_active`) and hid mutation buttons on admin/self rows; final Milestone A gate passed **33/33** unit/contract tests and Security Reviewer **PASS**.
- **Milestone B (Events) — COMPLETE (2026-12-05):**
  - Implemented `supabase/migrations/202612050002_events_docs_payments.sql` (`events`, `event_members`, `document_requirements`, `document_uploads`, `payments`, payment sync & guard triggers, upload validation trigger with 10 MB cap, `admin_storage_summary()` RPC, least-privilege RLS policies with zero `anon` access).
  - Aligned `validateEventForm` (`docs/js/utils.js`) and `api.js` / `admin-events.js` with exact DB column names and bounds (`title <= 160`, `description <= 4000`, required `deadline`, `document_requirements.name <= 160`, member diffing).
  - Milestone B gate passed **46/46** tests across `tests/admin-members-handler.test.mjs`, `tests/router-and-utils.test.mjs`, and `tests/events-validation.test.mjs`, plus Security Reviewer **PASS**.
- **Milestone C (Document Uploads & Admin Review) — COMPLETE (2026-12-05):**
  - Implemented `supabase/migrations/202612050003_storage_bucket_and_policies.sql` (private `event-documents` bucket, `public = false`, **10 MB** `10485760` limit, PDF/JPG/PNG allowlist, `can_access_document_object` & `can_write_document_object` with UUID regex validation before `::uuid` cast, approved-upload write lock, `storage.objects` RLS policies).
  - Implemented `docs/js/views/member-dashboard.js`, Storage upload/replace/orphan-cleanup + 90s signed-URL viewing (`docs/js/api.js`, `docs/js/ui.js`), and expanded `renderAdminEventDetailView` (`docs/js/views/admin-events.js`) with filtering, signed-URL preview/download, approve/reject with note, and delete.
  - Milestone C gate passed **58/58** tests (including 12 new tests in `tests/document-upload.test.mjs`), plus Security Reviewer **PASS**.
- **Milestone D (Payments, CSV Export & Live RLS Script) — COMPLETE (2026-12-05):**
  - Implemented `docs/js/payments.js` (`buildPaymentReference`, `buildPayPalUrl`, `buildPaymentInstructions`), `docs/js/csv.js` (`neutralizeCsvCell` formula-injection protection, RFC-4180 `escapeCsvField`, `buildEventPaymentsCsv`, `triggerCsvDownload`), and integrated member payment instructions / `"I've paid"` (`to_pay -> pending`) + admin `Mark Received` / `Revert to Unpaid` / `Add/Edit Note` / `Export Payments CSV` across `api.js`, `member-dashboard.js`, and `admin-events.js`.
  - Implemented `scripts/verify-rls.mjs` (12 live RLS/Storage/deactivation/Edge Function verification checks with dual-key support, token/secret redaction, `profiles_single_admin_uidx` compatibility via optional `ADMIN_EMAIL`/`ADMIN_PASSWORD`, and guaranteed `finally` cleanup).
  - Milestone D gate passed **71/71** tests (including 6 new tests in `tests/payments-and-csv.test.mjs` and 7 mock integration tests in `tests/verify-rls-script.test.mjs`), plus Security Reviewer **PASS**.
- **Milestone E (Polish, Documentation & Final QA) — COMPLETE (2026-12-05):**
  - Polished mobile-first overflow handling (`docs/styles.css`), paused/error retry flows (`docs/js/ui.js`, `docs/js/app.js`, `docs/js/views/login.js`), and load-failure empty-state guards (`admin-members.js`, `admin-events.js`, `member-dashboard.js`).
  - Finalized `MANUAL.md` (Steps 0–7) and created `README.md`.
  - Final gate passed **23/23** `node --check` syntax checks, **71/71** in-process `node --test` assertions (6 files), **6/6** `tests/credential-lock-script.test.mjs` loopback mock server assertions (run with `BypassSandbox: true`), full secret/CSP/XSS scan **PASS**, and final Security Reviewer **PASS**.
