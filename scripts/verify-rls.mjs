import { randomBytes, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { buildKeyHeaders } from './test-credential-lock.mjs';

const SAMPLE_PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
  'utf8',
);
const SAMPLE_HTML_BYTES = Buffer.from('<!doctype html><html><body>blocked</body></html>', 'utf8');
const JWT_LIKE_GLOBAL_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const OPAQUE_KEY_GLOBAL_RE = /\bsb_(?:secret|publishable)_[A-Za-z0-9_-]+/g;
const SIGNED_TOKEN_GLOBAL_RE = /([?&]token=)[^&\s"']+/gi;

function makeStrongPassword() {
  return `${randomBytes(18).toString('base64url')}!A1a`;
}

function sanitizeMessage(rawText, secrets = []) {
  if (!rawText) return '';
  let clean = String(rawText).replace(/\s+/g, ' ').trim();
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      clean = clean.split(secret).join('[REDACTED]');
    }
  }
  clean = clean
    .replace(JWT_LIKE_GLOBAL_RE, '[REDACTED_JWT]')
    .replace(OPAQUE_KEY_GLOBAL_RE, '[REDACTED_KEY]')
    .replace(SIGNED_TOKEN_GLOBAL_RE, '$1[REDACTED]');
  return clean.slice(0, 220);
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
    options.body = body instanceof Uint8Array ? body : JSON.stringify(body);
  }

  const res = await fetchImpl(url, options);
  const { data, detail } = await parseResponseBody(res, secrets);
  return { ok: res.ok, status: res.status, data, detail };
}

function firstRow(data) {
  if (Array.isArray(data)) return data[0] ?? null;
  if (data && typeof data === 'object') return data;
  return null;
}

function isBlockedRead(res) {
  return (
    res.status === 401 ||
    res.status === 403 ||
    (res.status === 200 && Array.isArray(res.data) && res.data.length === 0)
  );
}

function isBlockedMutation(res) {
  return !res.ok || (Array.isArray(res.data) && res.data.length === 0);
}

function extractSignedUrl(data) {
  if (!data || typeof data !== 'object') return '';
  return String(data.signedURL || data.signedUrl || '').trim();
}

function printSummary(results, passed, logger) {
  logger.log('\nGroup Hub — Live RLS & Storage Verification');
  logger.log('='.repeat(72));
  for (const item of results) {
    const badge = item.skipped ? 'SKIP' : item.ok ? 'PASS' : 'FAIL';
    logger.log(`[${badge}] ${item.id}. ${item.name} — ${item.detail}`);
  }
  logger.log('='.repeat(72));

  const skippedCount = results.filter((r) => r.skipped).length;
  const activePassedCount = results.filter((r) => !r.skipped && r.ok).length;
  if (passed) {
    const suffix = skippedCount > 0 ? ` (${skippedCount} SKIPPED)` : '';
    logger.log(`Result: ALL ${activePassedCount} ACTIVE CHECKS PASSED${suffix}\n`);
  } else {
    logger.log('Result: FAILED (see above)\n');
  }
}

/**
 * Runs the 19-check live RLS, Storage, Email Table, Teacher Read-Only, Student Participation
 * & Edge Function isolation verification suite against a Supabase project (or mock server)
 * and always removes all disposable state.
 */
export async function runRlsVerificationSuite({
  supabaseUrl,
  publicKey,
  secretKey,
  adminEmail = '',
  adminPassword = '',
  fetchImpl = globalThis.fetch,
  logger = console,
}) {
  if (!supabaseUrl || !publicKey || !secretKey) {
    throw new Error('supabaseUrl, publicKey, and secretKey are required.');
  }

  const baseUrl = String(supabaseUrl).trim().replace(/\/+$/, '');
  const hex = randomBytes(6).toString('hex');
  const tempAdminEmail = `rls-admin-${hex}@example.com`;
  const tempAdminPassword = makeStrongPassword();
  const memberAEmail = `rls-member-a-${hex}@example.com`;
  const memberAPassword = makeStrongPassword();
  const memberBEmail = `rls-member-b-${hex}@example.com`;
  const memberBPassword = makeStrongPassword();
  const teacherEmail = `rls-teacher-${hex}@example.com`;
  const teacherPassword = makeStrongPassword();

  const secretsToRedact = [
    publicKey,
    secretKey,
    tempAdminPassword,
    memberAPassword,
    memberBPassword,
    teacherPassword,
  ];
  if (typeof adminPassword === 'string' && adminPassword.length > 0) {
    secretsToRedact.push(adminPassword);
  }

  const results = [];
  const record = (id, name, ok, detail, skipped = false) => {
    results.push({ id, name, ok, skipped, detail: sanitizeMessage(detail, secretsToRedact) });
  };

  let createdTempAdmin = false;
  let tempAdminId = null;
  let adminId = null;
  let adminToken = null;
  let memberAId = null;
  let memberBId = null;
  let teacherId = null;
  let accessTokenA = null;
  let accessTokenB = null;
  let accessTokenTeacher = null;
  let eventId = null;
  let reqId = null;
  let paymentId = null;
  let uploadId = null;
  let uploadedFilePath = null;
  const uploadedPaths = [];
  const extraEventIds = [];
  const extraUserIds = [];

  const loginWithPassword = (email, password) =>
    apiRequest(fetchImpl, baseUrl, '/auth/v1/token?grant_type=password', {
      method: 'POST',
      headers: buildKeyHeaders(publicKey),
      body: { email, password },
      secrets: secretsToRedact,
    });

  const runEdgeFunctionCheck = async (tokenA) => {
    const edgeRes = await apiRequest(fetchImpl, baseUrl, '/functions/v1/admin-members', {
      method: 'POST',
      headers: buildKeyHeaders(publicKey, tokenA),
      body: {
        action: 'create_member',
        email: `rls-ef-probe-${hex}@example.com`,
        full_name: 'Blocked Probe',
      },
      secrets: secretsToRedact,
    });

    const unexpectedCreatedId = edgeRes.data?.member?.id ?? null;
    if (unexpectedCreatedId) {
      extraUserIds.push(unexpectedCreatedId);
    }

    if (edgeRes.status === 404) {
      return {
        ok: true,
        skipped: true,
        detail: 'Edge Function not deployed yet (HTTP 404)',
      };
    }
    if (edgeRes.status === 403) {
      return {
        ok: true,
        skipped: false,
        detail: 'Rejected Member A with HTTP 403',
      };
    }
    return {
      ok: false,
      skipped: false,
      detail: `Expected HTTP 403 (or 404 if undeployed), got HTTP ${edgeRes.status}${edgeRes.detail ? `: ${edgeRes.detail}` : ''}`,
    };
  };

  const runEmailSecurityChecks = async (tokenA) => {
    const anonHeaders = buildKeyHeaders(publicKey);
    const headersA = buildKeyHeaders(publicKey, tokenA);

    const [
      anonEmailsRes,
      anonLogsRes,
      healthPingRes,
      memberReadEmailsRes,
      memberReadLogsRes,
      memberInsertEmailRes,
      memberPatchEmailRes,
      memberInsertLogRes,
      memberFnRes,
      badCronSecretRes,
    ] = await Promise.all([
      apiRequest(fetchImpl, baseUrl, '/rest/v1/event_emails?select=id&limit=5', {
        method: 'GET',
        headers: anonHeaders,
        secrets: secretsToRedact,
      }),
      apiRequest(fetchImpl, baseUrl, '/rest/v1/event_email_logs?select=id&limit=5', {
        method: 'GET',
        headers: anonHeaders,
        secrets: secretsToRedact,
      }),
      apiRequest(fetchImpl, baseUrl, '/rest/v1/rpc/health_ping', {
        method: 'POST',
        headers: anonHeaders,
        body: {},
        secrets: secretsToRedact,
      }),
      apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/event_emails?event_id=eq.${eventId}&select=id,subject`,
        {
          method: 'GET',
          headers: headersA,
          secrets: secretsToRedact,
        },
      ),
      apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/event_email_logs?event_id=eq.${eventId}&select=id,recipient_email`,
        {
          method: 'GET',
          headers: headersA,
          secrets: secretsToRedact,
        },
      ),
      apiRequest(fetchImpl, baseUrl, '/rest/v1/event_emails', {
        method: 'POST',
        headers: { ...headersA, Prefer: 'return=representation' },
        body: {
          event_id: eventId,
          email_type: 'creation',
          enabled: true,
          send_at: new Date().toISOString(),
          subject: 'Member spoof',
          body_text: 'Member spoof body',
        },
        secrets: secretsToRedact,
      }),
      apiRequest(fetchImpl, baseUrl, `/rest/v1/event_emails?event_id=eq.${eventId}`, {
        method: 'PATCH',
        headers: { ...headersA, Prefer: 'return=representation' },
        body: { subject: 'Member tampered subject' },
        secrets: secretsToRedact,
      }),
      apiRequest(fetchImpl, baseUrl, '/rest/v1/event_email_logs', {
        method: 'POST',
        headers: { ...headersA, Prefer: 'return=representation' },
        body: {
          event_email_id: eventId,
          event_id: eventId,
          member_id: memberAId,
          email_type: 'creation',
          recipient_email: memberAEmail,
          status: 'sent',
        },
        secrets: secretsToRedact,
      }),
      apiRequest(fetchImpl, baseUrl, '/functions/v1/send-event-emails', {
        method: 'POST',
        headers: headersA,
        body: { action: 'process_due' },
        secrets: secretsToRedact,
      }),
      apiRequest(fetchImpl, baseUrl, '/functions/v1/send-event-emails', {
        method: 'POST',
        headers: {
          ...anonHeaders,
          'x-cron-secret': `invalid-cron-secret-${hex}`,
        },
        body: { action: 'process_due' },
        secrets: secretsToRedact,
      }),
    ]);

    const okHealthPing = healthPingRes.status === 200 && healthPingRes.data === true;
    const ok13a =
      isBlockedRead(anonEmailsRes) &&
      isBlockedRead(anonLogsRes) &&
      okHealthPing &&
      isBlockedRead(memberReadEmailsRes) &&
      isBlockedRead(memberReadLogsRes) &&
      isBlockedMutation(memberInsertEmailRes) &&
      isBlockedMutation(memberPatchEmailRes) &&
      isBlockedMutation(memberInsertLogRes);

    const check13a = {
      ok: ok13a,
      skipped: false,
      detail: ok13a
        ? `anon blocked (${anonEmailsRes.status}/${anonLogsRes.status}), Member A blocked read/write (${memberReadEmailsRes.status}/${memberInsertEmailRes.status}/${memberPatchEmailRes.status}), health_ping=${String(healthPingRes.data)}`
        : `anon=${anonEmailsRes.status}/${anonLogsRes.status}, health=${healthPingRes.status}:${String(healthPingRes.data)}, memRead=${memberReadEmailsRes.status}/${memberReadLogsRes.status}, memMut=${memberInsertEmailRes.status}/${memberPatchEmailRes.status}/${memberInsertLogRes.status}`,
    };

    let check13b;
    if (memberFnRes.status === 404 && badCronSecretRes.status === 404) {
      check13b = {
        ok: true,
        skipped: true,
        detail: 'Edge Function send-event-emails not deployed yet (HTTP 404)',
      };
    } else if (memberFnRes.status === 403 && badCronSecretRes.status === 401) {
      check13b = {
        ok: true,
        skipped: false,
        detail: 'Rejected Member A with HTTP 403 and invalid cron secret with HTTP 401',
      };
    } else {
      check13b = {
        ok: false,
        skipped: false,
        detail: `Expected member=403 & badCron=401 (or 404 undeployed), got member=${memberFnRes.status}, badCron=${badCronSecretRes.status}`,
      };
    }

    return { check13a, check13b };
  };

  try {
    // Setup 1: Detect existing admin or create disposable temporary admin
    const adminCheckRes = await apiRequest(
      fetchImpl,
      baseUrl,
      '/rest/v1/profiles?role=eq.admin&select=id,email',
      {
        method: 'GET',
        headers: buildKeyHeaders(secretKey),
        secrets: secretsToRedact,
      },
    );
    if (!adminCheckRes.ok || !Array.isArray(adminCheckRes.data)) {
      throw new Error(
        `Setup failed checking admin profile (HTTP ${adminCheckRes.status}${adminCheckRes.detail ? `: ${adminCheckRes.detail}` : ''})`,
      );
    }

    if (adminCheckRes.data.length === 0) {
      const createAdminRes = await apiRequest(fetchImpl, baseUrl, '/auth/v1/admin/users', {
        method: 'POST',
        headers: buildKeyHeaders(secretKey),
        body: {
          email: tempAdminEmail,
          password: tempAdminPassword,
          email_confirm: true,
          user_metadata: { full_name: 'RLS Temp Admin' },
        },
        secrets: secretsToRedact,
      });
      tempAdminId = createAdminRes.data?.id ?? createAdminRes.data?.user?.id ?? null;
      if (!createAdminRes.ok || !tempAdminId) {
        throw new Error(
          `Setup failed creating temporary admin (HTTP ${createAdminRes.status}${createAdminRes.detail ? `: ${createAdminRes.detail}` : ''})`,
        );
      }
      createdTempAdmin = true;

      const promoteAdminRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/profiles?id=eq.${tempAdminId}`,
        {
          method: 'PATCH',
          headers: { ...buildKeyHeaders(secretKey), Prefer: 'return=representation' },
          body: { role: 'admin', full_name: 'RLS Temp Admin' },
          secrets: secretsToRedact,
        },
      );
      if (!promoteAdminRes.ok || firstRow(promoteAdminRes.data)?.role !== 'admin') {
        throw new Error(
          `Setup failed promoting temporary admin (HTTP ${promoteAdminRes.status}${promoteAdminRes.detail ? `: ${promoteAdminRes.detail}` : ''})`,
        );
      }

      const adminLoginRes = await loginWithPassword(tempAdminEmail, tempAdminPassword);
      adminToken = adminLoginRes.data?.access_token ?? null;
      if (adminToken) secretsToRedact.push(adminToken);
      if (adminLoginRes.data?.refresh_token) secretsToRedact.push(adminLoginRes.data.refresh_token);
      if (adminLoginRes.status !== 200 || !adminToken) {
        throw new Error(
          `Setup failed signing in temporary admin (HTTP ${adminLoginRes.status}${adminLoginRes.detail ? `: ${adminLoginRes.detail}` : ''})`,
        );
      }
      adminId = tempAdminId;
    } else {
      createdTempAdmin = false;
      const cleanAdminEmail = typeof adminEmail === 'string' ? adminEmail.trim().toLowerCase() : '';
      const hasAdminPassword = typeof adminPassword === 'string' && adminPassword.length > 0;
      if (cleanAdminEmail && hasAdminPassword) {
        const adminLoginRes = await loginWithPassword(cleanAdminEmail, adminPassword);
        adminToken = adminLoginRes.data?.access_token ?? null;
        if (adminToken) secretsToRedact.push(adminToken);
        if (adminLoginRes.data?.refresh_token) secretsToRedact.push(adminLoginRes.data.refresh_token);
        if (adminLoginRes.status !== 200 || !adminToken) {
          throw new Error(
            `Setup failed signing in with ADMIN_EMAIL/ADMIN_PASSWORD (HTTP ${adminLoginRes.status}${adminLoginRes.detail ? `: ${adminLoginRes.detail}` : ''})`,
          );
        }
        adminId = adminLoginRes.data?.user?.id ?? adminCheckRes.data[0]?.id ?? null;
      } else {
        adminToken = null;
      }
    }

    // Setup 2: Create Member A, Member B, and Teacher and log all three in
    const createMemberARes = await apiRequest(fetchImpl, baseUrl, '/auth/v1/admin/users', {
      method: 'POST',
      headers: buildKeyHeaders(secretKey),
      body: {
        email: memberAEmail,
        password: memberAPassword,
        email_confirm: true,
        user_metadata: { full_name: `RLS Member A ${hex}` },
      },
      secrets: secretsToRedact,
    });
    memberAId = createMemberARes.data?.id ?? createMemberARes.data?.user?.id ?? null;
    if (!createMemberARes.ok || !memberAId) {
      throw new Error(
        `Setup failed creating Member A (HTTP ${createMemberARes.status}${createMemberARes.detail ? `: ${createMemberARes.detail}` : ''})`,
      );
    }

    const createMemberBRes = await apiRequest(fetchImpl, baseUrl, '/auth/v1/admin/users', {
      method: 'POST',
      headers: buildKeyHeaders(secretKey),
      body: {
        email: memberBEmail,
        password: memberBPassword,
        email_confirm: true,
        user_metadata: { full_name: `RLS Member B ${hex}` },
      },
      secrets: secretsToRedact,
    });
    memberBId = createMemberBRes.data?.id ?? createMemberBRes.data?.user?.id ?? null;
    if (!createMemberBRes.ok || !memberBId) {
      throw new Error(
        `Setup failed creating Member B (HTTP ${createMemberBRes.status}${createMemberBRes.detail ? `: ${createMemberBRes.detail}` : ''})`,
      );
    }

    const createTeacherRes = await apiRequest(fetchImpl, baseUrl, '/auth/v1/admin/users', {
      method: 'POST',
      headers: buildKeyHeaders(secretKey),
      body: {
        email: teacherEmail,
        password: teacherPassword,
        email_confirm: true,
        user_metadata: { full_name: `RLS Teacher ${hex}` },
      },
      secrets: secretsToRedact,
    });
    teacherId = createTeacherRes.data?.id ?? createTeacherRes.data?.user?.id ?? null;
    if (!createTeacherRes.ok || !teacherId) {
      throw new Error(
        `Setup failed creating Teacher (HTTP ${createTeacherRes.status}${createTeacherRes.detail ? `: ${createTeacherRes.detail}` : ''})`,
      );
    }

    const promoteTeacherRes = await apiRequest(
      fetchImpl,
      baseUrl,
      `/rest/v1/profiles?id=eq.${teacherId}`,
      {
        method: 'PATCH',
        headers: { ...buildKeyHeaders(secretKey), Prefer: 'return=representation' },
        body: { role: 'teacher', full_name: `RLS Teacher ${hex}` },
        secrets: secretsToRedact,
      },
    );
    if (!promoteTeacherRes.ok || firstRow(promoteTeacherRes.data)?.role !== 'teacher') {
      throw new Error(
        `Setup failed assigning teacher role (HTTP ${promoteTeacherRes.status}${promoteTeacherRes.detail ? `: ${promoteTeacherRes.detail}` : ''})`,
      );
    }

    const [loginARes, loginBRes, loginTeacherRes] = await Promise.all([
      loginWithPassword(memberAEmail, memberAPassword),
      loginWithPassword(memberBEmail, memberBPassword),
      loginWithPassword(teacherEmail, teacherPassword),
    ]);
    accessTokenA = loginARes.data?.access_token ?? null;
    accessTokenB = loginBRes.data?.access_token ?? null;
    accessTokenTeacher = loginTeacherRes.data?.access_token ?? null;
    if (accessTokenA) secretsToRedact.push(accessTokenA);
    if (accessTokenB) secretsToRedact.push(accessTokenB);
    if (accessTokenTeacher) secretsToRedact.push(accessTokenTeacher);
    if (loginARes.data?.refresh_token) secretsToRedact.push(loginARes.data.refresh_token);
    if (loginBRes.data?.refresh_token) secretsToRedact.push(loginBRes.data.refresh_token);
    if (loginTeacherRes.data?.refresh_token) secretsToRedact.push(loginTeacherRes.data.refresh_token);

    if (
      loginARes.status !== 200 ||
      !accessTokenA ||
      loginBRes.status !== 200 ||
      !accessTokenB ||
      loginTeacherRes.status !== 200 ||
      !accessTokenTeacher
    ) {
      throw new Error(
        `Setup failed signing in test users (A=${loginARes.status}, B=${loginBRes.status}, T=${loginTeacherRes.status})`,
      );
    }

    // Setup 3: Create 1 payable Event, assign ONLY Member A, create 1 required document requirement
    const seedHeaders = {
      ...(adminToken ? buildKeyHeaders(publicKey, adminToken) : buildKeyHeaders(secretKey)),
      Prefer: 'return=representation',
    };

    const createEventRes = await apiRequest(fetchImpl, baseUrl, '/rest/v1/events', {
      method: 'POST',
      headers: seedHeaders,
      body: {
        title: `RLS Verification Event ${hex}`,
        description: 'Automated RLS isolation verification event',
        deadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        event_date: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
        event_time: '18:30:00',
        payment_enabled: true,
        payment_method: 'iban',
        payment_amount_cents: 1500,
        payment_currency: 'EUR',
        payment_iban_holder: 'Group Admin',
        payment_iban: 'DE89370400440532013000',
        ...(adminId ? { created_by: adminId } : {}),
      },
      secrets: secretsToRedact,
    });
    eventId = firstRow(createEventRes.data)?.id ?? null;
    if (!createEventRes.ok || !eventId) {
      throw new Error(
        `Setup failed creating test event (HTTP ${createEventRes.status}${createEventRes.detail ? `: ${createEventRes.detail}` : ''})`,
      );
    }

    const assignRes = await apiRequest(fetchImpl, baseUrl, '/rest/v1/event_members', {
      method: 'POST',
      headers: seedHeaders,
      body: { event_id: eventId, member_id: memberAId },
      secrets: secretsToRedact,
    });
    if (!assignRes.ok) {
      throw new Error(
        `Setup failed assigning Member A to event (HTTP ${assignRes.status}${assignRes.detail ? `: ${assignRes.detail}` : ''})`,
      );
    }

    const reqRes = await apiRequest(fetchImpl, baseUrl, '/rest/v1/document_requirements', {
      method: 'POST',
      headers: seedHeaders,
      body: {
        event_id: eventId,
        name: `Passport Copy ${hex}`,
        is_required: true,
        sort_order: 0,
      },
      secrets: secretsToRedact,
    });
    reqId = firstRow(reqRes.data)?.id ?? null;
    if (!reqRes.ok || !reqId) {
      throw new Error(
        `Setup failed creating document requirement (HTTP ${reqRes.status}${reqRes.detail ? `: ${reqRes.detail}` : ''})`,
      );
    }

    // 1. anon blocked from reading all 6 tables
    {
      const tables = [
        'profiles',
        'events',
        'event_members',
        'document_requirements',
        'document_uploads',
        'payments',
      ];
      const tableResults = await Promise.all(
        tables.map(async (table) => {
          const res = await apiRequest(fetchImpl, baseUrl, `/rest/v1/${table}?select=*&limit=5`, {
            method: 'GET',
            headers: buildKeyHeaders(publicKey),
            secrets: secretsToRedact,
          });
          return { table, res, blocked: isBlockedRead(res) };
        }),
      );
      const leaked = tableResults.filter((item) => !item.blocked);
      const ok1 = leaked.length === 0;
      const summary = tableResults.map((item) => `${item.table}:${item.res.status}`).join(', ');
      record(
        1,
        'anon blocked from reading all 6 tables',
        ok1,
        ok1
          ? `Blocked (${summary})`
          : `Unblocked/unexpected on: ${leaked.map((l) => `${l.table}=${l.res.status}`).join(', ')}`,
      );
    }

    // 2. Member A reads own profile, assigned event, requirement, and auto-seeded to_pay payment
    {
      const headersA = buildKeyHeaders(publicKey, accessTokenA);
      const [profRes, evRes, drRes, payRes] = await Promise.all([
        apiRequest(
          fetchImpl,
          baseUrl,
          `/rest/v1/profiles?id=eq.${memberAId}&select=id,email,role,is_active`,
          { method: 'GET', headers: headersA, secrets: secretsToRedact },
        ),
        apiRequest(
          fetchImpl,
          baseUrl,
          `/rest/v1/events?id=eq.${eventId}&select=id,event_date,event_time,payment_enabled,payment_method,payment_amount_cents,payment_currency`,
          { method: 'GET', headers: headersA, secrets: secretsToRedact },
        ),
        apiRequest(
          fetchImpl,
          baseUrl,
          `/rest/v1/document_requirements?event_id=eq.${eventId}&id=eq.${reqId}&select=id,event_id,is_required`,
          { method: 'GET', headers: headersA, secrets: secretsToRedact },
        ),
        apiRequest(
          fetchImpl,
          baseUrl,
          `/rest/v1/payments?event_id=eq.${eventId}&member_id=eq.${memberAId}&select=id,event_id,member_id,method,amount_cents,currency,status`,
          { method: 'GET', headers: headersA, secrets: secretsToRedact },
        ),
      ]);

      const profRow = Array.isArray(profRes.data) && profRes.data.length === 1 ? profRes.data[0] : null;
      const evRow = Array.isArray(evRes.data) && evRes.data.length === 1 ? evRes.data[0] : null;
      const drRow = Array.isArray(drRes.data) && drRes.data.length === 1 ? drRes.data[0] : null;
      const payRow = Array.isArray(payRes.data) && payRes.data.length === 1 ? payRes.data[0] : null;
      paymentId = payRow?.id ?? null;

      const ok2 =
        profRes.status === 200 &&
        profRow?.id === memberAId &&
        profRow?.role === 'member' &&
        profRow?.is_active === true &&
        evRes.status === 200 &&
        evRow?.id === eventId &&
        Boolean(evRow?.event_date) &&
        evRow?.payment_enabled === true &&
        drRes.status === 200 &&
        drRow?.id === reqId &&
        drRow?.is_required === true &&
        payRes.status === 200 &&
        Boolean(paymentId) &&
        payRow?.status === 'to_pay' &&
        payRow?.method === 'iban' &&
        payRow?.amount_cents === 1500 &&
        payRow?.currency === 'EUR';

      record(
        2,
        'Member A reads own profile, assigned event, requirement, and to_pay payment',
        ok2,
        ok2
          ? 'All 4 resources readable; payment status=to_pay (1500 EUR iban)'
          : `prof=${profRes.status}/${profRes.data?.length ?? 'err'}, ev=${evRes.status}/${evRes.data?.length ?? 'err'}, req=${drRes.status}/${drRes.data?.length ?? 'err'}, pay=${payRes.status}/${payRes.data?.length ?? 'err'}(${payRow?.status ?? 'none'})`,
      );
    }

    // 3. Member B sees 0 rows for Member A's profile, event, requirement, and payment
    {
      const headersB = buildKeyHeaders(publicKey, accessTokenB);
      const [profRes, evRes, drRes, payRes] = await Promise.all([
        apiRequest(fetchImpl, baseUrl, `/rest/v1/profiles?id=eq.${memberAId}&select=id`, {
          method: 'GET',
          headers: headersB,
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, `/rest/v1/events?id=eq.${eventId}&select=id`, {
          method: 'GET',
          headers: headersB,
          secrets: secretsToRedact,
        }),
        apiRequest(
          fetchImpl,
          baseUrl,
          `/rest/v1/document_requirements?event_id=eq.${eventId}&select=id`,
          { method: 'GET', headers: headersB, secrets: secretsToRedact },
        ),
        apiRequest(fetchImpl, baseUrl, `/rest/v1/payments?event_id=eq.${eventId}&select=id`, {
          method: 'GET',
          headers: headersB,
          secrets: secretsToRedact,
        }),
      ]);

      const isZeroRows = (r) => r.status === 200 && Array.isArray(r.data) && r.data.length === 0;
      const ok3 = isZeroRows(profRes) && isZeroRows(evRes) && isZeroRows(drRes) && isZeroRows(payRes);
      record(
        3,
        'Member B sees 0 rows for Member A profile, event, requirement, and payment',
        ok3,
        ok3
          ? '0 rows across all 4 tables'
          : `profiles=${profRes.status}/${profRes.data?.length}, events=${evRes.status}/${evRes.data?.length}, reqs=${drRes.status}/${drRes.data?.length}, payments=${payRes.status}/${payRes.data?.length}`,
      );
    }

    // 4. Member A CANNOT self-promote and CANNOT create events
    {
      const headersA = buildKeyHeaders(publicKey, accessTokenA);
      const promoteAttempt = await apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/profiles?id=eq.${memberAId}`,
        {
          method: 'PATCH',
          headers: { ...headersA, Prefer: 'return=representation' },
          body: { role: 'admin' },
          secrets: secretsToRedact,
        },
      );
      const createEventAttempt = await apiRequest(fetchImpl, baseUrl, '/rest/v1/events', {
        method: 'POST',
        headers: { ...headersA, Prefer: 'return=representation' },
        body: {
          title: `Unauthorized Member Event ${hex}`,
          description: '',
          deadline: new Date(Date.now() + 86400000).toISOString(),
          payment_enabled: false,
        },
        secrets: secretsToRedact,
      });
      const unexpectedEventId = firstRow(createEventAttempt.data)?.id ?? null;
      if (unexpectedEventId) {
        extraEventIds.push(unexpectedEventId);
      }

      const verifyRoleRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/profiles?id=eq.${memberAId}&select=role`,
        {
          method: 'GET',
          headers: buildKeyHeaders(secretKey),
          secrets: secretsToRedact,
        },
      );
      const currentRole = firstRow(verifyRoleRes.data)?.role;
      const ok4 =
        isBlockedMutation(promoteAttempt) &&
        !createEventAttempt.ok &&
        verifyRoleRes.ok &&
        currentRole === 'member';

      record(
        4,
        'Member A cannot self-promote or create events',
        ok4,
        ok4
          ? `Self-promote HTTP ${promoteAttempt.status}; create event HTTP ${createEventAttempt.status}; role remains member`
          : `promote=${promoteAttempt.status}, createEvent=${createEventAttempt.status}, role=${currentRole}`,
      );
    }

    // 5. Member A uploads valid PDF, inserts document_uploads row, and creates signed URL
    {
      const fileUuid = randomUUID().toLowerCase();
      const candidatePath = `${eventId}/${memberAId}/${reqId}/${fileUuid}.pdf`;
      const uploadRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/storage/v1/object/event-documents/${candidatePath}`,
        {
          method: 'POST',
          headers: {
            ...buildKeyHeaders(publicKey, accessTokenA),
            'Content-Type': 'application/pdf',
          },
          body: SAMPLE_PDF_BYTES,
          secrets: secretsToRedact,
        },
      );

      if (!uploadRes.ok) {
        record(
          5,
          'Member A uploads PDF, inserts document_uploads, and creates signed URL',
          false,
          `Storage upload failed HTTP ${uploadRes.status}${uploadRes.detail ? `: ${uploadRes.detail}` : ''}`,
        );
      } else {
        uploadedFilePath = candidatePath;
        uploadedPaths.push(candidatePath);

        const insertUploadRes = await apiRequest(fetchImpl, baseUrl, '/rest/v1/document_uploads', {
          method: 'POST',
          headers: { ...buildKeyHeaders(publicKey, accessTokenA), Prefer: 'return=representation' },
          body: {
            requirement_id: reqId,
            event_id: eventId,
            member_id: memberAId,
            file_path: uploadedFilePath,
            file_name: 'rls-test.pdf',
            mime_type: 'application/pdf',
            file_size_bytes: SAMPLE_PDF_BYTES.byteLength,
            status: 'uploaded',
          },
          secrets: secretsToRedact,
        });
        const insertedRow = firstRow(insertUploadRes.data);
        uploadId = insertedRow?.id ?? null;

        const signRes = await apiRequest(
          fetchImpl,
          baseUrl,
          `/storage/v1/object/sign/event-documents/${uploadedFilePath}`,
          {
            method: 'POST',
            headers: buildKeyHeaders(publicKey, accessTokenA),
            body: { expiresIn: 60 },
            secrets: secretsToRedact,
          },
        );
        const signedUrl = extractSignedUrl(signRes.data);

        const ok5 =
          uploadRes.ok &&
          insertUploadRes.ok &&
          Boolean(uploadId) &&
          insertedRow?.status === 'uploaded' &&
          signRes.ok &&
          signedUrl.length > 0;

        record(
          5,
          'Member A uploads PDF, inserts document_uploads, and creates signed URL',
          ok5,
          ok5
            ? `Upload HTTP ${uploadRes.status}; DB row status=uploaded; signed URL issued`
            : `upload=${uploadRes.status}, db=${insertUploadRes.status}, sign=${signRes.status}, hasUrl=${signedUrl.length > 0}`,
        );
      }
    }

    // 6. Member B CANNOT sign, download, or upload into Member A's Storage path
    if (!uploadedFilePath) {
      record(
        6,
        'Member B cannot sign, download, or upload into Member A Storage path',
        false,
        'Skipped (no uploaded file from Check 5)',
        true,
      );
    } else {
      const headersB = buildKeyHeaders(publicKey, accessTokenB);
      const bSignRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/storage/v1/object/sign/event-documents/${uploadedFilePath}`,
        {
          method: 'POST',
          headers: headersB,
          body: { expiresIn: 60 },
          secrets: secretsToRedact,
        },
      );
      const bDownloadRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/storage/v1/object/authenticated/event-documents/${uploadedFilePath}`,
        {
          method: 'GET',
          headers: headersB,
          secrets: secretsToRedact,
        },
      );
      const spoofPath = `${eventId}/${memberAId}/${reqId}/${randomUUID().toLowerCase()}.pdf`;
      const bUploadRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/storage/v1/object/event-documents/${spoofPath}`,
        {
          method: 'POST',
          headers: {
            ...headersB,
            'Content-Type': 'application/pdf',
          },
          body: SAMPLE_PDF_BYTES,
          secrets: secretsToRedact,
        },
      );
      if (bUploadRes.ok) {
        uploadedPaths.push(spoofPath);
      }

      const ok6 = !bSignRes.ok && !bDownloadRes.ok && !bUploadRes.ok;
      record(
        6,
        'Member B cannot sign, download, or upload into Member A Storage path',
        ok6,
        ok6
          ? `Rejected sign=${bSignRes.status}, download=${bDownloadRes.status}, spoofUpload=${bUploadRes.status}`
          : `sign=${bSignRes.status}, download=${bDownloadRes.status}, spoofUpload=${bUploadRes.status}`,
      );
    }

    // 7. Storage rejects disallowed MIME type (text/html) uploaded by Member A
    {
      const badMimePath = `${eventId}/${memberAId}/${reqId}/${randomUUID().toLowerCase()}.pdf`;
      const badMimeRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/storage/v1/object/event-documents/${badMimePath}`,
        {
          method: 'POST',
          headers: {
            ...buildKeyHeaders(publicKey, accessTokenA),
            'Content-Type': 'text/html',
          },
          body: SAMPLE_HTML_BYTES,
          secrets: secretsToRedact,
        },
      );
      if (badMimeRes.ok) {
        uploadedPaths.push(badMimePath);
      }
      const ok7 = !badMimeRes.ok;
      record(
        7,
        'Storage rejects disallowed MIME type (text/html)',
        ok7,
        ok7
          ? `Rejected text/html upload with HTTP ${badMimeRes.status}`
          : `Expected rejection for text/html, got HTTP ${badMimeRes.status}`,
      );
    }

    // 8. Member A CANNOT self-approve own document_uploads or set review_note
    if (!uploadId) {
      record(
        8,
        'Member A cannot self-approve document_uploads or set review_note',
        false,
        'Skipped (no document_uploads row from Check 5)',
        true,
      );
    } else {
      const headersA = { ...buildKeyHeaders(publicKey, accessTokenA), Prefer: 'return=representation' };
      const selfApproveRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/document_uploads?id=eq.${uploadId}`,
        {
          method: 'PATCH',
          headers: headersA,
          body: { status: 'approved' },
          secrets: secretsToRedact,
        },
      );
      const setNoteRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/document_uploads?id=eq.${uploadId}`,
        {
          method: 'PATCH',
          headers: headersA,
          body: { review_note: 'Self approved' },
          secrets: secretsToRedact,
        },
      );
      const checkUploadRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/document_uploads?id=eq.${uploadId}&select=status,review_note,reviewed_by,reviewed_at`,
        {
          method: 'GET',
          headers: buildKeyHeaders(secretKey),
          secrets: secretsToRedact,
        },
      );
      const uploadRow = firstRow(checkUploadRes.data);
      const unchanged =
        checkUploadRes.ok &&
        uploadRow?.status === 'uploaded' &&
        uploadRow?.review_note === null &&
        uploadRow?.reviewed_by === null &&
        uploadRow?.reviewed_at === null;
      const ok8 = isBlockedMutation(selfApproveRes) && isBlockedMutation(setNoteRes) && unchanged;
      record(
        8,
        'Member A cannot self-approve document_uploads or set review_note',
        ok8,
        ok8
          ? `Rejected status='approved' (HTTP ${selfApproveRes.status}) & review_note (HTTP ${setNoteRes.status})`
          : `approve=${selfApproveRes.status}, note=${setNoteRes.status}, dbStatus=${uploadRow?.status}`,
      );
    }

    // 8b. Paper-delivered document: admin-only set, member read-only, DB+Storage overwrite blocked
    {
      const paperReqRes = await apiRequest(fetchImpl, baseUrl, '/rest/v1/document_requirements', {
        method: 'POST',
        headers: seedHeaders,
        body: {
          event_id: eventId,
          name: `Paper Signed Waiver ${hex}`,
          is_required: true,
          sort_order: 1,
        },
        secrets: secretsToRedact,
      });
      const reqPaperId = firstRow(paperReqRes.data)?.id ?? null;

      if (!paperReqRes.ok || !reqPaperId) {
        record(
          '8b',
          'Paper-delivered document: admin-only set, member read-only, DB+Storage overwrite blocked',
          false,
          `Setup failed creating paper requirement (HTTP ${paperReqRes.status}${paperReqRes.detail ? `: ${paperReqRes.detail}` : ''})`,
        );
      } else {
        const headersA = buildKeyHeaders(publicKey, accessTokenA);
        const headersARep = { ...headersA, Prefer: 'return=representation' };
        const headersB = buildKeyHeaders(publicKey, accessTokenB);

        // Member A must NOT insert status='paper_delivered'
        const memberInsertPaperRes = await apiRequest(
          fetchImpl,
          baseUrl,
          '/rest/v1/document_uploads',
          {
            method: 'POST',
            headers: headersARep,
            body: {
              requirement_id: reqPaperId,
              event_id: eventId,
              member_id: memberAId,
              file_path: null,
              file_name: null,
              mime_type: null,
              file_size_bytes: null,
              status: 'paper_delivered',
            },
            secrets: secretsToRedact,
          },
        );
        const memberSpoofPaperId = firstRow(memberInsertPaperRes.data)?.id ?? null;
        if (memberSpoofPaperId) {
          await apiRequest(
            fetchImpl,
            baseUrl,
            `/rest/v1/document_uploads?id=eq.${memberSpoofPaperId}`,
            { method: 'DELETE', headers: buildKeyHeaders(secretKey), secrets: secretsToRedact },
          );
        }

        // Seed paper_delivered as Admin JWT when available, else secretKey
        const adminSeedPaperRes = await apiRequest(
          fetchImpl,
          baseUrl,
          '/rest/v1/document_uploads',
          {
            method: 'POST',
            headers: seedHeaders,
            body: {
              requirement_id: reqPaperId,
              event_id: eventId,
              member_id: memberAId,
              file_path: null,
              file_name: null,
              mime_type: null,
              file_size_bytes: null,
              status: 'paper_delivered',
              review_note: 'Consegnato in sede',
            },
            secrets: secretsToRedact,
          },
        );
        const paperRow = firstRow(adminSeedPaperRes.data);
        const paperUploadId = paperRow?.id ?? null;

        if (!adminSeedPaperRes.ok || !paperUploadId || paperRow?.status !== 'paper_delivered') {
          record(
            '8b',
            'Paper-delivered document: admin-only set, member read-only, DB+Storage overwrite blocked',
            false,
            `Failed seeding paper_delivered row (HTTP ${adminSeedPaperRes.status}, memberInsert=${memberInsertPaperRes.status})`,
          );
        } else {
          const [readPaperARes, readPaperBRes] = await Promise.all([
            apiRequest(
              fetchImpl,
              baseUrl,
              `/rest/v1/document_uploads?id=eq.${paperUploadId}&select=id,status,reviewed_at`,
              { method: 'GET', headers: headersA, secrets: secretsToRedact },
            ),
            apiRequest(
              fetchImpl,
              baseUrl,
              `/rest/v1/document_uploads?id=eq.${paperUploadId}&select=id`,
              { method: 'GET', headers: headersB, secrets: secretsToRedact },
            ),
          ]);

          const memberPatchPaperRes = await apiRequest(
            fetchImpl,
            baseUrl,
            `/rest/v1/document_uploads?id=eq.${paperUploadId}`,
            {
              method: 'PATCH',
              headers: headersARep,
              body: { status: 'uploaded' },
              secrets: secretsToRedact,
            },
          );
          const memberDeletePaperRes = await apiRequest(
            fetchImpl,
            baseUrl,
            `/rest/v1/document_uploads?id=eq.${paperUploadId}`,
            {
              method: 'DELETE',
              headers: headersARep,
              secrets: secretsToRedact,
            },
          );
          const paperSpoofPath = `${eventId}/${memberAId}/${reqPaperId}/${randomUUID().toLowerCase()}.pdf`;
          const memberStoragePaperRes = await apiRequest(
            fetchImpl,
            baseUrl,
            `/storage/v1/object/event-documents/${paperSpoofPath}`,
            {
              method: 'POST',
              headers: { ...headersA, 'Content-Type': 'application/pdf' },
              body: SAMPLE_PDF_BYTES,
              secrets: secretsToRedact,
            },
          );
          if (memberStoragePaperRes.ok) {
            uploadedPaths.push(paperSpoofPath);
          }

          const reviewedByOk =
            !adminToken ||
            !adminId ||
            String(paperRow?.reviewed_by || '').toLowerCase() === String(adminId).toLowerCase();

          const ok8b =
            isBlockedMutation(memberInsertPaperRes) &&
            Boolean(paperRow?.reviewed_at) &&
            reviewedByOk &&
            readPaperARes.status === 200 &&
            firstRow(readPaperARes.data)?.status === 'paper_delivered' &&
            readPaperBRes.status === 200 &&
            Array.isArray(readPaperBRes.data) &&
            readPaperBRes.data.length === 0 &&
            isBlockedMutation(memberPatchPaperRes) &&
            isBlockedMutation(memberDeletePaperRes) &&
            !memberStoragePaperRes.ok;

          record(
            '8b',
            'Paper-delivered document: admin-only set, member read-only, DB+Storage overwrite blocked',
            ok8b,
            ok8b
              ? `memberInsert HTTP ${memberInsertPaperRes.status}, memberPatch HTTP ${memberPatchPaperRes.status}, memberDelete HTTP ${memberDeletePaperRes.status}, storagePost HTTP ${memberStoragePaperRes.status}`
              : `memberInsert=${memberInsertPaperRes.status}, readA=${readPaperARes.status}, readB=${readPaperBRes.data?.length}, patch=${memberPatchPaperRes.status}, del=${memberDeletePaperRes.status}, storage=${memberStoragePaperRes.status}`,
          );
        }
      }
    }

    // 9. Member A CANNOT mark payment 'paid', and CAN mark IBAN payment 'pending'
    if (!paymentId) {
      const fallbackPayRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/payments?event_id=eq.${eventId}&member_id=eq.${memberAId}&select=id`,
        { method: 'GET', headers: buildKeyHeaders(secretKey), secrets: secretsToRedact },
      );
      paymentId = firstRow(fallbackPayRes.data)?.id ?? null;
    }

    if (!paymentId) {
      record(
        9,
        'Member A cannot mark payment paid, and can mark IBAN payment pending',
        false,
        'Skipped (no payment row found)',
        true,
      );
    } else {
      const headersA = { ...buildKeyHeaders(publicKey, accessTokenA), Prefer: 'return=representation' };
      const markPaidRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/payments?id=eq.${paymentId}`,
        {
          method: 'PATCH',
          headers: headersA,
          body: { status: 'paid' },
          secrets: secretsToRedact,
        },
      );
      const markPendingRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/payments?id=eq.${paymentId}`,
        {
          method: 'PATCH',
          headers: headersA,
          body: { status: 'pending' },
          secrets: secretsToRedact,
        },
      );
      const pendingRow = firstRow(markPendingRes.data);
      const ok9 =
        isBlockedMutation(markPaidRes) &&
        markPendingRes.ok &&
        pendingRow?.status === 'pending' &&
        Boolean(pendingRow?.member_marked_pending_at) &&
        pendingRow?.marked_by === null &&
        pendingRow?.marked_at === null;

      record(
        9,
        'Member A cannot mark payment paid, and can mark IBAN payment pending',
        ok9,
        ok9
          ? `markPaid rejected (HTTP ${markPaidRes.status}); markPending HTTP ${markPendingRes.status} stamped member_marked_pending_at`
          : `markPaid=${markPaidRes.status}, markPending=${markPendingRes.status}, status=${pendingRow?.status}`,
      );
    }

    // 9b. Method 'all': Member A sees event_date + 'all' payment, CANNOT mark paid, CAN mark pending
    {
      const allEventRes = await apiRequest(fetchImpl, baseUrl, '/rest/v1/events', {
        method: 'POST',
        headers: seedHeaders,
        body: {
          title: `RLS All-Methods Event ${hex}`,
          description: 'Verifies method=all CHECK, RLS, and guard trigger',
          deadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
          event_date: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
          event_time: null,
          payment_enabled: true,
          payment_method: 'all',
          payment_amount_cents: 2500,
          payment_currency: 'EUR',
          payment_paypal_handle: 'groupadmin',
          payment_iban_holder: 'Group Admin',
          payment_iban: 'DE89370400440532013000',
          ...(adminId ? { created_by: adminId } : {}),
        },
        secrets: secretsToRedact,
      });
      const allEventId = firstRow(allEventRes.data)?.id ?? null;
      if (allEventId) {
        extraEventIds.push(allEventId);
      }

      if (!allEventRes.ok || !allEventId) {
        record(
          '9b',
          'Method all: Member A cannot mark paid and can mark pending',
          false,
          `Failed creating method=all event (HTTP ${allEventRes.status}${allEventRes.detail ? `: ${allEventRes.detail}` : ''})`,
        );
      } else {
        const assignAllRes = await apiRequest(fetchImpl, baseUrl, '/rest/v1/event_members', {
          method: 'POST',
          headers: seedHeaders,
          body: { event_id: allEventId, member_id: memberAId },
          secrets: secretsToRedact,
        });
        const headersA = buildKeyHeaders(publicKey, accessTokenA);
        const headersARep = { ...headersA, Prefer: 'return=representation' };
        const allPayReadRes = await apiRequest(
          fetchImpl,
          baseUrl,
          `/rest/v1/payments?event_id=eq.${allEventId}&member_id=eq.${memberAId}&select=id,method,status`,
          { method: 'GET', headers: headersA, secrets: secretsToRedact },
        );
        const allPayRow = firstRow(allPayReadRes.data);
        const allPayId = allPayRow?.id ?? null;

        if (!assignAllRes.ok || !allPayId || allPayRow?.method !== 'all') {
          record(
            '9b',
            'Method all: Member A cannot mark paid and can mark pending',
            false,
            `assign=${assignAllRes.status}, read=${allPayReadRes.status}, method=${allPayRow?.method ?? 'none'}`,
          );
        } else {
          const markPaidAllRes = await apiRequest(
            fetchImpl,
            baseUrl,
            `/rest/v1/payments?id=eq.${allPayId}`,
            {
              method: 'PATCH',
              headers: headersARep,
              body: { status: 'paid' },
              secrets: secretsToRedact,
            },
          );
          const markPendingAllRes = await apiRequest(
            fetchImpl,
            baseUrl,
            `/rest/v1/payments?id=eq.${allPayId}`,
            {
              method: 'PATCH',
              headers: headersARep,
              body: { status: 'pending' },
              secrets: secretsToRedact,
            },
          );
          const pendingAllRow = firstRow(markPendingAllRes.data);
          const ok9b =
            isBlockedMutation(markPaidAllRes) &&
            markPendingAllRes.ok &&
            pendingAllRow?.method === 'all' &&
            pendingAllRow?.status === 'pending' &&
            Boolean(pendingAllRow?.member_marked_pending_at) &&
            pendingAllRow?.marked_by === null &&
            pendingAllRow?.marked_at === null;

          record(
            '9b',
            'Method all: Member A cannot mark paid and can mark pending',
            ok9b,
            ok9b
              ? `markPaid rejected (HTTP ${markPaidAllRes.status}); markPending HTTP ${markPendingAllRes.status} on method=all`
              : `markPaid=${markPaidAllRes.status}, markPending=${markPendingAllRes.status}, status=${pendingAllRow?.status}`,
          );
        }
      }
    }

    // 10a. Admin-JWT reads upload/payment, signs URL, approves upload & marks payment paid (or skips cleanly if adminToken is null)
    let uploadIsApproved = false;
    if (!uploadId || !paymentId || !uploadedFilePath) {
      if (!adminToken) {
        record(
          '10a',
          'Admin-JWT reads upload/payment, signs URL, approves upload & marks payment paid',
          true,
          'SKIPPED admin-JWT read/write (existing admin present; pass ADMIN_EMAIL & ADMIN_PASSWORD)',
          true,
        );
      } else {
        record(
          '10a',
          'Admin-JWT reads upload/payment, signs URL, approves upload & marks payment paid',
          false,
          'Skipped (missing uploadId or paymentId from earlier checks)',
          true,
        );
      }
    } else if (adminToken) {
      const headersAdmin = buildKeyHeaders(publicKey, adminToken);
      const headersAdminRep = { ...headersAdmin, Prefer: 'return=representation' };

      const [readUploadRes, readPaymentRes, adminSignRes] = await Promise.all([
        apiRequest(
          fetchImpl,
          baseUrl,
          `/rest/v1/document_uploads?id=eq.${uploadId}&select=id,status,file_path`,
          { method: 'GET', headers: headersAdmin, secrets: secretsToRedact },
        ),
        apiRequest(
          fetchImpl,
          baseUrl,
          `/rest/v1/payments?id=eq.${paymentId}&select=id,status`,
          { method: 'GET', headers: headersAdmin, secrets: secretsToRedact },
        ),
        apiRequest(
          fetchImpl,
          baseUrl,
          `/storage/v1/object/sign/event-documents/${uploadedFilePath}`,
          {
            method: 'POST',
            headers: headersAdmin,
            body: { expiresIn: 60 },
            secrets: secretsToRedact,
          },
        ),
      ]);

      const approveUploadRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/document_uploads?id=eq.${uploadId}`,
        {
          method: 'PATCH',
          headers: headersAdminRep,
          body: { status: 'approved', review_note: 'Approved by RLS Admin' },
          secrets: secretsToRedact,
        },
      );
      const markPaidAdminRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/payments?id=eq.${paymentId}`,
        {
          method: 'PATCH',
          headers: headersAdminRep,
          body: { status: 'paid' },
          secrets: secretsToRedact,
        },
      );

      const approvedRow = firstRow(approveUploadRes.data);
      const paidRow = firstRow(markPaidAdminRes.data);
      uploadIsApproved = approvedRow?.status === 'approved';

      const markedByMatches = adminId
        ? String(paidRow?.marked_by || '').toLowerCase() === String(adminId).toLowerCase()
        : Boolean(paidRow?.marked_by);
      const ok10a =
        readUploadRes.status === 200 &&
        firstRow(readUploadRes.data)?.id === uploadId &&
        readPaymentRes.status === 200 &&
        firstRow(readPaymentRes.data)?.id === paymentId &&
        adminSignRes.ok &&
        extractSignedUrl(adminSignRes.data).length > 0 &&
        approveUploadRes.ok &&
        uploadIsApproved &&
        Boolean(approvedRow?.reviewed_by) &&
        Boolean(approvedRow?.reviewed_at) &&
        markPaidAdminRes.ok &&
        paidRow?.status === 'paid' &&
        markedByMatches &&
        Boolean(paidRow?.marked_at);

      record(
        '10a',
        'Admin-JWT reads upload/payment, signs URL, approves upload & marks payment paid',
        ok10a,
        ok10a
          ? 'Admin read upload/payment, signed URL, approved upload, and stamped paid marked_by & marked_at'
          : `readUp=${readUploadRes.status}, readPay=${readPaymentRes.status}, sign=${adminSignRes.status}, approve=${approveUploadRes.status}(${approvedRow?.status}), pay=${markPaidAdminRes.status}(${paidRow?.status}, marked_by=${Boolean(paidRow?.marked_by)}, marked_at=${Boolean(paidRow?.marked_at)})`,
      );
    } else {
      record(
        '10a',
        'Admin-JWT reads upload/payment, signs URL, approves upload & marks payment paid',
        true,
        'SKIPPED admin-JWT read/write (existing admin present; pass ADMIN_EMAIL & ADMIN_PASSWORD)',
        true,
      );

      const secretRepHeaders = { ...buildKeyHeaders(secretKey), Prefer: 'return=representation' };
      const [seedApproveRes, seedPaidRes] = await Promise.all([
        apiRequest(fetchImpl, baseUrl, `/rest/v1/document_uploads?id=eq.${uploadId}`, {
          method: 'PATCH',
          headers: secretRepHeaders,
          body: { status: 'approved', review_note: 'Approved via secretKey for lock check' },
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, `/rest/v1/payments?id=eq.${paymentId}`, {
          method: 'PATCH',
          headers: secretRepHeaders,
          body: { status: 'paid' },
          secrets: secretsToRedact,
        }),
      ]);
      uploadIsApproved =
        seedApproveRes.ok &&
        firstRow(seedApproveRes.data)?.status === 'approved' &&
        seedPaidRes.ok &&
        firstRow(seedPaidRes.data)?.status === 'paid';
    }

    // 10b. Approved-upload lock: Member A CANNOT overwrite approved upload (DB + Storage)
    if (!uploadId || !uploadedFilePath || !uploadIsApproved) {
      record(
        '10b',
        'Approved-upload lock blocks Member A overwrite (DB + Storage)',
        false,
        'Skipped/failed (upload could not be approved for lock verification)',
        true,
      );
    } else {
      const replacementPath = `${eventId}/${memberAId}/${reqId}/${randomUUID().toLowerCase()}.pdf`;
      const headersA = buildKeyHeaders(publicKey, accessTokenA);

      const patchApprovedRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/document_uploads?id=eq.${uploadId}`,
        {
          method: 'PATCH',
          headers: { ...headersA, Prefer: 'return=representation' },
          body: {
            file_path: replacementPath,
            file_name: 'overwrite.pdf',
            status: 'uploaded',
            review_note: null,
            reviewed_by: null,
            reviewed_at: null,
          },
          secrets: secretsToRedact,
        },
      );
      const postNewStorageRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/storage/v1/object/event-documents/${replacementPath}`,
        {
          method: 'POST',
          headers: { ...headersA, 'Content-Type': 'application/pdf' },
          body: SAMPLE_PDF_BYTES,
          secrets: secretsToRedact,
        },
      );
      if (postNewStorageRes.ok) {
        uploadedPaths.push(replacementPath);
      }

      const putExistingStorageRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/storage/v1/object/event-documents/${uploadedFilePath}`,
        {
          method: 'PUT',
          headers: { ...headersA, 'Content-Type': 'application/pdf' },
          body: SAMPLE_PDF_BYTES,
          secrets: secretsToRedact,
        },
      );

      const verifyLockedRes = await apiRequest(
        fetchImpl,
        baseUrl,
        `/rest/v1/document_uploads?id=eq.${uploadId}&select=status,file_path`,
        {
          method: 'GET',
          headers: buildKeyHeaders(secretKey),
          secrets: secretsToRedact,
        },
      );
      const lockedRow = firstRow(verifyLockedRes.data);
      const dbUnchanged =
        verifyLockedRes.ok &&
        lockedRow?.status === 'approved' &&
        lockedRow?.file_path === uploadedFilePath;

      const ok10b =
        isBlockedMutation(patchApprovedRes) &&
        dbUnchanged &&
        !postNewStorageRes.ok &&
        !putExistingStorageRes.ok;

      record(
        '10b',
        'Approved-upload lock blocks Member A overwrite (DB + Storage)',
        ok10b,
        ok10b
          ? `Blocked DB PATCH (HTTP ${patchApprovedRes.status}), Storage POST (HTTP ${postNewStorageRes.status}), Storage PUT (HTTP ${putExistingStorageRes.status})`
          : `dbPatch=${patchApprovedRes.status}, dbUnchanged=${dbUnchanged}, storagePost=${postNewStorageRes.status}, storagePut=${putExistingStorageRes.status}`,
      );
    }

    // Probe Check 12, Email Security Checks 13a/13b, Check 14 (Teacher read-only), and Check 15 (Participation) while Member A is still active
    const check12Result = await runEdgeFunctionCheck(accessTokenA);
    const emailChecks = await runEmailSecurityChecks(accessTokenA);

    // 14. Teacher read-only isolation (reads event/students/docs/payments; blocked from emails, Storage, admin profiles, writes, RPC/functions)
    let check14Result;
    {
      const headersT = buildKeyHeaders(publicKey, accessTokenTeacher);
      const headersTRep = { ...headersT, Prefer: 'return=representation' };
      const [
        tEventsRes,
        tMembersRes,
        tReqsRes,
        tUploadsRes,
        tPaymentsRes,
        tStudentProfRes,
        tAdminProfRes,
        tEmailsRes,
        tEmailLogsRes,
        tStorageSignRes,
        tStorageUploadRes,
        tStorageSummaryRes,
        tAdminMembersFnRes,
        tSendEmailsFnRes,
        tCreateEventRes,
        tUpdateEventMemberRes,
        tUpdateUploadRes,
        tUpdatePaymentRes,
      ] = await Promise.all([
        apiRequest(fetchImpl, baseUrl, `/rest/v1/events?id=eq.${eventId}&select=id`, {
          method: 'GET',
          headers: headersT,
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, `/rest/v1/event_members?event_id=eq.${eventId}&select=event_id,member_id,participation_response`, {
          method: 'GET',
          headers: headersT,
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, `/rest/v1/document_requirements?event_id=eq.${eventId}&select=id`, {
          method: 'GET',
          headers: headersT,
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, `/rest/v1/document_uploads?event_id=eq.${eventId}&select=id,status`, {
          method: 'GET',
          headers: headersT,
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, `/rest/v1/payments?event_id=eq.${eventId}&select=id,status`, {
          method: 'GET',
          headers: headersT,
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, `/rest/v1/profiles?id=eq.${memberAId}&select=id,role`, {
          method: 'GET',
          headers: headersT,
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, `/rest/v1/profiles?role=eq.admin&select=id,role`, {
          method: 'GET',
          headers: headersT,
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, `/rest/v1/event_emails?event_id=eq.${eventId}&select=id`, {
          method: 'GET',
          headers: headersT,
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, `/rest/v1/event_email_logs?event_id=eq.${eventId}&select=id`, {
          method: 'GET',
          headers: headersT,
          secrets: secretsToRedact,
        }),
        uploadedFilePath
          ? apiRequest(
              fetchImpl,
              baseUrl,
              `/storage/v1/object/sign/event-documents/${uploadedFilePath}`,
              {
                method: 'POST',
                headers: headersT,
                body: { expiresIn: 60 },
                secrets: secretsToRedact,
              },
            )
          : Promise.resolve({ ok: false, status: 403, data: null }),
        apiRequest(
          fetchImpl,
          baseUrl,
          `/storage/v1/object/event-documents/${eventId}/${teacherId}/${reqId}/${randomUUID().toLowerCase()}.pdf`,
          {
            method: 'POST',
            headers: { ...headersT, 'Content-Type': 'application/pdf' },
            body: SAMPLE_PDF_BYTES,
            secrets: secretsToRedact,
          },
        ),
        apiRequest(fetchImpl, baseUrl, '/rest/v1/rpc/admin_storage_summary', {
          method: 'POST',
          headers: headersT,
          body: {},
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, '/functions/v1/admin-members', {
          method: 'POST',
          headers: headersT,
          body: { action: 'create_member', email: `t-probe-${hex}@example.com`, full_name: 'Blocked' },
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, '/functions/v1/send-event-emails', {
          method: 'POST',
          headers: headersT,
          body: { action: 'process_due' },
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, '/rest/v1/events', {
          method: 'POST',
          headers: headersTRep,
          body: {
            title: `Teacher Blocked Event ${hex}`,
            description: '',
            deadline: new Date(Date.now() + 86400000).toISOString(),
            payment_enabled: false,
          },
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, `/rest/v1/event_members?event_id=eq.${eventId}&member_id=eq.${memberAId}`, {
          method: 'PATCH',
          headers: headersTRep,
          body: { participation_response: 'not_attending' },
          secrets: secretsToRedact,
        }),
        uploadId
          ? apiRequest(fetchImpl, baseUrl, `/rest/v1/document_uploads?id=eq.${uploadId}`, {
              method: 'PATCH',
              headers: headersTRep,
              body: { status: 'rejected', review_note: 'teacher spoof' },
              secrets: secretsToRedact,
            })
          : Promise.resolve({ ok: false, status: 403, data: null }),
        paymentId
          ? apiRequest(fetchImpl, baseUrl, `/rest/v1/payments?id=eq.${paymentId}`, {
              method: 'PATCH',
              headers: headersTRep,
              body: { status: 'paid' },
              secrets: secretsToRedact,
            })
          : Promise.resolve({ ok: false, status: 403, data: null }),
      ]);

      const unexpectedTeacherEventId = firstRow(tCreateEventRes.data)?.id ?? null;
      if (unexpectedTeacherEventId) extraEventIds.push(unexpectedTeacherEventId);

      const fnAdminBlocked = tAdminMembersFnRes.status === 403 || tAdminMembersFnRes.status === 404;
      const fnEmailBlocked = tSendEmailsFnRes.status === 403 || tSendEmailsFnRes.status === 404;

      const ok14 =
        tEventsRes.status === 200 &&
        Array.isArray(tEventsRes.data) &&
        tEventsRes.data.length === 1 &&
        tMembersRes.status === 200 &&
        Array.isArray(tMembersRes.data) &&
        tMembersRes.data.length >= 1 &&
        tReqsRes.status === 200 &&
        Array.isArray(tReqsRes.data) &&
        tReqsRes.data.length >= 1 &&
        tUploadsRes.status === 200 &&
        Array.isArray(tUploadsRes.data) &&
        tUploadsRes.data.length >= 1 &&
        tPaymentsRes.status === 200 &&
        Array.isArray(tPaymentsRes.data) &&
        tPaymentsRes.data.length >= 1 &&
        tStudentProfRes.status === 200 &&
        firstRow(tStudentProfRes.data)?.id === memberAId &&
        isBlockedRead(tAdminProfRes) &&
        isBlockedRead(tEmailsRes) &&
        isBlockedRead(tEmailLogsRes) &&
        !tStorageSignRes.ok &&
        !tStorageUploadRes.ok &&
        !tStorageSummaryRes.ok &&
        fnAdminBlocked &&
        fnEmailBlocked &&
        isBlockedMutation(tCreateEventRes) &&
        isBlockedMutation(tUpdateEventMemberRes) &&
        isBlockedMutation(tUpdateUploadRes) &&
        isBlockedMutation(tUpdatePaymentRes);

      check14Result = {
        ok: ok14,
        skipped: false,
        detail: ok14
          ? `Reads OK (events/students/docs/payments); blocked emails=${tEmailsRes.status}/${tEmailLogsRes.status}, storage=${tStorageSignRes.status}/${tStorageUploadRes.status}, writes=${tCreateEventRes.status}/${tUpdateUploadRes.status}/${tUpdatePaymentRes.status}`
          : `reads=${tEventsRes.status}/${tMembersRes.status}/${tUploadsRes.status}/${tPaymentsRes.status}/${tStudentProfRes.status}, adminProf=${tAdminProfRes.status}, emails=${tEmailsRes.status}/${tEmailLogsRes.status}, storage=${tStorageSignRes.status}/${tStorageUploadRes.status}, rpc=${tStorageSummaryRes.status}, writes=${tCreateEventRes.status}/${tUpdateEventMemberRes.status}/${tUpdateUploadRes.status}/${tUpdatePaymentRes.status}`,
      };
    }

    // 15. Student participation updates & Teacher assignment guard
    let check15Result;
    {
      const headersARep = { ...buildKeyHeaders(publicKey, accessTokenA), Prefer: 'return=representation' };
      const headersBRep = { ...buildKeyHeaders(publicKey, accessTokenB), Prefer: 'return=representation' };

      const [attendRes, declineRes, pendingRes, crossStudentRes, assignTeacherRes] =
        await Promise.all([
          apiRequest(
            fetchImpl,
            baseUrl,
            `/rest/v1/event_members?event_id=eq.${eventId}&member_id=eq.${memberAId}`,
            {
              method: 'PATCH',
              headers: headersARep,
              body: { participation_response: 'attending' },
              secrets: secretsToRedact,
            },
          ),
          apiRequest(
            fetchImpl,
            baseUrl,
            `/rest/v1/event_members?event_id=eq.${eventId}&member_id=eq.${memberAId}`,
            {
              method: 'PATCH',
              headers: headersARep,
              body: { participation_response: 'not_attending' },
              secrets: secretsToRedact,
            },
          ),
          apiRequest(
            fetchImpl,
            baseUrl,
            `/rest/v1/event_members?event_id=eq.${eventId}&member_id=eq.${memberAId}`,
            {
              method: 'PATCH',
              headers: headersARep,
              body: { participation_response: 'pending' },
              secrets: secretsToRedact,
            },
          ),
          apiRequest(
            fetchImpl,
            baseUrl,
            `/rest/v1/event_members?event_id=eq.${eventId}&member_id=eq.${memberAId}`,
            {
              method: 'PATCH',
              headers: headersBRep,
              body: { participation_response: 'attending' },
              secrets: secretsToRedact,
            },
          ),
          apiRequest(fetchImpl, baseUrl, '/rest/v1/event_members', {
            method: 'POST',
            headers: seedHeaders,
            body: { event_id: eventId, member_id: teacherId },
            secrets: secretsToRedact,
          }),
        ]);

      const attendRow = firstRow(attendRes.data);
      const declineRow = firstRow(declineRes.data);
      const ok15 =
        attendRes.ok &&
        attendRow?.participation_response === 'attending' &&
        Boolean(attendRow?.participation_responded_at) &&
        declineRes.ok &&
        declineRow?.participation_response === 'not_attending' &&
        isBlockedMutation(pendingRes) &&
        isBlockedMutation(crossStudentRes) &&
        isBlockedMutation(assignTeacherRes);

      check15Result = {
        ok: ok15,
        skipped: false,
        detail: ok15
          ? `attending=${attendRes.status}, not_attending=${declineRes.status}, pendingBlocked=${pendingRes.status}, crossStudent=${crossStudentRes.status}, assignTeacher=${assignTeacherRes.status}`
          : `attend=${attendRes.status}(${attendRow?.participation_response}), decline=${declineRes.status}(${declineRow?.participation_response}), pending=${pendingRes.status}, cross=${crossStudentRes.status}, assignTeacher=${assignTeacherRes.status}`,
      };
    }

    // 11. Deactivated Member A is immediately blocked from reading own rows with unexpired accessTokenA
    {
      const [deactProfileRes, banRes] = await Promise.all([
        apiRequest(fetchImpl, baseUrl, `/rest/v1/profiles?id=eq.${memberAId}`, {
          method: 'PATCH',
          headers: { ...buildKeyHeaders(secretKey), Prefer: 'return=representation' },
          body: { is_active: false, archived_at: new Date().toISOString() },
          secrets: secretsToRedact,
        }),
        apiRequest(fetchImpl, baseUrl, `/auth/v1/admin/users/${memberAId}`, {
          method: 'PUT',
          headers: buildKeyHeaders(secretKey),
          body: { ban_duration: '876600h' },
          secrets: secretsToRedact,
        }),
      ]);

      const deactivatedRow = firstRow(deactProfileRes.data);
      if (!deactProfileRes.ok || deactivatedRow?.is_active !== false || !banRes.ok) {
        record(
          11,
          'Deactivated Member A immediately blocked while using unexpired accessTokenA',
          false,
          `Failed to deactivate/ban Member A (profile=${deactProfileRes.status}, ban=${banRes.status})`,
        );
      } else {
        const headersA = buildKeyHeaders(publicKey, accessTokenA);
        const [evRes, upRes, payRes, profRes] = await Promise.all([
          apiRequest(fetchImpl, baseUrl, `/rest/v1/events?id=eq.${eventId}&select=id`, {
            method: 'GET',
            headers: headersA,
            secrets: secretsToRedact,
          }),
          apiRequest(
            fetchImpl,
            baseUrl,
            `/rest/v1/document_uploads?event_id=eq.${eventId}&select=id`,
            { method: 'GET', headers: headersA, secrets: secretsToRedact },
          ),
          apiRequest(fetchImpl, baseUrl, `/rest/v1/payments?event_id=eq.${eventId}&select=id`, {
            method: 'GET',
            headers: headersA,
            secrets: secretsToRedact,
          }),
          apiRequest(fetchImpl, baseUrl, `/rest/v1/profiles?id=eq.${memberAId}&select=id`, {
            method: 'GET',
            headers: headersA,
            secrets: secretsToRedact,
          }),
        ]);

        const ok11 =
          isBlockedRead(evRes) &&
          isBlockedRead(upRes) &&
          isBlockedRead(payRes) &&
          isBlockedRead(profRes);

        record(
          11,
          'Deactivated Member A immediately blocked while using unexpired accessTokenA',
          ok11,
          ok11
            ? `Blocked all 4 tables (events=${evRes.status}, uploads=${upRes.status}, payments=${payRes.status}, profiles=${profRes.status})`
            : `events=${evRes.status}/${evRes.data?.length}, uploads=${upRes.status}/${upRes.data?.length}, payments=${payRes.status}/${payRes.data?.length}, profiles=${profRes.status}/${profRes.data?.length}`,
        );
      }
    }

    // 12. Edge Function admin-members check
    record(
      12,
      'Edge Function admin-members rejects Member A (HTTP 403)',
      check12Result.ok,
      check12Result.detail,
      check12Result.skipped,
    );

    // 13a. Admin-only RLS on event_emails & event_email_logs + public health_ping()
    record(
      '13a',
      'anon and Member A blocked from event_emails & event_email_logs; health_ping() returns true',
      emailChecks.check13a.ok,
      emailChecks.check13a.detail,
      emailChecks.check13a.skipped,
    );

    // 13b. Edge Function send-event-emails check
    record(
      '13b',
      'Edge Function send-event-emails rejects Member A (HTTP 403) and invalid cron secret (HTTP 401)',
      emailChecks.check13b.ok,
      emailChecks.check13b.detail,
      emailChecks.check13b.skipped,
    );

    // 14. Teacher read-only isolation
    record(
      14,
      'Teacher reads events/students/docs/payments; blocked from emails, Storage, admin profiles, writes & RPCs',
      check14Result.ok,
      check14Result.detail,
      check14Result.skipped,
    );

    // 15. Student participation updates & Teacher assignment guard
    record(
      15,
      'Student A sets attending/not_attending; pending, cross-student spoof & teacher assignment blocked',
      check15Result.ok,
      check15Result.detail,
      check15Result.skipped,
    );
  } finally {
    // Cleanup in reverse dependency order (best-effort)
    for (const objectPath of uploadedPaths) {
      try {
        await apiRequest(fetchImpl, baseUrl, `/storage/v1/object/event-documents/${objectPath}`, {
          method: 'DELETE',
          headers: buildKeyHeaders(secretKey),
          secrets: secretsToRedact,
        });
      } catch {
        // Best-effort Storage object cleanup
      }
    }

    const eventsToDelete = [...new Set([...(eventId ? [eventId] : []), ...extraEventIds])];
    for (const evId of eventsToDelete) {
      try {
        await apiRequest(fetchImpl, baseUrl, `/rest/v1/events?id=eq.${evId}`, {
          method: 'DELETE',
          headers: buildKeyHeaders(secretKey),
          secrets: secretsToRedact,
        });
      } catch {
        // Best-effort event cleanup (cascades event_members, requirements, uploads, payments)
      }
    }

    const membersToDelete = [memberAId, memberBId, teacherId, ...extraUserIds].filter(Boolean);
    for (const uid of membersToDelete) {
      try {
        await apiRequest(fetchImpl, baseUrl, `/auth/v1/admin/users/${uid}`, {
          method: 'DELETE',
          headers: buildKeyHeaders(secretKey),
          secrets: secretsToRedact,
        });
      } catch {
        // Best-effort member cleanup
      }
    }

    if (createdTempAdmin && tempAdminId) {
      try {
        await apiRequest(fetchImpl, baseUrl, `/auth/v1/admin/users/${tempAdminId}`, {
          method: 'DELETE',
          headers: buildKeyHeaders(secretKey),
          secrets: secretsToRedact,
        });
      } catch {
        // Best-effort temporary admin cleanup
      }
    }
  }

  const passed =
    results.length > 0 &&
    results.every((r) => (r.skipped ? r.ok !== false : r.ok === true));
  printSummary(results, passed, logger);
  return { passed, results };
}

async function main() {
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const publicKey = (process.env.SUPABASE_PUBLIC_KEY || process.env.SUPABASE_ANON_KEY)?.trim();
  const secretKey = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  const adminEmail = process.env.ADMIN_EMAIL || '';
  const adminPassword = process.env.ADMIN_PASSWORD || '';

  const missing = [];
  if (!supabaseUrl) missing.push('SUPABASE_URL');
  if (!publicKey) missing.push('SUPABASE_PUBLIC_KEY (or SUPABASE_ANON_KEY)');
  if (!secretKey) missing.push('SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY)');

  if (missing.length > 0) {
    console.error(`Missing required environment variables: ${missing.join(', ')}`);
    console.error(
      'Usage:\n  SUPABASE_URL="https://<ref>.supabase.co" \\\n  SUPABASE_PUBLIC_KEY="<publishable-or-anon-key>" \\\n  SUPABASE_SECRET_KEY="<secret-or-service-role-key>" \\\n  [ADMIN_EMAIL="<admin-email>" ADMIN_PASSWORD="<admin-password>"] \\\n  node scripts/verify-rls.mjs',
    );
    process.exitCode = 2;
    return;
  }

  try {
    const { passed } = await runRlsVerificationSuite({
      supabaseUrl,
      publicKey,
      secretKey,
      adminEmail,
      adminPassword,
    });
    process.exitCode = passed ? 0 : 1;
  } catch (err) {
    const secrets = [publicKey, secretKey, adminPassword].filter(Boolean);
    console.error(
      'RLS verification aborted with error:',
      sanitizeMessage(err?.message || String(err), secrets),
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
