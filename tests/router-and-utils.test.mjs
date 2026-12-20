import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHash } from '../docs/js/router.js';
import {
  deadlineState,
  formatBytes,
  formatCents,
  formatDateTime,
  formatEventDate,
  formatIban,
  isBackendUnavailableError,
  isConfigReady,
  isEventDateBeforeDeadline,
  normalizeIban,
  parseAmountToCents,
  romeDateTimeLocalToUtcIso,
  sanitizeHref,
  utcIsoToRomeDateTimeLocal,
  validateEmail,
  validateIban,
} from '../docs/js/utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function collectJsFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(fullPath));
    } else if (entry.isFile() && /\.(?:js|mjs)$/i.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function extractHandledActionsFromHandler(handlerSource) {
  const switchAnchor = handlerSource.indexOf('switch (body.action)');
  assert.notEqual(switchAnchor, -1, 'Could not locate switch (body.action) in handler.js');

  const openBrace = handlerSource.indexOf('{', switchAnchor);
  assert.notEqual(openBrace, -1, 'Could not locate switch block opening brace in handler.js');

  let depth = 0;
  let closeBrace = -1;
  for (let i = openBrace; i < handlerSource.length; i += 1) {
    const ch = handlerSource[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        closeBrace = i;
        break;
      }
    }
  }
  assert.notEqual(closeBrace, -1, 'Could not locate switch block closing brace in handler.js');

  const switchBlock = handlerSource.slice(openBrace, closeBrace + 1);
  const actions = new Set();
  const caseRe = /\bcase\s+(['"`])([^'"`]+)\1\s*:/g;
  for (const match of switchBlock.matchAll(caseRe)) {
    actions.add(match[2]);
  }
  return actions;
}

test('parseHash resolves all defined routes, params, query strings, trailing slashes, and fallbacks', () => {
  assert.deepEqual(parseHash('#/login'), { route: 'login', params: {} });
  assert.deepEqual(parseHash('#/dashboard'), { route: 'member-dashboard', params: {} });
  assert.deepEqual(parseHash('#/admin'), { route: 'admin-events', params: {} });
  assert.deepEqual(parseHash('#/admin/events/new'), { route: 'admin-event-form', params: {} });
  assert.deepEqual(parseHash('#/admin/members'), { route: 'admin-members', params: {} });
  assert.deepEqual(parseHash('#/teacher'), { route: 'teacher-events', params: {} });
  assert.deepEqual(parseHash('#/teacher/events/evt-789'), {
    route: 'teacher-event-detail',
    params: { id: 'evt-789' },
  });
  assert.deepEqual(parseHash('#/teacher/events/evt%20789/'), {
    route: 'teacher-event-detail',
    params: { id: 'evt 789' },
  });

  assert.deepEqual(parseHash('#/admin/events/evt-123/edit'), {
    route: 'admin-event-form',
    params: { id: 'evt-123' },
  });
  assert.deepEqual(parseHash('#/admin/events/evt%20123/edit/?tab=docs'), {
    route: 'admin-event-form',
    params: { id: 'evt 123' },
  });

  assert.deepEqual(parseHash('#/admin/events/evt-456'), {
    route: 'admin-event-detail',
    params: { id: 'evt-456' },
  });
  assert.deepEqual(parseHash('#/admin/events/evt-456/'), {
    route: 'admin-event-detail',
    params: { id: 'evt-456' },
  });

  for (const emptyOrUnknown of ['', '#', '#/', null, undefined, '#/unknown', '#/admin/other']) {
    assert.deepEqual(parseHash(emptyOrUnknown), { route: 'home', params: {} });
  }
});

test('sanitizeHref allows safe URLs/paths and blocks dangerous schemes and control characters', () => {
  assert.equal(sanitizeHref('https://example.com/path?a=1#frag'), 'https://example.com/path?a=1#frag');
  assert.equal(sanitizeHref('  http://localhost:3000/test  '), 'http://localhost:3000/test');
  assert.equal(sanitizeHref('#/admin/members'), '#/admin/members');
  assert.equal(sanitizeHref('./receipt.pdf'), './receipt.pdf');
  assert.equal(sanitizeHref('/docs/help'), '/docs/help');

  const rejected = [
    'javascript:alert(1)',
    '  JAVASCRIPT:alert(document.cookie)',
    'java\nscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'DATA:image/svg+xml,<svg onload=alert(1)>',
    'vbscript:msgbox(1)',
    '//evil.example.com/phish',
    '/\\evil.example.com/phish',
    '/\\/evil.example.com/phish',
    '\\\\evil.example.com/phish',
    '',
    '   ',
    null,
    undefined,
    42,
  ];

  for (const raw of rejected) {
    assert.equal(sanitizeHref(raw), null, `Expected sanitizeHref(${JSON.stringify(raw)}) to be null`);
  }
});

test('validateEmail accepts valid normalized addresses and rejects malformed inputs', () => {
  assert.equal(validateEmail('member@example.com'), true);
  assert.equal(validateEmail('  Alice.Test+tag@sub.example.co.uk  '), true);

  assert.equal(validateEmail(''), false);
  assert.equal(validateEmail('   '), false);
  assert.equal(validateEmail('missing-at.example.com'), false);
  assert.equal(validateEmail('a@b'), false);
  assert.equal(validateEmail('a@b.c'), false);
  assert.equal(validateEmail('a..b@example.com'), false);
  assert.equal(validateEmail(`${'a'.repeat(245)}@example.com`), false);
  assert.equal(validateEmail(null), false);
});

test('isConfigReady validates HTTPS Supabase URL and non-placeholder public key', () => {
  assert.equal(
    isConfigReady({
      SUPABASE_URL: 'https://abcdefg.supabase.co',
      SUPABASE_PUBLIC_KEY: 'sb_publishable_valid_key',
    }),
    true,
  );

  assert.equal(
    isConfigReady({
      SUPABASE_URL: 'YOUR_SUPABASE_URL',
      SUPABASE_PUBLIC_KEY: 'YOUR_SUPABASE_PUBLIC_KEY',
    }),
    false,
  );
  assert.equal(
    isConfigReady({
      SUPABASE_URL: 'http://abcdefg.supabase.co',
      SUPABASE_PUBLIC_KEY: 'sb_publishable_valid_key',
    }),
    false,
  );
  assert.equal(
    isConfigReady({
      SUPABASE_URL: 'https://abcdefg.supabase.co',
      SUPABASE_PUBLIC_KEY: '   ',
    }),
    false,
  );
  assert.equal(
    isConfigReady({
      SUPABASE_URL: 'https://',
      SUPABASE_PUBLIC_KEY: 'sb_publishable_valid_key',
    }),
    false,
  );
  assert.equal(isConfigReady(null), false);
});

test('isBackendUnavailableError detects paused/network/5xx errors without false positives on auth/validation errors', () => {
  for (const status of [502, 503, 504, 520, 521, 522, 523, 524]) {
    assert.equal(isBackendUnavailableError({ status }), true);
    assert.equal(isBackendUnavailableError({ context: { status } }), true);
    assert.equal(isBackendUnavailableError({ response: { status } }), true);
  }

  assert.equal(
    isBackendUnavailableError({ name: 'AuthRetryableFetchError', status: 0, message: 'retry' }),
    true,
  );
  assert.equal(isBackendUnavailableError(new TypeError('Failed to fetch')), true);
  assert.equal(isBackendUnavailableError(new Error('Project paused or unreachable')), true);
  assert.equal(isBackendUnavailableError({ message: 'Gateway timeout from upstream' }), true);

  assert.equal(isBackendUnavailableError(null), false);
  assert.equal(
    isBackendUnavailableError({ status: 400, message: 'Invalid login credentials' }),
    false,
  );
  assert.equal(isBackendUnavailableError({ status: 403, message: 'Forbidden' }), false);
  assert.equal(
    isBackendUnavailableError(new TypeError('Cannot read properties of null')),
    false,
  );
});

test('formatBytes formats byte sizes cleanly across units', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(-10), '0 B');
  assert.equal(formatBytes(NaN), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(10 * 1024 * 1024), '10 MB');
  assert.equal(formatBytes(1024 ** 3), '1 GB');
});

test('formatCents formats integer cents in it-IT locale and falls back safely on invalid inputs', () => {
  const expectedEur = new Intl.NumberFormat('it-IT', {
    style: 'currency',
    currency: 'EUR',
  }).format(12.5);
  assert.equal(formatCents(1250, 'EUR'), expectedEur);
  assert.equal(formatCents(1250, 'invalid'), expectedEur);

  const expectedUsd = new Intl.NumberFormat('it-IT', {
    style: 'currency',
    currency: 'USD',
  }).format(0);
  assert.equal(formatCents(0, 'usd'), expectedUsd);

  assert.equal(formatCents(NaN), '—');
  assert.equal(formatCents('not-a-number'), '—');
  assert.equal(formatCents(undefined), '—');
});

test('Europe/Rome datetime conversions and Italian formatters handle winter CET (+01:00) and summer CEST (+02:00)', () => {
  // Winter CET (+01:00)
  assert.equal(utcIsoToRomeDateTimeLocal('2026-01-15T10:30:00.000Z'), '2026-01-15T11:30');
  assert.equal(romeDateTimeLocalToUtcIso('2026-01-15T11:30'), '2026-01-15T10:30:00.000Z');

  // Summer CEST (+02:00)
  assert.equal(utcIsoToRomeDateTimeLocal('2026-07-15T10:30:00.000Z'), '2026-07-15T12:30');
  assert.equal(romeDateTimeLocalToUtcIso('2026-07-15T12:30'), '2026-07-15T10:30:00.000Z');

  // Midnight rollover across UTC -> Rome
  assert.equal(utcIsoToRomeDateTimeLocal('2026-07-15T22:30:00.000Z'), '2026-07-16T00:30');
  assert.equal(romeDateTimeLocalToUtcIso('2026-07-16T00:30'), '2026-07-15T22:30:00.000Z');

  // Explicit timezone input passes through normalized to UTC ISO
  assert.equal(romeDateTimeLocalToUtcIso('2026-07-15T12:30:00+02:00'), '2026-07-15T10:30:00.000Z');
  assert.equal(romeDateTimeLocalToUtcIso('2026-07-15T10:30:00Z'), '2026-07-15T10:30:00.000Z');

  // Empty/invalid values
  assert.equal(utcIsoToRomeDateTimeLocal(''), '');
  assert.equal(utcIsoToRomeDateTimeLocal('not-a-date'), '');
  assert.equal(romeDateTimeLocalToUtcIso(''), '');
  assert.equal(romeDateTimeLocalToUtcIso('not-a-date'), 'not-a-date');

  // Italian formatting in Europe/Rome
  const expectedWinter = new Intl.DateTimeFormat('it-IT', {
    timeZone: 'Europe/Rome',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date('2026-01-15T10:30:00.000Z'));
  assert.equal(formatDateTime('2026-01-15T10:30:00.000Z'), expectedWinter);
  assert.equal(formatDateTime(''), '—');
  assert.equal(formatDateTime('invalid'), '—');

  // formatEventDate with and without optional time
  const expectedEventDay = new Intl.DateTimeFormat('it-IT', {
    timeZone: 'Europe/Rome',
    dateStyle: 'medium',
  }).format(new Date(Date.UTC(2026, 6, 20, 12, 0, 0)));
  assert.equal(formatEventDate('2026-07-20'), expectedEventDay);
  assert.equal(formatEventDate('2026-07-20', '09:30:00'), `${expectedEventDay}, 09:30`);
  assert.equal(formatEventDate('2026-07-20', '18:45'), `${expectedEventDay}, 18:45`);
  assert.equal(formatEventDate('2026-02-30'), '—');
  assert.equal(formatEventDate(''), '—');
  assert.equal(formatEventDate(null), '—');

  // isEventDateBeforeDeadline across Europe/Rome CET/CEST and date-only vs timed
  assert.equal(isEventDateBeforeDeadline('2026-06-19', null, '2026-06-20T16:30:00.000Z'), true);
  assert.equal(isEventDateBeforeDeadline('2026-06-20', null, '2026-06-20T16:30:00.000Z'), false);
  assert.equal(isEventDateBeforeDeadline('2026-06-21', null, '2026-06-20T16:30:00.000Z'), false);
  // 2026-06-20T16:30:00Z = 18:30 Rome (CEST)
  assert.equal(isEventDateBeforeDeadline('2026-06-20', '18:29', '2026-06-20T16:30:00.000Z'), true);
  assert.equal(isEventDateBeforeDeadline('2026-06-20', '18:30', '2026-06-20T16:30:00.000Z'), false);
  assert.equal(isEventDateBeforeDeadline('2026-06-20', '19:00', '2026-06-20T16:30:00.000Z'), false);
  // 2026-01-15T10:30:00Z = 11:30 Rome (CET)
  assert.equal(isEventDateBeforeDeadline('2026-01-15', '11:00', '2026-01-15T10:30:00.000Z'), true);
  assert.equal(isEventDateBeforeDeadline('2026-01-15', '12:00', '2026-01-15T10:30:00.000Z'), false);
  // UTC rollover: 2026-07-15T22:30:00Z = 2026-07-16 00:30 Rome
  assert.equal(isEventDateBeforeDeadline('2026-07-15', null, '2026-07-15T22:30:00.000Z'), true);
  assert.equal(isEventDateBeforeDeadline('2026-07-16', null, '2026-07-15T22:30:00.000Z'), false);
});

test('parseAmountToCents parses decimal strings/numbers and rejects invalid amounts', () => {
  assert.equal(parseAmountToCents('12.50'), 1250);
  assert.equal(parseAmountToCents('12,5'), 1250);
  assert.equal(parseAmountToCents(' 100 '), 10000);
  assert.equal(parseAmountToCents(19.99), 1999);
  assert.equal(parseAmountToCents(0), 0);
  assert.equal(parseAmountToCents('0.00'), 0);

  for (const invalid of [null, undefined, '', '  ', '-5', -5, '12.345', 'abc', '1,234.56', {}]) {
    assert.equal(parseAmountToCents(invalid), null);
  }
});

test('normalizeIban, formatIban, and validateIban handle valid and invalid IBANs', () => {
  assert.equal(
    normalizeIban(' it60 x054 2811 1010 0000 0123 456 '),
    'IT60X0542811101000000123456',
  );
  assert.equal(normalizeIban(null), '');

  assert.equal(
    formatIban('it60x0542811101000000123456'),
    'IT60 X054 2811 1010 0000 0123 456',
  );
  assert.equal(formatIban(''), '');

  assert.equal(validateIban('DE89 3704 0044 0532 0130 00'), true);
  assert.equal(validateIban('it60 x054 2811 1010 0000 0123 456'), true);
  assert.equal(validateIban('GB82 WEST 1234 5698 7654 32'), true);

  assert.equal(validateIban('DE00 3704 0044 0532 0130 00'), false);
  assert.equal(validateIban('DE89'), false);
  assert.equal(validateIban(''), false);
  assert.equal(validateIban(null), false);
});

test('deadlineState classifies none, overdue, soon (<=48h), and upcoming (>48h)', () => {
  const now = Date.UTC(2026, 4, 10, 12, 0, 0);
  const hour = 60 * 60 * 1000;

  assert.equal(deadlineState(null, now), 'none');
  assert.equal(deadlineState('', now), 'none');
  assert.equal(deadlineState('invalid-date', now), 'none');

  assert.equal(deadlineState(new Date(now - 1000).toISOString(), now), 'overdue');
  assert.equal(deadlineState(new Date(now).toISOString(), now), 'overdue');
  assert.equal(deadlineState(new Date(now + 24 * hour).toISOString(), now), 'soon');
  assert.equal(deadlineState(new Date(now + 48 * hour).toISOString(), now), 'soon');
  assert.equal(deadlineState(new Date(now + 48 * hour + 1000).toISOString(), now), 'upcoming');
});

test('static contract: every callAdminMembers action in docs/js/ is handled by admin-members handler.js', () => {
  const handlerPath = path.join(REPO_ROOT, 'supabase/functions/admin-members/handler.js');
  const handlerSource = fs.readFileSync(handlerPath, 'utf8');
  const handledActions = extractHandledActionsFromHandler(handlerSource);
  assert.ok(handledActions.size > 0, 'Expected at least one handled action in handler.js');

  const docsJsDir = path.join(REPO_ROOT, 'docs/js');
  const files = collectJsFiles(docsJsDir);
  assert.ok(files.length > 0, 'Expected JS files under docs/js');

  const invocations = [];
  const callRe = /\bcallAdminMembers\s*\(\s*(['"`])([^'"`]+)\1/g;

  for (const filePath of files) {
    const content = fs.readFileSync(filePath, 'utf8');
    for (const match of content.matchAll(callRe)) {
      invocations.push({
        file: path.relative(REPO_ROOT, filePath),
        line: lineNumberAt(content, match.index),
        action: match[2],
      });
    }
  }

  assert.ok(invocations.length > 0, 'Expected at least one callAdminMembers(...) call in docs/js/');

  const mismatches = invocations.filter((inv) => !handledActions.has(inv.action));
  assert.deepEqual(
    mismatches,
    [],
    `Found callAdminMembers action(s) not handled by supabase/functions/admin-members/handler.js [${[...handledActions].join(', ')}]: ${mismatches
      .map((m) => `${m.file}:${m.line} -> '${m.action}'`)
      .join('; ')}`,
  );
});
