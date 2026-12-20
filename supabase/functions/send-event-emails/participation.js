export const SATISFIED_DOCUMENT_STATUSES = Object.freeze([
  'uploaded',
  'approved',
  'paper_delivered',
]);

export const PARTICIPATION_RESPONSES = Object.freeze([
  'pending',
  'attending',
  'not_attending',
]);

/**
 * Normalize a student participation response to one of 'pending', 'attending', 'not_attending'.
 */
export function normalizeParticipationResponse(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'attending' || value === 'not_attending') {
    return value;
  }
  return 'pending';
}

/**
 * Returns true when a document upload row satisfies its requirement
 * ('uploaded' awaiting review, 'approved', or 'paper_delivered').
 */
export function isDocumentSatisfied(upload) {
  return Boolean(
    upload &&
      typeof upload === 'object' &&
      SATISFIED_DOCUMENT_STATUSES.includes(upload.status),
  );
}

/**
 * Canonical participation rule (single source of truth):
 * - If student declined ('not_attending') -> 'non_partecipa' (never confirmed).
 * - Otherwise a student is 'confermato' iff response is 'attending' AND every must-have
 *   document is satisfied ('uploaded', 'approved', or 'paper_delivered') AND payment
 *   (if enabled) is 'paid'. Optional documents never affect participation.
 */
export function evaluateMemberParticipation({
  event,
  requirements = [],
  uploads = [],
  uploadByReqId = null,
  payment = null,
  participationResponse = 'attending',
} = {}) {
  const response = normalizeParticipationResponse(participationResponse);
  const paymentEnabled = Boolean(event?.payment_enabled);
  const paymentStatus = paymentEnabled ? payment?.status || 'to_pay' : null;

  if (response === 'not_attending') {
    return {
      status: 'non_partecipa',
      label: 'Non partecipa',
      confirmed: false,
      declined: true,
      response,
      missingDocuments: [],
      paymentMissing: false,
      paymentStatus,
      missingItems: ['Hai indicato che non parteciperai a questo evento.'],
    };
  }

  const reqList = Array.isArray(requirements) ? requirements : [];
  let lookup = uploadByReqId instanceof Map ? uploadByReqId : null;
  if (!lookup) {
    lookup = new Map();
    if (Array.isArray(uploads)) {
      for (const upload of uploads) {
        if (upload?.requirement_id) {
          lookup.set(upload.requirement_id, upload);
        }
      }
    }
  }

  const missingDocuments = [];
  const missingItems = [];

  if (response === 'pending') {
    missingItems.push('Adesione all’evento non ancora confermata (clicca su «Partecipo» sul portale)');
  }

  for (const req of reqList) {
    if (!req?.is_required) continue;
    const upload = lookup.get(req.id) ?? null;
    if (isDocumentSatisfied(upload)) continue;

    if (upload?.status === 'rejected') {
      const label = `Documento "${req.name}" rifiutato (da ricaricare)`;
      missingDocuments.push({ id: req.id, name: req.name, reason: 'rejected', label });
      missingItems.push(label);
    } else {
      const label = `Documento obbligatorio mancante: ${req.name}`;
      missingDocuments.push({ id: req.id, name: req.name, reason: 'missing', label });
      missingItems.push(label);
    }
  }

  const paymentMissing = paymentEnabled && paymentStatus !== 'paid';

  if (paymentMissing) {
    missingItems.push(
      paymentStatus === 'pending'
        ? 'Pagamento in attesa di conferma da parte dell’amministratore'
        : 'Pagamento non ancora effettuato',
    );
  }

  const confirmed = response === 'attending' && missingDocuments.length === 0 && !paymentMissing;

  return {
    status: confirmed ? 'confermato' : 'non_confermato',
    label: confirmed ? 'Confermato' : 'Non confermato',
    confirmed,
    declined: false,
    response,
    missingDocuments,
    paymentMissing,
    paymentStatus,
    missingItems,
  };
}
