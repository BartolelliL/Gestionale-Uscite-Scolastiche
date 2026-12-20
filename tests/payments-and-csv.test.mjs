import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPayPalUrl,
  buildPaymentInstructions,
  buildPaymentReference,
} from '../docs/js/payments.js';
import {
  buildEventPaymentsCsv,
  buildPaymentsCsvFilename,
  escapeCsvField,
  neutralizeCsvCell,
} from '../docs/js/csv.js';
import { formatCents, formatDateTime } from '../docs/js/utils.js';

test('buildPaymentReference uses prefix over title, collapses whitespace, handles fallbacks, and truncates at 140 chars', () => {
  assert.equal(
    buildPaymentReference(
      {
        title: 'Ignored Event Title',
        payment_reference_prefix: '  TRIP26  ',
      },
      'Alice Rossi',
    ),
    'TRIP26 - Alice Rossi',
  );

  assert.equal(
    buildPaymentReference(
      {
        title: 'Ignored Event Title',
        paymentReferencePrefix: '  CAMP\t2026 ',
      },
      '  Bob\n Bianchi ',
    ),
    'CAMP 2026 - Bob Bianchi',
  );

  assert.equal(
    buildPaymentReference(
      {
        title: '  Spring   \n\t  Retreat  ',
        payment_reference_prefix: '   \t\n ',
      },
      '  Clara   Neri  ',
    ),
    'Spring Retreat - Clara Neri',
  );

  assert.equal(
    buildPaymentReference({ title: 'Spring Retreat' }, '   '),
    'Spring Retreat',
  );
  assert.equal(
    buildPaymentReference({ title: 'Spring Retreat' }, null),
    'Spring Retreat',
  );
  assert.equal(
    buildPaymentReference({ title: '   ', payment_reference_prefix: '' }, 'Alice Rossi'),
    'Alice Rossi',
  );
  assert.equal(buildPaymentReference(null, 'Alice Rossi'), 'Alice Rossi');
  assert.equal(buildPaymentReference(undefined, undefined), '');

  const exact140 = buildPaymentReference(
    { payment_reference_prefix: 'A'.repeat(130) },
    'B'.repeat(7),
  );
  assert.equal(exact140.length, 140);
  assert.equal(exact140, `${'A'.repeat(130)} - ${'B'.repeat(7)}`);

  const over140NonSpaceEnd = buildPaymentReference(
    { title: 'Event Prefix' },
    'X'.repeat(150),
  );
  assert.equal(over140NonSpaceEnd.length, 140);
  assert.equal(over140NonSpaceEnd, `Event Prefix - ${'X'.repeat(125)}`);

  const over140TrailingSpaceAtCut = buildPaymentReference(
    { title: `${'A'.repeat(135)} ${'B'.repeat(20)}` },
    'Member',
  );
  assert.equal(over140TrailingSpaceAtCut.length <= 140, true);
  assert.equal(over140TrailingSpaceAtCut.endsWith(' '), false);
});

test('buildPayPalUrl validates handles, integer cents, and currencies and formats 2 decimals', () => {
  assert.equal(
    buildPayPalUrl('alice', 1500, 'EUR'),
    'https://paypal.me/alice/15.00EUR',
  );
  assert.equal(
    buildPayPalUrl('@alice', 1500),
    'https://paypal.me/alice/15.00EUR',
  );
  assert.equal(
    buildPayPalUrl('@@alice', 5, 'GBP'),
    'https://paypal.me/alice/0.05GBP',
  );
  assert.equal(
    buildPayPalUrl('  my.group-1  ', 2550, ' usd '),
    'https://paypal.me/my.group-1/25.50USD',
  );
  assert.equal(
    buildPayPalUrl('user_99', 100, 'CHF'),
    'https://paypal.me/user_99/1.00CHF',
  );
  assert.equal(
    buildPayPalUrl('https://paypal.me/alice', 1500, 'EUR'),
    'https://paypal.me/alice/15.00EUR',
  );
  assert.equal(
    buildPayPalUrl('  paypal.me/@alice/  ', 1500, 'EUR'),
    'https://paypal.me/alice/15.00EUR',
  );
  assert.equal(
    buildPayPalUrl('a'.repeat(64), 100, 'EUR'),
    `https://paypal.me/${'a'.repeat(64)}/1.00EUR`,
  );

  // Invalid handles
  const invalidHandles = [
    '.',
    '..',
    '@.',
    '@..',
    'alice bob',
    'alice/bob',
    'alice\\bob',
    'alice?foo=bar',
    'https://evil.com/alice',
    'https://paypal.me/alice/extra',
    'https://paypal.me/',
    '',
    '   ',
    '@',
    '@@@',
    'a'.repeat(65),
    null,
    undefined,
    123,
  ];
  for (const handle of invalidHandles) {
    assert.equal(buildPayPalUrl(handle, 1500, 'EUR'), null, `Expected null for handle: ${String(handle)}`);
  }

  // Invalid cents
  const invalidCents = [
    0,
    -1,
    -1500,
    15.5,
    0.5,
    NaN,
    Infinity,
    -Infinity,
    '1500',
    null,
    undefined,
    Number.MAX_SAFE_INTEGER + 1,
  ];
  for (const cents of invalidCents) {
    assert.equal(buildPayPalUrl('alice', cents, 'EUR'), null, `Expected null for cents: ${String(cents)}`);
  }

  // Invalid currencies
  const invalidCurrencies = ['', '   ', 'EU', 'EURO', '123', 'US1', 'E$R', null, 123];
  for (const currency of invalidCurrencies) {
    assert.equal(
      buildPayPalUrl('alice', 1500, currency),
      null,
      `Expected null for currency: ${String(currency)}`,
    );
  }
});

test('buildPaymentInstructions handles paypal, iban, physical, all, and disabled/invalid events', () => {
  // Disabled, null, or invalid method -> null
  assert.equal(buildPaymentInstructions(null, 'Alice'), null);
  assert.equal(buildPaymentInstructions(undefined, 'Alice'), null);
  assert.equal(
    buildPaymentInstructions({ payment_enabled: false, payment_method: 'paypal' }, 'Alice'),
    null,
  );
  assert.equal(
    buildPaymentInstructions({ payment_enabled: true, payment_method: null }, 'Alice'),
    null,
  );
  assert.equal(
    buildPaymentInstructions({ payment_enabled: true, payment_method: '' }, 'Alice'),
    null,
  );
  assert.equal(
    buildPaymentInstructions({ payment_enabled: true, payment_method: 'crypto' }, 'Alice'),
    null,
  );

  // PayPal
  const paypalResult = buildPaymentInstructions(
    {
      title: 'Ski Trip',
      payment_enabled: true,
      payment_method: 'PayPal',
      payment_amount_cents: 2550,
      payment_currency: 'usd',
      payment_paypal_handle: '@my.group-1',
      payment_reference_prefix: 'SKI26',
    },
    'Alice Rossi',
  );
  assert.deepEqual(paypalResult, {
    method: 'paypal',
    amountCents: 2550,
    currency: 'USD',
    formattedAmount: formatCents(2550, 'USD'),
    reference: 'SKI26 - Alice Rossi',
    paypalUrl: 'https://paypal.me/my.group-1/25.50USD',
    ibanHolder: null,
    ibanRaw: null,
    ibanFormatted: null,
    acceptsPhysical: false,
  });

  // PayPal with invalid handle or invalid amount -> paypalUrl is null
  const badPaypalAmountResult = buildPaymentInstructions(
    {
      title: 'Ski Trip',
      payment_enabled: true,
      payment_method: 'paypal',
      payment_amount_cents: 0,
      payment_currency: 'INVALID',
      payment_paypal_handle: 'bad/handle',
    },
    'Alice Rossi',
  );
  assert.deepEqual(badPaypalAmountResult, {
    method: 'paypal',
    amountCents: null,
    currency: 'EUR',
    formattedAmount: '—',
    reference: 'Ski Trip - Alice Rossi',
    paypalUrl: null,
    ibanHolder: null,
    ibanRaw: null,
    ibanFormatted: null,
    acceptsPhysical: false,
  });

  const badPaypalHandleResult = buildPaymentInstructions(
    {
      title: 'Ski Trip',
      payment_enabled: true,
      payment_method: 'paypal',
      payment_amount_cents: 1500,
      payment_currency: 'EUR',
      payment_paypal_handle: 'bad/handle',
    },
    'Alice Rossi',
  );
  assert.equal(badPaypalHandleResult.amountCents, 1500);
  assert.equal(badPaypalHandleResult.paypalUrl, null);

  // IBAN (raw input & spaced input)
  const ibanRawResult = buildPaymentInstructions(
    {
      title: 'Annual Fee',
      payment_enabled: true,
      payment_method: 'iban',
      payment_amount_cents: 1500,
      payment_currency: 'EUR',
      payment_iban_holder: '  Group Treasurer  ',
      payment_iban: 'de89370400440532013000',
    },
    'Marco Verdi',
  );
  assert.deepEqual(ibanRawResult, {
    method: 'iban',
    amountCents: 1500,
    currency: 'EUR',
    formattedAmount: formatCents(1500, 'EUR'),
    reference: 'Annual Fee - Marco Verdi',
    paypalUrl: null,
    ibanHolder: 'Group Treasurer',
    ibanRaw: 'DE89370400440532013000',
    ibanFormatted: 'DE89 3704 0044 0532 0130 00',
    acceptsPhysical: false,
  });

  const ibanSpacedResult = buildPaymentInstructions(
    {
      title: 'Annual Fee',
      payment_enabled: true,
      payment_method: ' IBAN ',
      payment_amount_cents: 1500,
      payment_currency: 'EUR',
      payment_iban_holder: '   ',
      payment_iban: '  DE89 3704 0044 0532 0130 00  ',
      payment_reference_prefix: 'FEE26',
    },
    'Marco Verdi',
  );
  assert.deepEqual(ibanSpacedResult, {
    method: 'iban',
    amountCents: 1500,
    currency: 'EUR',
    formattedAmount: formatCents(1500, 'EUR'),
    reference: 'FEE26 - Marco Verdi',
    paypalUrl: null,
    ibanHolder: null,
    ibanRaw: 'DE89370400440532013000',
    ibanFormatted: 'DE89 3704 0044 0532 0130 00',
    acceptsPhysical: false,
  });

  // Physical -> reference is null
  const physicalResult = buildPaymentInstructions(
    {
      title: 'Club Dinner',
      payment_enabled: true,
      payment_method: ' physical ',
      payment_amount_cents: 3000,
      payment_currency: 'EUR',
      payment_reference_prefix: 'DINNER',
    },
    'Elena Neri',
  );
  assert.deepEqual(physicalResult, {
    method: 'physical',
    amountCents: 3000,
    currency: 'EUR',
    formattedAmount: formatCents(3000, 'EUR'),
    reference: null,
    paypalUrl: null,
    ibanHolder: null,
    ibanRaw: null,
    ibanFormatted: null,
    acceptsPhysical: true,
  });

  // All methods accepted -> PayPal + IBAN + physical, PayPal-only, IBAN-only, and neither
  const allMethodsResult = buildPaymentInstructions(
    {
      title: 'Gita Estiva',
      payment_enabled: true,
      payment_method: ' ALL ',
      payment_amount_cents: 4500,
      payment_currency: 'EUR',
      payment_paypal_handle: '@gruppo.hub',
      payment_iban_holder: '  Tesoriere Gruppo  ',
      payment_iban: 'it60 x054 2811 1010 0000 0123 456',
      payment_reference_prefix: 'GITA26',
    },
    'Giulia Bianchi',
  );
  assert.deepEqual(allMethodsResult, {
    method: 'all',
    amountCents: 4500,
    currency: 'EUR',
    formattedAmount: formatCents(4500, 'EUR'),
    reference: 'GITA26 - Giulia Bianchi',
    paypalUrl: 'https://paypal.me/gruppo.hub/45.00EUR',
    ibanHolder: 'Tesoriere Gruppo',
    ibanRaw: 'IT60X0542811101000000123456',
    ibanFormatted: 'IT60 X054 2811 1010 0000 0123 456',
    acceptsPhysical: true,
  });

  const allPaypalOnly = buildPaymentInstructions(
    {
      title: 'Gita Estiva',
      payment_enabled: true,
      payment_method: 'all',
      payment_amount_cents: 4500,
      payment_currency: 'EUR',
      payment_paypal_handle: 'https://paypal.me/gruppo.hub/',
    },
    'Giulia Bianchi',
  );
  assert.deepEqual(allPaypalOnly, {
    method: 'all',
    amountCents: 4500,
    currency: 'EUR',
    formattedAmount: formatCents(4500, 'EUR'),
    reference: 'Gita Estiva - Giulia Bianchi',
    paypalUrl: 'https://paypal.me/gruppo.hub/45.00EUR',
    ibanHolder: null,
    ibanRaw: null,
    ibanFormatted: null,
    acceptsPhysical: true,
  });

  const allIbanOnly = buildPaymentInstructions(
    {
      title: 'Gita Estiva',
      payment_enabled: true,
      payment_method: 'all',
      payment_amount_cents: 4500,
      payment_currency: 'EUR',
      payment_iban_holder: 'Tesoriere Gruppo',
      payment_iban: 'DE89370400440532013000',
    },
    'Giulia Bianchi',
  );
  assert.deepEqual(allIbanOnly, {
    method: 'all',
    amountCents: 4500,
    currency: 'EUR',
    formattedAmount: formatCents(4500, 'EUR'),
    reference: 'Gita Estiva - Giulia Bianchi',
    paypalUrl: null,
    ibanHolder: 'Tesoriere Gruppo',
    ibanRaw: 'DE89370400440532013000',
    ibanFormatted: 'DE89 3704 0044 0532 0130 00',
    acceptsPhysical: true,
  });

  const allNeitherDigital = buildPaymentInstructions(
    {
      title: 'Gita Estiva',
      payment_enabled: true,
      payment_method: 'all',
      payment_amount_cents: 4500,
      payment_currency: 'EUR',
    },
    'Giulia Bianchi',
  );
  assert.deepEqual(allNeitherDigital, {
    method: 'all',
    amountCents: 4500,
    currency: 'EUR',
    formattedAmount: formatCents(4500, 'EUR'),
    reference: null,
    paypalUrl: null,
    ibanHolder: null,
    ibanRaw: null,
    ibanFormatted: null,
    acceptsPhysical: true,
  });
});

test('neutralizeCsvCell and escapeCsvField protect against formula injection and RFC-4180 special characters', () => {
  assert.equal(neutralizeCsvCell(null), '');
  assert.equal(neutralizeCsvCell(undefined), '');
  assert.equal(escapeCsvField(null), '');
  assert.equal(escapeCsvField(undefined), '');

  assert.equal(neutralizeCsvCell('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(escapeCsvField('=SUM(A1)'), "'=SUM(A1)");

  assert.equal(neutralizeCsvCell('+cmd'), "'+cmd");
  assert.equal(escapeCsvField('+cmd'), "'+cmd");

  assert.equal(neutralizeCsvCell('-1+1'), "'-1+1");
  assert.equal(escapeCsvField('-1+1'), "'-1+1");

  assert.equal(neutralizeCsvCell('@SUM(1,2)'), "'@SUM(1,2)");
  assert.equal(escapeCsvField('@SUM(1,2)'), '"\'@SUM(1,2)"');

  assert.equal(neutralizeCsvCell('   =1+1'), "'   =1+1");
  assert.equal(escapeCsvField('   =1+1'), "'   =1+1");

  assert.equal(neutralizeCsvCell('\tfoo'), "'\tfoo");
  assert.equal(escapeCsvField('\tfoo'), "'\tfoo");

  assert.equal(neutralizeCsvCell('\rbar'), "'\rbar");
  assert.equal(escapeCsvField('\rbar'), '"\'\rbar"');

  assert.equal(neutralizeCsvCell('a"b'), 'a"b');
  assert.equal(escapeCsvField('a"b'), '"a""b"');

  assert.equal(neutralizeCsvCell('a,b'), 'a,b');
  assert.equal(escapeCsvField('a,b'), '"a,b"');

  assert.equal(neutralizeCsvCell('line1\nline2'), 'line1\nline2');
  assert.equal(escapeCsvField('line1\nline2'), '"line1\nline2"');
  assert.equal(escapeCsvField('line1\r\nline2'), '"line1\r\nline2"');

  assert.equal(escapeCsvField('=1+1,"test"'), '"\'=1+1,""test"""');
  assert.equal(escapeCsvField('plain text'), 'plain text');
  assert.equal(escapeCsvField(42), '42');
  assert.equal(escapeCsvField('hello=world'), 'hello=world');
});

test('buildEventPaymentsCsv outputs UTF-8 BOM, CRLF lines, exact 12 headers, non-mutating deterministic sort, and neutralized payloads', () => {
  const event = {
    title: '=CMD("calc")',
    payment_enabled: true,
    payment_method: 'iban',
    payment_amount_cents: 1500,
    payment_currency: 'EUR',
  };

  const rows = [
    Object.freeze({
      memberId: 'm-3',
      memberName: 'charlie',
      memberEmail: 'charlie@example.com',
      participationResponse: 'pending',
      status: 'to_pay',
      note: '   =1+1',
    }),
    Object.freeze({
      memberId: 'm-2',
      memberName: 'Bob',
      memberEmail: 'z@example.com',
      participationResponse: 'attending',
      payment: Object.freeze({
        method: 'paypal',
        amount_cents: 2550,
        currency: 'USD',
        status: 'paid',
        member_marked_pending_at: '2026-12-01T10:00:00Z',
        marked_at: '2026-12-02T12:00:00Z',
        note: 'Paid, "on time"\nConfirmed',
      }),
      confirmedBy: '@admin',
    }),
    Object.freeze({
      memberId: 'm-1',
      memberName: '+Alice',
      memberEmail: 'alice@example.com',
      participationResponse: 'not_attending',
      method: 'physical',
      amountCents: 5,
      currency: 'EUR',
      status: 'pending',
      memberMarkedPendingAt: '2026-12-01T09:00:00Z',
      confirmedAt: '',
      confirmedBy: '',
      note: '\tCash at desk',
    }),
    Object.freeze({
      memberId: 'm-4',
      memberName: 'bob',
      memberEmail: 'a@example.com',
      amount_cents: 0,
      status: 'to_pay',
      note: '-1+1',
    }),
  ];
  Object.freeze(rows);

  const originalOrder = rows.map((r) => r.memberId);
  const csv = buildEventPaymentsCsv(event, rows);

  // Input array must not be mutated
  assert.deepEqual(
    rows.map((r) => r.memberId),
    originalOrder,
  );

  // UTF-8 BOM & CRLF
  assert.equal(csv.startsWith('\uFEFF'), true);
  const withoutBom = csv.slice(1);
  assert.equal(withoutBom.includes('\r\n'), true);

  // Note: Bob's note contains an embedded \n inside a quoted field, so split carefully on \r\n
  const lines = withoutBom.split('\r\n');
  assert.equal(lines.length, 5);

  const expectedHeader = [
    'Evento',
    'Nome studente',
    'Email studente',
    'Partecipazione',
    'Metodo',
    'Importo',
    'Valuta',
    'Stato',
    'Segnalato pagato il',
    'Confermato il',
    'Confermato da',
    'Note',
  ].join(',');
  assert.equal(lines[0], expectedHeader);

  const pendingAtAlice = escapeCsvField(formatDateTime('2026-12-01T09:00:00Z'));
  const pendingAtBob = escapeCsvField(formatDateTime('2026-12-01T10:00:00Z'));
  const confirmedAtBob = escapeCsvField(formatDateTime('2026-12-02T12:00:00Z'));

  // Deterministic sort order: '+Alice' ('+' = U+002B < 'b'), then 'bob' (a@example.com), then 'Bob' (z@example.com), then 'charlie'
  assert.equal(
    lines[1],
    `"'=CMD(""calc"")",'+Alice,alice@example.com,Non partecipa,Fisico,0.05,EUR,In attesa,${pendingAtAlice},,,'\tCash at desk`,
  );
  assert.equal(
    lines[2],
    `"'=CMD(""calc"")",bob,a@example.com,,IBAN,0.00,EUR,Da pagare,,,,'-1+1`,
  );
  assert.equal(
    lines[3],
    `"'=CMD(""calc"")",Bob,z@example.com,Partecipa,PayPal,25.50,USD,Pagato,${pendingAtBob},${confirmedAtBob},'@admin,"Paid, ""on time""\nConfirmed"`,
  );
  assert.equal(
    lines[4],
    `"'=CMD(""calc"")",charlie,charlie@example.com,In attesa,IBAN,15.00,EUR,Da pagare,,,,'   =1+1`,
  );

  // Empty rows fallback
  const emptyCsv = buildEventPaymentsCsv({ title: 'Empty' }, []);
  assert.equal(emptyCsv, `\uFEFF${expectedHeader}`);

  // 'all' payment method exports Italian label 'Tutti i metodi'
  const allCsv = buildEventPaymentsCsv(
    { title: 'Gita', payment_enabled: true, payment_method: 'all', payment_amount_cents: 2000, payment_currency: 'EUR' },
    [{ memberId: 'm-9', memberName: 'Luca', memberEmail: 'luca@example.com', participationResponse: 'attending', status: 'pending' }],
  );
  const allLines = allCsv.slice(1).split('\r\n');
  assert.equal(allLines[1], 'Gita,Luca,luca@example.com,Partecipa,Tutti i metodi,20.00,EUR,In attesa,,,,');
});

test('buildPaymentsCsvFilename slugifies accents/spaces/punctuation and falls back to evento-pagamenti.csv', () => {
  assert.equal(
    buildPaymentsCsvFilename({ title: "Summer Camp 2026 — Côte d'Azur!" }),
    'summer-camp-2026-cote-d-azur-pagamenti.csv',
  );
  assert.equal(
    buildPaymentsCsvFilename({ title: '  Àccénts & Punctuation: €100 / #1  ' }),
    'accents-punctuation-100-1-pagamenti.csv',
  );
  assert.equal(
    buildPaymentsCsvFilename('Spring   Trip'),
    'spring-trip-pagamenti.csv',
  );

  const longFilename = buildPaymentsCsvFilename({ title: `${'word-'.repeat(25)}end` });
  assert.equal(longFilename.endsWith('-pagamenti.csv'), true);
  assert.equal(longFilename.includes('--pagamenti.csv'), false);
  const slugPart = longFilename.slice(0, -'-pagamenti.csv'.length);
  assert.equal(slugPart.length <= 80, true);
  assert.equal(slugPart.endsWith('-'), false);

  assert.equal(buildPaymentsCsvFilename({ title: '' }), 'evento-pagamenti.csv');
  assert.equal(buildPaymentsCsvFilename({ title: '   ' }), 'evento-pagamenti.csv');
  assert.equal(buildPaymentsCsvFilename({ title: '!!! --- ???' }), 'evento-pagamenti.csv');
  assert.equal(buildPaymentsCsvFilename({}), 'evento-pagamenti.csv');
  assert.equal(buildPaymentsCsvFilename(null), 'evento-pagamenti.csv');
  assert.equal(buildPaymentsCsvFilename(undefined), 'evento-pagamenti.csv');
});
