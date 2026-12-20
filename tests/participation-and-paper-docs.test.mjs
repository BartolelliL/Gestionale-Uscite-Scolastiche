import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';
import { CONFIG } from '../docs/config.js';
import {
  SATISFIED_DOCUMENT_STATUSES,
  evaluateMemberParticipation,
  isDocumentSatisfied,
  normalizeParticipationResponse,
} from '../docs/js/participation.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const MIGRATION_PAPER_DOCS_PATH = path.join(
  REPO_ROOT,
  'supabase/migrations/202612060003_paper_documents.sql',
);

const SUPABASE_CDN_SPECIFIER = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm';
const MOCK_SUPABASE_URL = 'mock-supabase://supabase-js-paper-docs';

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
                return globalThis.__groupHubPaperTestSupabase?.storage;
              },
              from(table) {
                return globalThis.__groupHubPaperTestSupabase?.from(table);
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
  delete globalThis.__groupHubPaperTestSupabase;
  activeMockSupabase = null;
  supabaseMockHook.deregister();
});

async function withMockedApiContext(mockClient, fn) {
  const prevUrl = CONFIG.SUPABASE_URL;
  const prevKey = CONFIG.SUPABASE_PUBLIC_KEY;
  CONFIG.SUPABASE_URL = 'https://mock-project.supabase.co';
  CONFIG.SUPABASE_PUBLIC_KEY = 'sb_publishable_mock_key';
  activeMockSupabase = mockClient;
  globalThis.__groupHubPaperTestSupabase = activeMockSupabase;

  try {
    return await fn(apiModule);
  } finally {
    CONFIG.SUPABASE_URL = prevUrl;
    CONFIG.SUPABASE_PUBLIC_KEY = prevKey;
    delete globalThis.__groupHubPaperTestSupabase;
    activeMockSupabase = null;
  }
}

test('isDocumentSatisfied treats uploaded, approved, and paper_delivered as satisfied', () => {
  assert.deepEqual(SATISFIED_DOCUMENT_STATUSES, ['uploaded', 'approved', 'paper_delivered']);

  assert.equal(isDocumentSatisfied({ status: 'uploaded' }), true);
  assert.equal(isDocumentSatisfied({ status: 'approved' }), true);
  assert.equal(isDocumentSatisfied({ status: 'paper_delivered' }), true);

  assert.equal(isDocumentSatisfied({ status: 'rejected' }), false);
  assert.equal(isDocumentSatisfied({ status: 'other' }), false);
  assert.equal(isDocumentSatisfied(null), false);
  assert.equal(isDocumentSatisfied(undefined), false);
  assert.equal(isDocumentSatisfied({}), false);
});

test('evaluateMemberParticipation applies single canonical rule across document statuses, optional docs, and payments', () => {
  const reqMustA = { id: 'req-a', name: 'Liberatoria', is_required: true };
  const reqMustB = { id: 'req-b', name: 'Documento identità', is_required: true };
  const reqOpt = { id: 'req-opt', name: 'Preferenze alimentari', is_required: false };
  const requirements = [reqMustA, reqMustB, reqOpt];

  // Free event: uploaded + paper_delivered satisfy must-have docs; optional missing/rejected ignored
  const freeSatisfied = evaluateMemberParticipation({
    event: { payment_enabled: false },
    requirements,
    uploads: [
      { requirement_id: 'req-a', status: 'uploaded' },
      { requirement_id: 'req-b', status: 'paper_delivered' },
      { requirement_id: 'req-opt', status: 'rejected' },
    ],
  });
  assert.equal(freeSatisfied.confirmed, true);
  assert.equal(freeSatisfied.status, 'confermato');
  assert.equal(freeSatisfied.label, 'Confermato');
  assert.deepEqual(freeSatisfied.missingDocuments, []);
  assert.equal(freeSatisfied.paymentMissing, false);
  assert.equal(freeSatisfied.paymentStatus, null);
  assert.deepEqual(freeSatisfied.missingItems, []);

  // Paid event: approved + paper_delivered docs + pending payment -> non confermato (payment pending)
  const paidPending = evaluateMemberParticipation({
    event: { payment_enabled: true },
    requirements,
    uploadByReqId: new Map([
      ['req-a', { requirement_id: 'req-a', status: 'approved' }],
      ['req-b', { requirement_id: 'req-b', status: 'paper_delivered' }],
    ]),
    payment: { status: 'pending' },
  });
  assert.equal(paidPending.confirmed, false);
  assert.equal(paidPending.status, 'non_confermato');
  assert.equal(paidPending.label, 'Non confermato');
  assert.deepEqual(paidPending.missingDocuments, []);
  assert.equal(paidPending.paymentMissing, true);
  assert.equal(paidPending.paymentStatus, 'pending');
  assert.deepEqual(paidPending.missingItems, [
    'Pagamento in attesa di conferma da parte dell’amministratore',
  ]);

  // Paid event: all must-have satisfied + payment paid -> confermato
  const paidConfirmed = evaluateMemberParticipation({
    event: { payment_enabled: true },
    requirements,
    uploadByReqId: new Map([
      ['req-a', { requirement_id: 'req-a', status: 'paper_delivered' }],
      ['req-b', { requirement_id: 'req-b', status: 'uploaded' }],
    ]),
    payment: { status: 'paid' },
  });
  assert.equal(paidConfirmed.confirmed, true);
  assert.equal(paidConfirmed.status, 'confermato');
  assert.deepEqual(paidConfirmed.missingItems, []);

  // Missing + rejected must-have + to_pay (no payment row yet -> defaults to 'to_pay')
  const multiMissing = evaluateMemberParticipation({
    event: { payment_enabled: true },
    requirements,
    uploads: [{ requirement_id: 'req-a', status: 'rejected' }],
    payment: null,
  });
  assert.equal(multiMissing.confirmed, false);
  assert.equal(multiMissing.status, 'non_confermato');
  assert.deepEqual(
    multiMissing.missingDocuments.map((d) => ({ id: d.id, reason: d.reason })),
    [
      { id: 'req-a', reason: 'rejected' },
      { id: 'req-b', reason: 'missing' },
    ],
  );
  assert.equal(multiMissing.paymentMissing, true);
  assert.equal(multiMissing.paymentStatus, 'to_pay');
  assert.deepEqual(multiMissing.missingItems, [
    'Documento "Liberatoria" rifiutato (da ricaricare)',
    'Documento obbligatorio mancante: Documento identità',
    'Pagamento non ancora effettuato',
  ]);
});

test('api.js markDocumentPaperDelivered and removePaperDeliveredDocument enforce validation, upsert payload, and storage cleanup', async () => {
  const calls = [];
  let failUpsert = false;

  const mockClient = {
    storage: {
      from(bucket) {
        return {
          async remove(paths) {
            calls.push({ op: 'storage.remove', bucket, paths });
            if (paths[0]?.includes('ignore-err')) {
              return { data: null, error: new Error('Temporary storage hiccup') };
            }
            return { data: [], error: null };
          },
        };
      },
    },
    from(table) {
      return {
        upsert(values, options) {
          calls.push({ op: 'db.upsert', table, values, options });
          return {
            select(cols) {
              return {
                async single() {
                  calls.push({ op: 'db.select.single', cols });
                  if (failUpsert) {
                    return {
                      data: null,
                      error: { message: 'Only admin can mark documents as paper delivered' },
                    };
                  }
                  return { data: { id: 'up-paper-1', ...values }, error: null };
                },
              };
            },
          };
        },
        delete() {
          const filters = [];
          const chain = {
            eq(col, val) {
              filters.push([col, val]);
              if (filters.length === 2) {
                calls.push({ op: 'db.delete', table, filters });
                return Promise.resolve({ error: null });
              }
              return chain;
            },
          };
          return chain;
        },
      };
    },
  };

  await withMockedApiContext(
    mockClient,
    async ({ markDocumentPaperDelivered, removePaperDeliveredDocument }) => {
      await assert.rejects(
        () => markDocumentPaperDelivered({ eventId: '', memberId: 'm1', requirementId: 'r1' }),
        /obbligatori/i,
      );
      await assert.rejects(
        () =>
          markDocumentPaperDelivered({
            eventId: 'e1',
            memberId: 'm1',
            requirementId: 'r1',
            reviewNote: 'x'.repeat(1001),
          }),
        /1000 caratteri/i,
      );
      await assert.rejects(() => removePaperDeliveredDocument({ uploadId: '   ' }), /obbligatorio/i);

      // Failed DB upsert must NOT delete previous Storage file
      failUpsert = true;
      await assert.rejects(
        () =>
          markDocumentPaperDelivered({
            eventId: 'e1',
            memberId: 'm1',
            requirementId: 'r1',
            previousFilePath: 'e1/m1/r1/old.pdf',
          }),
        { message: 'Only admin can mark documents as paper delivered' },
      );
      assert.equal(calls.some((c) => c.op === 'storage.remove'), false);

      // Success clears file fields, sets paper_delivered, and removes replaced file
      failUpsert = false;
      calls.length = 0;
      const saved = await markDocumentPaperDelivered({
        eventId: 'e1',
        memberId: 'm1',
        requirementId: 'r1',
        reviewNote: '  Consegnato in segreteria  ',
        previousFilePath: 'e1/m1/r1/ignore-err.pdf',
      });
      assert.equal(saved.status, 'paper_delivered');
      assert.equal(saved.file_path, null);
      assert.equal(saved.file_name, null);
      assert.equal(saved.mime_type, null);
      assert.equal(saved.file_size_bytes, null);
      assert.equal(saved.review_note, 'Consegnato in segreteria');
      assert.equal(calls[0].op, 'db.upsert');
      assert.deepEqual(calls[0].options, { onConflict: 'requirement_id,member_id' });
      assert.equal(calls[2].op, 'storage.remove');
      assert.equal(calls[2].bucket, CONFIG.STORAGE_BUCKET);
      assert.deepEqual(calls[2].paths, ['e1/m1/r1/ignore-err.pdf']);

      // Remove paper-delivered record guards status = 'paper_delivered'
      await removePaperDeliveredDocument({ uploadId: 'up-paper-1' });
      assert.deepEqual(calls[3], {
        op: 'db.delete',
        table: 'document_uploads',
        filters: [
          ['id', 'up-paper-1'],
          ['status', 'paper_delivered'],
        ],
      });
    },
  );
});

test('static SQL audit (202612060003): nullable file columns, paper_delivered constraints/trigger/RLS/Storage/summary, search_path, and NOTIFY', () => {
  const rawSql = fs.readFileSync(MIGRATION_PAPER_DOCS_PATH, 'utf8');
  const sql = rawSql
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');

  for (const col of ['file_path', 'file_name', 'mime_type', 'file_size_bytes']) {
    assert.match(
      sql,
      new RegExp(`ALTER\\s+COLUMN\\s+${col}\\s+DROP\\s+NOT\\s+NULL`, 'i'),
      `Expected DROP NOT NULL on ${col}`,
    );
  }

  assert.match(sql, /document_uploads_status_check/i);
  assert.match(
    sql,
    /status\s+IN\s*\(\s*'uploaded'\s*,\s*'approved'\s*,\s*'rejected'\s*,\s*'paper_delivered'\s*\)/i,
  );
  assert.match(sql, /document_uploads_file_presence/i);
  assert.match(
    sql,
    /status\s*=\s*'paper_delivered'\s+AND\s+file_path\s+IS\s+NULL\s+AND\s+file_name\s+IS\s+NULL\s+AND\s+mime_type\s+IS\s+NULL\s+AND\s+file_size_bytes\s+IS\s+NULL/i,
  );

  // Trigger function checks
  assert.match(
    sql,
    /CREATE(?:\s+OR\s+REPLACE)?\s+FUNCTION\s+public\.validate_document_upload\s*\([\s\S]*?\bSECURITY\s+DEFINER\b[\s\S]*?\bSET\s+search_path\s*=\s*''/i,
  );
  assert.match(sql, /NEW\.status\s*=\s*'paper_delivered'/i);
  assert.match(sql, /OLD\.status\s+IN\s*\(\s*'approved'\s*,\s*'paper_delivered'\s*\)/i);

  // Member RLS update policy
  assert.match(
    sql,
    /CREATE\s+POLICY\s+document_uploads_update_member[\s\S]*?status\s+NOT\s+IN\s*\(\s*'approved'\s*,\s*'paper_delivered'\s*\)/i,
  );

  // Storage helper checks UUID regex before ::uuid cast and locks both approved & paper_delivered
  assert.match(
    sql,
    /CREATE(?:\s+OR\s+REPLACE)?\s+FUNCTION\s+public\.can_write_document_object\s*\([\s\S]*?\bSECURITY\s+DEFINER\b[\s\S]*?\bSET\s+search_path\s*=\s*''/i,
  );
  const canWriteIdx = sql.search(/FUNCTION\s+public\.can_write_document_object/i);
  const canWriteSlice = sql.slice(canWriteIdx, sql.search(/FUNCTION\s+public\.admin_storage_summary/i));
  const regexIdx = canWriteSlice.search(/v_parts\[3\]\s*~\*\s*v_uuid_regex/i);
  const castIdx = canWriteSlice.search(/v_parts\[3\]::uuid/i);
  assert.ok(regexIdx !== -1 && castIdx !== -1 && regexIdx < castIdx);
  assert.match(canWriteSlice, /du\.status\s+IN\s*\(\s*'approved'\s*,\s*'paper_delivered'\s*\)/i);

  // admin_storage_summary counts non-null file_path rows
  assert.match(
    sql,
    /CREATE(?:\s+OR\s+REPLACE)?\s+FUNCTION\s+public\.admin_storage_summary\s*\([\s\S]*?\bSECURITY\s+DEFINER\b[\s\S]*?\bSET\s+search_path\s*=\s*''[\s\S]*?pg_catalog\.count\s*\(\s*du\.file_path\s*\)::bigint/i,
  );

  assert.equal(/\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(sql), false);
  assert.equal(/\bpg_catalog\s*\.\s*(?:COALESCE|NULLIF|GREATEST|LEAST)\b/i.test(sql), false);
  assert.equal(rawSql.trimEnd().endsWith("NOTIFY pgrst, 'reload schema';"), true);
});

test('evaluateMemberParticipation handles pending, attending, and not_attending responses', () => {
  assert.equal(normalizeParticipationResponse('attending'), 'attending');
  assert.equal(normalizeParticipationResponse('NOT_ATTENDING'), 'not_attending');
  assert.equal(normalizeParticipationResponse('unknown'), 'pending');

  const req = { id: 'req-1', name: 'Liberatoria', is_required: true };
  const declined = evaluateMemberParticipation({
    event: { payment_enabled: true },
    requirements: [req],
    uploads: [],
    payment: { status: 'to_pay' },
    participationResponse: 'not_attending',
  });
  assert.equal(declined.status, 'non_partecipa');
  assert.equal(declined.label, 'Non partecipa');
  assert.equal(declined.confirmed, false);
  assert.equal(declined.declined, true);
  assert.deepEqual(declined.missingDocuments, []);
  assert.equal(declined.paymentMissing, false);

  const pendingEvenIfComplete = evaluateMemberParticipation({
    event: { payment_enabled: true },
    requirements: [req],
    uploads: [{ requirement_id: 'req-1', status: 'approved' }],
    payment: { status: 'paid' },
    participationResponse: 'pending',
  });
  assert.equal(pendingEvenIfComplete.status, 'non_confermato');
  assert.equal(pendingEvenIfComplete.confirmed, false);
  assert.equal(pendingEvenIfComplete.declined, false);
  assert.match(pendingEvenIfComplete.missingItems[0], /Adesione all’evento non ancora confermata/i);
});

test('static SQL audit (202612200001): teacher/student roles, participation response columns, triggers, RLS, and NOTIFY', () => {
  const migrationPath = path.join(
    REPO_ROOT,
    'supabase/migrations/202612200001_roles_teacher_and_participation.sql',
  );
  const rawSql = fs.readFileSync(migrationPath, 'utf8');
  const sql = rawSql
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');

  assert.match(sql, /CHECK\s*\(\s*role\s+IN\s*\(\s*'admin'\s*,\s*'member'\s*,\s*'teacher'\s*\)\s*\)/i);
  assert.match(sql, /FUNCTION\s+public\.is_teacher\s*\([\s\S]*?SECURITY\s+DEFINER[\s\S]*?SET\s+search_path\s*=\s*''/i);
  assert.match(sql, /FUNCTION\s+public\.is_student\s*\([\s\S]*?SECURITY\s+DEFINER[\s\S]*?SET\s+search_path\s*=\s*''/i);
  assert.match(sql, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+participation_response\s+text\s+NOT\s+NULL\s+DEFAULT\s+'pending'/i);
  assert.match(sql, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+participation_responded_at\s+timestamptz/i);
  assert.match(sql, /CHECK\s*\(\s*participation_response\s+IN\s*\(\s*'pending'\s*,\s*'attending'\s*,\s*'not_attending'\s*\)\s*\)/i);
  assert.match(sql, /FUNCTION\s+public\.validate_event_member_role\s*\([\s\S]*?SET\s+search_path\s*=\s*''/i);
  assert.match(sql, /FUNCTION\s+public\.guard_event_member_update\s*\([\s\S]*?SET\s+search_path\s*=\s*''/i);
  assert.match(sql, /CREATE\s+POLICY\s+event_members_update_student/i);
  assert.match(sql, /IN\s*\(\s*'confermato'\s*,\s*'non_confermato'\s*,\s*'non_partecipa'\s*\)/i);
  assert.match(sql, /IF\s+NOT\s+public\.is_student\(\)\s+THEN\s+RETURN\s+false;/i);
  assert.equal(/\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(sql), false);
  assert.equal(/\bpg_catalog\s*\.\s*(?:COALESCE|NULLIF|GREATEST|LEAST)\b/i.test(sql), false);
  assert.equal(rawSql.trimEnd().endsWith("NOTIFY pgrst, 'reload schema';"), true);
});
