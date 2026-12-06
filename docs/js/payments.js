import { formatCents, formatIban, normalizeIban, normalizePayPalHandle } from './utils.js';

const PAYPAL_HANDLE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;
const VALID_METHODS = new Set(['paypal', 'iban', 'physical', 'all']);
const MAX_REFERENCE_LENGTH = 140;

function collapseWhitespace(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function normalizeCurrency(currency) {
  if (typeof currency !== 'string') return '';
  const clean = currency.trim().toUpperCase();
  return CURRENCY_CODE_RE.test(clean) ? clean : '';
}

/**
 * Build a clean, bounded payment reference string:
 * `${prefix || title} - ${memberName}` with collapsed whitespace, <= 140 chars.
 */
export function buildPaymentReference(event, memberName) {
  const prefix = collapseWhitespace(
    event?.payment_reference_prefix ?? event?.paymentReferencePrefix,
  );
  const title = collapseWhitespace(event?.title);
  const base = prefix || title;
  const member = collapseWhitespace(memberName);

  let combined = '';
  if (base && member) {
    combined = `${base} - ${member}`;
  } else {
    combined = base || member;
  }

  const normalized = collapseWhitespace(combined);
  if (normalized.length <= MAX_REFERENCE_LENGTH) {
    return normalized;
  }
  return normalized.slice(0, MAX_REFERENCE_LENGTH).trim();
}

/**
 * Build a prefilled PayPal.me payment URL after validating handle, integer cents > 0, and 3-letter currency.
 * Returns null if any argument is invalid.
 */
export function buildPayPalUrl(handle, amountCents, currency = 'EUR') {
  const cleanHandle = normalizePayPalHandle(handle);
  if (!cleanHandle || cleanHandle === '.' || cleanHandle === '..' || !PAYPAL_HANDLE_RE.test(cleanHandle)) {
    return null;
  }

  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    return null;
  }

  const cleanCurrency = normalizeCurrency(currency);
  if (!cleanCurrency) {
    return null;
  }

  const formattedAmount = (amountCents / 100).toFixed(2);
  return `https://paypal.me/${encodeURIComponent(cleanHandle)}/${formattedAmount}${cleanCurrency}`;
}

/**
 * Build normalized payment instructions for an event and member, or null when payment is disabled.
 */
export function buildPaymentInstructions(event, memberName) {
  if (!event?.payment_enabled || !event?.payment_method) {
    return null;
  }

  const method =
    typeof event.payment_method === 'string' ? event.payment_method.trim().toLowerCase() : '';
  if (!VALID_METHODS.has(method)) {
    return null;
  }

  const rawAmountCents = event.payment_amount_cents;
  const amountCents =
    Number.isSafeInteger(rawAmountCents) && rawAmountCents > 0 ? rawAmountCents : null;
  const currency = normalizeCurrency(event.payment_currency) || 'EUR';
  const formattedAmount = amountCents !== null ? formatCents(amountCents, currency) : '—';

  const includesPaypal = method === 'paypal' || method === 'all';
  const includesIban = method === 'iban' || method === 'all';
  const acceptsPhysical = method === 'physical' || method === 'all';

  const paypalUrl =
    includesPaypal && amountCents !== null
      ? buildPayPalUrl(event.payment_paypal_handle, amountCents, currency)
      : null;

  const ibanHolder =
    includesIban && typeof event.payment_iban_holder === 'string'
      ? event.payment_iban_holder.trim() || null
      : null;
  const ibanRaw = includesIban ? normalizeIban(event.payment_iban) || null : null;
  const ibanFormatted = includesIban ? formatIban(event.payment_iban) || null : null;
  const hasDigitalChannel = method === 'paypal' || method === 'iban' || Boolean(paypalUrl || ibanRaw);
  const reference = hasDigitalChannel ? buildPaymentReference(event, memberName) : null;

  return {
    method,
    amountCents,
    currency,
    formattedAmount,
    reference,
    paypalUrl,
    ibanHolder,
    ibanRaw,
    ibanFormatted,
    acceptsPhysical,
  };
}
