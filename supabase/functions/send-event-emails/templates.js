export const EMAIL_TYPES = Object.freeze(['creation', 'deadline', 'followup']);

export const EMAIL_TYPE_META = Object.freeze({
  creation: Object.freeze({
    label: 'Email di creazione',
    shortLabel: 'Creazione',
    description: "Inviata all'annuncio dell'evento con dettagli, documenti richiesti e istruzioni di pagamento.",
    hasVariants: false,
  }),
  deadline: Object.freeze({
    label: 'Email di scadenza',
    shortLabel: 'Scadenza',
    description:
      'Inviata alla data e ora di scadenza con l’esito personalizzato calcolato al momento dell’invio.',
    hasVariants: true,
  }),
  followup: Object.freeze({
    label: 'Email di follow-up',
    shortLabel: 'Follow-up',
    description:
      'Inviata dopo la scadenza (predefinito: +24 ore) con lo stato aggiornato al momento dell’invio.',
    hasVariants: true,
  }),
});

export const DEFAULT_FOLLOWUP_OFFSET_HOURS = 24;

export const EMAIL_PLACEHOLDERS = Object.freeze([
  Object.freeze({
    key: 'member_name',
    token: '{{member_name}}',
    label: 'Nome studente',
    description: 'Nome completo (o email) dello studente destinatario',
  }),
  Object.freeze({
    key: 'event_title',
    token: '{{event_title}}',
    label: 'Titolo evento',
    description: "Titolo dell'evento",
  }),
  Object.freeze({
    key: 'event_description',
    token: '{{event_description}}',
    label: 'Descrizione evento',
    description: "Descrizione dell'evento (o indicazione se assente)",
  }),
  Object.freeze({
    key: 'event_date',
    token: '{{event_date}}',
    label: 'Data di svolgimento',
    description: "Data (e orario opzionale) di svolgimento dell'evento in formato italiano",
  }),
  Object.freeze({
    key: 'deadline',
    token: '{{deadline}}',
    label: 'Scadenza',
    description: 'Data e ora di scadenza documenti/pagamento (fuso Europe/Rome)',
  }),
  Object.freeze({
    key: 'required_documents',
    token: '{{required_documents}}',
    label: 'Documenti richiesti',
    description: 'Elenco puntato dei documenti obbligatori e opzionali previsti',
  }),
  Object.freeze({
    key: 'missing_items',
    token: '{{missing_items}}',
    label: 'Elementi mancanti',
    description: 'Elenco esatto di adesione, documenti obbligatori o pagamenti ancora mancanti per lo studente',
  }),
  Object.freeze({
    key: 'payment_instructions',
    token: '{{payment_instructions}}',
    label: 'Istruzioni pagamento',
    description: 'Dettagli completi di importo, link PayPal.me, IBAN, causale o pagamento di persona',
  }),
  Object.freeze({
    key: 'participation_status',
    token: '{{participation_status}}',
    label: 'Stato partecipazione',
    description: 'Esito calcolato al momento dell’invio: Confermato oppure Non confermato',
  }),
  Object.freeze({
    key: 'site_url',
    token: '{{site_url}}',
    label: 'Link al portale',
    description: 'Indirizzo HTTPS del sito Group Hub',
  }),
]);

const DEFAULT_LOCALE = 'it-IT';
const DEFAULT_TIME_ZONE = 'Europe/Rome';
const PAYPAL_HANDLE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;

export function getDefaultEmailTemplates() {
  return {
    creation: {
      subject: 'Nuovo evento: {{event_title}}',
      body_text: `Ciao {{member_name}},

è stato pubblicato un nuovo evento a cui sei assegnato:

Evento: {{event_title}}
Data di svolgimento: {{event_date}}
Scadenza documenti e pagamento: {{deadline}}

Descrizione:
{{event_description}}

Documenti richiesti:
{{required_documents}}

Pagamento:
{{payment_instructions}}

Accedi al portale per indicare la tua partecipazione e completare quanto richiesto:
{{site_url}}`,
      body_unconfirmed_text: null,
    },
    deadline: {
      subject: 'Esito partecipazione: {{event_title}}',
      body_text: `Ciao {{member_name}},

è arrivata la scadenza per l'evento "{{event_title}}" ({{event_date}}).

Stato partecipazione: {{participation_status}}

Tutto risulta in regola: tutti i documenti obbligatori e l'eventuale pagamento sono stati completati.

Dettagli evento sul portale:
{{site_url}}`,
      body_unconfirmed_text: `Ciao {{member_name}},

è arrivata la scadenza per l'evento "{{event_title}}" ({{event_date}}).

Stato partecipazione: {{participation_status}}

Elementi ancora mancanti o da completare:
{{missing_items}}

Pagamento:
{{payment_instructions}}

Completa quanto mancante o contatta l'amministratore dal portale:
{{site_url}}`,
    },
    followup: {
      subject: 'Aggiornamento partecipazione: {{event_title}}',
      body_text: `Ciao {{member_name}},

ecco il riepilogo aggiornato della tua partecipazione per l'evento "{{event_title}}" ({{event_date}}).

Stato partecipazione: {{participation_status}}

Tutti i requisiti risultano completati.

Dettagli evento sul portale:
{{site_url}}`,
      body_unconfirmed_text: `Ciao {{member_name}},

ecco il riepilogo aggiornato per l'evento "{{event_title}}" ({{event_date}}).

Stato partecipazione: {{participation_status}}

Risultano ancora mancanti i seguenti elementi:
{{missing_items}}

Pagamento:
{{payment_instructions}}

Accedi al portale o contatta l'amministratore:
{{site_url}}`,
    },
  };
}

export function validateEventEmailDrafts(
  emailConfigs,
  { deadlineIso = null, now = new Date() } = {},
) {
  const configs = emailConfigs && typeof emailConfigs === 'object' ? emailConfigs : {};
  const errors = {};
  const normalized = {};
  const defaults = getDefaultEmailTemplates();

  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const baseNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  let defaultSchedules = null;
  if (deadlineIso) {
    try {
      defaultSchedules = computeDefaultEmailSchedules(deadlineIso, new Date(baseNowMs));
    } catch {
      defaultSchedules = null;
    }
  }

  for (const type of EMAIL_TYPES) {
    const cfg = configs[type] && typeof configs[type] === 'object' ? configs[type] : {};
    const meta = EMAIL_TYPE_META[type];
    const fallbackTpl = defaults[type];
    const enabled = cfg.enabled !== false;

    const rawSubject = typeof cfg.subject === 'string' ? cfg.subject.trim() : '';
    if (!rawSubject) {
      errors[`${type}.subject`] = `Inserisci l'oggetto per "${meta.label}".`;
    } else if (rawSubject.length > 200) {
      errors[`${type}.subject`] = `L'oggetto di "${meta.label}" non può superare 200 caratteri.`;
    }

    const rawBody = typeof cfg.body_text === 'string' ? cfg.body_text.trim() : '';
    if (!rawBody) {
      errors[`${type}.body_text`] = `Inserisci il testo per "${meta.label}".`;
    } else if (rawBody.length > 10000) {
      errors[`${type}.body_text`] = `Il testo di "${meta.label}" non può superare 10000 caratteri.`;
    }

    let bodyUnconfirmedText = null;
    if (meta.hasVariants) {
      const rawUnconf =
        typeof cfg.body_unconfirmed_text === 'string' ? cfg.body_unconfirmed_text.trim() : '';
      if (!rawUnconf) {
        errors[`${type}.body_unconfirmed_text`] =
          `Inserisci il testo "Non confermato" per "${meta.label}".`;
      } else if (rawUnconf.length > 10000) {
        errors[`${type}.body_unconfirmed_text`] =
          `Il testo "Non confermato" di "${meta.label}" non può superare 10000 caratteri.`;
      } else {
        bodyUnconfirmedText = rawUnconf;
      }
    }

    const sendImmediately = type === 'creation' ? (enabled && Boolean(cfg.sendImmediately)) : false;
    let sendAtIso = null;

    if (type === 'creation') {
      const rawSendAt =
        typeof cfg.send_at === 'string'
          ? cfg.send_at.trim()
          : cfg.send_at instanceof Date
            ? cfg.send_at.toISOString()
            : '';

      if (enabled && !sendImmediately) {
        const parsed = rawSendAt ? new Date(rawSendAt) : null;
        if (!parsed || Number.isNaN(parsed.getTime())) {
          errors['creation.send_at'] =
            "Inserisci data e ora di invio programmato valide per l'email di creazione.";
        } else {
          sendAtIso = parsed.toISOString();
        }
      } else {
        const parsed = rawSendAt ? new Date(rawSendAt) : null;
        sendAtIso =
          parsed && !Number.isNaN(parsed.getTime())
            ? parsed.toISOString()
            : new Date(baseNowMs + 60 * 1000).toISOString();
      }
    } else {
      const hasExplicitField =
        cfg.send_at !== undefined && cfg.send_at !== null;
      const rawSendAt =
        typeof cfg.send_at === 'string'
          ? cfg.send_at.trim()
          : cfg.send_at instanceof Date
            ? cfg.send_at.toISOString()
            : '';

      if (hasExplicitField) {
        const parsed = rawSendAt ? new Date(rawSendAt) : null;
        if (!parsed || Number.isNaN(parsed.getTime())) {
          errors[`${type}.send_at`] =
            `Inserisci data e ora di invio valide per "${meta.label}".`;
        } else {
          sendAtIso = parsed.toISOString();
        }
      } else if (defaultSchedules?.[type]) {
        sendAtIso = defaultSchedules[type];
      } else {
        errors[`${type}.send_at`] =
          `Inserisci data e ora di invio valide per "${meta.label}".`;
      }
    }

    normalized[type] = {
      email_type: type,
      enabled,
      sendImmediately,
      send_at: sendAtIso,
      subject: rawSubject || fallbackTpl.subject,
      body_text: rawBody || fallbackTpl.body_text,
      body_unconfirmed_text: meta.hasVariants ? bodyUnconfirmedText : null,
    };
  }

  return {
    ok: Object.keys(errors).length === 0,
    errors,
    normalized,
  };
}

export function computeDefaultEmailSchedules(
  deadlineIso,
  now = new Date(),
  followupOffsetHours = DEFAULT_FOLLOWUP_OFFSET_HOURS,
) {
  const deadlineMs = new Date(deadlineIso).getTime();
  if (!Number.isFinite(deadlineMs)) {
    throw new Error('Scadenza non valida per il calcolo degli orari email.');
  }

  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const baseNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const hours = Number(followupOffsetHours);
  const offsetHours = Number.isFinite(hours) ? hours : DEFAULT_FOLLOWUP_OFFSET_HOURS;
  const followupMs = deadlineMs + offsetHours * 60 * 60 * 1000;

  return {
    creation: new Date(baseNowMs).toISOString(),
    deadline: new Date(deadlineMs).toISOString(),
    followup: new Date(followupMs).toISOString(),
  };
}

export function computeRealignedSendAt({ oldDeadlineIso, newDeadlineIso, currentSendAtIso }) {
  const oldMs = new Date(oldDeadlineIso).getTime();
  const newMs = new Date(newDeadlineIso).getTime();
  const currentMs = new Date(currentSendAtIso).getTime();
  if (!Number.isFinite(oldMs) || !Number.isFinite(newMs) || !Number.isFinite(currentMs)) {
    return null;
  }
  const offsetMs = currentMs - oldMs;
  return new Date(newMs + offsetMs).toISOString();
}

export function formatEmailDateTimeRome(iso) {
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
    return date.toISOString();
  }
}

export function formatEmailEventDate(eventDate, eventTime = null) {
  if (typeof eventDate !== 'string') return '—';
  const trimmedDate = eventDate.trim();
  const dateMatch = trimmedDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!dateMatch) return '—';

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const anchor = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  if (
    Number.isNaN(anchor.getTime()) ||
    anchor.getUTCFullYear() !== year ||
    anchor.getUTCMonth() !== month - 1 ||
    anchor.getUTCDate() !== day
  ) {
    return '—';
  }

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
    const timeMatch = eventTime.trim().match(/^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/);
    if (timeMatch) {
      return `${datePart}, ${timeMatch[1]}:${timeMatch[2]}`;
    }
  }
  return datePart;
}

export function formatRequiredDocumentsText(requirements = []) {
  const list = Array.isArray(requirements) ? requirements.filter((r) => r?.name) : [];
  if (list.length === 0) {
    return 'Nessun documento richiesto.';
  }

  const sorted = [...list].sort(
    (a, b) =>
      (a.sort_order ?? 0) - (b.sort_order ?? 0) ||
      String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')),
  );

  return sorted
    .map((req) => `- ${req.name} (${req.is_required === false ? 'Opzionale' : 'Obbligatorio'})`)
    .join('\n');
}

export function formatMissingItemsText(missingItems = []) {
  const list = Array.isArray(missingItems)
    ? missingItems.map((item) => String(item ?? '').trim()).filter(Boolean)
    : [];
  if (list.length === 0) {
    return 'Nessun elemento mancante.';
  }
  return list.map((item) => `- ${item}`).join('\n');
}

function collapseWhitespace(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function normalizePayPalHandleValue(raw) {
  if (typeof raw !== 'string') return '';
  let value = raw.trim();
  value = value.replace(/^https?:\/\/(?:www\.)?paypal\.me\//i, '');
  value = value.replace(/^(?:www\.)?paypal\.me\//i, '');
  value = value.replace(/^@+/, '');
  value = value.split(/[?#]/)[0];
  value = value.replace(/\/+.*$/, '');
  return value.trim();
}

function normalizeIbanValue(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, '').toUpperCase();
}

function formatIbanValue(raw) {
  const normalized = normalizeIbanValue(raw);
  if (!normalized) return '';
  return normalized.replace(/(.{4})/g, '$1 ').trim();
}

function formatCurrencyValue(cents, currency = 'EUR') {
  const n = Number(cents);
  if (!Number.isFinite(n)) return '—';
  const code =
    typeof currency === 'string' && CURRENCY_CODE_RE.test(currency.trim().toUpperCase())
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

function buildPaymentReferenceValue(event, memberName) {
  const prefix = collapseWhitespace(
    event?.payment_reference_prefix ?? event?.paymentReferencePrefix,
  );
  const title = collapseWhitespace(event?.title);
  const base = prefix || title;
  const member = collapseWhitespace(memberName);
  const combined = collapseWhitespace(base && member ? `${base} - ${member}` : base || member);
  return combined.length <= 140 ? combined : combined.slice(0, 140).trim();
}

function buildPayPalUrlValue(handle, amountCents, currency = 'EUR') {
  const cleanHandle = normalizePayPalHandleValue(handle);
  if (
    !cleanHandle ||
    cleanHandle === '.' ||
    cleanHandle === '..' ||
    !PAYPAL_HANDLE_RE.test(cleanHandle)
  ) {
    return null;
  }
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    return null;
  }
  const cleanCurrency = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if (!CURRENCY_CODE_RE.test(cleanCurrency)) {
    return null;
  }
  const formattedAmount = (amountCents / 100).toFixed(2);
  return `https://paypal.me/${encodeURIComponent(cleanHandle)}/${formattedAmount}${cleanCurrency}`;
}

export function formatPaymentInstructionsText(event, memberName) {
  if (!event?.payment_enabled || !event?.payment_method) {
    return 'Nessun pagamento richiesto.';
  }

  const method = String(event.payment_method).trim().toLowerCase();
  const amountCents = Number.isSafeInteger(event.payment_amount_cents)
    ? event.payment_amount_cents
    : null;
  const currency =
    typeof event.payment_currency === 'string' &&
    CURRENCY_CODE_RE.test(event.payment_currency.trim().toUpperCase())
      ? event.payment_currency.trim().toUpperCase()
      : 'EUR';
  const formattedAmount = amountCents ? formatCurrencyValue(amountCents, currency) : '—';
  const reference = buildPaymentReferenceValue(event, memberName);
  const paypalUrl =
    (method === 'paypal' || method === 'all') && amountCents
      ? buildPayPalUrlValue(event.payment_paypal_handle, amountCents, currency)
      : null;
  const ibanHolder =
    typeof event.payment_iban_holder === 'string' ? event.payment_iban_holder.trim() : '';
  const ibanFormatted = formatIbanValue(event.payment_iban);

  if (method === 'paypal') {
    const lines = [
      `Metodo: PayPal (PayPal.me)`,
      `Importo: ${formattedAmount} (${currency})`,
      paypalUrl ? `Link pagamento: ${paypalUrl}` : null,
      reference ? `Causale / Nota: ${reference}` : null,
    ].filter(Boolean);
    return lines.join('\n');
  }

  if (method === 'iban') {
    const lines = [
      `Metodo: Bonifico bancario (IBAN)`,
      `Importo: ${formattedAmount} (${currency})`,
      ibanHolder ? `Intestatario: ${ibanHolder}` : null,
      ibanFormatted ? `IBAN: ${ibanFormatted}` : null,
      reference ? `Causale: ${reference}` : null,
    ].filter(Boolean);
    return lines.join('\n');
  }

  if (method === 'physical') {
    return [
      `Metodo: Pagamento fisico / di persona (contanti)`,
      `Importo: ${formattedAmount} (${currency})`,
      `Consegna la quota di persona all'amministratore o al referente del gruppo.`,
    ].join('\n');
  }

  if (method === 'all') {
    const lines = [
      `Metodo: Tutti i metodi accettati`,
      `Importo: ${formattedAmount} (${currency})`,
    ];
    if (paypalUrl) {
      lines.push(`- PayPal.me: ${paypalUrl}`);
    }
    if (ibanFormatted) {
      lines.push(
        `- Bonifico IBAN: ${ibanFormatted}${ibanHolder ? ` (Intestatario: ${ibanHolder})` : ''}`,
      );
    }
    if ((paypalUrl || ibanFormatted) && reference) {
      lines.push(`- Causale: ${reference}`);
    }
    lines.push("- Pagamento di persona / in contanti presso l'amministratore.");
    return lines.join('\n');
  }

  return 'Nessun pagamento richiesto.';
}

export function buildEmailTemplateContext({
  event,
  member,
  requirements = [],
  participation = null,
  siteUrl = '',
} = {}) {
  const memberName =
    collapseWhitespace(member?.full_name) || collapseWhitespace(member?.email) || 'Membro';
  const eventTitle = collapseWhitespace(event?.title) || 'Evento';
  const eventDescription =
    typeof event?.description === 'string' && event.description.trim()
      ? event.description.trim()
      : 'Nessuna descrizione inserita.';
  const eventDate = event?.event_date
    ? formatEmailEventDate(event.event_date, event.event_time)
    : 'Non specificata';
  const deadline = formatEmailDateTimeRome(event?.deadline);
  const requiredDocuments = formatRequiredDocumentsText(requirements);
  const missingItems = formatMissingItemsText(participation?.missingItems ?? []);
  const paymentInstructions = formatPaymentInstructionsText(event, memberName);
  const participationStatus = participation?.label || (participation?.confirmed ? 'Confermato' : 'Non confermato');
  const cleanSiteUrl = typeof siteUrl === 'string' && siteUrl.trim() ? siteUrl.trim() : '—';

  return {
    member_name: memberName,
    event_title: eventTitle,
    event_description: eventDescription,
    event_date: eventDate,
    deadline,
    required_documents: requiredDocuments,
    missing_items: missingItems,
    payment_instructions: paymentInstructions,
    participation_status: participationStatus,
    site_url: cleanSiteUrl,
  };
}

/**
 * Single-pass placeholder substitution. Unknown tokens are preserved verbatim and substituted
 * values containing {{...}} are never re-expanded recursively.
 */
export function renderEmailTemplate(template, context = {}) {
  if (typeof template !== 'string') return '';
  return template.replace(/\{\{([a-z0-9_]+)\}\}/g, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(context, key)) {
      return String(context[key] ?? '');
    }
    return match;
  });
}

export function buildSamplePreviewContext({
  event,
  requirements = [],
  siteUrl = '',
  confirmed = true,
} = {}) {
  const reqList = Array.isArray(requirements) ? requirements : [];
  const firstRequired = reqList.find((r) => r?.is_required !== false);
  const sampleMissingItems = confirmed
    ? []
    : [
        firstRequired
          ? `Documento obbligatorio mancante: ${firstRequired.name}`
          : 'Documento obbligatorio mancante: Modulo firmato',
        ...(event?.payment_enabled ? ['Pagamento non ancora effettuato'] : []),
      ];

  return buildEmailTemplateContext({
    event,
    member: { full_name: 'Mario Rossi', email: 'mario.rossi@esempio.it' },
    requirements: reqList,
    participation: {
      confirmed: Boolean(confirmed),
      status: confirmed ? 'confermato' : 'non_confermato',
      label: confirmed ? 'Confermato' : 'Non confermato',
      missingItems: sampleMissingItems,
    },
    siteUrl,
  });
}
