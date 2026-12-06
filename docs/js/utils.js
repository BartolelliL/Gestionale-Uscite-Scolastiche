const MIME_TO_EXT = {
  'application/pdf': { canonical: 'pdf', allowedExts: ['pdf'] },
  'image/jpeg': { canonical: 'jpg', allowedExts: ['jpg', 'jpeg'] },
  'image/png': { canonical: 'png', allowedExts: ['png'] },
};

const BLOCKED_EL_ATTRS = new Set([
  'innerhtml',
  'outerhtml',
  'style',
  'srcdoc',
  'dangerouslysetinnerhtml',
]);

const BOOLEAN_PROPS = new Map([
  ['disabled', 'disabled'],
  ['checked', 'checked'],
  ['required', 'required'],
  ['readonly', 'readOnly'],
  ['multiple', 'multiple'],
  ['hidden', 'hidden'],
  ['selected', 'selected'],
  ['novalidate', 'noValidate'],
]);

/**
 * Validate an href value against a strict allowlist (http:, https:, #, ./, /).
 * Rejects javascript:, data:, vbscript:, protocol-relative //, and control chars.
 */
export function sanitizeHref(raw) {
  if (typeof raw !== 'string') return null;
  if (/[\u0000-\u001F\u007F]/.test(raw)) return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('./') ||
    (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.startsWith('/\\'))
  ) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

function appendChildren(parent, items) {
  for (const item of items) {
    if (item === null || item === undefined || typeof item === 'boolean') {
      continue;
    }
    if (Array.isArray(item)) {
      appendChildren(parent, item);
      continue;
    }
    if (typeof item === 'string' || typeof item === 'number') {
      parent.appendChild(document.createTextNode(String(item)));
      continue;
    }
    parent.appendChild(item);
  }
}

function isPlainAttrObject(val) {
  return (
    val !== null &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    !('nodeType' in val)
  );
}

/**
 * Safe DOM element builder. Never assigns innerHTML or inline styles.
 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  let resolvedAttrs = attrs;
  let resolvedChildren = children;

  if (!isPlainAttrObject(attrs)) {
    resolvedAttrs = {};
    if (attrs !== undefined && attrs !== null) {
      resolvedChildren = [attrs, ...children];
    }
  }

  for (const [key, value] of Object.entries(resolvedAttrs)) {
    if (value === undefined || value === null) continue;
    const lower = key.toLowerCase();

    if (BLOCKED_EL_ATTRS.has(lower)) {
      continue;
    }

    if (key === 'className' || key === 'class') {
      if (value !== false) {
        node.className = String(value);
      }
      continue;
    }

    if (key === 'textContent') {
      node.textContent = String(value);
      continue;
    }

    if (key === 'for' || key === 'htmlFor') {
      node.htmlFor = String(value);
      node.setAttribute('for', String(value));
      continue;
    }

    if (key === 'dataset' && typeof value === 'object') {
      for (const [dk, dv] of Object.entries(value)) {
        if (dv !== undefined && dv !== null) {
          node.dataset[dk] = String(dv);
        }
      }
      continue;
    }

    if (lower.startsWith('on') && key.length > 2) {
      if (typeof value === 'function') {
        node.addEventListener(lower.slice(2), value);
      }
      continue;
    }

    if (lower === 'href') {
      const safe = sanitizeHref(String(value));
      if (safe) {
        node.setAttribute('href', safe);
      }
      continue;
    }

    if (key.startsWith('aria-')) {
      node.setAttribute(key, String(value));
      continue;
    }

    if (/^aria[A-Z]/.test(key)) {
      const ariaAttr = key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
      node.setAttribute(ariaAttr, String(value));
      continue;
    }

    if (BOOLEAN_PROPS.has(lower)) {
      node[BOOLEAN_PROPS.get(lower)] = Boolean(value);
      continue;
    }

    if (key === 'value') {
      node.value = value;
      continue;
    }

    if (lower === 'tabindex') {
      node.tabIndex = Number(value);
      continue;
    }

    if (lower === 'maxlength') {
      node.maxLength = Number(value);
      continue;
    }

    if (value !== false) {
      node.setAttribute(key, String(value));
    }
  }

  if (
    resolvedAttrs.target === '_blank' &&
    !resolvedAttrs.rel
  ) {
    node.setAttribute('rel', 'noopener noreferrer');
  }

  appendChildren(node, resolvedChildren);
  return node;
}

export function clearElement(node) {
  if (node) {
    node.replaceChildren();
  }
}

export function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

export function validateEmail(email) {
  const norm = normalizeEmail(email);
  if (norm.length < 3 || norm.length > 254) return false;
  if (norm.includes('..')) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(norm);
}

export function isConfigReady(config) {
  if (!config || typeof config !== 'object') return false;
  const url = typeof config.SUPABASE_URL === 'string' ? config.SUPABASE_URL.trim() : '';
  const key = typeof config.SUPABASE_PUBLIC_KEY === 'string' ? config.SUPABASE_PUBLIC_KEY.trim() : '';

  if (!url.startsWith('https://') || !key) return false;
  if (url.includes('YOUR_') || key.includes('YOUR_')) return false;

  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

const UNAVAILABLE_STATUS_CODES = new Set([502, 503, 504, 520, 521, 522, 523, 524]);

export function isBackendUnavailableError(err) {
  if (!err) return false;

  const statusCandidates = [
    err.status,
    err.statusCode,
    err?.context?.status,
    err?.response?.status,
  ];
  for (const candidate of statusCandidates) {
    const num = Number(candidate);
    if (Number.isFinite(num) && UNAVAILABLE_STATUS_CODES.has(num)) {
      return true;
    }
  }

  const parts = [
    typeof err === 'string' ? err : '',
    err?.message,
    err?.error_description,
    err?.details,
    err?.hint,
    err?.cause?.message,
    err?.cause?.code,
  ]
    .filter(Boolean)
    .join(' ');

  if (err?.name === 'AuthRetryableFetchError') {
    const st = Number(err.status);
    if (!Number.isFinite(st) || st === 0 || UNAVAILABLE_STATUS_CODES.has(st)) {
      return true;
    }
  }

  if (err instanceof TypeError || err?.name === 'TypeError') {
    if (
      /fetch|network|load failed|failed to load|offline|connect|timeout|timed out|econn|enotfound|etimedout|dns|socket/i.test(
        parts,
      )
    ) {
      return true;
    }
  }

  if (
    /paused|unreachable|fetch failed|failed to fetch|load failed|network\s*error|service unavailable|bad gateway|gateway time-?out/i.test(
      parts,
    )
  ) {
    return true;
  }

  return false;
}

const DEFAULT_LOCALE = 'it-IT';
const DEFAULT_TIME_ZONE = 'Europe/Rome';

function getRomeDateParts(date) {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: DEFAULT_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      parts[part.type] = part.value;
    }
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour === '24' ? '00' : parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

export function utcIsoToRomeDateTimeLocal(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const p = getRomeDateParts(date);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

export function romeDateTimeLocalToUtcIso(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';

  // Already includes explicit timezone (Z or +/-HH:MM)
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? text : parsed.toISOString();
  }

  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return text;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] || 0);

  const targetWallMs = Date.UTC(year, month - 1, day, hour, minute, second);
  let guessUtcMs = targetWallMs;

  for (let i = 0; i < 2; i += 1) {
    const p = getRomeDateParts(new Date(guessUtcMs));
    const observedWallMs = Date.UTC(
      Number(p.year),
      Number(p.month) - 1,
      Number(p.day),
      Number(p.hour),
      Number(p.minute),
      Number(p.second),
    );
    const offsetMs = observedWallMs - guessUtcMs;
    guessUtcMs = targetWallMs - offsetMs;
  }

  const resolved = new Date(guessUtcMs);
  return Number.isNaN(resolved.getTime()) ? text : resolved.toISOString();
}

function parseDateOnly(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const anchor = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  if (
    Number.isNaN(anchor.getTime()) ||
    anchor.getUTCFullYear() !== year ||
    anchor.getUTCMonth() !== month - 1 ||
    anchor.getUTCDate() !== day
  ) {
    return null;
  }
  return { isoDate: trimmed, year, month, day, anchor };
}

function parseTimeOnly(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = trimmed.match(/^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/);
  if (!match) return null;
  const hh = match[1];
  const mm = match[2];
  const ss = match[3] || '00';
  return { hhmm: `${hh}:${mm}`, normalized: `${hh}:${mm}:${ss}` };
}

export function isEventDateBeforeDeadline(eventDate, eventTime, deadlineIso) {
  const parsedDate = parseDateOnly(eventDate);
  if (!parsedDate || !deadlineIso) return false;
  const deadlineDate = new Date(deadlineIso);
  if (Number.isNaN(deadlineDate.getTime())) return false;

  const hasTime = typeof eventTime === 'string' && eventTime.trim().length > 0;
  if (hasTime) {
    const parsedTime = parseTimeOnly(eventTime);
    if (!parsedTime) return false;
    const eventUtcIso = romeDateTimeLocalToUtcIso(`${parsedDate.isoDate}T${parsedTime.hhmm}`);
    const eventDateObj = new Date(eventUtcIso);
    if (Number.isNaN(eventDateObj.getTime())) return false;
    return eventDateObj.getTime() < deadlineDate.getTime();
  }

  const deadlineRomeDate = utcIsoToRomeDateTimeLocal(deadlineDate.toISOString()).slice(0, 10);
  return Boolean(deadlineRomeDate && parsedDate.isoDate < deadlineRomeDate);
}

export function formatEventDate(eventDate, eventTime = null) {
  const parsedDate = parseDateOnly(eventDate);
  if (!parsedDate) return '—';
  const { year, month, day, anchor } = parsedDate;

  let datePart;
  try {
    datePart = new Intl.DateTimeFormat(DEFAULT_LOCALE, {
      timeZone: DEFAULT_TIME_ZONE,
      dateStyle: 'medium',
    }).format(anchor);
  } catch {
    datePart = `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`;
  }

  if (typeof eventTime === 'string' && eventTime.trim()) {
    const parsedTime = parseTimeOnly(eventTime);
    if (parsedTime) {
      return `${datePart}, ${parsedTime.hhmm}`;
    }
  }
  return datePart;
}

export function formatDateTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat(DEFAULT_LOCALE, {
      timeZone: DEFAULT_TIME_ZONE,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return date.toLocaleString(DEFAULT_LOCALE);
  }
}

export function deadlineState(iso, now = Date.now()) {
  if (!iso) return 'none';
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return 'none';

  const diffMs = ts - now;
  if (diffMs <= 0) return 'overdue';
  if (diffMs <= 48 * 60 * 60 * 1000) return 'soon';
  return 'upcoming';
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';

  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let value = n;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }

  if (idx === 0) {
    return `${Math.round(value)} B`;
  }
  const formatted = Number.isInteger(value)
    ? String(value)
    : value.toFixed(1).replace(/\.0$/, '');
  return `${formatted} ${units[idx]}`;
}

export function formatCents(cents, currency = 'EUR') {
  const n = Number(cents);
  if (!Number.isFinite(n)) return '—';

  const code =
    typeof currency === 'string' && /^[A-Za-z]{3}$/.test(currency.trim())
      ? currency.trim().toUpperCase()
      : 'EUR';

  try {
    return new Intl.NumberFormat(DEFAULT_LOCALE, {
      style: 'currency',
      currency: code,
    }).format(n / 100);
  } catch {
    return `${(n / 100).toFixed(2)} ${code}`;
  }
}

export function parseAmountToCents(raw) {
  if (raw === null || raw === undefined) return null;

  let text;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    text = String(raw);
  } else if (typeof raw === 'string') {
    text = raw.trim();
  } else {
    return null;
  }

  if (!text) return null;
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(text)) return null;

  const normalized = text.replace(',', '.');
  const [wholePart, fracPart = ''] = normalized.split('.');
  const cents = Number(wholePart) * 100 + Number(fracPart.padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}

export function normalizePayPalHandle(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?paypal\.me\//i, '')
    .replace(/\/+$/, '')
    .replace(/^@+/, '')
    .trim();
}

export function normalizeIban(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, '').toUpperCase();
}

export function formatIban(raw) {
  const norm = normalizeIban(raw);
  if (!norm) return '';
  return norm.match(/.{1,4}/g)?.join(' ') ?? '';
}

export function validateIban(raw) {
  const iban = normalizeIban(raw);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) {
    return false;
  }

  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;

  for (let i = 0; i < rearranged.length; i += 1) {
    const code = rearranged.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      remainder = (remainder * 10 + (code - 48)) % 97;
    } else if (code >= 65 && code <= 90) {
      const val = code - 55;
      remainder = (remainder * 100 + val) % 97;
    } else {
      return false;
    }
  }

  return remainder === 1;
}

export function validateUploadFile(
  file,
  maxBytes = 10 * 1024 * 1024,
  allowedMimes = ['application/pdf', 'image/jpeg', 'image/png'],
) {
  if (!file || typeof file !== 'object') {
    return { ok: false, error: 'Seleziona un file.', ext: null };
  }

  const size = Number(file.size);
  if (!Number.isFinite(size) || size <= 0) {
    return { ok: false, error: 'Il file non può essere vuoto.', ext: null };
  }
  if (size > maxBytes) {
    return {
      ok: false,
      error: `Il file supera la dimensione massima consentita di ${formatBytes(maxBytes)}.`,
      ext: null,
    };
  }

  const mime = typeof file.type === 'string' ? file.type.trim().toLowerCase() : '';
  const allowedSet = new Set(allowedMimes.map((m) => String(m).trim().toLowerCase()));
  if (!mime || !allowedSet.has(mime) || !MIME_TO_EXT[mime]) {
    return {
      ok: false,
      error: 'Tipo di file non supportato. Formati consentiti: PDF, JPG, PNG.',
      ext: null,
    };
  }

  const name = typeof file.name === 'string' ? file.name.trim() : '';
  const dotIdx = name.lastIndexOf('.');
  const fileExt =
    dotIdx > 0 && dotIdx < name.length - 1 ? name.slice(dotIdx + 1).toLowerCase() : '';
  const mimeInfo = MIME_TO_EXT[mime];

  if (!fileExt || !mimeInfo.allowedExts.includes(fileExt)) {
    return {
      ok: false,
      error: "L'estensione del file non corrisponde al tipo MIME rilevato.",
      ext: null,
    };
  }

  return { ok: true, error: null, ext: mimeInfo.canonical };
}

function assertSafePathSegment(segment, label) {
  if (typeof segment !== 'string') {
    throw new Error(`${label} must be a non-empty string.`);
  }
  const clean = segment.trim();
  if (!clean || clean.includes('/') || clean.includes('\\') || clean.includes('..')) {
    throw new Error(`Invalid ${label} segment.`);
  }
  return clean;
}

export function buildStoragePath(
  eventId,
  memberId,
  requirementId,
  mimeType,
  uuid = globalThis.crypto?.randomUUID?.(),
) {
  const ev = assertSafePathSegment(eventId, 'eventId');
  const mem = assertSafePathSegment(memberId, 'memberId');
  const req = assertSafePathSegment(requirementId, 'requirementId');
  const id = assertSafePathSegment(uuid, 'uuid');

  const mime = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : '';
  const info = MIME_TO_EXT[mime];
  if (!info) {
    throw new Error(`Unsupported MIME type: ${mimeType}`);
  }

  return `${ev}/${mem}/${req}/${id}.${info.canonical}`;
}

export function validateEventForm(payload) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const errors = {};

  const title = typeof data.title === 'string' ? data.title.trim() : '';
  if (!title) {
    errors.title = "Il titolo dell'evento è obbligatorio.";
  } else if (title.length > 160) {
    errors.title = "Il titolo dell'evento non può superare 160 caratteri.";
  }

  let description = '';
  if (data.description !== undefined && data.description !== null) {
    if (typeof data.description !== 'string') {
      errors.description = 'La descrizione deve essere testo.';
    } else {
      description = data.description.trim();
      if (description.length > 4000) {
        errors.description = 'La descrizione non può superare 4000 caratteri.';
      }
    }
  }

  let deadline = null;
  const rawDeadline =
    typeof data.deadline === 'string'
      ? data.deadline.trim()
      : data.deadline instanceof Date
        ? data.deadline.toISOString()
        : '';
  if (!rawDeadline) {
    errors.deadline = 'La data e ora di scadenza sono obbligatorie.';
  } else {
    const parsed = new Date(rawDeadline);
    if (Number.isNaN(parsed.getTime())) {
      errors.deadline = 'Inserisci una data e ora di scadenza valide.';
    } else {
      deadline = parsed.toISOString();
    }
  }

  let eventDate = null;
  const rawEventDate =
    typeof data.eventDate === 'string'
      ? data.eventDate.trim()
      : typeof data.event_date === 'string'
        ? data.event_date.trim()
        : '';
  if (!rawEventDate) {
    errors.eventDate = 'La data di svolgimento è obbligatoria.';
  } else {
    const parsedEventDate = parseDateOnly(rawEventDate);
    if (!parsedEventDate) {
      errors.eventDate = 'Inserisci una data di svolgimento valida.';
    } else {
      eventDate = parsedEventDate.isoDate;
    }
  }

  let eventTime = null;
  const rawEventTime =
    typeof data.eventTime === 'string'
      ? data.eventTime.trim()
      : typeof data.event_time === 'string'
        ? data.event_time.trim()
        : '';
  if (rawEventTime) {
    const parsedEventTime = parseTimeOnly(rawEventTime);
    if (!parsedEventTime) {
      errors.eventTime = 'Inserisci un orario di svolgimento valido (HH:MM).';
    } else {
      eventTime = parsedEventTime.normalized;
    }
  }

  const eventBeforeDeadline = Boolean(
    eventDate &&
      deadline &&
      !errors.eventDate &&
      !errors.eventTime &&
      !errors.deadline &&
      isEventDateBeforeDeadline(eventDate, eventTime, deadline),
  );
  const confirmEventBeforeDeadline = Boolean(data.confirmEventBeforeDeadline);
  const needsEventDateConfirmation = eventBeforeDeadline && !confirmEventBeforeDeadline;
  if (needsEventDateConfirmation) {
    errors.eventDate =
      'La data di svolgimento è precedente alla scadenza. Conferma esplicitamente per procedere.';
  }

  const assignedAll = Boolean(data.assignedAll);
  const rawMemberIds = Array.isArray(data.memberIds) ? data.memberIds : [];
  const memberIds = [];
  const seenIds = new Set();
  for (const rawId of rawMemberIds) {
    const cleanId = typeof rawId === 'string' ? rawId.trim() : String(rawId ?? '').trim();
    if (cleanId && !seenIds.has(cleanId)) {
      seenIds.add(cleanId);
      memberIds.push(cleanId);
    }
  }
  if (!assignedAll && memberIds.length === 0) {
    errors.memberIds = "Assegna l'evento a tutti i membri attivi oppure seleziona almeno un membro.";
  }

  const requirements = [];
  if (data.requirements !== undefined && data.requirements !== null) {
    if (!Array.isArray(data.requirements)) {
      errors.requirements = 'I documenti richiesti devono essere una lista.';
    } else {
      for (const req of data.requirements) {
        const name =
          typeof req === 'string'
            ? req.trim()
            : typeof req?.name === 'string'
              ? req.name.trim()
              : typeof req?.label === 'string'
                ? req.label.trim()
                : typeof req?.title === 'string'
                  ? req.title.trim()
                  : '';
        if (!name) {
          errors.requirements = 'Ogni documento richiesto deve avere un nome.';
          break;
        }
        if (name.length > 160) {
          errors.requirements = 'Il nome di ogni documento non può superare 160 caratteri.';
          break;
        }
        const rawRequired = req?.is_required ?? req?.isRequired;
        const isRequired =
          rawRequired !== undefined ? Boolean(rawRequired) : req?.required !== false;
        requirements.push({
          id: typeof req?.id === 'string' && req.id.trim() ? req.id.trim() : null,
          name,
          isRequired,
        });
      }
    }
  }

  const paymentEnabled = Boolean(data.paymentEnabled);
  let paymentMethod = null;
  let amountCents = null;
  let currency = 'EUR';
  let paypalHandle = null;
  let ibanHolder = null;
  let iban = null;
  let paymentReferencePrefix = null;

  if (paymentEnabled) {
    const rawMethod =
      typeof data.paymentMethod === 'string' ? data.paymentMethod.trim().toLowerCase() : '';
    if (!['paypal', 'iban', 'physical', 'all'].includes(rawMethod)) {
      errors.paymentMethod =
        'Seleziona un metodo di pagamento valido (PayPal, IBAN, Fisico o Tutti i metodi).';
    } else {
      paymentMethod = rawMethod;
    }

    if (data.amount !== undefined && data.amount !== null && String(data.amount).trim() !== '') {
      amountCents = parseAmountToCents(data.amount);
    } else if (typeof data.amountCents === 'number' && Number.isInteger(data.amountCents)) {
      amountCents = data.amountCents;
    }

    if (amountCents === null || amountCents <= 0 || amountCents > 2147483647) {
      errors.amount = 'Inserisci un importo valido maggiore di 0.';
    }

    const rawCurrencyText =
      typeof data.currency === 'string'
        ? data.currency.trim()
        : data.currency === undefined || data.currency === null
          ? ''
          : String(data.currency).trim();
    const rawCurrency = rawCurrencyText ? rawCurrencyText.toUpperCase() : 'EUR';
    if (!/^[A-Z]{3}$/.test(rawCurrency)) {
      errors.currency = 'La valuta deve essere un codice di 3 lettere (es. EUR).';
    } else {
      currency = rawCurrency;
    }

    const rawPaypalInput = typeof data.paypalHandle === 'string' ? data.paypalHandle.trim() : '';
    const normPaypal = normalizePayPalHandle(rawPaypalInput);
    const isValidPaypalHandle =
      Boolean(normPaypal) &&
      normPaypal !== '.' &&
      normPaypal !== '..' &&
      /^[A-Za-z0-9._-]{1,64}$/.test(normPaypal);

    if (paymentMethod === 'paypal') {
      if (!isValidPaypalHandle) {
        errors.paypalHandle = 'Inserisci un nome utente o link PayPal.me valido.';
      } else {
        paypalHandle = normPaypal;
      }
    } else if (paymentMethod === 'all') {
      if (rawPaypalInput) {
        if (!isValidPaypalHandle) {
          errors.paypalHandle = 'Inserisci un nome utente o link PayPal.me valido.';
        } else {
          paypalHandle = normPaypal;
        }
      }
    }

    const rawHolder = typeof data.ibanHolder === 'string' ? data.ibanHolder.trim() : '';
    const normIban = normalizeIban(data.iban);
    if (paymentMethod === 'iban' || (paymentMethod === 'all' && (rawHolder || normIban))) {
      if (!rawHolder) {
        errors.ibanHolder = "Inserisci il nome dell'intestatario del conto.";
      } else if (rawHolder.length > 140) {
        errors.ibanHolder = "Il nome dell'intestatario non può superare 140 caratteri.";
      } else {
        ibanHolder = rawHolder;
      }

      if (!validateIban(normIban)) {
        errors.iban = 'Inserisci un IBAN valido.';
      } else {
        iban = normIban;
      }
    }

    if (
      paymentMethod === 'paypal' ||
      paymentMethod === 'iban' ||
      (paymentMethod === 'all' && Boolean(paypalHandle || iban))
    ) {
      const rawPrefix =
        typeof data.paymentReferencePrefix === 'string'
          ? data.paymentReferencePrefix.trim()
          : '';
      if (rawPrefix.length > 80) {
        errors.paymentReferencePrefix =
          'Il prefisso della causale non può superare 80 caratteri.';
      } else {
        paymentReferencePrefix = rawPrefix || null;
      }
    }
  }

  return {
    ok: Object.keys(errors).length === 0,
    errors,
    needsEventDateConfirmation,
    normalized: {
      title,
      description,
      deadline,
      eventDate,
      eventTime,
      assignedAll,
      memberIds: assignedAll ? [] : memberIds,
      requirements,
      paymentEnabled,
      paymentMethod,
      amountCents,
      currency,
      paypalHandle,
      ibanHolder,
      iban,
      paymentReferencePrefix,
    },
  };
}
