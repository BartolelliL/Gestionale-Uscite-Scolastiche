import { formatDateTime } from './utils.js';

const FORMULA_INJECTION_RE = /^(?:[\t\r]|[\s]*[=+\-@])/;

const CSV_HEADERS = [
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
];

const PARTICIPATION_LABELS = {
  attending: 'Partecipa',
  not_attending: 'Non partecipa',
  pending: 'In attesa',
};

const METHOD_LABELS = {
  paypal: 'PayPal',
  iban: 'IBAN',
  physical: 'Fisico',
  all: 'Tutti i metodi',
};

const STATUS_LABELS = {
  to_pay: 'Da pagare',
  pending: 'In attesa',
  paid: 'Pagato',
};

function formatCsvTimestamp(raw) {
  if (!raw) return '';
  const formatted = formatDateTime(raw);
  return formatted === '—' ? String(raw) : formatted;
}

/**
 * Neutralize spreadsheet formula injection by prefixing cells that begin with
 * =, +, -, @ (even after leading whitespace) or leading \t / \r with an apostrophe.
 */
export function neutralizeCsvCell(value) {
  if (value === null || value === undefined) {
    return '';
  }
  const str = String(value);
  return FORMULA_INJECTION_RE.test(str) ? `'${str}` : str;
}

/**
 * Neutralize formula injection and RFC-4180 quote-escape a single CSV field.
 */
export function escapeCsvField(value) {
  const safe = neutralizeCsvCell(value);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function resolveMemberName(row) {
  const raw =
    row?.memberName ??
    row?.member_name ??
    row?.fullName ??
    row?.full_name ??
    row?.member?.full_name ??
    '';
  return raw === null || raw === undefined ? '' : String(raw);
}

function resolveMemberEmail(row) {
  const raw =
    row?.memberEmail ??
    row?.member_email ??
    row?.email ??
    row?.member?.email ??
    '';
  return raw === null || raw === undefined ? '' : String(raw);
}

function formatAmountFromCents(amountCents) {
  if (amountCents === null || amountCents === undefined || amountCents === '') {
    return '';
  }
  const n = Number(amountCents);
  if (!Number.isFinite(n)) {
    return '';
  }
  return (n / 100).toFixed(2);
}

/**
 * Build a UTF-8 BOM, CRLF-delimited CSV string for an event's payments.
 * Rows are sorted deterministically by member name then email without mutating the input array.
 */
export function buildEventPaymentsCsv(event, rows = []) {
  const eventTitle = event?.title ?? '';
  const list = Array.isArray(rows) ? [...rows] : [];

  list.sort((a, b) => {
    const nameCmp = resolveMemberName(a).toLowerCase().localeCompare(resolveMemberName(b).toLowerCase());
    if (nameCmp !== 0) return nameCmp;

    const emailCmp = resolveMemberEmail(a).toLowerCase().localeCompare(resolveMemberEmail(b).toLowerCase());
    if (emailCmp !== 0) return emailCmp;

    const idA = String(a?.memberId ?? a?.member_id ?? a?.id ?? '');
    const idB = String(b?.memberId ?? b?.member_id ?? b?.id ?? '');
    return idA.localeCompare(idB);
  });

  const lines = [CSV_HEADERS.map(escapeCsvField).join(',')];

  for (const row of list) {
    const payment = row?.payment && typeof row.payment === 'object' ? row.payment : row;
    const rawMethod = payment?.method ?? row?.method ?? event?.payment_method ?? '';
    const method = METHOD_LABELS[String(rawMethod).toLowerCase()] ?? rawMethod;
    const amountCents =
      payment?.amount_cents ??
      payment?.amountCents ??
      row?.amount_cents ??
      row?.amountCents ??
      event?.payment_amount_cents;
    const currency = payment?.currency ?? row?.currency ?? event?.payment_currency ?? '';
    const rawStatus = payment?.status ?? row?.status ?? (event?.payment_enabled ? 'to_pay' : '');
    const status = STATUS_LABELS[String(rawStatus).toLowerCase()] ?? rawStatus;
    const memberMarkedPendingAt = formatCsvTimestamp(
      payment?.member_marked_pending_at ?? row?.memberMarkedPendingAt ?? '',
    );
    const confirmedAt = formatCsvTimestamp(
      payment?.marked_at ?? row?.confirmedAt ?? row?.markedAt ?? '',
    );
    const confirmedBy =
      row?.confirmedBy ??
      row?.confirmed_by ??
      row?.markedByName ??
      payment?.marked_by_name ??
      payment?.marked_by ??
      '';
    const rawParticipation = String(
      row?.participationResponse ?? row?.participation_response ?? '',
    ).toLowerCase();
    const participation = PARTICIPATION_LABELS[rawParticipation] ?? '';
    const note = payment?.note ?? row?.note ?? '';

    const cells = [
      eventTitle,
      resolveMemberName(row),
      resolveMemberEmail(row),
      participation,
      method,
      formatAmountFromCents(amountCents),
      currency,
      status,
      memberMarkedPendingAt,
      confirmedAt,
      confirmedBy,
      note,
    ];

    lines.push(cells.map(escapeCsvField).join(','));
  }

  return `\uFEFF${lines.join('\r\n')}`;
}

/**
 * Build a safe download filename `<slug>-payments.csv` from an event title.
 */
export function buildPaymentsCsvFilename(event) {
  const rawTitle = typeof event === 'string' ? event : event?.title;
  const slug =
    typeof rawTitle === 'string'
      ? rawTitle
          .normalize('NFKD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 80)
          .replace(/-+$/g, '')
      : '';

  return `${slug || 'evento'}-pagamenti.csv`;
}

/**
 * Trigger a browser download of CSV content using a UTF-8 Blob and temporary anchor element.
 */
export function triggerCsvDownload(filename, csvContent) {
  const safeFilename =
    typeof filename === 'string' && filename.trim()
      ? filename.trim().replace(/[/\\:*?"<>|]+/g, '-')
      : 'evento-pagamenti.csv';

  const blob = new Blob([String(csvContent ?? '')], {
    type: 'text/csv;charset=utf-8;',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = safeFilename;
  link.className = 'sr-only';
  document.body.appendChild(link);

  try {
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}
