import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';
import { CONFIG } from '../docs/config.js';
import { buildStoragePath, validateUploadFile } from '../docs/js/utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const MIGRATION_002_PATH = path.join(
  REPO_ROOT,
  'supabase/migrations/202612050002_events_docs_payments.sql',
);
const MIGRATION_003_PATH = path.join(
  REPO_ROOT,
  'supabase/migrations/202612050003_storage_bucket_and_policies.sql',
);
const API_JS_PATH = path.join(REPO_ROOT, 'docs/js/api.js');
const MEMBER_DASHBOARD_PATH = path.join(
  REPO_ROOT,
  'docs/js/views/member-dashboard.js',
);

const SUPABASE_CDN_SPECIFIER = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm';
const MOCK_SUPABASE_URL = 'mock-supabase://supabase-js';
const TEN_MB = 10 * 1024 * 1024;
const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const MEMBER_ID = '22222222-2222-4222-8222-222222222222';
const REQ_ID = '33333333-3333-4333-8333-333333333333';
const FILE_UUID = '44444444-4444-4444-8444-444444444444';

function stripSqlComments(sql) {
  let out = '';
  let i = 0;
  let inSingleQuote = false;
  let escapeBackslash = false;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inSingleQuote) {
      out += ch;
      if (escapeBackslash && ch === '\\' && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'" && next === "'") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingleQuote = false;
        escapeBackslash = false;
      }
      i += 1;
      continue;
    }

    if ((ch === 'E' || ch === 'e') && next === "'") {
      const prev = i > 0 ? sql[i - 1] : '';
      if (!/[A-Za-z0-9_$]/.test(prev)) {
        inSingleQuote = true;
        escapeBackslash = true;
        out += ch + next;
        i += 2;
        continue;
      }
    }

    if (ch === "'") {
      inSingleQuote = true;
      escapeBackslash = false;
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

function skipSqlSingleQuote(text, i) {
  const ch = text[i];
  const next = text[i + 1];
  let escapeBackslash = false;
  let j = i;

  if ((ch === 'E' || ch === 'e') && next === "'" && !/[A-Za-z0-9_$]/.test(text[i - 1] || '')) {
    escapeBackslash = true;
    j = i + 2;
  } else if (ch === "'") {
    j = i + 1;
  } else {
    return -1;
  }

  for (; j < text.length; j += 1) {
    if (escapeBackslash && text[j] === '\\' && j + 1 < text.length) {
      j += 1;
      continue;
    }
    if (text[j] === "'" && text[j + 1] === "'") {
      j += 1;
      continue;
    }
    if (text[j] === "'") {
      return j;
    }
  }

  return text.length - 1;
}

function extractParenBlock(text, openParenIndex) {
  assert.equal(text[openParenIndex], '(', 'Expected opening parenthesis');
  let depth = 0;

  for (let i = openParenIndex; i < text.length; i += 1) {
    const skipped = skipSqlSingleQuote(text, i);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }

    const ch = text[i];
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
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < body.length; i += 1) {
    const skipped = skipSqlSingleQuote(body, i);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }

    const ch = body[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth -= 1;
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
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
    const tableConstraints = [];

    for (const item of splitTopLevelCommas(rawBody)) {
      if (/^(?:CONSTRAINT|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK|EXCLUDE)\b/i.test(item)) {
        tableConstraints.push(item);
        continue;
      }
      const colMatch = item.match(/^"?([a-z_][a-z0-9_]*)"?\s+/i);
      if (colMatch) {
        columns.set(colMatch[1].toLowerCase(), item);
      }
    }

    tables.set(tableName, { rawBody, columns, tableConstraints });
  }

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

function extractSqlFunction(sqlWithoutComments, qualifiedName) {
  const escapedName = qualifiedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fnRe = new RegExp(
    `CREATE(?:\\s+OR\\s+REPLACE)?\\s+FUNCTION\\s+${escapedName}\\s*\\(([\\s\\S]*?)\\bAS\\s+(\\$[A-Za-z0-9_]*\\$)([\\s\\S]*?)\\2\\s*;`,
    'i',
  );
  const match = fnRe.exec(sqlWithoutComments);
  assert.ok(match, `Could not locate SQL function ${qualifiedName}`);
  return {
    full: match[0],
    header: match[1],
    delimiter: match[2],
    body: match[3],
  };
}

function extractStoragePolicies(sqlWithoutComments) {
  const policies = [];
  const policyRe =
    /CREATE\s+POLICY\s+([a-z_][a-z0-9_]*)\s+ON\s+storage\.objects\s+FOR\s+(SELECT|INSERT|UPDATE|DELETE)\s+TO\s+([a-z_][a-z0-9_]*)([\s\S]*?);/gi;

  for (const match of sqlWithoutComments.matchAll(policyRe)) {
    const clauseText = match[4];
    let usingExpr = null;
    let withCheckExpr = null;

    const usingMatch = /\bUSING\s*\(/i.exec(clauseText);
    if (usingMatch) {
      usingExpr = extractParenBlock(clauseText, usingMatch.index + usingMatch[0].length - 1);
    }

    const withCheckMatch = /\bWITH\s+CHECK\s*\(/i.exec(clauseText);
    if (withCheckMatch) {
      withCheckExpr = extractParenBlock(
        clauseText,
        withCheckMatch.index + withCheckMatch[0].length - 1,
      );
    }

    policies.push({
      name: match[1].toLowerCase(),
      op: match[2].toUpperCase(),
      role: match[3].toLowerCase(),
      usingExpr,
      withCheckExpr,
    });
  }

  return policies;
}

function skipJsStringOrComment(source, i) {
  const ch = source[i];
  const next = source[i + 1];

  if (ch === "'" || ch === '"' || ch === '`') {
    for (let j = i + 1; j < source.length; j += 1) {
      if (source[j] === '\\') {
        j += 1;
        continue;
      }
      if (source[j] === ch) return j;
    }
    return source.length - 1;
  }

  if (ch === '/' && next === '/') {
    let j = i + 2;
    while (j < source.length && source[j] !== '\n') {
      j += 1;
    }
    return j;
  }

  if (ch === '/' && next === '*') {
    for (let j = i + 2; j < source.length; j += 1) {
      if (source[j] === '*' && source[j + 1] === '/') {
        return j + 1;
      }
    }
    return source.length - 1;
  }

  return -1;
}

function extractBalancedJsBlock(source, openIdx, openChar, closeChar) {
  assert.equal(source[openIdx], openChar, `Expected '${openChar}' at index ${openIdx}`);
  let depth = 0;

  for (let i = openIdx; i < source.length; i += 1) {
    const skipped = skipJsStringOrComment(source, i);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }

    const ch = source[i];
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

function splitTopLevelJsItems(body) {
  const items = [];
  let start = 0;
  let depth = 0;

  for (let i = 0; i < body.length; i += 1) {
    const skipped = skipJsStringOrComment(body, i);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }

    const ch = body[i];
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

function extractObjectLiteralKeys(objectBody) {
  const keys = [];
  for (const prop of splitTopLevelJsItems(objectBody)) {
    if (prop.startsWith('...')) continue;
    const keyMatch = prop.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s*:|\s*$)/);
    if (keyMatch) {
      keys.push(keyMatch[1]);
    }
  }
  return keys;
}

function extractJsChainStatement(source, startIdx) {
  let depth = 0;

  for (let i = startIdx; i < source.length; i += 1) {
    const skipped = skipJsStringOrComment(source, i);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }

    const ch = source[i];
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

function extractExportedAsyncFunctionBody(source, fnName) {
  const fnRe = new RegExp(`export\\s+async\\s+function\\s+${fnName}\\s*\\(`);
  const match = fnRe.exec(source);
  assert.ok(match, `Could not locate exported async function ${fnName}`);
  const paramsOpenIdx = match.index + match[0].length - 1;
  const paramsBody = extractBalancedJsBlock(source, paramsOpenIdx, '(', ')');
  const paramsCloseIdx = paramsOpenIdx + 1 + paramsBody.length;
  const bodyOpenIdx = source.indexOf('{', paramsCloseIdx);
  assert.notEqual(bodyOpenIdx, -1, `Could not locate opening brace for ${fnName}`);
  return extractBalancedJsBlock(source, bodyOpenIdx, '{', '}');
}

function extractApiConstStrings(apiSource) {
  const consts = new Map();
  const constRe = /const\s+([A-Z0-9_]+)\s*=\s*\n?\s*(['"`])([\s\S]*?)\2\s*;/g;
  for (const match of apiSource.matchAll(constRe)) {
    consts.set(match[1], match[3]);
  }
  return consts;
}

function collectFunctionTableRefs(fnBody, constColStrings) {
  const tableCols = new Map();
  const upsertConflicts = [];

  const addCols = (table, cols) => {
    let bucket = tableCols.get(table);
    if (!bucket) {
      bucket = new Set();
      tableCols.set(table, bucket);
    }
    for (const col of cols) {
      const clean = col.trim();
      if (clean) bucket.add(clean);
    }
  };

  const fromRe = /\.from\s*\(\s*(['"`])([a-z_][a-z0-9_]*)\1\s*\)/g;
  for (const match of fnBody.matchAll(fromRe)) {
    const tableName = match[2];
    if (!tableCols.has(tableName)) {
      tableCols.set(tableName, new Set());
    }

    const chain = extractJsChainStatement(fnBody, match.index);

    for (const selMatch of chain.matchAll(/\.select\s*\(\s*([^)]+)\)/g)) {
      const arg = selMatch[1].trim();
      const strMatch = arg.match(/^(['"`])([\s\S]*?)\1$/);
      if (strMatch) {
        addCols(tableName, strMatch[2].split(','));
      } else if (constColStrings.has(arg)) {
        addCols(tableName, constColStrings.get(arg).split(','));
      } else {
        throw new Error(`Unsupported .select(...) argument '${arg}'`);
      }
    }

    for (const predMatch of chain.matchAll(/\.(?:eq|in|order)\s*\(\s*(['"`])([a-z_][a-z0-9_]*)\1/g)) {
      addCols(tableName, [predMatch[2]]);
    }

    for (const mutMatch of chain.matchAll(/\.(insert|update|upsert)\s*\(/g)) {
      const openIdx = mutMatch.index + mutMatch[0].length - 1;
      const argBody = extractBalancedJsBlock(chain, openIdx, '(', ')');
      const args = splitTopLevelJsItems(argBody);
      assert.ok(args.length >= 1, `Expected arguments for .${mutMatch[1]}(...)`);

      const payloadArg = args[0].trim();
      assert.ok(
        payloadArg.startsWith('{'),
        `Expected inline object literal in .${mutMatch[1]}(...) on ${tableName}, got: ${payloadArg}`,
      );
      const objBody = extractBalancedJsBlock(payloadArg, 0, '{', '}');
      addCols(tableName, extractObjectLiteralKeys(objBody));

      if (mutMatch[1] === 'upsert' && args[1]) {
        const conflictMatch = args[1].match(/\bonConflict\s*:\s*(['"`])([^'"`]+)\1/);
        if (conflictMatch) {
          const conflictCols = conflictMatch[2]
            .split(',')
            .map((c) => c.trim())
            .filter(Boolean);
          addCols(tableName, conflictCols);
          upsertConflicts.push({ table: tableName, columns: conflictCols });
        }
      }
    }
  }

  return { tableCols, upsertConflicts };
}

// ---------------------------------------------------------------------------
// 1. validateUploadFile tests
// ---------------------------------------------------------------------------

test('validateUploadFile: enforces exact 10 MB boundary (10485760 passes, 10485761/0/-1 fail)', () => {
  assert.equal(CONFIG.MAX_FILE_SIZE_BYTES, TEN_MB);
  assert.equal(TEN_MB, 10485760);

  const exactLimit = validateUploadFile(
    { name: 'waiver.pdf', size: 10485760, type: 'application/pdf' },
    CONFIG.MAX_FILE_SIZE_BYTES,
    CONFIG.ALLOWED_MIME_TYPES,
  );
  assert.deepEqual(exactLimit, { ok: true, error: null, ext: 'pdf' });

  const oneByteOver = validateUploadFile(
    { name: 'waiver.pdf', size: 10485761, type: 'application/pdf' },
    CONFIG.MAX_FILE_SIZE_BYTES,
    CONFIG.ALLOWED_MIME_TYPES,
  );
  assert.equal(oneByteOver.ok, false);
  assert.equal(oneByteOver.ext, null);
  assert.match(oneByteOver.error, /supera la dimensione massima consentita/i);

  for (const invalidSize of [0, -1, NaN, Infinity]) {
    const res = validateUploadFile(
      { name: 'waiver.pdf', size: invalidSize, type: 'application/pdf' },
      CONFIG.MAX_FILE_SIZE_BYTES,
      CONFIG.ALLOWED_MIME_TYPES,
    );
    assert.equal(res.ok, false, `Expected failure for size ${invalidSize}`);
    assert.equal(res.ext, null);
  }

  for (const badFile of [null, undefined, 'waiver.pdf']) {
    const res = validateUploadFile(badFile);
    assert.equal(res.ok, false);
    assert.equal(res.ext, null);
  }
});

test('validateUploadFile: accepts allowed MIMEs with matching extensions including case-insensitive filenames', () => {
  const validCases = [
    { name: 'waiver.pdf', type: 'application/pdf', expectedExt: 'pdf' },
    { name: 'WAIVER.PDF', type: 'application/pdf', expectedExt: 'pdf' },
    { name: '  signed.PdF  ', type: ' Application/PDF ', expectedExt: 'pdf' },
    { name: 'id-card.jpg', type: 'image/jpeg', expectedExt: 'jpg' },
    { name: 'id-card.JPG', type: 'image/jpeg', expectedExt: 'jpg' },
    { name: 'passport.jpeg', type: 'image/jpeg', expectedExt: 'jpg' },
    { name: 'passport.JPEG', type: 'IMAGE/JPEG', expectedExt: 'jpg' },
    { name: 'receipt.png', type: 'image/png', expectedExt: 'png' },
    { name: 'receipt.PNG', type: 'image/png', expectedExt: 'png' },
  ];

  for (const tc of validCases) {
    const res = validateUploadFile(
      { name: tc.name, size: 1024, type: tc.type },
      CONFIG.MAX_FILE_SIZE_BYTES,
      CONFIG.ALLOWED_MIME_TYPES,
    );
    assert.deepEqual(
      res,
      { ok: true, error: null, ext: tc.expectedExt },
      `Expected valid file for ${tc.name} (${tc.type})`,
    );
  }
});

test('validateUploadFile: rejects disallowed and empty MIME types', () => {
  const disallowedCases = [
    { name: 'payload.html', type: 'text/html' },
    { name: 'vector.svg', type: 'image/svg+xml' },
    { name: 'archive.zip', type: 'application/zip' },
    { name: 'waiver.pdf', type: '' },
    { name: 'waiver.pdf', type: '   ' },
    { name: 'waiver.pdf', type: null },
    { name: 'waiver.pdf', type: undefined },
    { name: 'anim.gif', type: 'image/gif' },
    { name: 'binary.bin', type: 'application/octet-stream' },
  ];

  for (const tc of disallowedCases) {
    const res = validateUploadFile(
      { name: tc.name, size: 512, type: tc.type },
      CONFIG.MAX_FILE_SIZE_BYTES,
      CONFIG.ALLOWED_MIME_TYPES,
    );
    assert.equal(res.ok, false, `Expected disallowed MIME to fail: ${String(tc.type)}`);
    assert.equal(res.ext, null);
    assert.match(res.error, /tipo di file non supportato/i);
  }
});

test('validateUploadFile: rejects extension/MIME mismatches and missing extensions', () => {
  const mismatchCases = [
    { name: 'payload.html', type: 'application/pdf' },
    { name: 'pic.png', type: 'image/jpeg' },
    { name: 'noext', type: 'application/pdf' },
    { name: 'noext', type: 'image/jpeg' },
    { name: 'noext', type: 'image/png' },
    { name: '.pdf', type: 'application/pdf' },
    { name: 'waiver.pdf.', type: 'application/pdf' },
    { name: 'doc.pdf.html', type: 'application/pdf' },
    { name: 'photo.jpg', type: 'image/png' },
    { name: 'scan.pdf', type: 'image/jpeg' },
  ];

  for (const tc of mismatchCases) {
    const res = validateUploadFile(
      { name: tc.name, size: 512, type: tc.type },
      CONFIG.MAX_FILE_SIZE_BYTES,
      CONFIG.ALLOWED_MIME_TYPES,
    );
    assert.equal(
      res.ok,
      false,
      `Expected mismatch/missing-ext failure for ${tc.name} claiming ${tc.type}`,
    );
    assert.equal(res.ext, null);
    assert.match(res.error, /estensione del file non corrisponde/i);
  }
});

// ---------------------------------------------------------------------------
// 2. buildStoragePath tests
// ---------------------------------------------------------------------------

test('buildStoragePath: generates <eventId>/<memberId>/<requirementId>/<uuid>.<ext> for allowed MIMEs', () => {
  assert.equal(
    buildStoragePath(EVENT_ID, MEMBER_ID, REQ_ID, 'application/pdf', FILE_UUID),
    `${EVENT_ID}/${MEMBER_ID}/${REQ_ID}/${FILE_UUID}.pdf`,
  );
  assert.equal(
    buildStoragePath(`  ${EVENT_ID} `, ` ${MEMBER_ID} `, ` ${REQ_ID} `, ' IMAGE/JPEG ', FILE_UUID),
    `${EVENT_ID}/${MEMBER_ID}/${REQ_ID}/${FILE_UUID}.jpg`,
  );
  assert.equal(
    buildStoragePath(EVENT_ID, MEMBER_ID, REQ_ID, 'image/png', FILE_UUID),
    `${EVENT_ID}/${MEMBER_ID}/${REQ_ID}/${FILE_UUID}.png`,
  );

  const generated = buildStoragePath(EVENT_ID, MEMBER_ID, REQ_ID, 'application/pdf');
  assert.match(
    generated,
    new RegExp(
      `^${EVENT_ID}/${MEMBER_ID}/${REQ_ID}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.pdf$`,
      'i',
    ),
  );
});

test('buildStoragePath: rejects "..", "/", "\\", empty/non-string segments, and unsupported MIME types', () => {
  const badSegments = ['..', '../escape', 'a..b', 'a/b', 'a\\b', '', '   ', null, 123];

  for (const bad of badSegments) {
    assert.throws(
      () => buildStoragePath(bad, MEMBER_ID, REQ_ID, 'application/pdf', FILE_UUID),
      /segment|non-empty string/i,
    );
    assert.throws(
      () => buildStoragePath(EVENT_ID, bad, REQ_ID, 'application/pdf', FILE_UUID),
      /segment|non-empty string/i,
    );
    assert.throws(
      () => buildStoragePath(EVENT_ID, MEMBER_ID, bad, 'application/pdf', FILE_UUID),
      /segment|non-empty string/i,
    );
    assert.throws(
      () => buildStoragePath(EVENT_ID, MEMBER_ID, REQ_ID, 'application/pdf', bad),
      /segment|non-empty string/i,
    );
  }

  for (const badMime of ['text/html', 'image/svg+xml', 'application/zip', '', '   ', null, undefined]) {
    assert.throws(
      () => buildStoragePath(EVENT_ID, MEMBER_ID, REQ_ID, badMime, FILE_UUID),
      /unsupported mime type/i,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. Static SQL audit of Migration 003 (Storage Bucket & Policies)
// ---------------------------------------------------------------------------

test('static SQL audit (003): upserts private "event-documents" bucket with 10 MB limit and PDF/JPEG/PNG MIMEs', () => {
  const rawSql = fs.readFileSync(MIGRATION_003_PATH, 'utf8');
  const sql = stripSqlComments(rawSql);

  const insertRe =
    /INSERT\s+INTO\s+storage\.buckets\s*\(([^)]+)\)\s*VALUES\s*\(([\s\S]*?)\)\s*ON\s+CONFLICT\s*\(\s*id\s*\)\s*DO\s+UPDATE\s+SET\s+([\s\S]*?);/i;
  const match = insertRe.exec(sql);
  assert.ok(match, 'Expected idempotent INSERT ... ON CONFLICT (id) DO UPDATE INTO storage.buckets');

  const cols = splitTopLevelCommas(match[1]).map((c) => c.trim().toLowerCase());
  const vals = splitTopLevelCommas(match[2]).map((v) => v.trim());
  assert.equal(cols.length, vals.length, 'Column/value count mismatch in storage.buckets INSERT');

  const inserted = new Map(cols.map((col, idx) => [col, vals[idx]]));
  assert.equal(inserted.get('id'), "'event-documents'");
  assert.equal(inserted.get('name'), "'event-documents'");
  assert.equal(inserted.get('public')?.toLowerCase(), 'false');
  assert.equal(inserted.get('file_size_limit'), '10485760');

  const mimeArrayLiteral = inserted.get('allowed_mime_types') || '';
  const mimes = [...mimeArrayLiteral.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(mimes, ['application/pdf', 'image/jpeg', 'image/png']);

  const updateClause = match[3];
  assert.match(updateClause, /\bpublic\s*=\s*(?:false|EXCLUDED\.public)\b/i);
  assert.match(updateClause, /\bfile_size_limit\s*=\s*(?:10485760|EXCLUDED\.file_size_limit)\b/i);
  assert.match(updateClause, /\ballowed_mime_types\s*=\s*EXCLUDED\.allowed_mime_types\b/i);
});

test('static SQL audit (003): can_access_document_object & can_write_document_object security, traversal, UUID regex order, approved lock, and grants', () => {
  const rawSql = fs.readFileSync(MIGRATION_003_PATH, 'utf8');
  const sql = stripSqlComments(rawSql);

  const accessFn = extractSqlFunction(sql, 'public.can_access_document_object');
  const writeFn = extractSqlFunction(sql, 'public.can_write_document_object');

  for (const [fnName, fn] of [
    ['public.can_access_document_object', accessFn],
    ['public.can_write_document_object', writeFn],
  ]) {
    assert.match(fn.header, /\bSECURITY\s+DEFINER\b/i, `${fnName} must be SECURITY DEFINER`);
    assert.match(fn.header, /\bSET\s+search_path\s*=\s*''/i, `${fnName} must set search_path = ''`);

    const revokeRe = new RegExp(
      `REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+${fnName.replace('.', '\\.')}\\s*\\(\\s*text\\s*\\)\\s+FROM\\s+([^;]+);`,
      'i',
    );
    const revokeMatch = revokeRe.exec(sql);
    assert.ok(revokeMatch, `Expected REVOKE ALL ON FUNCTION ${fnName}(text)`);
    const revokedFrom = revokeMatch[1]
      .split(',')
      .map((s) => s.trim().toLowerCase());
    assert.ok(revokedFrom.includes('public'), `Expected PUBLIC in REVOKE for ${fnName}`);
    assert.ok(revokedFrom.includes('anon'), `Expected anon in REVOKE for ${fnName}`);

    const grantRe = new RegExp(
      `GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+${fnName.replace('.', '\\.')}\\s*\\(\\s*text\\s*\\)\\s+TO\\s+authenticated\\s*;`,
      'i',
    );
    assert.match(sql, grantRe, `Expected GRANT EXECUTE ON FUNCTION ${fnName}(text) TO authenticated`);
  }

  // can_access_document_object checks
  const accessBody = accessFn.body;
  assert.match(accessBody, /\bpublic\.is_admin\(\)/i);
  assert.match(accessBody, /\bpublic\.is_active_user\(\)/i);
  assert.match(accessBody, /\bauth\.uid\(\)/i);
  assert.match(accessBody, /strpos\s*\(\s*p_object_name\s*,\s*'\.\.'\s*\)/i);
  assert.match(accessBody, /strpos\s*\(\s*p_object_name\s*,\s*E'\\\\'\s*\)/i);
  assert.match(accessBody, /string_to_array\s*\(\s*p_object_name\s*,\s*'\/'\s*\)/i);
  assert.match(accessBody, /array_length\s*\(\s*v_parts\s*,\s*1\s*\)\s+IS\s+DISTINCT\s+FROM\s+4/i);
  assert.match(accessBody, /v_parts\[2\]\s+IS\s+DISTINCT\s+FROM\s+v_uid::text/i);
  assert.match(accessBody, /v_parts\[4\]\s*~\*\s*'\^\[A-Za-z0-9\._-\]\+\\\.\(pdf\|jpg\|jpeg\|png\)\$'/i);
  assert.match(accessBody, /\bFROM\s+public\.event_members\b/i);
  assert.match(accessBody, /\bJOIN\s+public\.document_requirements\b/i);

  // Regex validation before ::uuid casts in can_access_document_object
  const regex1Idx = accessBody.search(/v_parts\[1\]\s*~\*\s*v_uuid_regex/i);
  const cast1Idx = accessBody.search(/v_parts\[1\]::uuid/i);
  assert.ok(regex1Idx !== -1 && cast1Idx !== -1 && regex1Idx < cast1Idx, 'v_parts[1] regex must precede ::uuid cast');

  const regex3Idx = accessBody.search(/v_parts\[3\]\s*~\*\s*v_uuid_regex/i);
  const cast3Idx = accessBody.search(/v_parts\[3\]::uuid/i);
  assert.ok(regex3Idx !== -1 && cast3Idx !== -1 && regex3Idx < cast3Idx, 'v_parts[3] regex must precede ::uuid cast');

  // can_write_document_object checks
  const writeBody = writeFn.body;
  assert.match(writeBody, /\bpublic\.is_admin\(\)/i);
  assert.match(
    writeBody,
    /\bpublic\.can_access_document_object\s*\(\s*p_object_name\s*\)/i,
    'can_write_document_object must enforce can_access_document_object (including .. and \\ checks)',
  );

  const writeRegex3Idx = writeBody.search(/v_parts\[3\]\s*~\*\s*v_uuid_regex/i);
  const writeCast3Idx = writeBody.search(/v_parts\[3\]::uuid/i);
  assert.ok(
    writeRegex3Idx !== -1 && writeCast3Idx !== -1 && writeRegex3Idx < writeCast3Idx,
    'v_parts[3] regex must precede ::uuid cast in can_write_document_object',
  );

  assert.match(
    writeBody,
    /\bNOT\s+EXISTS\s*\([\s\S]*?\bFROM\s+public\.document_uploads\b[\s\S]*?\bstatus\s*=\s*'approved'/i,
    'can_write_document_object must block overwriting/deleting approved uploads',
  );
});

test('static SQL audit (003): storage.objects RLS covers SELECT/INSERT/UPDATE/DELETE TO authenticated with bucket_id = "event-documents", no ALTER TABLE/FORCE RLS, ends with NOTIFY', () => {
  const rawSql = fs.readFileSync(MIGRATION_003_PATH, 'utf8');
  const sql = stripSqlComments(rawSql);

  const policies = extractStoragePolicies(sql);
  const byOp = new Map(policies.map((p) => [p.op, p]));
  assert.deepEqual([...byOp.keys()].sort(), ['DELETE', 'INSERT', 'SELECT', 'UPDATE']);

  for (const op of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
    const policy = byOp.get(op);
    assert.equal(policy.role, 'authenticated', `Policy for ${op} must target TO authenticated`);
  }

  const selectPolicy = byOp.get('SELECT');
  assert.match(selectPolicy.usingExpr || '', /\bbucket_id\s*=\s*'event-documents'/i);
  assert.match(selectPolicy.usingExpr || '', /\bpublic\.can_access_document_object\s*\(\s*name\s*\)/i);

  const insertPolicy = byOp.get('INSERT');
  assert.match(insertPolicy.withCheckExpr || '', /\bbucket_id\s*=\s*'event-documents'/i);
  assert.match(insertPolicy.withCheckExpr || '', /\bpublic\.can_write_document_object\s*\(\s*name\s*\)/i);

  const updatePolicy = byOp.get('UPDATE');
  assert.match(updatePolicy.usingExpr || '', /\bbucket_id\s*=\s*'event-documents'/i);
  assert.match(updatePolicy.usingExpr || '', /\bpublic\.can_write_document_object\s*\(\s*name\s*\)/i);
  assert.match(updatePolicy.withCheckExpr || '', /\bbucket_id\s*=\s*'event-documents'/i);
  assert.match(updatePolicy.withCheckExpr || '', /\bpublic\.can_write_document_object\s*\(\s*name\s*\)/i);

  const deletePolicy = byOp.get('DELETE');
  assert.match(deletePolicy.usingExpr || '', /\bbucket_id\s*=\s*'event-documents'/i);
  assert.match(deletePolicy.usingExpr || '', /\bpublic\.can_write_document_object\s*\(\s*name\s*\)/i);

  assert.equal(
    /\bALTER\s+TABLE\s+(?:storage\.)?objects\b/i.test(sql),
    false,
    'Migration 003 must NOT execute ALTER TABLE storage.objects',
  );
  assert.equal(
    /\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(sql),
    false,
    'Migration 003 must NOT use FORCE ROW LEVEL SECURITY',
  );
  assert.equal(
    /\bpg_catalog\s*\.\s*(?:COALESCE|NULLIF|GREATEST|LEAST)\b/i.test(sql),
    false,
    'Migration 003 must not qualify SQL standard expressions with pg_catalog.',
  );
  assert.equal(
    rawSql.trimEnd().endsWith("NOTIFY pgrst, 'reload schema';"),
    true,
    "Migration 003 must end with NOTIFY pgrst, 'reload schema';",
  );
});

// ---------------------------------------------------------------------------
// 4. Static alignment: docs/config.js, docs/js/api.js, member-dashboard.js <-> Migration 002/003
// ---------------------------------------------------------------------------

test('static alignment: CONFIG and docs/js/api.js Milestone C queries match Migration 002/003 schema, bucket, 10 MB limit, and 90s TTL', () => {
  assert.equal(CONFIG.STORAGE_BUCKET, 'event-documents');
  assert.equal(CONFIG.MAX_FILE_SIZE_BYTES, TEN_MB);
  assert.equal(CONFIG.SIGNED_URL_TTL_SECONDS, 90);
  assert.deepEqual(CONFIG.ALLOWED_MIME_TYPES, ['application/pdf', 'image/jpeg', 'image/png']);

  const migrationsDir = path.join(REPO_ROOT, 'supabase/migrations');
  const allMigrationSql = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => stripSqlComments(fs.readFileSync(path.join(migrationsDir, f), 'utf8')))
    .join('\n');
  const tables002 = parseSqlTables(allMigrationSql);
  const apiSource = fs.readFileSync(API_JS_PATH, 'utf8');
  const constColStrings = extractApiConstStrings(apiSource);

  const milestoneCFunctions = [
    'listMemberEvents',
    'uploadMemberDocument',
    'reviewDocumentUpload',
    'deleteDocumentUpload',
    'createDocumentSignedUrl',
  ];

  const expectedTablesByFn = {
    listMemberEvents: ['document_requirements', 'document_uploads', 'event_members', 'events', 'payments'],
    uploadMemberDocument: ['document_uploads'],
    reviewDocumentUpload: ['document_uploads'],
    deleteDocumentUpload: ['document_uploads'],
    createDocumentSignedUrl: [],
  };

  // Every storage.from(...) call across api.js must use CONFIG.STORAGE_BUCKET
  const storageFromCalls = [...apiSource.matchAll(/\.storage\s*\.\s*from\s*\(\s*([^)]+)\)/g)].map((m) =>
    m[1].trim(),
  );
  assert.ok(storageFromCalls.length >= 4, 'Expected storage.from(...) calls in docs/js/api.js');
  for (const arg of storageFromCalls) {
    assert.equal(arg, 'CONFIG.STORAGE_BUCKET', `Unexpected storage bucket arg '${arg}' in docs/js/api.js`);
  }

  for (const fnName of milestoneCFunctions) {
    const body = extractExportedAsyncFunctionBody(apiSource, fnName);
    const { tableCols, upsertConflicts } = collectFunctionTableRefs(body, constColStrings);
    assert.deepEqual(
      [...tableCols.keys()].sort(),
      expectedTablesByFn[fnName],
      `Unexpected tables referenced in ${fnName}`,
    );

    for (const [table, cols] of tableCols.entries()) {
      const sqlTable = tables002.get(table);
      assert.ok(sqlTable, `Table '${table}' referenced by ${fnName} missing from Migration 002`);
      const missing = [...cols].filter((col) => !sqlTable.columns.has(col.toLowerCase()));
      assert.deepEqual(
        missing,
        [],
        `Columns in ${fnName} for '${table}' missing from Migration 002: ${missing.join(', ')}`,
      );
    }

    for (const conflict of upsertConflicts) {
      const sqlTable = tables002.get(conflict.table);
      const uniqueRe = new RegExp(
        `\\bUNIQUE\\s*\\(\\s*${conflict.columns.join('\\s*,\\s*')}\\s*\\)`,
        'i',
      );
      const hasMatchingUnique = sqlTable.tableConstraints.some((c) => uniqueRe.test(c));
      assert.ok(
        hasMatchingUnique,
        `Expected UNIQUE (${conflict.columns.join(', ')}) on ${conflict.table} for ${fnName} upsert`,
      );
    }
  }

  // Specific Milestone C contract details in api.js
  const uploadBody = extractExportedAsyncFunctionBody(apiSource, 'uploadMemberDocument');
  assert.match(
    uploadBody,
    /validateUploadFile\s*\(\s*file\s*,\s*CONFIG\.MAX_FILE_SIZE_BYTES\s*,\s*CONFIG\.ALLOWED_MIME_TYPES\s*,?\s*\)/,
  );
  assert.match(uploadBody, /buildStoragePath\s*\(/);
  assert.match(
    uploadBody,
    /\.upload\s*\(\s*newPath\s*,\s*file\s*,\s*\{\s*contentType:\s*mimeType\s*,\s*upsert:\s*false\s*,?\s*\}\s*,?\s*\)/,
  );
  assert.match(uploadBody, /status:\s*'uploaded'/);
  assert.match(uploadBody, /onConflict:\s*'requirement_id,member_id'/);

  const reviewBody = extractExportedAsyncFunctionBody(apiSource, 'reviewDocumentUpload');
  assert.match(reviewBody, /status\s*!==\s*'approved'\s*&&\s*status\s*!==\s*'rejected'/);
  assert.match(reviewBody, /trimmedNote\.length\s*>\s*1000/);

  const signedUrlBody = extractExportedAsyncFunctionBody(apiSource, 'createDocumentSignedUrl');
  assert.match(
    signedUrlBody,
    /\.createSignedUrl\s*\(\s*cleanPath\s*,\s*CONFIG\.SIGNED_URL_TTL_SECONDS\s*,?\s*\)/,
  );

  const deleteBody = extractExportedAsyncFunctionBody(apiSource, 'deleteDocumentUpload');
  assert.match(
    deleteBody,
    /\.storage\s*\.from\s*\(\s*CONFIG\.STORAGE_BUCKET\s*\)\s*\.remove\s*\(\s*\[\s*cleanPath\s*\]\s*,?\s*\)/,
  );
  assert.match(deleteBody, /\.from\s*\(\s*'document_uploads'\s*\)\s*\.delete\s*\(\s*\)/);

  // Member dashboard view alignment
  const dashboardSource = fs.readFileSync(MEMBER_DASHBOARD_PATH, 'utf8');
  assert.match(
    dashboardSource,
    /validateUploadFile\s*\(\s*selectedFile\s*,\s*CONFIG\.MAX_FILE_SIZE_BYTES\s*,\s*CONFIG\.ALLOWED_MIME_TYPES\s*,?\s*\)/,
  );
  assert.match(dashboardSource, /\buploadMemberDocument\s*\(/);
  assert.match(dashboardSource, /\bcreateDocumentSignedUrl\s*\(/);
  assert.match(dashboardSource, /\blistMemberEvents\s*\(/);
  assert.match(dashboardSource, /upload\?\.status\s*===\s*'approved'/);
  assert.equal(/\binnerHTML\b/.test(dashboardSource), false, 'member-dashboard.js must not use innerHTML');
});

// ---------------------------------------------------------------------------
// 5. In-process runtime tests for Milestone C api.js functions (zero TCP sockets)
// ---------------------------------------------------------------------------

let activeMockSupabase = null;

const supabaseMockHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === SUPABASE_CDN_SPECIFIER) {
      return { url: MOCK_SUPABASE_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === MOCK_SUPABASE_URL) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export function createClient() {
            return {
              get storage() {
                return globalThis.__groupHubTestSupabase?.storage;
              },
              from(table) {
                return globalThis.__groupHubTestSupabase?.from(table);
              },
            };
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const apiModule = await import('../docs/js/api.js');

after(() => {
  delete globalThis.__groupHubTestSupabase;
  activeMockSupabase = null;
  supabaseMockHook.deregister();
});

async function withMockedApiContext(mockClient, fn) {
  const prevUrl = CONFIG.SUPABASE_URL;
  const prevKey = CONFIG.SUPABASE_PUBLIC_KEY;
  CONFIG.SUPABASE_URL = 'https://mock-project.supabase.co';
  CONFIG.SUPABASE_PUBLIC_KEY = 'sb_publishable_mock_key';
  activeMockSupabase = mockClient;
  globalThis.__groupHubTestSupabase = activeMockSupabase;

  try {
    return await fn(apiModule);
  } finally {
    CONFIG.SUPABASE_URL = prevUrl;
    CONFIG.SUPABASE_PUBLIC_KEY = prevKey;
    delete globalThis.__groupHubTestSupabase;
    activeMockSupabase = null;
  }
}

test('api.js uploadMemberDocument: uploads to event-documents, upserts document_uploads, cleans up previous file, and rolls back storage on DB failure', async () => {
  const calls = [];
  const validPdf = { name: 'Waiver.PDF', size: 2048, type: 'application/pdf' };

  // Success with replacement cleanup
  await withMockedApiContext(
    {
      storage: {
        from(bucket) {
          return {
            async upload(objectPath, file, options) {
              calls.push({ op: 'storage.upload', bucket, objectPath, file, options });
              return { data: { path: objectPath }, error: null };
            },
            async remove(paths) {
              calls.push({ op: 'storage.remove', bucket, paths });
              return { data: [], error: null };
            },
          };
        },
      },
      from(table) {
        return {
          upsert(row, options) {
            return {
              select(cols) {
                return {
                  async single() {
                    calls.push({ op: 'db.upsert', table, row, options, cols });
                    return { data: { id: 'upload-1', ...row }, error: null };
                  },
                };
              },
            };
          },
        };
      },
    },
    async ({ uploadMemberDocument }) => {
      const saved = await uploadMemberDocument({
        eventId: EVENT_ID,
        memberId: MEMBER_ID,
        requirementId: REQ_ID,
        file: validPdf,
        previousFilePath: `${EVENT_ID}/${MEMBER_ID}/${REQ_ID}/old-file.pdf`,
      });

      assert.equal(saved.status, 'uploaded');
      assert.equal(saved.mime_type, 'application/pdf');
      assert.equal(saved.file_size_bytes, 2048);
      assert.equal(saved.review_note, null);
      assert.equal(saved.reviewed_by, null);
      assert.equal(saved.reviewed_at, null);

      assert.equal(calls.length, 3);
      assert.equal(calls[0].op, 'storage.upload');
      assert.equal(calls[0].bucket, 'event-documents');
      assert.deepEqual(calls[0].options, { contentType: 'application/pdf', upsert: false });

      assert.equal(calls[1].op, 'db.upsert');
      assert.equal(calls[1].table, 'document_uploads');
      assert.deepEqual(calls[1].options, { onConflict: 'requirement_id,member_id' });
      assert.equal(calls[1].row.file_path, calls[0].objectPath);

      assert.equal(calls[2].op, 'storage.remove');
      assert.equal(calls[2].bucket, 'event-documents');
      assert.deepEqual(calls[2].paths, [`${EVENT_ID}/${MEMBER_ID}/${REQ_ID}/old-file.pdf`]);
    },
  );

  // DB upsert failure rolls back the newly uploaded storage object
  const rollbackCalls = [];
  await withMockedApiContext(
    {
      storage: {
        from(bucket) {
          return {
            async upload(objectPath) {
              rollbackCalls.push({ op: 'storage.upload', bucket, objectPath });
              return { data: { path: objectPath }, error: null };
            },
            async remove(paths) {
              rollbackCalls.push({ op: 'storage.remove', bucket, paths });
              return { data: [], error: null };
            },
          };
        },
      },
      from() {
        return {
          upsert() {
            return {
              select() {
                return {
                  async single() {
                    return { data: null, error: new Error('Approved documents cannot be modified by member') };
                  },
                };
              },
            };
          },
        };
      },
    },
    async ({ uploadMemberDocument }) => {
      await assert.rejects(
        () =>
          uploadMemberDocument({
            eventId: EVENT_ID,
            memberId: MEMBER_ID,
            requirementId: REQ_ID,
            file: validPdf,
            previousFilePath: `${EVENT_ID}/${MEMBER_ID}/${REQ_ID}/approved.pdf`,
          }),
        /Approved documents cannot be modified/,
      );

      assert.equal(rollbackCalls.length, 2);
      assert.equal(rollbackCalls[0].op, 'storage.upload');
      assert.equal(rollbackCalls[1].op, 'storage.remove');
      assert.deepEqual(rollbackCalls[1].paths, [rollbackCalls[0].objectPath]);
    },
  );
});

test('api.js createDocumentSignedUrl, reviewDocumentUpload, deleteDocumentUpload, and listMemberEvents enforce contracts', async () => {
  const calls = [];
  const samplePath = `${EVENT_ID}/${MEMBER_ID}/${REQ_ID}/${FILE_UUID}.pdf`;

  await withMockedApiContext(
    {
      storage: {
        from(bucket) {
          return {
            async createSignedUrl(objectPath, ttl) {
              calls.push({ op: 'storage.createSignedUrl', bucket, objectPath, ttl });
              return { data: { signedUrl: 'https://mock.supabase.co/storage/v1/object/sign/event-documents/token' }, error: null };
            },
            async remove(paths) {
              calls.push({ op: 'storage.remove', bucket, paths });
              if (paths[0].includes('missing')) {
                return { data: null, error: { statusCode: 404, message: 'Object not found' } };
              }
              if (paths[0].includes('forbidden')) {
                return { data: null, error: { statusCode: 403, message: 'Forbidden' } };
              }
              return { data: [], error: null };
            },
          };
        },
      },
      from(table) {
        const makeQuery = (rows) => {
          const builder = {
            eq() {
              return builder;
            },
            in() {
              return builder;
            },
            order() {
              return builder;
            },
            then(resolve, reject) {
              return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
            },
          };
          return builder;
        };

        return {
          select() {
            if (table === 'event_members') {
              return {
                eq(col, val) {
                  calls.push({ op: 'db.select', table, col, val });
                  return Promise.resolve({
                    data: val === 'empty-member' ? [] : [{ event_id: EVENT_ID, member_id: val }],
                    error: null,
                  });
                },
              };
            }
            if (table === 'events') {
              return makeQuery([{ id: EVENT_ID, title: 'Camp', deadline: '2026-06-01T10:00:00Z' }]);
            }
            if (table === 'document_requirements') {
              return makeQuery([
                { id: 'req-b', event_id: EVENT_ID, name: 'Second', sort_order: 2, created_at: '2026-01-01T00:00:00Z' },
                { id: REQ_ID, event_id: EVENT_ID, name: 'First', sort_order: 1, created_at: '2026-01-02T00:00:00Z' },
              ]);
            }
            if (table === 'document_uploads') {
              return makeQuery([
                { id: 'u-1', event_id: EVENT_ID, requirement_id: REQ_ID, member_id: MEMBER_ID, status: 'uploaded' },
              ]);
            }
            if (table === 'payments') {
              return makeQuery([{ id: 'pay-1', event_id: EVENT_ID, member_id: MEMBER_ID, status: 'to_pay' }]);
            }
            return makeQuery([]);
          },
          update(values) {
            return {
              eq(col, val) {
                return {
                  select() {
                    return {
                      async single() {
                        calls.push({ op: 'db.update', table, values, col, val });
                        return { data: { id: val, ...values }, error: null };
                      },
                    };
                  },
                };
              },
            };
          },
          delete() {
            return {
              async eq(col, val) {
                calls.push({ op: 'db.delete', table, col, val });
                return { error: null };
              },
            };
          },
        };
      },
    },
    async ({ createDocumentSignedUrl, deleteDocumentUpload, listMemberEvents, reviewDocumentUpload }) => {
      await assert.rejects(() => createDocumentSignedUrl('   '), /percorso del documento obbligatorio/i);
      const signedUrl = await createDocumentSignedUrl(samplePath);
      assert.match(signedUrl, /^https:\/\//);

      await assert.rejects(
        () => reviewDocumentUpload({ uploadId: 'u-1', status: 'uploaded' }),
        /approved.*rejected/i,
      );
      await assert.rejects(
        () => reviewDocumentUpload({ uploadId: 'u-1', status: 'rejected', reviewNote: 'x'.repeat(1001) }),
        /1000 caratteri/i,
      );
      const reviewed = await reviewDocumentUpload({
        uploadId: 'u-1',
        status: 'rejected',
        reviewNote: '  Scan is blurry  ',
      });
      assert.equal(reviewed.status, 'rejected');
      assert.equal(reviewed.review_note, 'Scan is blurry');

      // Tolerates 404 from storage when deleting DB record
      await deleteDocumentUpload({
        uploadId: 'u-2',
        filePath: `${EVENT_ID}/${MEMBER_ID}/${REQ_ID}/missing.pdf`,
      });

      // Aborts before DB delete when storage returns a non-404 error
      const dbDeleteCountBefore = calls.filter((c) => c.op === 'db.delete').length;
      await assert.rejects(
        () =>
          deleteDocumentUpload({
            uploadId: 'u-3',
            filePath: `${EVENT_ID}/${MEMBER_ID}/${REQ_ID}/forbidden.pdf`,
          }),
        { statusCode: 403, message: 'Forbidden' },
      );
      assert.equal(calls.filter((c) => c.op === 'db.delete').length, dbDeleteCountBefore);

      const emptyEvents = await listMemberEvents('empty-member');
      assert.deepEqual(emptyEvents, []);

      const assignedEvents = await listMemberEvents(MEMBER_ID);
      assert.equal(assignedEvents.length, 1);
      assert.deepEqual(
        assignedEvents[0].requirements.map((r) => r.id),
        [REQ_ID, 'req-b'],
      );
      assert.equal(assignedEvents[0].uploadByReqId.get(REQ_ID)?.id, 'u-1');
      assert.equal(assignedEvents[0].payment?.id, 'pay-1');

      assert.deepEqual(
        calls.map((c) => c.op),
        [
          'storage.createSignedUrl',
          'db.update',
          'storage.remove',
          'db.delete',
          'storage.remove',
          'db.select',
          'db.select',
        ],
      );
      assert.equal(calls[0].bucket, 'event-documents');
      assert.equal(calls[0].ttl, 90);
    },
  );
});
