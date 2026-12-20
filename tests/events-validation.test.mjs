import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizePayPalHandle,
  parseAmountToCents,
  validateEventForm,
  validateIban,
} from '../docs/js/utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const MIGRATION_PATH = path.join(
  REPO_ROOT,
  'supabase/migrations/202612050002_events_docs_payments.sql',
);
const MIGRATION_EVENT_DATE_ALL_PATH = path.join(
  REPO_ROOT,
  'supabase/migrations/202612060001_event_date_and_payment_all.sql',
);
const MIGRATION_OPTIONAL_CHANNELS_PATH = path.join(
  REPO_ROOT,
  'supabase/migrations/202612060002_optional_payment_channels.sql',
);
const MIGRATION_ROLES_PARTICIPATION_PATH = path.join(
  REPO_ROOT,
  'supabase/migrations/202612200001_roles_teacher_and_participation.sql',
);
const API_JS_PATH = path.join(REPO_ROOT, 'docs/js/api.js');

const EXPECTED_TABLES = [
  'events',
  'event_members',
  'document_requirements',
  'document_uploads',
  'payments',
];

function stripSqlComments(sql) {
  let out = '';
  let i = 0;
  let inSingleQuote = false;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inSingleQuote) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingleQuote = false;
      }
      i += 1;
      continue;
    }

    if (ch === "'") {
      inSingleQuote = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function extractParenBlock(text, openParenIndex) {
  assert.equal(text[openParenIndex], '(', 'Expected opening parenthesis');
  let depth = 0;
  let inSingleQuote = false;

  for (let i = openParenIndex; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inSingleQuote) {
      if (ch === "'" && next === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") {
        inSingleQuote = false;
      }
      continue;
    }

    if (ch === "'") {
      inSingleQuote = true;
      continue;
    }

    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(openParenIndex + 1, i);
      }
    }
  }

  throw new Error('Unclosed parenthesis block in SQL');
}

function splitTopLevelCommas(body) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let inSingleQuote = false;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    const next = body[i + 1];

    if (inSingleQuote) {
      if (ch === "'" && next === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") {
        inSingleQuote = false;
      }
      continue;
    }

    if (ch === "'") {
      inSingleQuote = true;
      continue;
    }

    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }

  const tail = body.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseSqlTables(sqlWithoutComments) {
  const tables = new Map();
  const tableRe =
    /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:public\.)?([a-z_][a-z0-9_]*)\s*\(/gi;

  for (const match of sqlWithoutComments.matchAll(tableRe)) {
    const tableName = match[1].toLowerCase();
    const openParenIdx = match.index + match[0].length - 1;
    const rawBody = extractParenBlock(sqlWithoutComments, openParenIdx);
    const columns = new Map();

    for (const item of splitTopLevelCommas(rawBody)) {
      if (/^(?:CONSTRAINT|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK|EXCLUDE)\b/i.test(item)) {
        continue;
      }
      const colMatch = item.match(/^"?([a-z_][a-z0-9_]*)"?\s+/i);
      if (colMatch) {
        columns.set(colMatch[1].toLowerCase(), item);
      }
    }

    tables.set(tableName, { rawBody, columns });
  }

  // Also capture columns added by subsequent ALTER TABLE ... ADD COLUMN migrations
  const alterRe =
    /ALTER\s+TABLE(?:\s+IF\s+EXISTS)?\s+(?:public\.)?([a-z_][a-z0-9_]*)\s+([\s\S]*?);/gi;
  for (const match of sqlWithoutComments.matchAll(alterRe)) {
    const tableName = match[1].toLowerCase();
    const tableEntry = tables.get(tableName);
    if (!tableEntry) continue;
    const alterBody = match[2];
    const addColRe = /\bADD\s+COLUMN(?:\s+IF\s+NOT\s+EXISTS)?\s+"?([a-z_][a-z0-9_]*)"?\s+([^,;]+)/gi;
    for (const colMatch of alterBody.matchAll(addColRe)) {
      tableEntry.columns.set(colMatch[1].toLowerCase(), colMatch[0].trim());
    }
  }

  return tables;
}

function parseAdminStorageSummaryColumns(sqlWithoutComments) {
  const fnRe =
    /CREATE(?:\s+OR\s+REPLACE)?\s+FUNCTION\s+public\.admin_storage_summary\s*\(\s*\)\s*RETURNS\s+TABLE\s*\(/i;
  const match = fnRe.exec(sqlWithoutComments);
  assert.ok(match, 'Could not locate public.admin_storage_summary() RETURNS TABLE(...)');

  const openParenIdx = match.index + match[0].length - 1;
  const rawBody = extractParenBlock(sqlWithoutComments, openParenIdx);
  const cols = new Set();

  for (const item of splitTopLevelCommas(rawBody)) {
    const colMatch = item.match(/^"?([a-z_][a-z0-9_]*)"?\s+/i);
    if (colMatch) {
      cols.add(colMatch[1].toLowerCase());
    }
  }

  return cols;
}

function extractSqlFunctionHeaders(sqlWithoutComments) {
  const headers = [];
  const fnRe =
    /CREATE(?:\s+OR\s+REPLACE)?\s+FUNCTION\s+([a-z0-9_.]+)\s*\([\s\S]*?\bAS\s+\$[A-Za-z0-9_]*\$/gi;

  for (const match of sqlWithoutComments.matchAll(fnRe)) {
    headers.push({
      name: match[1],
      header: match[0],
    });
  }

  return headers;
}

function extractBalancedJsBlock(source, openIdx, openChar, closeChar) {
  assert.equal(source[openIdx], openChar, `Expected '${openChar}' at index ${openIdx}`);
  let depth = 0;
  let quote = null;

  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }

    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openIdx + 1, i);
      }
    }
  }

  throw new Error(`Unclosed '${openChar}' block in JS source`);
}

function extractJsChainStatement(source, startIdx) {
  let depth = 0;
  let quote = null;

  for (let i = startIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }

    if (ch === '(' || ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === ')' || ch === '}' || ch === ']') {
      if (depth === 0) {
        return source.slice(startIdx, i);
      }
      depth -= 1;
    } else if ((ch === ';' || ch === ',') && depth === 0) {
      return source.slice(startIdx, i);
    }
  }

  return source.slice(startIdx);
}

function extractObjectLiteralKeys(objectBody) {
  const keys = [];
  for (const prop of splitTopLevelJsItems(objectBody)) {
    if (prop.startsWith('...')) continue;
    const keyMatch = prop.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:/);
    if (keyMatch) {
      keys.push(keyMatch[1]);
    }
  }
  return keys;
}

function splitTopLevelJsItems(body) {
  const items = [];
  let start = 0;
  let depth = 0;
  let quote = null;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') depth += 1;
    else if (ch === ')' || ch === '}' || ch === ']') depth -= 1;
    else if (ch === ',' && depth === 0) {
      const part = body.slice(start, i).trim();
      if (part) items.push(part);
      start = i + 1;
    }
  }

  const tail = body.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function parseApiColumnReferences(apiSource) {
  const constColStrings = new Map();
  const constRe = /const\s+([A-Z0-9_]+)\s*=\s*\n?\s*(['"`])([\s\S]*?)\2\s*;/g;
  for (const match of apiSource.matchAll(constRe)) {
    constColStrings.set(match[1], match[3]);
  }

  const buildRowFnMatch = /function\s+buildEventDbRow\s*\([^)]*\)\s*\{/.exec(apiSource);
  assert.ok(buildRowFnMatch, 'Could not locate buildEventDbRow in docs/js/api.js');
  const buildRowFnBody = extractBalancedJsBlock(
    apiSource,
    buildRowFnMatch.index + buildRowFnMatch[0].length - 1,
    '{',
    '}',
  );
  const returnMatch = /\breturn\s*\{/.exec(buildRowFnBody);
  assert.ok(returnMatch, 'Could not locate return object in buildEventDbRow');
  const buildRowObj = extractBalancedJsBlock(
    buildRowFnBody,
    returnMatch.index + returnMatch[0].length - 1,
    '{',
    '}',
  );
  const buildEventRowCols = extractObjectLiteralKeys(buildRowObj);

  const insertRowMatch = /const\s+insertRow\s*=\s*payload\?\.createdBy\s*\?\s*\{/.exec(apiSource);
  assert.ok(insertRowMatch, 'Could not locate insertRow in docs/js/api.js');
  const insertRowObj = extractBalancedJsBlock(
    apiSource,
    insertRowMatch.index + insertRowMatch[0].length - 1,
    '{',
    '}',
  );
  const insertRowExtraCols = extractObjectLiteralKeys(insertRowObj);

  const toInsertReqsMatch = /toInsertReqs\.push\s*\(\s*\{/.exec(apiSource);
  assert.ok(toInsertReqsMatch, 'Could not locate toInsertReqs.push in docs/js/api.js');
  const toInsertReqsObj = extractBalancedJsBlock(
    apiSource,
    toInsertReqsMatch.index + toInsertReqsMatch[0].length - 1,
    '{',
    '}',
  );
  const toInsertReqsCols = extractObjectLiteralKeys(toInsertReqsObj);

  const tableCols = new Map(EXPECTED_TABLES.map((t) => [t, new Set()]));
  const addCols = (table, cols) => {
    const bucket = tableCols.get(table);
    if (!bucket) return;
    for (const col of cols) {
      const clean = col.trim();
      if (clean) bucket.add(clean);
    }
  };

  const fromRe = /\.from\s*\(\s*(['"`])([a-z_][a-z0-9_]*)\1\s*\)/g;
  for (const match of apiSource.matchAll(fromRe)) {
    const tableName = match[2];
    if (!tableCols.has(tableName)) continue;

    const chain = extractJsChainStatement(apiSource, match.index);

    // .select(...)
    for (const selMatch of chain.matchAll(/\.select\s*\(\s*([^)]+)\)/g)) {
      const arg = selMatch[1].trim();
      const strMatch = arg.match(/^(['"`])([\s\S]*?)\1$/);
      if (strMatch) {
        addCols(tableName, strMatch[2].split(','));
      } else if (constColStrings.has(arg)) {
        addCols(tableName, constColStrings.get(arg).split(','));
      } else {
        throw new Error(`Unsupported .select(...) argument '${arg}' in docs/js/api.js`);
      }
    }

    // .eq('col', ...), .in('col', ...), .order('col', ...)
    for (const predMatch of chain.matchAll(/\.(?:eq|in|order)\s*\(\s*(['"`])([a-z_][a-z0-9_]*)\1/g)) {
      addCols(tableName, [predMatch[2]]);
    }

    // .insert(...) / .update(...)
    for (const mutMatch of chain.matchAll(/\.(insert|update)\s*\(/g)) {
      const openIdx = mutMatch.index + mutMatch[0].length - 1;
      const argBody = extractBalancedJsBlock(chain, openIdx, '(', ')').trim();

      if (argBody.startsWith('{')) {
        const objBody = extractBalancedJsBlock(argBody, 0, '{', '}');
        addCols(tableName, extractObjectLiteralKeys(objBody));
      } else if (argBody.includes('({')) {
        const objStart = argBody.indexOf('({') + 1;
        const objBody = extractBalancedJsBlock(argBody, objStart, '{', '}');
        addCols(tableName, extractObjectLiteralKeys(objBody));
      } else if (argBody === 'eventDbRow') {
        addCols(tableName, buildEventRowCols);
      } else if (argBody === 'insertRow') {
        addCols(tableName, [...buildEventRowCols, ...insertRowExtraCols]);
      } else if (argBody === 'toInsertReqs') {
        addCols(tableName, toInsertReqsCols);
      } else {
        throw new Error(`Unsupported .${mutMatch[1]}(...) argument '${argBody}' in docs/js/api.js`);
      }
    }
  }

  // admin_storage_summary RPC return fields
  assert.match(
    apiSource,
    /\.rpc\s*\(\s*(['"`])admin_storage_summary\1\s*\)/,
    'Expected supabase.rpc("admin_storage_summary") in docs/js/api.js',
  );
  const summaryFnMatch =
    /export\s+async\s+function\s+getAdminStorageSummary\s*\(\s*\)\s*\{/.exec(apiSource);
  assert.ok(summaryFnMatch, 'Could not locate getAdminStorageSummary in docs/js/api.js');
  const summaryBody = extractBalancedJsBlock(
    apiSource,
    summaryFnMatch.index + summaryFnMatch[0].length - 1,
    '{',
    '}',
  );
  const rpcFields = new Set();
  for (const fieldMatch of summaryBody.matchAll(/\brow\?\.([a-z]+_[a-z_]+)/g)) {
    rpcFields.add(fieldMatch[1]);
  }

  return { tableCols, rpcFields };
}

test('validateEventForm: valid free (no-payment) event with all active members and empty requirements', () => {
  const result = validateEventForm({
    title: '  Spring Training Camp  ',
    description: '  Bring running shoes and water.  ',
    deadline: '2026-06-20T16:30:00Z',
    eventDate: '2026-06-25',
    eventTime: '09:30',
    assignedAll: true,
    memberIds: ['member-should-be-cleared'],
    requirements: [],
    paymentEnabled: false,
  });

  assert.equal(result.ok, true);
  assert.equal(result.needsEventDateConfirmation, false);
  assert.deepEqual(result.errors, {});
  assert.deepEqual(result.normalized, {
    title: 'Spring Training Camp',
    description: 'Bring running shoes and water.',
    deadline: '2026-06-20T16:30:00.000Z',
    eventDate: '2026-06-25',
    eventTime: '09:30:00',
    assignedAll: true,
    memberIds: [],
    requirements: [],
    paymentEnabled: false,
    paymentMethod: null,
    amountCents: null,
    currency: 'EUR',
    paypalHandle: null,
    ibanHolder: null,
    iban: null,
    paymentReferencePrefix: null,
  });

  // Also ensure omitted description/requirements/eventTime and leftover payment inputs are normalized away when !paymentEnabled
  const freeWithLeftovers = validateEventForm({
    title: 'Free Meetup',
    deadline: new Date('2026-07-01T10:00:00.000Z'),
    eventDate: '2026-07-01',
    assignedAll: true,
    paymentEnabled: false,
    paymentMethod: 'paypal',
    amount: '25.00',
    currency: 'USD',
    paypalHandle: '@alice',
    ibanHolder: 'Alice',
    iban: 'DE89 3704 0044 0532 0130 00',
    paymentReferencePrefix: 'MEET',
  });
  assert.equal(freeWithLeftovers.ok, true);
  assert.equal(freeWithLeftovers.normalized.eventDate, '2026-07-01');
  assert.equal(freeWithLeftovers.normalized.eventTime, null);
  assert.equal(freeWithLeftovers.normalized.description, '');
  assert.deepEqual(freeWithLeftovers.normalized.requirements, []);
  assert.equal(freeWithLeftovers.normalized.currency, 'EUR');
  assert.equal(freeWithLeftovers.normalized.paymentMethod, null);
  assert.equal(freeWithLeftovers.normalized.amountCents, null);
  assert.equal(freeWithLeftovers.normalized.paypalHandle, null);
  assert.equal(freeWithLeftovers.normalized.ibanHolder, null);
  assert.equal(freeWithLeftovers.normalized.iban, null);
  assert.equal(freeWithLeftovers.normalized.paymentReferencePrefix, null);
});

test('validateEventForm: valid PayPal event strips @ handle, parses amount, uppercases currency, keeps prefix', () => {
  const result = validateEventForm({
    title: 'Summer Retreat',
    description: '',
    deadline: '2026-07-15T12:00:00Z',
    eventDate: '2026-07-20',
    assignedAll: false,
    memberIds: [' mem-1 ', 'mem-2', 'mem-1', ''],
    requirements: [{ name: 'Signed Waiver', isRequired: true }],
    paymentEnabled: true,
    paymentMethod: 'PayPal',
    amount: '12.50',
    currency: 'eur',
    paypalHandle: '  @alice  ',
    ibanHolder: 'Ignored Holder',
    iban: 'INVALID_IGNORED',
    paymentReferencePrefix: '  RETREAT2026  ',
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, {});
  assert.deepEqual(result.normalized, {
    title: 'Summer Retreat',
    description: '',
    deadline: '2026-07-15T12:00:00.000Z',
    eventDate: '2026-07-20',
    eventTime: null,
    assignedAll: false,
    memberIds: ['mem-1', 'mem-2'],
    requirements: [{ id: null, name: 'Signed Waiver', isRequired: true }],
    paymentEnabled: true,
    paymentMethod: 'paypal',
    amountCents: 1250,
    currency: 'EUR',
    paypalHandle: 'alice',
    ibanHolder: null,
    iban: null,
    paymentReferencePrefix: 'RETREAT2026',
  });
});

test('validateEventForm: valid IBAN event validates holder and normalizes mod-97 IBAN without spaces', () => {
  const result = validateEventForm({
    title: 'Annual Membership Dues',
    deadline: '2026-08-01T09:00:00Z',
    eventDate: '2026-08-10',
    assignedAll: true,
    requirements: [],
    paymentEnabled: true,
    paymentMethod: 'IBAN',
    amount: '45,00',
    currency: 'usd',
    ibanHolder: '  Group Hub Association  ',
    iban: ' de89 3704 0044 0532 0130 00 ',
    paymentReferencePrefix: 'DUES',
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, {});
  assert.equal(result.normalized.paymentMethod, 'iban');
  assert.equal(result.normalized.amountCents, 4500);
  assert.equal(result.normalized.currency, 'USD');
  assert.equal(result.normalized.ibanHolder, 'Group Hub Association');
  assert.equal(result.normalized.iban, 'DE89370400440532013000');
  assert.equal(result.normalized.paypalHandle, null);
  assert.equal(result.normalized.paymentReferencePrefix, 'DUES');
});

test('validateEventForm: valid Physical event converts whole amount to cents and clears digital payment fields', () => {
  const result = validateEventForm({
    title: 'Cash Equipment Fee',
    deadline: '2026-09-10T18:00:00Z',
    eventDate: '2026-09-15',
    assignedAll: true,
    requirements: [],
    paymentEnabled: true,
    paymentMethod: 'physical',
    amount: '25',
    currency: 'EUR',
    paypalHandle: '@should_be_null',
    ibanHolder: 'Should Be Null',
    iban: 'DE89 3704 0044 0532 0130 00',
    paymentReferencePrefix: 'IGNORED',
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, {});
  assert.equal(result.normalized.paymentMethod, 'physical');
  assert.equal(result.normalized.amountCents, 2500);
  assert.equal(result.normalized.currency, 'EUR');
  assert.equal(result.normalized.paypalHandle, null);
  assert.equal(result.normalized.ibanHolder, null);
  assert.equal(result.normalized.iban, null);
  assert.equal(result.normalized.paymentReferencePrefix, null);
});

test('validateEventForm: method "all" supports PayPal+IBAN, PayPal-only, IBAN-only, physical-only, and full paypal.me URLs', () => {
  // 1. Both PayPal (via full https://paypal.me/ URL) and IBAN provided
  const both = validateEventForm({
    title: 'Cena di gruppo',
    deadline: '2026-09-10T18:00:00Z',
    eventDate: '2026-09-20',
    eventTime: '20:30',
    assignedAll: true,
    requirements: [],
    paymentEnabled: true,
    paymentMethod: 'ALL',
    amount: '30,50',
    currency: 'eur',
    paypalHandle: ' https://paypal.me/tesoriere/ ',
    ibanHolder: '  Associazione Gruppo  ',
    iban: ' it60 x054 2811 1010 0000 0123 456 ',
    paymentReferencePrefix: ' CENA26 ',
  });
  assert.equal(both.ok, true);
  assert.deepEqual(both.errors, {});
  assert.equal(both.normalized.paymentMethod, 'all');
  assert.equal(both.normalized.amountCents, 3050);
  assert.equal(both.normalized.paypalHandle, 'tesoriere');
  assert.equal(both.normalized.ibanHolder, 'Associazione Gruppo');
  assert.equal(both.normalized.iban, 'IT60X0542811101000000123456');
  assert.equal(both.normalized.paymentReferencePrefix, 'CENA26');

  // 2. PayPal-only under method='all' -> IBAN null, prefix kept
  const paypalOnly = validateEventForm({
    title: 'Cena di gruppo',
    deadline: '2026-09-10T18:00:00Z',
    eventDate: '2026-09-20',
    assignedAll: true,
    paymentEnabled: true,
    paymentMethod: 'all',
    amount: '30',
    paypalHandle: '@tesoriere',
    ibanHolder: '   ',
    iban: '',
    paymentReferencePrefix: ' CENA26 ',
  });
  assert.equal(paypalOnly.ok, true);
  assert.equal(paypalOnly.normalized.paypalHandle, 'tesoriere');
  assert.equal(paypalOnly.normalized.ibanHolder, null);
  assert.equal(paypalOnly.normalized.iban, null);
  assert.equal(paypalOnly.normalized.paymentReferencePrefix, 'CENA26');

  // 3. IBAN-only under method='all' -> PayPal null, prefix kept
  const ibanOnly = validateEventForm({
    title: 'Cena di gruppo',
    deadline: '2026-09-10T18:00:00Z',
    eventDate: '2026-09-20',
    assignedAll: true,
    paymentEnabled: true,
    paymentMethod: 'all',
    amount: '30',
    paypalHandle: '   ',
    ibanHolder: 'Associazione Gruppo',
    iban: 'DE89 3704 0044 0532 0130 00',
    paymentReferencePrefix: ' CENA26 ',
  });
  assert.equal(ibanOnly.ok, true);
  assert.equal(ibanOnly.normalized.paypalHandle, null);
  assert.equal(ibanOnly.normalized.ibanHolder, 'Associazione Gruppo');
  assert.equal(ibanOnly.normalized.iban, 'DE89370400440532013000');
  assert.equal(ibanOnly.normalized.paymentReferencePrefix, 'CENA26');

  // 4. Neither PayPal nor IBAN (physical-only under 'all') -> both null, prefix cleared to null
  const neither = validateEventForm({
    title: 'Cena di gruppo',
    deadline: '2026-09-10T18:00:00Z',
    eventDate: '2026-09-20',
    assignedAll: true,
    paymentEnabled: true,
    paymentMethod: 'all',
    amount: '30',
    paypalHandle: '',
    ibanHolder: '',
    iban: '',
    paymentReferencePrefix: 'IGNORED_WHEN_PHYSICAL_ONLY',
  });
  assert.equal(neither.ok, true);
  assert.equal(neither.normalized.paypalHandle, null);
  assert.equal(neither.normalized.ibanHolder, null);
  assert.equal(neither.normalized.iban, null);
  assert.equal(neither.normalized.paymentReferencePrefix, null);

  // 5. Half-filled IBAN fails (holder without IBAN, or IBAN without holder)
  const holderWithoutIban = validateEventForm({
    title: 'Cena di gruppo',
    deadline: '2026-09-10T18:00:00Z',
    eventDate: '2026-09-20',
    assignedAll: true,
    paymentEnabled: true,
    paymentMethod: 'all',
    amount: '30',
    ibanHolder: 'Associazione Gruppo',
    iban: '',
  });
  assert.equal(holderWithoutIban.ok, false);
  assert.ok(holderWithoutIban.errors.iban);
  assert.equal(holderWithoutIban.errors.ibanHolder, undefined);

  const ibanWithoutHolder = validateEventForm({
    title: 'Cena di gruppo',
    deadline: '2026-09-10T18:00:00Z',
    eventDate: '2026-09-20',
    assignedAll: true,
    paymentEnabled: true,
    paymentMethod: 'all',
    amount: '30',
    ibanHolder: '',
    iban: 'DE89 3704 0044 0532 0130 00',
  });
  assert.equal(ibanWithoutHolder.ok, false);
  assert.ok(ibanWithoutHolder.errors.ibanHolder);
  assert.equal(ibanWithoutHolder.errors.iban, undefined);

  // 6. Invalid PayPal handle or non-paypal.me URL fails when non-empty
  const badUrl = validateEventForm({
    title: 'Cena di gruppo',
    deadline: '2026-09-10T18:00:00Z',
    eventDate: '2026-09-20',
    assignedAll: true,
    paymentEnabled: true,
    paymentMethod: 'all',
    amount: '30',
    paypalHandle: 'https://evil.com/tesoriere',
  });
  assert.equal(badUrl.ok, false);
  assert.ok(badUrl.errors.paypalHandle);
  assert.equal(normalizePayPalHandle('https://paypal.me/tesoriere/'), 'tesoriere');
});

test('validateEventForm: validates eventDate, optional eventTime, and requires explicit confirmation when before deadline', () => {
  const base = {
    title: 'Evento Test',
    // 2026-06-20T16:30:00Z = 2026-06-20 18:30 Europe/Rome (CEST)
    deadline: '2026-06-20T16:30:00Z',
    eventDate: '2026-06-25',
    assignedAll: true,
    paymentEnabled: false,
  };

  for (const badDate of ['', '   ', null, undefined, '2026-02-30', '20-06-2026', 'not-a-date']) {
    const res = validateEventForm({ ...base, eventDate: badDate });
    assert.equal(res.ok, false);
    assert.ok(res.errors.eventDate, `Expected errors.eventDate for ${JSON.stringify(badDate)}`);
  }

  for (const badTime of ['25:00', '12:60', '9:30', 'noon']) {
    const res = validateEventForm({ ...base, eventTime: badTime });
    assert.equal(res.ok, false);
    assert.ok(res.errors.eventTime, `Expected errors.eventTime for ${JSON.stringify(badTime)}`);
  }

  // Date before deadline without confirmation -> rejected with needsEventDateConfirmation = true
  const beforeNoConfirm = validateEventForm({ ...base, eventDate: '2026-06-19' });
  assert.equal(beforeNoConfirm.ok, false);
  assert.equal(beforeNoConfirm.needsEventDateConfirmation, true);
  assert.ok(beforeNoConfirm.errors.eventDate);

  // Date before deadline WITH explicit confirmation -> accepted
  const beforeConfirmed = validateEventForm({
    ...base,
    eventDate: '2026-06-19',
    confirmEventBeforeDeadline: true,
  });
  assert.equal(beforeConfirmed.ok, true);
  assert.equal(beforeConfirmed.needsEventDateConfirmation, false);

  // Same date, NO time -> accepted without confirmation
  assert.equal(validateEventForm({ ...base, eventDate: '2026-06-20' }).ok, true);

  // Same date, time 18:00 Rome (< 18:30 Rome deadline) -> rejected unless confirmed
  const sameDayEarlierTime = validateEventForm({
    ...base,
    eventDate: '2026-06-20',
    eventTime: '18:00',
  });
  assert.equal(sameDayEarlierTime.ok, false);
  assert.equal(sameDayEarlierTime.needsEventDateConfirmation, true);

  // Same date, time 19:00 Rome (> 18:30 Rome deadline) -> accepted without confirmation
  assert.equal(
    validateEventForm({ ...base, eventDate: '2026-06-20', eventTime: '19:00' }).ok,
    true,
  );
});

test('validateEventForm: rejects invalid title, description, deadline, member assignment, and requirement constraints', () => {
  const baseValid = {
    title: 'Valid Event',
    description: 'Valid description',
    deadline: '2026-09-10T18:00:00Z',
    eventDate: '2026-09-15',
    assignedAll: true,
    requirements: [],
    paymentEnabled: false,
  };

  // Missing title / whitespace title / non-string title
  for (const title of ['', '   ', null, undefined, 123]) {
    const res = validateEventForm({ ...baseValid, title });
    assert.equal(res.ok, false);
    assert.ok(res.errors.title, `Expected errors.title for ${JSON.stringify(title)}`);
  }

  // Title length boundary: 160 valid, 161 rejected
  assert.equal(validateEventForm({ ...baseValid, title: 't'.repeat(160) }).ok, true);
  const longTitle = validateEventForm({ ...baseValid, title: 't'.repeat(161) });
  assert.equal(longTitle.ok, false);
  assert.ok(longTitle.errors.title);

  // Description length boundary: 4000 valid, 4001 rejected
  assert.equal(validateEventForm({ ...baseValid, description: 'd'.repeat(4000) }).ok, true);
  const longDesc = validateEventForm({ ...baseValid, description: 'd'.repeat(4001) });
  assert.equal(longDesc.ok, false);
  assert.ok(longDesc.errors.description);

  // Missing / invalid deadline
  for (const deadline of ['', '   ', null, undefined, 'not-a-date', '2026-99-99T00:00:00Z']) {
    const res = validateEventForm({ ...baseValid, deadline });
    assert.equal(res.ok, false);
    assert.ok(res.errors.deadline, `Expected errors.deadline for ${JSON.stringify(deadline)}`);
  }

  // No members when !assignedAll
  for (const memberIds of [[], ['  ', ''], undefined, null]) {
    const res = validateEventForm({ ...baseValid, assignedAll: false, memberIds });
    assert.equal(res.ok, false);
    assert.ok(res.errors.memberIds, `Expected errors.memberIds for ${JSON.stringify(memberIds)}`);
  }

  // Empty requirement name
  for (const requirements of [[{ name: '' }], [{ name: '   ' }], [{ label: '' }], ['   ']]) {
    const res = validateEventForm({ ...baseValid, requirements });
    assert.equal(res.ok, false);
    assert.ok(res.errors.requirements, `Expected errors.requirements for ${JSON.stringify(requirements)}`);
  }

  // Requirement name length boundary: 160 valid, 161 rejected
  assert.equal(
    validateEventForm({ ...baseValid, requirements: [{ name: 'r'.repeat(160) }] }).ok,
    true,
  );
  const longReq = validateEventForm({
    ...baseValid,
    requirements: [{ name: 'r'.repeat(161) }],
  });
  assert.equal(longReq.ok, false);
  assert.ok(longReq.errors.requirements);
});

test('validateEventForm: rejects invalid payment amounts, currencies, PayPal handles, IBAN holders, and IBAN checksums', () => {
  const basePayPal = {
    title: 'Paid Event',
    deadline: '2026-09-10T18:00:00Z',
    eventDate: '2026-09-15',
    assignedAll: true,
    requirements: [],
    paymentEnabled: true,
    paymentMethod: 'paypal',
    amount: '10.00',
    currency: 'EUR',
    paypalHandle: 'alice',
  };

  // Missing / zero / negative / malformed amount
  for (const badAmount of ['', '   ', null, undefined, '0', '0.00', 0, '-5', -5, '12.345', 'abc']) {
    const res = validateEventForm({ ...basePayPal, amount: badAmount });
    assert.equal(res.ok, false);
    assert.ok(res.errors.amount, `Expected errors.amount for ${JSON.stringify(badAmount)}`);
  }

  // Invalid currency
  for (const badCurrency of ['EU', 'EURO', '12A', '€€€', 'E1R']) {
    const res = validateEventForm({ ...basePayPal, currency: badCurrency });
    assert.equal(res.ok, false);
    assert.ok(res.errors.currency, `Expected errors.currency for ${JSON.stringify(badCurrency)}`);
  }

  // Invalid PayPal handle
  for (const badHandle of ['', '   ', '@', '@@', 'alice smith', 'alice/bob', 'a'.repeat(65), null]) {
    const res = validateEventForm({ ...basePayPal, paypalHandle: badHandle });
    assert.equal(res.ok, false);
    assert.ok(res.errors.paypalHandle, `Expected errors.paypalHandle for ${JSON.stringify(badHandle)}`);
  }

  // Missing / oversized IBAN holder
  const baseIban = {
    title: 'IBAN Event',
    deadline: '2026-09-10T18:00:00Z',
    eventDate: '2026-09-15',
    assignedAll: true,
    requirements: [],
    paymentEnabled: true,
    paymentMethod: 'iban',
    amount: '15.00',
    currency: 'EUR',
    ibanHolder: 'Treasurer',
    iban: 'DE89 3704 0044 0532 0130 00',
  };

  for (const badHolder of ['', '   ', null, undefined, 'h'.repeat(141)]) {
    const res = validateEventForm({ ...baseIban, ibanHolder: badHolder });
    assert.equal(res.ok, false);
    assert.ok(res.errors.ibanHolder, `Expected errors.ibanHolder for ${JSON.stringify(badHolder)}`);
  }

  // Invalid IBAN checksum / format
  for (const badIban of [
    '',
    '   ',
    null,
    'DE00 3704 0044 0532 0130 00',
    'DE89 3704 0044 0532 0130 01',
    'IT61 X054 2811 1010 0000 0123 456',
    'DE89',
  ]) {
    const res = validateEventForm({ ...baseIban, iban: badIban });
    assert.equal(res.ok, false);
    assert.ok(res.errors.iban, `Expected errors.iban for ${JSON.stringify(badIban)}`);
  }
});

test('validateEventForm: parses requirements isRequired, is_required, required, and precedence', () => {
  const result = validateEventForm({
    title: 'Docs Event',
    deadline: '2026-10-01T12:00:00Z',
    eventDate: '2026-10-05',
    assignedAll: true,
    paymentEnabled: false,
    requirements: [
      { id: ' req-1 ', name: 'Default Required' },
      { id: 'req-2', name: 'Explicit isRequired false', isRequired: false },
      { name: 'Explicit isRequired true', isRequired: true },
      { name: 'Snake is_required false', is_required: false },
      { name: 'Snake is_required true', is_required: true },
      { name: 'Short required false', required: false },
      { name: 'Short required true', required: true },
      { name: 'is_required overrides isRequired', is_required: false, isRequired: true },
      { name: 'isRequired overrides required', isRequired: false, required: true },
      'String Shorthand',
      { label: 'Label Fallback', required: false },
      { title: 'Title Fallback', is_required: false },
    ],
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.normalized.requirements, [
    { id: 'req-1', name: 'Default Required', isRequired: true },
    { id: 'req-2', name: 'Explicit isRequired false', isRequired: false },
    { id: null, name: 'Explicit isRequired true', isRequired: true },
    { id: null, name: 'Snake is_required false', isRequired: false },
    { id: null, name: 'Snake is_required true', isRequired: true },
    { id: null, name: 'Short required false', isRequired: false },
    { id: null, name: 'Short required true', isRequired: true },
    { id: null, name: 'is_required overrides isRequired', isRequired: false },
    { id: null, name: 'isRequired overrides required', isRequired: false },
    { id: null, name: 'String Shorthand', isRequired: true },
    { id: null, name: 'Label Fallback', isRequired: false },
    { id: null, name: 'Title Fallback', isRequired: false },
  ]);
});

test('parseAmountToCents handles decimal dot/comma, zero, negatives, >2 decimals, and null', () => {
  assert.equal(parseAmountToCents('12.50'), 1250);
  assert.equal(parseAmountToCents('12,50'), 1250);
  assert.equal(parseAmountToCents('0'), 0);
  assert.equal(parseAmountToCents('0.00'), 0);
  assert.equal(parseAmountToCents('12.5'), 1250);
  assert.equal(parseAmountToCents('12,5'), 1250);
  assert.equal(parseAmountToCents(' 25 '), 2500);

  assert.equal(parseAmountToCents('-5'), null);
  assert.equal(parseAmountToCents('12.345'), null);
  assert.equal(parseAmountToCents(null), null);
  assert.equal(parseAmountToCents(undefined), null);
  assert.equal(parseAmountToCents('12.'), null);
  assert.equal(parseAmountToCents('.50'), null);
  assert.equal(parseAmountToCents(NaN), null);
  assert.equal(parseAmountToCents(Infinity), null);
});

test('validateIban validates mod-97 checksums and rejects invalid checksums or malformed IBANs', () => {
  const validIbans = [
    'DE89 3704 0044 0532 0130 00',
    'de89370400440532013000',
    'IT60 X054 2811 1010 0000 0123 456',
    'GB82 WEST 1234 5698 7654 32',
    'FR14 2004 1010 0505 0001 3M02 606',
    'NL91 ABNA 0417 1643 00',
  ];
  for (const iban of validIbans) {
    assert.equal(validateIban(iban), true, `Expected valid IBAN: ${iban}`);
  }

  const invalidIbans = [
    'DE00 3704 0044 0532 0130 00',
    'DE89 3704 0044 0532 0130 01',
    'IT61 X054 2811 1010 0000 0123 456',
    'GB83 WEST 1234 5698 7654 32',
    'FR15 2004 1010 0505 0001 3M02 606',
    'DE89',
    '1289 3704 0044 0532 0130 00',
    '',
    null,
    undefined,
  ];
  for (const iban of invalidIbans) {
    assert.equal(validateIban(iban), false, `Expected invalid IBAN: ${String(iban)}`);
  }
});

test('static SQL audit: RLS enabled without FORCE RLS and REVOKE ALL FROM PUBLIC, anon on all 5 tables', () => {
  const rawSql = fs.readFileSync(MIGRATION_PATH, 'utf8');
  const sql = stripSqlComments(rawSql);

  for (const table of EXPECTED_TABLES) {
    const rlsRe = new RegExp(
      `ALTER\\s+TABLE\\s+(?:public\\.)?${table}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY\\s*;`,
      'i',
    );
    assert.match(sql, rlsRe, `Expected ENABLE ROW LEVEL SECURITY for public.${table}`);

    const revokeRe = new RegExp(
      `REVOKE\\s+ALL\\s+ON\\s+(?:TABLE\\s+)?(?:public\\.)?${table}\\s+FROM\\s+([^;]+);`,
      'i',
    );
    const revokeMatch = revokeRe.exec(sql);
    assert.ok(revokeMatch, `Expected REVOKE ALL ON TABLE public.${table} FROM ...`);
    const targets = revokeMatch[1]
      .split(',')
      .map((s) => s.trim().toLowerCase());
    assert.ok(targets.includes('public'), `Expected PUBLIC in REVOKE target for ${table}`);
    assert.ok(targets.includes('anon'), `Expected anon in REVOKE target for ${table}`);
  }

  assert.equal(
    /\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(sql),
    false,
    'Migration must NOT use FORCE ROW LEVEL SECURITY',
  );
});

test('static SQL audit: document_uploads enforces 10485760 byte limit and PDF/JPEG/PNG MIME check', () => {
  const sql = stripSqlComments(fs.readFileSync(MIGRATION_PATH, 'utf8'));
  const tables = parseSqlTables(sql);
  const uploadsTable = tables.get('document_uploads');
  assert.ok(uploadsTable, 'Expected CREATE TABLE public.document_uploads');

  const sizeColDef = uploadsTable.columns.get('file_size_bytes');
  assert.ok(sizeColDef, 'Expected file_size_bytes column on document_uploads');
  assert.match(sizeColDef, /\bCHECK\s*\(/i);
  assert.match(sizeColDef, /\b10485760\b/);

  const mimeColDef = uploadsTable.columns.get('mime_type');
  assert.ok(mimeColDef, 'Expected mime_type column on document_uploads');
  assert.match(mimeColDef, /\bCHECK\s*\(/i);
  for (const allowedMime of ['application/pdf', 'image/jpeg', 'image/png']) {
    assert.ok(
      mimeColDef.includes(`'${allowedMime}'`),
      `Expected '${allowedMime}' in document_uploads.mime_type CHECK constraint`,
    );
  }
});

test('static SQL audit: every function sets search_path = "", avoids pg_catalog keyword prefixes, and ends with NOTIFY pgrst', () => {
  const rawSql = fs.readFileSync(MIGRATION_PATH, 'utf8');
  const sql = stripSqlComments(rawSql);

  const fnHeaders = extractSqlFunctionHeaders(sql);
  assert.equal(fnHeaders.length, 7, `Expected 7 functions in migration, found ${fnHeaders.length}`);

  for (const fn of fnHeaders) {
    assert.match(
      fn.header,
      /\bSET\s+search_path\s*=\s*''/i,
      `Expected SET search_path = '' on function ${fn.name}`,
    );
  }

  assert.equal(
    /\bpg_catalog\s*\.\s*(?:COALESCE|NULLIF|GREATEST|LEAST)\b/i.test(sql),
    false,
    'Migration must not qualify SQL standard expressions COALESCE/NULLIF/GREATEST/LEAST with pg_catalog.',
  );

  assert.equal(
    rawSql.trimEnd().endsWith("NOTIFY pgrst, 'reload schema';"),
    true,
    "Migration must end with NOTIFY pgrst, 'reload schema';",
  );
});

test('static SQL audit (202612060001): event_date/event_time, method=all constraints/trigger/RLS, search_path, and NOTIFY', () => {
  const rawSql = fs.readFileSync(MIGRATION_EVENT_DATE_ALL_PATH, 'utf8');
  const sql = stripSqlComments(rawSql);

  assert.match(sql, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+event_date\s+date/i);
  assert.match(sql, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+event_time\s+time/i);
  assert.match(sql, /events_event_time_requires_date/i);
  assert.match(sql, /payment_method\s+IN\s*\(\s*'paypal'\s*,\s*'iban'\s*,\s*'physical'\s*,\s*'all'\s*\)/i);
  assert.match(sql, /method\s+IN\s*\(\s*'paypal'\s*,\s*'iban'\s*,\s*'physical'\s*,\s*'all'\s*\)/i);
  assert.match(sql, /events_paypal_fields[\s\S]*?NOT\s+IN\s*\(\s*'paypal'\s*,\s*'all'\s*\)/i);
  assert.match(sql, /events_iban_fields[\s\S]*?NOT\s+IN\s*\(\s*'iban'\s*,\s*'all'\s*\)/i);
  assert.match(sql, /OLD\.method\s+IN\s*\(\s*'paypal'\s*,\s*'iban'\s*,\s*'all'\s*\)/i);
  assert.match(sql, /CREATE\s+POLICY\s+payments_update_member[\s\S]*?method\s+IN\s*\(\s*'paypal'\s*,\s*'iban'\s*,\s*'all'\s*\)/i);

  const fnHeaders = extractSqlFunctionHeaders(sql);
  assert.equal(fnHeaders.length, 1);
  assert.match(fnHeaders[0].header, /\bSET\s+search_path\s*=\s*''/i);
  assert.equal(/\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(sql), false);
  assert.equal(/\bpg_catalog\s*\.\s*(?:COALESCE|NULLIF|GREATEST|LEAST)\b/i.test(sql), false);
  assert.equal(rawSql.trimEnd().endsWith("NOTIFY pgrst, 'reload schema';"), true);
});

test('static SQL audit (202612060002): optional PayPal/IBAN channels for method=all, no FORCE RLS, and NOTIFY', () => {
  const rawSql = fs.readFileSync(MIGRATION_OPTIONAL_CHANNELS_PATH, 'utf8');
  const sql = stripSqlComments(rawSql);

  assert.match(sql, /DROP\s+CONSTRAINT\s+IF\s+EXISTS\s+events_paypal_fields/i);
  assert.match(sql, /ADD\s+CONSTRAINT\s+events_paypal_fields[\s\S]*?payment_method\s+IS\s+DISTINCT\s+FROM\s+'paypal'/i);
  assert.match(sql, /DROP\s+CONSTRAINT\s+IF\s+EXISTS\s+events_iban_fields/i);
  assert.match(sql, /ADD\s+CONSTRAINT\s+events_iban_fields[\s\S]*?payment_method\s+IS\s+DISTINCT\s+FROM\s+'iban'[\s\S]*?payment_method\s+IS\s+DISTINCT\s+FROM\s+'all'[\s\S]*?payment_iban_holder\s+IS\s+NULL\s+AND\s+payment_iban\s+IS\s+NULL/i);

  assert.equal(/\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(sql), false);
  assert.equal(/\bpg_catalog\s*\.\s*(?:COALESCE|NULLIF|GREATEST|LEAST)\b/i.test(sql), false);
  assert.equal(rawSql.trimEnd().endsWith("NOTIFY pgrst, 'reload schema';"), true);
});

test('static column alignment: all columns queried/inserted/updated in docs/js/api.js exist in SQL schema', () => {
  const combinedSql = [
    stripSqlComments(fs.readFileSync(MIGRATION_PATH, 'utf8')),
    stripSqlComments(fs.readFileSync(MIGRATION_EVENT_DATE_ALL_PATH, 'utf8')),
    stripSqlComments(fs.readFileSync(MIGRATION_ROLES_PARTICIPATION_PATH, 'utf8')),
  ].join('\n');
  const tables = parseSqlTables(combinedSql);
  const summaryCols = parseAdminStorageSummaryColumns(combinedSql);
  assert.ok(summaryCols.size >= 2, 'Expected admin_storage_summary return columns');

  const apiSource = fs.readFileSync(API_JS_PATH, 'utf8');
  const { tableCols, rpcFields } = parseApiColumnReferences(apiSource);

  for (const table of EXPECTED_TABLES) {
    const sqlTable = tables.get(table);
    assert.ok(sqlTable, `Missing CREATE TABLE for ${table} in SQL migration`);
    assert.ok(sqlTable.columns.size > 0, `Expected parsed columns for SQL table ${table}`);

    const usedCols = tableCols.get(table);
    assert.ok(usedCols && usedCols.size > 0, `Expected api.js column references for ${table}`);

    const missing = [...usedCols].filter((col) => !sqlTable.columns.has(col.toLowerCase()));
    assert.deepEqual(
      missing,
      [],
      `Columns used by docs/js/api.js for '${table}' missing from SQL migration: ${missing.join(', ')}`,
    );
  }

  assert.ok(rpcFields.size > 0, 'Expected snake_case fields read from admin_storage_summary() in docs/js/api.js');
  const missingSummaryCols = [...rpcFields].filter((col) => !summaryCols.has(col.toLowerCase()));
  assert.deepEqual(
    missingSummaryCols,
    [],
    `Fields read from admin_storage_summary() in docs/js/api.js missing from SQL RETURNS TABLE: ${missingSummaryCols.join(', ')}`,
  );
});
