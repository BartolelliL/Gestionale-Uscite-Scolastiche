# Group Hub — Manual Setup & Operations Guide

This guide covers every manual step you perform outside the codebase: configuring Supabase, applying migrations, creating the single Admin account, deploying the `admin-members` Edge Function, configuring `docs/config.js`, publishing to GitHub Pages (with optional custom domain), verifying live RLS isolation, and handling break-glass Admin password changes or 7-day free-tier pauses.

---

## Step 0 (Completed / Repeatable): Create Supabase Project & Verify Live Credential Lock

This gate verifies that Supabase allows triggers on `auth.users` and `auth.one_time_tokens` and rejects member self-service password changes, email changes, and password recovery calls directly at the Auth API.

1. **Create a free Supabase account and project**
   - Go to [supabase.com](https://supabase.com/) and create a Free-tier project (**$0/month**, no credit card required).
   - Pick the region closest to your group and save the database password in your password manager.

2. **Disable public sign-ups**
   - In the Supabase Dashboard, open **Authentication** -> **Providers** -> **Email** (or **Sign In / Providers**).
   - Turn **OFF** **Allow new users to sign up** while keeping the Email provider enabled so admin-created accounts can log in.
   - Click **Save**.

3. **Run the credential-lock spike SQL**
   - Open **SQL Editor** in the Supabase Dashboard, paste the full contents of `supabase/spikes/00_credential_lock.sql`, and click **Run**.
   - *(Note: `supabase/migrations/202612050001_foundation_and_auth.sql` in Step 1 is idempotent and safely runs either on top of this spike or on a fresh project. If you ever want to remove the spike objects alone, use `supabase/spikes/00_credential_lock_teardown.sql`.)*

4. **Locate your API credentials (never commit secrets)**
   - Go to **Project Settings** -> **API Keys** (or **API**):
     - **Project URL**: `https://<project-ref>.supabase.co`
     - **Publishable key** (`sb_publishable_...`) or legacy **anon** public key (`eyJ...`)
     - **Secret key** (`sb_secret_...`) or legacy **service_role** key (`eyJ...`)
   - Never write the Secret / `service_role` key into `docs/` or commit it to Git.

5. **Run the 8-check live credential-lock script**
   - Run with temporary inline environment variables from the repository root:
     ```bash
     SUPABASE_URL="https://<project-ref>.supabase.co" \
     SUPABASE_PUBLIC_KEY="<publishable-or-anon-key>" \
     SUPABASE_SECRET_KEY="<secret-or-service-role-key>" \
     node scripts/test-credential-lock.mjs
     ```
   - Confirm `Result: ALL 8 CHECKS PASSED` (exit code `0`). The script always deletes its disposable test user in `finally`.

---

## Step 1: Run the 3 SQL Migrations in Exact Order

All migrations are idempotent. Run them **in exact order** in the Supabase **SQL Editor** (copy/paste each file and click **Run**), or via `npx supabase db push` after linking your project in Step 3:

1. `supabase/migrations/202612050001_foundation_and_auth.sql` — Private credential-lock grants & triggers, `admin_*` RPCs, `public.profiles` (single-admin index, `handle_new_auth_user` defaulting to `'member'`), `is_active_user()`, `is_admin()`, and profile RLS.
2. `supabase/migrations/202612050002_events_docs_payments.sql` — `events`, `event_members`, `document_requirements`, `document_uploads`, `payments`, payment sync & status/timestamp triggers, upload validation trigger (10 MB cap), `admin_storage_summary()`, and least-privilege RLS policies.
3. `supabase/migrations/202612050003_storage_bucket_and_policies.sql` — Private `event-documents` Storage bucket (`public = false`, **10 MB** `10485760` byte limit, `application/pdf`, `image/jpeg`, `image/png` allowlist), `can_access_document_object()`, `can_write_document_object()`, approved-upload write lock, and `storage.objects` RLS policies.

If using the Supabase CLI instead of the SQL Editor:

```bash
npx supabase login
npx supabase link --project-ref <project-ref>
npx supabase db push
```

---

## Step 2: Create the Single Admin User & Promote Role

Group Hub enforces a single active admin (`profiles_single_admin_uidx` allows only one row with `role = 'admin'`).

1. Open Supabase Dashboard -> **Authentication** -> **Users**.
2. Click **Add user** -> **Create new user**.
3. Enter your admin email and a strong password, make sure **Auto Confirm User** is checked, and click **Create user**.
4. Open **SQL Editor** and run the exact SQL below (replacing `'Admin Name'` and `'you@example.com'` with your name and admin email):

```sql
UPDATE public.profiles SET role = 'admin', full_name = 'Admin Name' WHERE lower(email) = lower('you@example.com');
```

Optional sanity check in SQL Editor (should return 1 row with `role = 'admin'`):

```sql
SELECT id, email, full_name, role, is_active FROM public.profiles WHERE role = 'admin';
```

---

## Step 3: Deploy the `admin-members` Edge Function

The `admin-members` Edge Function handles member creation (generating strong random one-time passwords), editing member name/email, password resets, and deactivation/reactivation. Deploy with `--no-verify-jwt` (matching `supabase/config.toml`) because the function validates the caller's JWT and admin role explicitly via `supabaseAdmin.auth.getUser(token)` and supports modern `sb_publishable_` keys.

Run from the repository root:

```bash
npx supabase login
npx supabase link --project-ref <project-ref>
npx supabase functions deploy admin-members --no-verify-jwt
```

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically by Supabase.

*(Optional — recommended once your frontend URL is final)* Lock CORS to your exact GitHub Pages or custom domain origin:

```bash
npx supabase secrets set ALLOWED_ORIGIN="https://<your-site-origin>"
```

Example origins:
- GitHub Pages project site: `https://<your-github-username>.github.io`
- Custom domain: `https://hub.yourdomain.com`

---

## Step 4: Configure `docs/config.js`

Open `docs/config.js` and replace only the two placeholder values with your Supabase **Project URL** and **Publishable / anon public key**:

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

> **Security rule:** Store **ONLY** `SUPABASE_URL` and `SUPABASE_PUBLIC_KEY` (the public Publishable or `anon` key) in `docs/config.js`. Never place `SUPABASE_SECRET_KEY` or `service_role` keys anywhere under `docs/` or in Git history.

While `docs/config.js` still holds `'YOUR_SUPABASE_URL'` or `'YOUR_SUPABASE_PUBLIC_KEY'`, the frontend renders a calm setup notice instead of attempting API requests.

---

## Step 5: Push to a Public GitHub Repo & Enable GitHub Pages

GitHub Pages Free requires a **public** repository.

1. Commit your repository (including `docs/.nojekyll`, `docs/config.js`, `docs/index.html`, `docs/styles.css`, and `docs/js/`) and push to `main`:
   ```bash
   git add .
   git commit -m "Deploy Group Hub"
   git push -u origin main
   ```
2. In your GitHub repository, open **Settings** -> **Pages**.
3. Under **Build and deployment**:
   - **Source:** `Deploy from a branch`
   - **Branch:** `main`, folder: `/docs`
4. Click **Save** and wait 1–2 minutes for the Pages build to finish. Your site will be live at `https://<your-github-username>.github.io/<your-repo-name>/`.
5. In Supabase Dashboard -> **Authentication** -> **URL Configuration**, set **Site URL** to your live HTTPS URL.

---

## Step 6 (Optional): Custom Domain & DNS

### Option A — Subdomain (recommended, e.g. `hub.yourdomain.com`)

At your DNS provider, create one `CNAME` record:

| Type | Name / Host | Target / Value |
| :--- | :--- | :--- |
| `CNAME` | `hub` | `<your-github-username>.github.io` |

### Option B — Apex domain (e.g. `yourdomain.com`)

At your DNS provider, create four `A` records pointing `@` to GitHub Pages' official IPv4 addresses:

| Type | Name / Host | Value |
| :--- | :--- | :--- |
| `A` | `@` | `185.199.108.153` |
| `A` | `@` | `185.199.109.153` |
| `A` | `@` | `185.199.110.153` |
| `A` | `@` | `185.199.111.153` |

Optionally also add GitHub's four IPv6 `AAAA` records:

| Type | Name / Host | Value |
| :--- | :--- | :--- |
| `AAAA` | `@` | `2606:50c0:8000::153` |
| `AAAA` | `@` | `2606:50c0:8001::153` |
| `AAAA` | `@` | `2606:50c0:8002::153` |
| `AAAA` | `@` | `2606:50c0:8003::153` |

### Bind the Domain in GitHub Pages & Supabase

1. In GitHub repository **Settings** -> **Pages** -> **Custom domain**, enter `hub.yourdomain.com` (or `yourdomain.com`) and click **Save** (GitHub commits `docs/CNAME` automatically).
2. Wait for DNS propagation and automatic Let's Encrypt TLS certificate provisioning (usually a few minutes, up to 24 hours), then check **Enforce HTTPS**.
3. Update Supabase Dashboard -> **Authentication** -> **URL Configuration** -> **Site URL** to `https://hub.yourdomain.com` (or `https://yourdomain.com`).
4. If you configured `ALLOWED_ORIGIN` in Step 3, update it to match the new custom domain origin (`npx supabase secrets set ALLOWED_ORIGIN="https://hub.yourdomain.com"`).

---

## Step 7: Live RLS Verification, Break-Glass Admin Password Change & 7-Day Pause Recovery

### 1. Run the 12-check live RLS & Storage verification script

Run from the repository root with temporary inline environment variables:

```bash
SUPABASE_URL="https://<project-ref>.supabase.co" \
SUPABASE_PUBLIC_KEY="<publishable-or-anon-key>" \
SUPABASE_SECRET_KEY="<secret-or-service-role-key>" \
ADMIN_EMAIL="<admin-email>" \
ADMIN_PASSWORD="<admin-password>" \
node scripts/verify-rls.mjs
```

- **`ADMIN_EMAIL` and `ADMIN_PASSWORD` are optional.** Because `profiles_single_admin_uidx` enforces a single admin row, if an admin already exists from Step 2 and you omit `ADMIN_EMAIL` / `ADMIN_PASSWORD`, Check `10a` skips Admin-JWT read/write assertions cleanly while all anonymous, cross-member isolation, Storage MIME/path, approved-upload lock, immediate member deactivation, and `admin-members` Edge Function checks still execute and clean up all disposable test rows/files in `finally`.
- Pass `ADMIN_EMAIL` and `ADMIN_PASSWORD` if you also want Check `10a` to actively exercise Admin-JWT document approval and payment confirmation against a disposable test event.
- Expect exit code `0` and `ALL ... ACTIVE CHECKS PASSED`.

### 2. Break-glass Admin password change

Because `tr_enforce_auth_users_credential_lock` blocks ungranted updates to `encrypted_password` on `auth.users` (even from the Supabase Auth Dashboard), if the Admin ever needs to change their own password:

1. Find the admin's UUID in **Authentication -> Users** or run in **SQL Editor**:
   ```sql
   SELECT id, email FROM public.profiles WHERE role = 'admin';
   ```
2. Grant a short-lived (60-second max) credential-change window in **SQL Editor**:
   ```sql
   SELECT public.admin_grant_credential_change('<admin-user-uuid>', 60);
   ```
3. Within 60 seconds, update the Admin's password in Supabase Dashboard -> **Authentication** -> **Users**.
4. Immediately clear the grant in **SQL Editor**:
   ```sql
   SELECT public.admin_clear_credential_change('<admin-user-uuid>');
   ```
   *(Optional)* To also revoke existing refresh tokens/sessions for that user:
   ```sql
   SELECT public.admin_revoke_user_sessions('<admin-user-uuid>');
   ```

### 3. 7-day inactivity pause recovery & backups (Supabase Free tier)

- **Restoring a paused project:** Supabase Free projects automatically pause after 7 days with zero traffic (your database rows and Storage files are preserved). When paused, Group Hub shows a calm banner asking the user to ask their admin to restore the backend and retry. Open your project in the Supabase Dashboard, click **Restore project**, wait ~1–2 minutes for provisioning, and click **Retry** in Group Hub.
- **Periodic CSV backups:** Supabase Free includes no automatic daily backups. Use the **Export Payments CSV** button inside each event's admin detail page periodically to keep lightweight local payment records.
