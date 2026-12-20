import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_FOLLOWUP_OFFSET_HOURS,
  buildSamplePreviewContext,
  computeDefaultEmailSchedules,
  computeRealignedSendAt,
  formatPaymentInstructionsText,
  renderEmailTemplate,
  validateEventEmailDrafts,
} from '../docs/js/email-templates.js';
import {
  createSendEventEmailsHandler,
  timingSafeEqualStrings,
} from '../supabase/functions/send-event-emails/handler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function collectJsFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(full));
    } else if (entry.isFile() && /\.js$/i.test(entry.name)) {
      results.push(full);
    }
  }
  return results.sort();
}

function createFakeSupabaseAdmin(seed = {}) {
  const db = {
    profiles: (seed.profiles ?? []).map((r) => ({ ...r })),
    events: (seed.events ?? []).map((r) => ({ ...r })),
    event_members: (seed.event_members ?? []).map((r) => ({ ...r })),
    document_requirements: (seed.document_requirements ?? []).map((r) => ({ ...r })),
    document_uploads: (seed.document_uploads ?? []).map((r) => ({ ...r })),
    payments: (seed.payments ?? []).map((r) => ({ ...r })),
    event_emails: (seed.event_emails ?? []).map((r) => ({ ...r })),
    event_email_logs: (seed.event_email_logs ?? []).map((r) => ({ ...r })),
  };
  const tokens = new Map(Object.entries(seed.tokens ?? {}));

  const applyFilters = (rows, filters) =>
    rows.filter((row) =>
      filters.every((f) => {
        const val = row?.[f.col];
        if (f.op === 'eq') return val === f.val;
        if (f.op === 'in') return f.val.includes(val);
        if (f.op === 'lte') return String(val ?? '') <= String(f.val);
        if (f.op === 'gte') return String(val ?? '') >= String(f.val);
        return true;
      }),
    );

  const makeBuilder = (tableName) => {
    const state = {
      filters: [],
      orders: [],
      mode: 'select',
      selectOpts: null,
      updatePatch: null,
      insertPayload: null,
    };

    const exec = async () => {
      const table = db[tableName];
      if (!table) {
        return { data: null, error: { message: `Unknown table ${tableName}` } };
      }

      if (state.mode === 'insert') {
        const rows = Array.isArray(state.insertPayload)
          ? state.insertPayload
          : [state.insertPayload];
        const inserted = [];
        for (const item of rows) {
          if (
            tableName === 'event_email_logs' &&
            item.is_manual_resend === false &&
            item.status === 'sent'
          ) {
            const exists = table.some(
              (r) =>
                r.event_email_id === item.event_email_id &&
                r.member_id === item.member_id &&
                r.is_manual_resend === false &&
                r.status === 'sent',
            );
            if (exists) {
              return {
                data: null,
                error: { code: '23505', message: 'duplicate key value violates unique constraint' },
              };
            }
          }
          const newRow = {
            id: item.id || randomUUID(),
            created_at: item.created_at || new Date().toISOString(),
            ...item,
          };
          table.push(newRow);
          inserted.push({ ...newRow });
        }
        return { data: inserted, error: null };
      }

      const matched = applyFilters(table, state.filters);

      if (state.mode === 'update') {
        const updated = [];
        for (const row of matched) {
          Object.assign(row, state.updatePatch);
          updated.push({ ...row });
        }
        return { data: updated, error: null };
      }

      const sorted = [...matched];
      for (let i = state.orders.length - 1; i >= 0; i -= 1) {
        const { col, ascending } = state.orders[i];
        sorted.sort((a, b) => {
          const av = a?.[col] ?? '';
          const bv = b?.[col] ?? '';
          const cmp = av < bv ? -1 : av > bv ? 1 : 0;
          return ascending ? cmp : -cmp;
        });
      }

      if (state.selectOpts?.head) {
        return { data: null, count: sorted.length, error: null };
      }
      return {
        data: sorted.map((r) => ({ ...r })),
        count: sorted.length,
        error: null,
      };
    };

    const builder = {
      select(_cols, opts = null) {
        if (state.mode !== 'update' && state.mode !== 'insert') {
          state.mode = 'select';
        }
        state.selectOpts = opts;
        return builder;
      },
      insert(payload) {
        state.mode = 'insert';
        state.insertPayload = payload;
        return builder;
      },
      update(patch) {
        state.mode = 'update';
        state.updatePatch = patch;
        return builder;
      },
      eq(col, val) {
        state.filters.push({ op: 'eq', col, val });
        return builder;
      },
      in(col, val) {
        state.filters.push({ op: 'in', col, val });
        return builder;
      },
      lte(col, val) {
        state.filters.push({ op: 'lte', col, val });
        return builder;
      },
      gte(col, val) {
        state.filters.push({ op: 'gte', col, val });
        return builder;
      },
      order(col, { ascending = true } = {}) {
        state.orders.push({ col, ascending });
        return builder;
      },
      async maybeSingle() {
        const res = await exec();
        if (res.error) return { data: null, error: res.error };
        return { data: res.data?.[0] ?? null, error: null };
      },
      async single() {
        const res = await exec();
        if (res.error) return { data: null, error: res.error };
        if (!res.data || res.data.length === 0) {
          return { data: null, error: { code: 'PGRST116', message: 'Not found' } };
        }
        return { data: res.data[0], error: null };
      },
      then(resolve, reject) {
        return exec().then(resolve, reject);
      },
    };

    return builder;
  };

  return {
    db,
    auth: {
      async getUser(token) {
        const uid = tokens.get(token);
        if (!uid) return { data: { user: null }, error: { message: 'Invalid JWT' } };
        return { data: { user: { id: uid } }, error: null };
      },
    },
    from(tableName) {
      return makeBuilder(tableName);
    },
  };
}

test('Edge Function participation.js and templates.js are byte-for-byte identical to docs/js/ canonical modules', () => {
  const docsParticipation = fs.readFileSync(
    path.join(REPO_ROOT, 'docs/js/participation.js'),
    'utf8',
  );
  const fnParticipation = fs.readFileSync(
    path.join(REPO_ROOT, 'supabase/functions/send-event-emails/participation.js'),
    'utf8',
  );
  assert.equal(fnParticipation, docsParticipation);

  const docsTemplates = fs.readFileSync(
    path.join(REPO_ROOT, 'docs/js/email-templates.js'),
    'utf8',
  );
  const fnTemplates = fs.readFileSync(
    path.join(REPO_ROOT, 'supabase/functions/send-event-emails/templates.js'),
    'utf8',
  );
  assert.equal(fnTemplates, docsTemplates);
});

test('Email schedules default follow-up to 24h AFTER deadline and realign offsets accurately', () => {
  assert.equal(DEFAULT_FOLLOWUP_OFFSET_HOURS, 24);
  const deadline = '2026-06-15T18:00:00.000Z';
  const now = new Date('2026-06-01T08:30:00.000Z');
  const schedules = computeDefaultEmailSchedules(deadline, now);

  assert.equal(schedules.creation, '2026-06-01T08:30:00.000Z');
  assert.equal(schedules.deadline, '2026-06-15T18:00:00.000Z');
  assert.equal(schedules.followup, '2026-06-16T18:00:00.000Z');
  assert.equal(
    new Date(schedules.followup).getTime() - new Date(schedules.deadline).getTime(),
    24 * 60 * 60 * 1000,
  );

  // Preserve custom +48h followup offset when deadline shifts by +3 days
  const shifted = computeRealignedSendAt({
    oldDeadlineIso: '2026-06-15T18:00:00.000Z',
    newDeadlineIso: '2026-06-18T20:00:00.000Z',
    currentSendAtIso: '2026-06-17T18:00:00.000Z',
  });
  assert.equal(shifted, '2026-06-20T20:00:00.000Z');
});

test('renderEmailTemplate is single-pass and formats all payment channels in Italian', () => {
  const rendered = renderEmailTemplate('Titolo: {{event_title}} | Link: {{site_url}} | {{unknown}}', {
    event_title: 'Gita {{site_url}}',
    site_url: 'https://hub.esempio.it',
  });
  assert.equal(
    rendered,
    'Titolo: Gita {{site_url}} | Link: https://hub.esempio.it | {{unknown}}',
  );

  const allBoth = formatPaymentInstructionsText(
    {
      payment_enabled: true,
      payment_method: 'all',
      payment_amount_cents: 2550,
      payment_currency: 'EUR',
      payment_paypal_handle: 'grupporossi',
      payment_iban_holder: 'ASD Rossi',
      payment_iban: 'IT60X0542811101000000123456',
      payment_reference_prefix: 'GITA26',
    },
    'Mario Rossi',
  );
  assert.match(allBoth, /https:\/\/paypal\.me\/grupporossi\/25\.50EUR/);
  assert.match(allBoth, /IT60 X054 2811 1010 0000 0123 456/);
  assert.match(allBoth, /ASD Rossi/);
  assert.match(allBoth, /GITA26 - Mario Rossi/);
  assert.match(allBoth, /di persona/);

  const physicalOnly = formatPaymentInstructionsText(
    {
      payment_enabled: true,
      payment_method: 'all',
      payment_amount_cents: 1000,
      payment_currency: 'EUR',
      payment_paypal_handle: null,
      payment_iban_holder: null,
      payment_iban: null,
    },
    'Luca Bianchi',
  );
  assert.equal(physicalOnly.includes('paypal.me'), false);
  assert.equal(physicalOnly.includes('Causale:'), false);
  assert.match(physicalOnly, /di persona/);

  const unconfCtx = buildSamplePreviewContext({
    event: {
      title: 'Campo Estivo',
      deadline: '2026-07-10T16:00:00.000Z',
      event_date: '2026-07-20',
      payment_enabled: true,
      payment_method: 'physical',
      payment_amount_cents: 1500,
      payment_currency: 'EUR',
    },
    requirements: [{ id: 'r1', name: 'Certificato medico', is_required: true }],
    siteUrl: 'https://hub.esempio.it',
    confirmed: false,
  });
  assert.equal(unconfCtx.participation_status, 'Non confermato');
  assert.match(unconfCtx.missing_items, /Certificato medico/);
  assert.match(unconfCtx.missing_items, /Pagamento non ancora effettuato/);
});

test('send-event-emails handler enforces CORS, admin JWT vs cron secret authorization, and test_smtp redaction', async () => {
  const cronSecret = 'cron-secret-super-segreto-123456';
  const appPassword = 'abcd efgh ijkl mnop';
  const adminId = randomUUID();
  const memberId = randomUUID();
  const inactiveAdminId = randomUUID();

  const fakeAdmin = createFakeSupabaseAdmin({
    profiles: [
      { id: adminId, email: 'admin@esempio.it', full_name: 'Admin', role: 'admin', is_active: true },
      { id: memberId, email: 'membro@esempio.it', full_name: 'Membro', role: 'member', is_active: true },
      {
        id: inactiveAdminId,
        email: 'oldadmin@esempio.it',
        full_name: 'Old Admin',
        role: 'admin',
        is_active: false,
      },
    ],
    tokens: {
      'admin-jwt': adminId,
      'member-jwt': memberId,
      'inactive-admin-jwt': inactiveAdminId,
    },
  });

  const sentPayloads = [];
  let shouldFailSmtp = false;

  const handler = createSendEventEmailsHandler({
    supabaseAdmin: fakeAdmin,
    allowedOrigin: 'https://hub.esempio.it',
    gmailUser: 'admin@gmail.com',
    gmailAppPassword: appPassword,
    cronSecret,
    siteUrl: 'https://hub.esempio.it',
    throttleDelayMs: 0,
    transport: {
      host: 'smtp.gmail.com',
      port: 465,
      async sendEmail(msg) {
        if (shouldFailSmtp) {
          throw new Error(`SMTP error using ${appPassword} and ${cronSecret}`);
        }
        sentPayloads.push(msg);
        return { ok: true, to: msg.to };
      },
    },
  });

  const preflight = await handler(new Request('https://fn.test/send-event-emails', { method: 'OPTIONS' }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://hub.esempio.it');
  assert.equal(preflight.headers.get('cache-control'), 'no-store');

  const unauth = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      body: JSON.stringify({ action: 'process_due' }),
    }),
  );
  assert.equal(unauth.status, 401);

  const memberAttempt = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer member-jwt' },
      body: JSON.stringify({ action: 'process_due' }),
    }),
  );
  assert.equal(memberAttempt.status, 403);

  const inactiveAttempt = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer inactive-admin-jwt' },
      body: JSON.stringify({ action: 'process_due' }),
    }),
  );
  assert.equal(inactiveAttempt.status, 403);

  const badCron = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { 'x-cron-secret': 'wrong-secret' },
      body: JSON.stringify({ action: 'process_due' }),
    }),
  );
  assert.equal(badCron.status, 401);

  const cronSendNowForbidden = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { 'x-cron-secret': cronSecret },
      body: JSON.stringify({ action: 'send_now', event_email_id: randomUUID() }),
    }),
  );
  assert.equal(cronSendNowForbidden.status, 403);

  const testSmtpOk = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-jwt' },
      body: JSON.stringify({ action: 'test_smtp', to: 'verifica@esempio.it' }),
    }),
  );
  assert.equal(testSmtpOk.status, 200);
  const testOkJson = await testSmtpOk.json();
  assert.equal(testOkJson.ok, true);
  assert.equal(testOkJson.port, 465);
  assert.equal(sentPayloads.length, 1);

  shouldFailSmtp = true;
  const testSmtpFail = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { 'x-cron-secret': cronSecret },
      body: JSON.stringify({ action: 'test_smtp' }),
    }),
  );
  assert.equal(testSmtpFail.status, 502);
  const failText = await testSmtpFail.text();
  assert.equal(failText.includes(appPassword), false);
  assert.equal(failText.includes(cronSecret), false);
  assert.equal(failText.includes('[REDACTED]'), true);
});

test('process_due enforces active members, participation rule at send time, at-most-once idempotency, retries, and Gmail 24h cap', async () => {
  const cronSecret = 'cron-secret-test-987654';
  const adminId = randomUUID();
  const memberConfirmedId = randomUUID();
  const memberUnconfirmedId = randomUUID();
  const memberInactiveId = randomUUID();
  const eventId = randomUUID();
  const deadlineEmailId = randomUUID();
  const reqMandatoryId = randomUUID();
  const reqOptionalId = randomUUID();

  let nowIso = '2026-10-10T10:05:00.000Z';

  const fakeAdmin = createFakeSupabaseAdmin({
    profiles: [
      { id: adminId, email: 'admin@esempio.it', full_name: 'Admin', role: 'admin', is_active: true },
      {
        id: memberConfirmedId,
        email: 'luca@esempio.it',
        full_name: 'Luca Verdi',
        role: 'member',
        is_active: true,
      },
      {
        id: memberUnconfirmedId,
        email: 'sara@esempio.it',
        full_name: 'Sara Neri',
        role: 'member',
        is_active: true,
      },
      {
        id: memberInactiveId,
        email: 'ex@esempio.it',
        full_name: 'Ex Membro',
        role: 'member',
        is_active: false,
      },
    ],
    events: [
      {
        id: eventId,
        title: 'Ritiro Autunnale',
        description: 'Portare scarpe da trekking',
        deadline: '2026-10-10T10:00:00.000Z',
        event_date: '2026-10-18',
        event_time: '09:00:00',
        payment_enabled: true,
        payment_method: 'physical',
        payment_amount_cents: 2000,
        payment_currency: 'EUR',
        is_archived: false,
      },
    ],
    event_members: [
      { event_id: eventId, member_id: memberConfirmedId, participation_response: 'attending' },
      { event_id: eventId, member_id: memberUnconfirmedId, participation_response: 'attending' },
      { event_id: eventId, member_id: memberInactiveId, participation_response: 'attending' },
    ],
    document_requirements: [
      { id: reqMandatoryId, event_id: eventId, name: 'Liberatoria', is_required: true, sort_order: 0 },
      { id: reqOptionalId, event_id: eventId, name: 'Allergie alimentari', is_required: false, sort_order: 1 },
    ],
    document_uploads: [
      // Luca has paper-delivered mandatory doc (NO optional doc!) -> satisfied!
      {
        id: randomUUID(),
        event_id: eventId,
        requirement_id: reqMandatoryId,
        member_id: memberConfirmedId,
        status: 'paper_delivered',
      },
      // Sara has rejected mandatory doc + unpaid -> non confermato
      {
        id: randomUUID(),
        event_id: eventId,
        requirement_id: reqMandatoryId,
        member_id: memberUnconfirmedId,
        status: 'rejected',
      },
    ],
    payments: [
      { id: randomUUID(), event_id: eventId, member_id: memberConfirmedId, status: 'paid' },
      { id: randomUUID(), event_id: eventId, member_id: memberUnconfirmedId, status: 'to_pay' },
    ],
    event_emails: [
      {
        id: deadlineEmailId,
        event_id: eventId,
        email_type: 'deadline',
        enabled: true,
        send_at: '2026-10-10T10:00:00.000Z',
        status: 'scheduled',
        subject: 'Esito: {{event_title}}',
        body_text: 'CONFERMATO {{member_name}}: {{participation_status}}',
        body_unconfirmed_text: 'NON CONF {{member_name}}: {{participation_status}}\n{{missing_items}}',
        retry_count: 0,
      },
    ],
    tokens: { 'admin-jwt': adminId },
  });

  const sentMessages = [];
  let failRecipient = 'sara@esempio.it';

  const handler = createSendEventEmailsHandler({
    supabaseAdmin: fakeAdmin,
    gmailUser: 'admin@gmail.com',
    gmailAppPassword: 'abcdefghijklmnop',
    cronSecret,
    siteUrl: 'https://hub.esempio.it',
    throttleDelayMs: 0,
    maxDailyEmails: 3,
    nowFn: () => new Date(nowIso),
    transport: {
      host: 'smtp.gmail.com',
      port: 465,
      async sendEmail(msg) {
        if (msg.to === failRecipient) {
          throw new Error('Temporary SMTP 421 failure');
        }
        sentMessages.push(msg);
        return { ok: true, to: msg.to };
      },
    },
  });

  // First run: Luca succeeds, Sara fails, Inactive Ex Membro skipped completely.
  const run1 = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { 'x-cron-secret': cronSecret },
      body: JSON.stringify({ action: 'process_due' }),
    }),
  );
  assert.equal(run1.status, 200);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].to, 'luca@esempio.it');
  assert.equal(sentMessages[0].text, 'CONFERMATO Luca Verdi: Confermato');

  const emailRowAfterRun1 = fakeAdmin.db.event_emails.find((e) => e.id === deadlineEmailId);
  assert.equal(emailRowAfterRun1.status, 'failed');
  assert.equal(emailRowAfterRun1.retry_count, 1);
  assert.ok(emailRowAfterRun1.next_retry_at);

  // Immediately re-running cron before next_retry_at does nothing (respects backoff)
  const earlyRun = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { 'x-cron-secret': cronSecret },
      body: JSON.stringify({ action: 'process_due' }),
    }),
  );
  const earlyJson = await earlyRun.json();
  assert.equal(earlyJson.processedCount, 0);

  // Advance clock past backoff & recover SMTP: Luca MUST NOT receive duplicate; only Sara gets email!
  nowIso = '2026-10-10T10:12:00.000Z';
  failRecipient = null;
  const run2 = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { 'x-cron-secret': cronSecret },
      body: JSON.stringify({ action: 'process_due' }),
    }),
  );
  assert.equal(run2.status, 200);
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[1].to, 'sara@esempio.it');
  assert.match(sentMessages[1].text, /^NON CONF Sara Neri: Non confermato/);
  assert.match(sentMessages[1].text, /Liberatoria/);
  assert.match(sentMessages[1].text, /Pagamento non ancora effettuato/);

  const emailRowAfterRun2 = fakeAdmin.db.event_emails.find((e) => e.id === deadlineEmailId);
  assert.equal(emailRowAfterRun2.status, 'sent');

  // Re-running cron or admin send_now cannot duplicate once sent
  const duplicateAttempt = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-jwt' },
      body: JSON.stringify({ action: 'send_now', event_email_id: deadlineEmailId }),
    }),
  );
  assert.equal(duplicateAttempt.status, 409);

  // Single-member manual resend works and logs is_manual_resend=true (total logs sent = 3 == maxDailyEmails)
  const resendOk = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-jwt' },
      body: JSON.stringify({ action: 'resend_member', event_email_id: deadlineEmailId, member_id: memberConfirmedId }),
    }),
  );
  assert.equal(resendOk.status, 200);
  assert.equal(sentMessages.length, 3);
  assert.equal(fakeAdmin.db.event_email_logs.filter((l) => l.is_manual_resend).length, 1);

  // Deactivated member resend is rejected
  const resendInactive = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-jwt' },
      body: JSON.stringify({ action: 'resend_member', event_email_id: deadlineEmailId, member_id: memberInactiveId }),
    }),
  );
  assert.equal(resendInactive.status, 400);

  // Next send exceeds maxDailyEmails=3 and returns 429 cleanly
  const overQuota = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-jwt' },
      body: JSON.stringify({ action: 'resend_member', event_email_id: deadlineEmailId, member_id: memberUnconfirmedId }),
    }),
  );
  assert.equal(overQuota.status, 429);
  assert.equal(timingSafeEqualStrings('abc', 'abc'), true);
  assert.equal(timingSafeEqualStrings('abc', 'abd'), false);
});

test('process_due does not starve active events when >5 overdue emails belong to archived events and clamps retry_count at 20', async () => {
  const cronSecret = 'cron-secret-starvation-test-123';
  const archivedEventId = randomUUID();
  const activeEventId = randomUUID();
  const activeEmailId = randomUUID();
  const memberId = randomUUID();
  const adminId = randomUUID();

  const archivedEmails = Array.from({ length: 7 }, (_, i) => ({
    id: randomUUID(),
    event_id: archivedEventId,
    email_type: i === 0 ? 'creation' : 'deadline',
    enabled: true,
    send_at: `2026-01-0${i + 1}T10:00:00.000Z`,
    status: 'scheduled',
    subject: 'Archiviato {{event_title}}',
    body_text: 'Test archiviato',
    body_unconfirmed_text: i === 0 ? null : 'Test archiviato non conf',
    retry_count: 0,
  }));

  const fakeAdmin = createFakeSupabaseAdmin({
    profiles: [
      { id: adminId, email: 'admin@esempio.it', full_name: 'Admin', role: 'admin', is_active: true },
      { id: memberId, email: 'attivo@esempio.it', full_name: 'Membro Attivo', role: 'member', is_active: true },
    ],
    events: [
      {
        id: archivedEventId,
        title: 'Evento Vecchio Archiviato',
        deadline: '2026-01-01T10:00:00.000Z',
        event_date: '2026-01-15',
        payment_enabled: false,
        is_archived: true,
      },
      {
        id: activeEventId,
        title: 'Evento Attivo Recente',
        deadline: '2026-10-01T10:00:00.000Z',
        event_date: '2026-10-15',
        payment_enabled: false,
        is_archived: false,
      },
    ],
    event_members: [
      { event_id: archivedEventId, member_id: memberId },
      { event_id: activeEventId, member_id: memberId },
    ],
    event_emails: [
      ...archivedEmails,
      {
        id: activeEmailId,
        event_id: activeEventId,
        email_type: 'creation',
        enabled: true,
        send_at: '2026-10-01T08:00:00.000Z',
        status: 'scheduled',
        subject: 'Nuovo: {{event_title}}',
        body_text: 'Ciao {{member_name}}!',
        body_unconfirmed_text: null,
        retry_count: 20,
      },
    ],
    tokens: { 'admin-jwt': adminId },
  });

  const sent = [];
  let shouldFail = false;
  const handler = createSendEventEmailsHandler({
    supabaseAdmin: fakeAdmin,
    gmailUser: 'admin@gmail.com',
    gmailAppPassword: 'abcdefghijklmnop',
    cronSecret,
    throttleDelayMs: 0,
    nowFn: () => new Date('2026-10-01T12:00:00.000Z'),
    transport: {
      host: 'smtp.gmail.com',
      port: 465,
      async sendEmail(msg) {
        if (shouldFail) throw new Error('SMTP fail');
        sent.push(msg);
        return { ok: true, to: msg.to };
      },
    },
  });

  // Fail once on send_now when retry_count is already 20 -> must stay clamped at 20!
  shouldFail = true;
  const clampRes = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-jwt' },
      body: JSON.stringify({ action: 'send_now', event_email_id: activeEmailId }),
    }),
  );
  assert.equal(clampRes.status, 502);
  const clampedRow = fakeAdmin.db.event_emails.find((e) => e.id === activeEmailId);
  assert.equal(clampedRow.retry_count, 20);
  assert.equal(clampedRow.status, 'failed');

  // Reset activeEmail back to scheduled & succeed on process_due despite 7 earlier archived rows
  clampedRow.status = 'scheduled';
  clampedRow.retry_count = 0;
  shouldFail = false;

  const cronRes = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { 'x-cron-secret': cronSecret },
      body: JSON.stringify({ action: 'process_due' }),
    }),
  );
  assert.equal(cronRes.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, 'Nuovo: Evento Attivo Recente');
  assert.equal(fakeAdmin.db.event_emails.find((e) => e.id === activeEmailId).status, 'sent');
});

test('Static contract: callSendEventEmails actions, SQL migration security, config.toml, cron script, and keepalive workflow align', () => {
  const handlerSource = fs.readFileSync(
    path.join(REPO_ROOT, 'supabase/functions/send-event-emails/handler.js'),
    'utf8',
  );
  const switchAnchor = handlerSource.indexOf('switch (body.action)');
  assert.notEqual(switchAnchor, -1);
  const switchSlice = handlerSource.slice(switchAnchor);
  const handledActions = new Set(
    [...switchSlice.matchAll(/\bcase\s+['"`]([a-z_]+)['"`]\s*:/g)].map((m) => m[1]),
  );

  for (const jsPath of collectJsFiles(path.join(REPO_ROOT, 'docs/js'))) {
    const src = fs.readFileSync(jsPath, 'utf8');
    for (const match of src.matchAll(/\bcallSendEventEmails\s*\(\s*(['"`])([^'"`]+)\1/g)) {
      assert.equal(
        handledActions.has(match[2]),
        true,
        `${path.relative(REPO_ROOT, jsPath)} calls unhandled action '${match[2]}'`,
      );
    }
  }

  const configToml = fs.readFileSync(path.join(REPO_ROOT, 'supabase/config.toml'), 'utf8');
  assert.match(configToml, /\[functions\.send-event-emails\][\s\S]*verify_jwt\s*=\s*false/);

  const sql = fs.readFileSync(
    path.join(REPO_ROOT, 'supabase/migrations/202612060004_event_emails.sql'),
    'utf8',
  );
  const sqlNoComments = sql.replace(/--[^\n]*/g, '');
  assert.doesNotMatch(sqlNoComments, /FORCE\s+ROW\s+LEVEL\s+SECURITY/i);
  assert.doesNotMatch(sqlNoComments, /pg_catalog\.(?:COALESCE|NULLIF|GREATEST|LEAST)\b/i);
  assert.match(sqlNoComments, /ALTER\s+TABLE\s+public\.event_emails\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
  assert.match(sqlNoComments, /ALTER\s+TABLE\s+public\.event_email_logs\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
  assert.match(sqlNoComments, /CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+event_email_logs_auto_sent_uidx/i);
  assert.match(sqlNoComments, /NEW\.deadline\s*\+\s*interval\s+'24 hours'/i);
  assert.match(sqlNoComments, /Sent emails cannot be modified/i);
  assert.match(sqlNoComments, /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.health_ping\s*\(\s*\)/i);
  assert.match(sqlNoComments, /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.health_ping\(\)\s+TO\s+anon/i);
  assert.match(sqlNoComments.trim(), /NOTIFY\s+pgrst,\s*'reload schema';\s*$/i);

  const apiSource = fs.readFileSync(path.join(REPO_ROOT, 'docs/js/api.js'), 'utf8');
  for (const [constName, tableRegex] of [
    ['EVENT_EMAIL_COLS', /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.event_emails\s*\(([\s\S]*?)\)\s*;/i],
    ['EVENT_EMAIL_LOG_COLS', /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.event_email_logs\s*\(([\s\S]*?)\)\s*;/i],
  ]) {
    const colMatch = apiSource.match(new RegExp(`const\\s+${constName}\\s*=\\s*\\n?\\s*(['"\`])([\\s\\S]*?)\\1\\s*;`));
    assert.ok(colMatch, `Missing ${constName} in docs/js/api.js`);
    const tableMatch = sqlNoComments.match(tableRegex);
    assert.ok(tableMatch, `Missing DDL for ${constName}`);
    const cols = colMatch[2].split(',').map((c) => c.trim()).filter(Boolean);
    for (const col of cols) {
      assert.match(tableMatch[1], new RegExp(`\\b${col}\\b`, 'i'), `Column ${col} missing in SQL`);
    }
  }

  const keepalive = fs.readFileSync(
    path.join(REPO_ROOT, '.github/workflows/keepalive.yml'),
    'utf8',
  );
  assert.match(keepalive, /cron:\s*'0 8 \*\/3 \* \*'/);
  assert.match(keepalive, /\/rest\/v1\/rpc\/health_ping/);
  assert.doesNotMatch(keepalive, /\$\{\{\s*secrets\./);

  const cronSql = fs.readFileSync(
    path.join(REPO_ROOT, 'supabase/spikes/01_email_cron_setup.sql'),
    'utf8',
  );
  assert.match(cronSql, /<PROJECT_REF>/);
  assert.match(cronSql, /<EMAIL_CRON_SECRET>/);
  assert.doesNotMatch(cronSql, /jeghgkfbtdjicugguyux/i);
  assert.doesNotMatch(cronSql, /[0-9a-f]{40,}/i);
  assert.match(cronSql, /cron\.job_run_details/);
  assert.match(cronSql, /process_due/);
});

test('validateEventEmailDrafts validates pre-creation email drafts and deadline/followup skip not_attending', async () => {
  const valid = validateEventEmailDrafts(
    {
      creation: {
        enabled: true,
        sendImmediately: true,
        subject: 'Nuovo evento test',
        body_text: 'Ciao {{member_name}}',
      },
      deadline: {
        enabled: true,
        send_at: '2026-10-10T10:00:00.000Z',
        subject: 'Scadenza test',
        body_text: 'Confermato {{member_name}}',
        body_unconfirmed_text: 'Non confermato {{member_name}}',
      },
      followup: {
        enabled: false,
        subject: 'Follow-up test',
        body_text: 'Follow-up ok',
        body_unconfirmed_text: 'Follow-up mancanti',
      },
    },
    { deadlineIso: '2026-10-10T10:00:00.000Z', now: new Date('2026-10-01T08:00:00.000Z') },
  );
  assert.equal(valid.ok, true);
  assert.equal(valid.normalized.creation.sendImmediately, true);
  assert.equal(valid.normalized.followup.enabled, false);
  assert.equal(valid.normalized.followup.send_at, '2026-10-11T10:00:00.000Z');

  const invalid = validateEventEmailDrafts(
    {
      creation: {
        enabled: true,
        sendImmediately: false,
        send_at: '',
        subject: '',
        body_text: 'x'.repeat(10001),
      },
      deadline: {
        enabled: true,
        send_at: 'not-a-date',
        subject: 'Ok',
        body_text: 'Ok',
        body_unconfirmed_text: '   ',
      },
      followup: {
        enabled: true,
        send_at: '',
        subject: 'Ok',
        body_text: 'Ok',
        body_unconfirmed_text: 'Ok',
      },
    },
    { deadlineIso: '2026-10-10T10:00:00.000Z' },
  );
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors['creation.subject']);
  assert.ok(invalid.errors['creation.body_text']);
  assert.ok(invalid.errors['creation.send_at']);
  assert.ok(invalid.errors['deadline.send_at']);
  assert.ok(invalid.errors['deadline.body_unconfirmed_text']);
  assert.ok(invalid.errors['followup.send_at']);

  // Deadline email skips student with participation_response = 'not_attending', manual resend logs 'non_partecipa'
  const cronSecret = 'cron-secret-decline-test-12345';
  const adminId = randomUUID();
  const studentYesId = randomUUID();
  const studentNoId = randomUUID();
  const eventId = randomUUID();
  const deadlineEmailId = randomUUID();

  const fakeAdmin = createFakeSupabaseAdmin({
    profiles: [
      { id: adminId, email: 'admin@esempio.it', full_name: 'Admin', role: 'admin', is_active: true },
      { id: studentYesId, email: 'si@esempio.it', full_name: 'Studente Si', role: 'member', is_active: true },
      { id: studentNoId, email: 'no@esempio.it', full_name: 'Studente No', role: 'member', is_active: true },
    ],
    events: [
      {
        id: eventId,
        title: 'Gita Museo',
        deadline: '2026-10-10T10:00:00.000Z',
        event_date: '2026-10-18',
        payment_enabled: false,
        is_archived: false,
      },
    ],
    event_members: [
      { event_id: eventId, member_id: studentYesId, participation_response: 'attending' },
      { event_id: eventId, member_id: studentNoId, participation_response: 'not_attending' },
    ],
    event_emails: [
      {
        id: deadlineEmailId,
        event_id: eventId,
        email_type: 'deadline',
        enabled: true,
        send_at: '2026-10-10T10:00:00.000Z',
        status: 'scheduled',
        subject: 'Esito {{event_title}}',
        body_text: 'CONFERMATO {{member_name}}',
        body_unconfirmed_text: 'NON CONF {{member_name}}',
        retry_count: 0,
      },
    ],
    tokens: { 'admin-jwt': adminId },
  });

  const sent = [];
  const handler = createSendEventEmailsHandler({
    supabaseAdmin: fakeAdmin,
    gmailUser: 'admin@gmail.com',
    gmailAppPassword: 'abcdefghijklmnop',
    cronSecret,
    throttleDelayMs: 0,
    nowFn: () => new Date('2026-10-10T10:05:00.000Z'),
    transport: {
      host: 'smtp.gmail.com',
      port: 465,
      async sendEmail(msg) {
        sent.push(msg);
        return { ok: true, to: msg.to };
      },
    },
  });

  const cronRes = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { 'x-cron-secret': cronSecret },
      body: JSON.stringify({ action: 'process_due' }),
    }),
  );
  assert.equal(cronRes.status, 200);
  const cronJson = await cronRes.json();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'si@esempio.it');
  assert.equal(cronJson.results[0].skippedDeclinedCount, 1);

  const resendRes = await handler(
    new Request('https://fn.test/send-event-emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-jwt' },
      body: JSON.stringify({
        action: 'resend_member',
        event_email_id: deadlineEmailId,
        member_id: studentNoId,
      }),
    }),
  );
  assert.equal(resendRes.status, 200);
  const resendJson = await resendRes.json();
  assert.equal(resendJson.participationStatus, 'non_partecipa');
});
