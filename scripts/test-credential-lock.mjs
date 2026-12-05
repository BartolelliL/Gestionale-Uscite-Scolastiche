import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const JWT_LIKE_RE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Build Supabase HTTP headers without placing opaque sb_secret_ or sb_publishable_
 * keys into Authorization: Bearer (which triggers 401 Invalid JWT on Supabase).
 */
export function buildKeyHeaders(apiKey, userAccessToken = null) {
  if (typeof apiKey !== 'string' || apiKey.trim().length === 0) {
    throw new Error('apiKey must be a non-empty string.');
  }

  const trimmedKey = apiKey.trim();
  const headers = {
    apikey: trimmedKey,
    'Content-Type': 'application/json',
  };

  if (typeof userAccessToken === 'string' && userAccessToken.trim().length > 0) {
    headers.Authorization = `Bearer ${userAccessToken.trim()}`;
  } else if (JWT_LIKE_RE.test(trimmedKey)) {
    headers.Authorization = `Bearer ${trimmedKey}`;
  }

  return headers;
}

function makeStrongPassword() {
  return `${randomBytes(18).toString('base64url')}!A1a`;
}

function sanitizeMessage(rawText, secrets = []) {
  if (!rawText) return '';
  let clean = String(rawText).replace(/\s+/g, ' ').trim();
  for (const secret of secrets) {
    if (secret && secret.length >= 8) {
      clean = clean.split(secret).join('[REDACTED]');
    }
  }
  return clean.slice(0, 200);
}

async function parseResponseBody(res, secrets) {
  const text = await res.text();
  if (!text) return { data: null, detail: '' };

  try {
    const data = JSON.parse(text);
    const rawDetail =
      data?.error_description ||
      data?.msg ||
      data?.message ||
      data?.error ||
      data?.hint ||
      '';
    return { data, detail: sanitizeMessage(rawDetail, secrets) };
  } catch {
    return { data: null, detail: sanitizeMessage(text, secrets) };
  }
}

async function apiRequest(fetchImpl, baseUrl, path, { method = 'GET', headers, body, secrets = [] }) {
  const url = `${baseUrl}${path}`;
  const options = { method, headers };
  if (body !== undefined) {
    options.body = JSON.stringify(body);
  }

  const res = await fetchImpl(url, options);
  const { data, detail } = await parseResponseBody(res, secrets);
  return { ok: res.ok, status: res.status, data, detail };
}

function printSummary(results, passed, logger) {
  logger.log('\nGroup Hub — Live Credential-Lock Verification');
  logger.log('='.repeat(72));
  for (const item of results) {
    const badge = item.ok ? 'PASS' : item.skipped ? 'SKIP' : 'FAIL';
    logger.log(`[${badge}] ${item.id}. ${item.name} — ${item.detail}`);
  }
  logger.log('='.repeat(72));
  logger.log(`Result: ${passed ? 'ALL 8 CHECKS PASSED' : 'FAILED (see above)'}\n`);
}

/**
 * Runs the 8-check credential-lock verification suite against a Supabase URL
 * (live project or mock server) and always removes the temporary test user.
 */
export async function runCredentialLockSuite({
  supabaseUrl,
  publicKey,
  secretKey,
  fetchImpl = globalThis.fetch,
  logger = console,
}) {
  if (!supabaseUrl || !publicKey || !secretKey) {
    throw new Error('supabaseUrl, publicKey, and secretKey are required.');
  }

  const baseUrl = String(supabaseUrl).trim().replace(/\/+$/, '');
  const hex = randomBytes(6).toString('hex');
  const originalEmail = `cred-lock-test-${hex}@example.com`;
  const blockedEmail = `cred-lock-blocked-${hex}@example.com`;
  const initialPassword = makeStrongPassword();
  const blockedPassword = makeStrongPassword();
  const adminResetPassword = makeStrongPassword();
  const afterClearBlockedPassword = makeStrongPassword();

  const secretsToRedact = [
    publicKey,
    secretKey,
    initialPassword,
    blockedPassword,
    adminResetPassword,
  ];

  const results = [];
  const record = (id, name, ok, detail, skipped = false) => {
    results.push({ id, name, ok, skipped, detail });
  };

  let userId = null;
  let accessToken = null;
  let originalRefreshToken = null;

  const loginWithPassword = (email, password) =>
    apiRequest(fetchImpl, baseUrl, '/auth/v1/token?grant_type=password', {
      method: 'POST',
      headers: buildKeyHeaders(publicKey),
      body: { email, password },
      secrets: secretsToRedact,
    });

  try {
    // 1. Admin creates test member
    const createRes = await apiRequest(fetchImpl, baseUrl, '/auth/v1/admin/users', {
      method: 'POST',
      headers: buildKeyHeaders(secretKey),
      body: {
        email: originalEmail,
        password: initialPassword,
        email_confirm: true,
      },
      secrets: secretsToRedact,
    });
    userId = createRes.data?.id ?? createRes.data?.user?.id ?? null;

    if ((createRes.status === 200 || createRes.status === 201) && userId) {
      record(1, 'Admin creates test member', true, `HTTP ${createRes.status}`);
    } else {
      record(
        1,
        'Admin creates test member',
        false,
        `Expected 200/201 with user id, got HTTP ${createRes.status}${createRes.detail ? `: ${createRes.detail}` : ''}`,
      );
      const dependentNames = [
        [2, 'Member normal login works'],
        [3, 'Member direct password change REJECTED'],
        [4, 'Member direct email change REJECTED'],
        [5, 'Member direct password recovery REJECTED'],
        [6, 'Member cannot call admin RPC'],
        [7, 'Admin password reset + session revocation SUCCEEDS'],
        [8, 'Admin ban/deactivate without grant SUCCEEDS'],
      ];
      for (const [id, name] of dependentNames) {
        record(id, name, false, 'Skipped because test member creation failed', true);
      }
      const passed = false;
      printSummary(results, passed, logger);
      return { passed, results };
    }

    // 2. Member normal login works
    const loginRes = await loginWithPassword(originalEmail, initialPassword);
    accessToken = loginRes.data?.access_token ?? null;
    originalRefreshToken = loginRes.data?.refresh_token ?? null;
    if (accessToken) secretsToRedact.push(accessToken);
    if (originalRefreshToken) secretsToRedact.push(originalRefreshToken);

    if (loginRes.status === 200 && accessToken && originalRefreshToken) {
      record(2, 'Member normal login works', true, 'HTTP 200 with access & refresh tokens');
    } else {
      record(
        2,
        'Member normal login works',
        false,
        `Expected 200 with tokens, got HTTP ${loginRes.status}${loginRes.detail ? `: ${loginRes.detail}` : ''}`,
      );
    }

    // 3. Member direct password change REJECTED
    if (!accessToken) {
      record(3, 'Member direct password change REJECTED', false, 'Skipped (no member access token)', true);
    } else {
      const pwChangeRes = await apiRequest(fetchImpl, baseUrl, '/auth/v1/user', {
        method: 'PUT',
        headers: buildKeyHeaders(publicKey, accessToken),
        body: { password: blockedPassword },
        secrets: secretsToRedact,
      });
      const oldPwStillWorks = await loginWithPassword(originalEmail, initialPassword);
      const blockedPwRejected = await loginWithPassword(originalEmail, blockedPassword);

      if (oldPwStillWorks.data?.access_token) {
        accessToken = oldPwStillWorks.data.access_token;
        secretsToRedact.push(accessToken);
      }

      const ok3 = !pwChangeRes.ok && oldPwStillWorks.status === 200 && !blockedPwRejected.ok;
      record(
        3,
        'Member direct password change REJECTED',
        ok3,
        ok3
          ? `Rejected HTTP ${pwChangeRes.status}; original password preserved`
          : `pwChange HTTP ${pwChangeRes.status}, oldPwLogin HTTP ${oldPwStillWorks.status}, blockedPwLogin HTTP ${blockedPwRejected.status}`,
      );
    }

    // 4. Member direct email change REJECTED
    if (!accessToken) {
      record(4, 'Member direct email change REJECTED', false, 'Skipped (no member access token)', true);
    } else {
      const emailChangeRes = await apiRequest(fetchImpl, baseUrl, '/auth/v1/user', {
        method: 'PUT',
        headers: buildKeyHeaders(publicKey, accessToken),
        body: { email: blockedEmail },
        secrets: secretsToRedact,
      });
      const inspectRes = await apiRequest(fetchImpl, baseUrl, `/auth/v1/admin/users/${userId}`, {
        method: 'GET',
        headers: buildKeyHeaders(secretKey),
        secrets: secretsToRedact,
      });
      const userObj = inspectRes.data?.user ?? inspectRes.data ?? {};
      const emailUnchanged = userObj.email === originalEmail && !userObj.new_email;
      const ok4 = !emailChangeRes.ok && inspectRes.ok && emailUnchanged;
      record(
        4,
        'Member direct email change REJECTED',
        ok4,
        ok4
          ? `Rejected HTTP ${emailChangeRes.status}; email & new_email unchanged`
          : `emailChange HTTP ${emailChangeRes.status}, inspect HTTP ${inspectRes.status}, emailChanged=${!emailUnchanged}`,
      );
    }

    // 5. Member direct password recovery REJECTED
    const recoverRes = await apiRequest(fetchImpl, baseUrl, '/auth/v1/recover', {
      method: 'POST',
      headers: buildKeyHeaders(publicKey),
      body: { email: originalEmail },
      secrets: secretsToRedact,
    });
    const ok5 = !recoverRes.ok;
    record(
      5,
      'Member direct password recovery REJECTED',
      ok5,
      ok5
        ? `Rejected HTTP ${recoverRes.status}`
        : `Expected non-2xx rejection, got HTTP ${recoverRes.status}`,
    );

    // 6. Member cannot call admin RPC
    if (!accessToken) {
      record(6, 'Member cannot call admin RPC', false, 'Skipped (no member access token)', true);
    } else {
      const rpcRes = await apiRequest(fetchImpl, baseUrl, '/rest/v1/rpc/admin_grant_credential_change', {
        method: 'POST',
        headers: buildKeyHeaders(publicKey, accessToken),
        body: { p_user_id: userId },
        secrets: secretsToRedact,
      });
      const ok6 = rpcRes.status === 401 || rpcRes.status === 403 || rpcRes.status === 404;
      record(
        6,
        'Member cannot call admin RPC',
        ok6,
        ok6
          ? `Rejected HTTP ${rpcRes.status}`
          : `Expected 401/403/404, got HTTP ${rpcRes.status}${rpcRes.detail ? `: ${rpcRes.detail}` : ''}`,
      );
    }

    // 7. Admin password reset + session revocation SUCCEEDS
    const grantRes = await apiRequest(fetchImpl, baseUrl, '/rest/v1/rpc/admin_grant_credential_change', {
      method: 'POST',
      headers: buildKeyHeaders(secretKey),
      body: { p_user_id: userId, p_ttl_seconds: 15 },
      secrets: secretsToRedact,
    });
    const adminUpdateRes = await apiRequest(fetchImpl, baseUrl, `/auth/v1/admin/users/${userId}`, {
      method: 'PUT',
      headers: buildKeyHeaders(secretKey),
      body: { password: adminResetPassword },
      secrets: secretsToRedact,
    });
    const clearRes = await apiRequest(fetchImpl, baseUrl, '/rest/v1/rpc/admin_clear_credential_change', {
      method: 'POST',
      headers: buildKeyHeaders(secretKey),
      body: { p_user_id: userId },
      secrets: secretsToRedact,
    });
    const revokeRes = await apiRequest(fetchImpl, baseUrl, '/rest/v1/rpc/admin_revoke_user_sessions', {
      method: 'POST',
      headers: buildKeyHeaders(secretKey),
      body: { p_user_id: userId },
      secrets: secretsToRedact,
    });

    const oldPwFails = await loginWithPassword(originalEmail, initialPassword);
    let refreshRejected = true;
    let refreshStatus = 'n/a';
    if (originalRefreshToken) {
      const refreshRes = await apiRequest(fetchImpl, baseUrl, '/auth/v1/token?grant_type=refresh_token', {
        method: 'POST',
        headers: buildKeyHeaders(publicKey),
        body: { refresh_token: originalRefreshToken },
        secrets: secretsToRedact,
      });
      refreshRejected = !refreshRes.ok;
      refreshStatus = String(refreshRes.status);
    } else {
      refreshRejected = false;
    }

    const newPwLogin = await loginWithPassword(originalEmail, adminResetPassword);
    const newAccessToken = newPwLogin.data?.access_token ?? null;
    if (newAccessToken) secretsToRedact.push(newAccessToken);

    let postClearBlocked = false;
    let postClearStatus = 'n/a';
    if (newAccessToken) {
      const postClearRes = await apiRequest(fetchImpl, baseUrl, '/auth/v1/user', {
        method: 'PUT',
        headers: buildKeyHeaders(publicKey, newAccessToken),
        body: { password: afterClearBlockedPassword },
        secrets: secretsToRedact,
      });
      postClearBlocked = !postClearRes.ok;
      postClearStatus = String(postClearRes.status);
    }

    const ok7 =
      grantRes.ok &&
      adminUpdateRes.status === 200 &&
      clearRes.ok &&
      revokeRes.ok &&
      !oldPwFails.ok &&
      refreshRejected &&
      newPwLogin.status === 200 &&
      postClearBlocked;

    record(
      7,
      'Admin password reset + session revocation SUCCEEDS',
      ok7,
      ok7
        ? `Reset HTTP ${adminUpdateRes.status}; old refresh HTTP ${refreshStatus}; post-clear member change HTTP ${postClearStatus}`
        : `grant=${grantRes.status}, update=${adminUpdateRes.status}, clear=${clearRes.status}, revoke=${revokeRes.status}, oldPw=${oldPwFails.status}, refresh=${refreshStatus}, newPw=${newPwLogin.status}, postClear=${postClearStatus}`,
    );

    // 8. Admin ban/deactivate without grant SUCCEEDS
    const banRes = await apiRequest(fetchImpl, baseUrl, `/auth/v1/admin/users/${userId}`, {
      method: 'PUT',
      headers: buildKeyHeaders(secretKey),
      body: { ban_duration: '876600h' },
      secrets: secretsToRedact,
    });
    const bannedLoginRes = await loginWithPassword(originalEmail, adminResetPassword);
    const ok8 = banRes.status === 200 && !bannedLoginRes.ok;
    record(
      8,
      'Admin ban/deactivate without grant SUCCEEDS',
      ok8,
      ok8
        ? `Ban HTTP ${banRes.status}; banned member login HTTP ${bannedLoginRes.status}`
        : `ban=${banRes.status}, bannedLogin=${bannedLoginRes.status}`,
    );
  } finally {
    if (userId) {
      try {
        await apiRequest(fetchImpl, baseUrl, '/rest/v1/rpc/admin_clear_credential_change', {
          method: 'POST',
          headers: buildKeyHeaders(secretKey),
          body: { p_user_id: userId },
          secrets: secretsToRedact,
        });
      } catch {
        // Best-effort cleanup
      }
      try {
        await apiRequest(fetchImpl, baseUrl, `/auth/v1/admin/users/${userId}`, {
          method: 'DELETE',
          headers: buildKeyHeaders(secretKey),
          secrets: secretsToRedact,
        });
      } catch {
        // Best-effort cleanup
      }
    }
  }

  const passed = results.length === 8 && results.every((r) => r.ok === true);
  printSummary(results, passed, logger);
  return { passed, results };
}

async function main() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const publicKey = process.env.SUPABASE_PUBLIC_KEY || process.env.SUPABASE_ANON_KEY;
  const secretKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;

  const missing = [];
  if (!supabaseUrl) missing.push('SUPABASE_URL');
  if (!publicKey) missing.push('SUPABASE_PUBLIC_KEY (or SUPABASE_ANON_KEY)');
  if (!secretKey) missing.push('SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY)');

  if (missing.length > 0) {
    console.error(`Missing required environment variables: ${missing.join(', ')}`);
    console.error(
      'Usage:\n  SUPABASE_URL="https://<ref>.supabase.co" \\\n  SUPABASE_PUBLIC_KEY="<publishable-or-anon-key>" \\\n  SUPABASE_SECRET_KEY="<secret-or-service-role-key>" \\\n  node scripts/test-credential-lock.mjs',
    );
    process.exitCode = 2;
    return;
  }

  try {
    const { passed } = await runCredentialLockSuite({
      supabaseUrl,
      publicKey,
      secretKey,
    });
    process.exitCode = passed ? 0 : 1;
  } catch (err) {
    console.error('Credential-lock verification aborted with error:', err?.message || err);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
