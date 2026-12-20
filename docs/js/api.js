import { CONFIG } from '../config.js';
import {
  DEFAULT_FOLLOWUP_OFFSET_HOURS,
  computeRealignedSendAt,
  validateEventEmailDrafts,
} from './email-templates.js';
import { isDocumentSatisfied } from './participation.js';
import { getSupabase } from './supabase.js';
import { buildStoragePath, normalizeEmail, validateEventForm, validateUploadFile } from './utils.js';

const EVENT_COLS =
  'id, title, description, deadline, event_date, event_time, payment_enabled, payment_method, payment_amount_cents, payment_currency, payment_paypal_handle, payment_iban_holder, payment_iban, payment_reference_prefix, is_archived, created_by, created_at, updated_at';
const EVENT_MEMBER_COLS =
  'event_id, member_id, assigned_at, participation_response, participation_responded_at';
const DOC_REQUIREMENT_COLS = 'id, event_id, name, is_required, sort_order, created_at';
const DOC_UPLOAD_COLS =
  'id, requirement_id, event_id, member_id, file_path, file_name, mime_type, file_size_bytes, status, review_note, reviewed_by, reviewed_at, uploaded_at, updated_at';
const PAYMENT_COLS =
  'id, event_id, member_id, method, amount_cents, currency, status, member_marked_pending_at, marked_by, marked_at, note, created_at, updated_at';
const EVENT_EMAIL_COLS =
  'id, event_id, email_type, enabled, send_at, status, subject, body_text, body_unconfirmed_text, sent_at, sending_started_at, last_error, retry_count, next_retry_at, created_at, updated_at';
const EVENT_EMAIL_LOG_COLS =
  'id, event_email_id, event_id, member_id, email_type, recipient_email, recipient_name, participation_status, status, is_manual_resend, attempt_number, error_message, sent_at, created_at';

export const GMAIL_DAILY_SAFE_LIMIT = 450;

export async function signIn(email, password) {
  const supabase = getSupabase();
  const { data, error } = await supabase.auth.signInWithPassword({
    email: normalizeEmail(email),
    password,
  });
  if (error) throw error;
  return data;
}

export async function signOut() {
  const supabase = getSupabase();
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}

export async function getSession() {
  const supabase = getSupabase();
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  return data?.session ?? null;
}

export async function getOwnProfile(userId) {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('profiles')
    .select('id, email, full_name, role, is_active, created_at')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw error;
  return data ?? null;
}

export async function listMembers() {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('profiles')
    .select('id, email, full_name, role, is_active, created_at')
    .order('full_name', { ascending: true });
  if (error) throw error;
  return data ?? [];
}

function mapServerMessage(raw, fallback) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return fallback;
  if (/already exists|already been registered|duplicate key/i.test(text)) {
    return 'Esiste già un membro registrato con questa email.';
  }
  if (/member not found/i.test(text)) {
    return 'Membro non trovato.';
  }
  if (/only student accounts can be assigned to events/i.test(text)) {
    return 'Solo gli account Studente possono essere assegnati agli eventi.';
  }
  if (/cannot change role to teacher while student is assigned to events/i.test(text)) {
    return 'Impossibile cambiare ruolo in Docente mentre lo studente risulta assegnato a uno o più eventi.';
  }
  if (/participation cannot be changed for archived events/i.test(text)) {
    return 'La partecipazione non può essere modificata per gli eventi archiviati.';
  }
  if (/students may only set participation to attending or not_attending/i.test(text)) {
    return 'Seleziona Partecipo oppure Non partecipo.';
  }
  if (/forbidden.*admin/i.test(text) || /target account is not a member/i.test(text)) {
    return 'Operazione non consentita su questo account.';
  }
  if (/approved or paper-delivered documents cannot be modified/i.test(text)) {
    return 'I documenti approvati o consegnati in forma cartacea non possono essere modificati.';
  }
  if (/approved documents cannot be modified/i.test(text)) {
    return 'I documenti già approvati non possono essere modificati.';
  }
  if (/only admin can mark documents as paper delivered/i.test(text)) {
    return "Solo l'amministratore può segnare un documento come consegnato in forma cartacea.";
  }
  if (/forbidden payment status transition/i.test(text)) {
    return 'Cambio di stato del pagamento non consentito.';
  }
  if (/sent emails cannot be modified/i.test(text)) {
    return 'Le email già inviate non possono più essere modificate.';
  }
  if (/email is currently being sent/i.test(text)) {
    return 'Invio in corso per questa email: attendi il completamento prima di modificarla.';
  }
  if (/only backend sender can set sending or sent status/i.test(text)) {
    return "Lo stato dell'invio può essere aggiornato solo dal server.";
  }
  return text;
}

export async function callAdminMembers(action, payload = {}) {
  const session = await getSession();
  if (!session?.access_token) {
    const err = new Error('La sessione è scaduta. Effettua nuovamente l’accesso.');
    err.status = 401;
    throw err;
  }

  const baseUrl = CONFIG.SUPABASE_URL.trim().replace(/\/+$/, '');
  const response = await fetch(`${baseUrl}/functions/v1/admin-members`, {
    method: 'POST',
    headers: {
      apikey: CONFIG.SUPABASE_PUBLIC_KEY.trim(),
      Authorization: `Bearer ${session.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ...payload,
      action,
    }),
  });

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const rawMessage =
      data?.error_description ||
      data?.error ||
      data?.message ||
      data?.msg ||
      '';
    const message = mapServerMessage(rawMessage, `Richiesta non riuscita (HTTP ${response.status}).`);
    const err = new Error(message);
    err.status = response.status;
    err.data = data;
    throw err;
  }

  return data ?? {};
}

export async function callSendEventEmails(action, payload = {}) {
  const session = await getSession();
  if (!session?.access_token) {
    const err = new Error('La sessione è scaduta. Effettua nuovamente l’accesso.');
    err.status = 401;
    throw err;
  }

  const baseUrl = CONFIG.SUPABASE_URL.trim().replace(/\/+$/, '');
  const response = await fetch(`${baseUrl}/functions/v1/send-event-emails`, {
    method: 'POST',
    headers: {
      apikey: CONFIG.SUPABASE_PUBLIC_KEY.trim(),
      Authorization: `Bearer ${session.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ...payload,
      action,
    }),
  });

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const rawMessage =
      data?.error_description ||
      data?.error ||
      data?.message ||
      data?.msg ||
      '';
    const message = mapServerMessage(rawMessage, `Richiesta email non riuscita (HTTP ${response.status}).`);
    const err = new Error(message);
    err.status = response.status;
    err.data = data;
    throw err;
  }

  return data ?? {};
}

function groupByEventId(rows) {
  const map = new Map();
  for (const row of rows ?? []) {
    let bucket = map.get(row.event_id);
    if (!bucket) {
      bucket = [];
      map.set(row.event_id, bucket);
    }
    bucket.push(row);
  }
  return map;
}

function summarizeEventsList(events, eventMembers, requirements, uploads, payments) {
  const membersByEvent = groupByEventId(eventMembers);
  const reqsByEvent = groupByEventId(requirements);
  const uploadsByEvent = groupByEventId(uploads);
  const paymentsByEvent = groupByEventId(payments);

  return (events ?? []).map((ev) => {
    const evMembers = membersByEvent.get(ev.id) ?? [];
    const reqs = reqsByEvent.get(ev.id) ?? [];
    const evUploads = uploadsByEvent.get(ev.id) ?? [];
    const evPayments = paymentsByEvent.get(ev.id) ?? [];

    const declinedMemberIds = new Set();
    let attendingCount = 0;
    let notAttendingCount = 0;
    let pendingResponseCount = 0;
    for (const em of evMembers) {
      const resp = em.participation_response || 'pending';
      if (resp === 'attending') {
        attendingCount += 1;
      } else if (resp === 'not_attending') {
        notAttendingCount += 1;
        declinedMemberIds.add(em.member_id);
      } else {
        pendingResponseCount += 1;
      }
    }

    let requiredCount = 0;
    for (const req of reqs) {
      if (req.is_required) requiredCount += 1;
    }

    let pendingReviewCount = 0;
    let satisfiedUploadsCount = 0;
    let paperDeliveredCount = 0;
    for (const upload of evUploads) {
      if (upload.status === 'uploaded') pendingReviewCount += 1;
      if (upload.status === 'paper_delivered') paperDeliveredCount += 1;
      if (isDocumentSatisfied(upload)) satisfiedUploadsCount += 1;
    }

    let paidCount = 0;
    let pendingPaymentCount = 0;
    let unpaidCount = 0;
    for (const payment of evPayments) {
      if (payment.status === 'paid') {
        paidCount += 1;
      } else if (!declinedMemberIds.has(payment.member_id)) {
        unpaidCount += 1;
        if (payment.status === 'pending') {
          pendingPaymentCount += 1;
        }
      }
    }

    return {
      ...ev,
      assignedCount: evMembers.length,
      attendingCount,
      notAttendingCount,
      pendingResponseCount,
      reqCount: reqs.length,
      requiredCount,
      uploadsCount: evUploads.length,
      satisfiedUploadsCount,
      paperDeliveredCount,
      pendingReviewCount,
      paidCount,
      pendingPaymentCount,
      unpaidCount,
    };
  });
}

export async function listAdminEvents() {
  const supabase = getSupabase();

  const [eventsRes, membersRes, reqsRes, uploadsRes, paymentsRes] = await Promise.all([
    supabase.from('events').select(EVENT_COLS).order('deadline', { ascending: true }),
    supabase.from('event_members').select('event_id, member_id, participation_response'),
    supabase.from('document_requirements').select('id, event_id, is_required'),
    supabase.from('document_uploads').select('id, event_id, status'),
    supabase.from('payments').select('id, event_id, member_id, status'),
  ]);

  if (eventsRes.error) throw eventsRes.error;
  if (membersRes.error) throw membersRes.error;
  if (reqsRes.error) throw reqsRes.error;
  if (uploadsRes.error) throw uploadsRes.error;
  if (paymentsRes.error) throw paymentsRes.error;

  return summarizeEventsList(
    eventsRes.data,
    membersRes.data,
    reqsRes.data,
    uploadsRes.data,
    paymentsRes.data,
  );
}

export async function listTeacherEvents() {
  const supabase = getSupabase();

  const [eventsRes, membersRes, reqsRes, uploadsRes, paymentsRes] = await Promise.all([
    supabase.from('events').select(EVENT_COLS).order('deadline', { ascending: true }),
    supabase.from('event_members').select('event_id, member_id, participation_response'),
    supabase.from('document_requirements').select('id, event_id, is_required'),
    supabase.from('document_uploads').select('id, event_id, status'),
    supabase.from('payments').select('id, event_id, member_id, status'),
  ]);

  if (eventsRes.error) throw eventsRes.error;
  if (membersRes.error) throw membersRes.error;
  if (reqsRes.error) throw reqsRes.error;
  if (uploadsRes.error) throw uploadsRes.error;
  if (paymentsRes.error) throw paymentsRes.error;

  return summarizeEventsList(
    eventsRes.data,
    membersRes.data,
    reqsRes.data,
    uploadsRes.data,
    paymentsRes.data,
  );
}

export async function getTeacherEventDetail(eventId) {
  const cleanId = typeof eventId === 'string' ? eventId.trim() : '';
  if (!cleanId) {
    throw new Error("ID dell'evento obbligatorio.");
  }

  const supabase = getSupabase();

  const [eventRes, eventMembersRes, reqsRes, uploadsRes, paymentsRes, studentsRes] =
    await Promise.all([
      supabase.from('events').select(EVENT_COLS).eq('id', cleanId).maybeSingle(),
      supabase.from('event_members').select(EVENT_MEMBER_COLS).eq('event_id', cleanId),
      supabase
        .from('document_requirements')
        .select(DOC_REQUIREMENT_COLS)
        .eq('event_id', cleanId)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: true }),
      supabase.from('document_uploads').select(DOC_UPLOAD_COLS).eq('event_id', cleanId),
      supabase.from('payments').select(PAYMENT_COLS).eq('event_id', cleanId),
      supabase
        .from('profiles')
        .select('id, email, full_name, role, is_active, created_at')
        .eq('role', 'member')
        .order('full_name', { ascending: true }),
    ]);

  if (eventRes.error) throw eventRes.error;
  if (eventMembersRes.error) throw eventMembersRes.error;
  if (reqsRes.error) throw reqsRes.error;
  if (uploadsRes.error) throw uploadsRes.error;
  if (paymentsRes.error) throw paymentsRes.error;
  if (studentsRes.error) throw studentsRes.error;

  if (!eventRes.data) {
    return null;
  }

  return {
    event: eventRes.data,
    eventMembers: eventMembersRes.data ?? [],
    requirements: reqsRes.data ?? [],
    uploads: uploadsRes.data ?? [],
    payments: paymentsRes.data ?? [],
    students: studentsRes.data ?? [],
  };
}

export async function getAdminEventDetail(eventId) {
  const cleanId = typeof eventId === 'string' ? eventId.trim() : '';
  if (!cleanId) {
    throw new Error("ID dell'evento obbligatorio.");
  }

  const supabase = getSupabase();

  const since24hIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const [
    eventRes,
    eventMembersRes,
    reqsRes,
    uploadsRes,
    paymentsRes,
    members,
    eventEmailsRes,
    emailLogsRes,
    quotaRes,
  ] = await Promise.all([
    supabase.from('events').select(EVENT_COLS).eq('id', cleanId).maybeSingle(),
    supabase.from('event_members').select(EVENT_MEMBER_COLS).eq('event_id', cleanId),
    supabase
      .from('document_requirements')
      .select(DOC_REQUIREMENT_COLS)
      .eq('event_id', cleanId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true }),
    supabase.from('document_uploads').select(DOC_UPLOAD_COLS).eq('event_id', cleanId),
    supabase.from('payments').select(PAYMENT_COLS).eq('event_id', cleanId),
    listMembers(),
    supabase.from('event_emails').select(EVENT_EMAIL_COLS).eq('event_id', cleanId),
    supabase
      .from('event_email_logs')
      .select(EVENT_EMAIL_LOG_COLS)
      .eq('event_id', cleanId)
      .order('created_at', { ascending: false })
      .limit(200),
    supabase
      .from('event_email_logs')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'sent')
      .gte('sent_at', since24hIso),
  ]);

  if (eventRes.error) throw eventRes.error;
  if (eventMembersRes.error) throw eventMembersRes.error;
  if (reqsRes.error) throw reqsRes.error;
  if (uploadsRes.error) throw uploadsRes.error;
  if (paymentsRes.error) throw paymentsRes.error;
  if (eventEmailsRes.error) throw eventEmailsRes.error;
  if (emailLogsRes.error) throw emailLogsRes.error;
  if (quotaRes.error) throw quotaRes.error;

  if (!eventRes.data) {
    return null;
  }

  return {
    event: eventRes.data,
    eventMembers: eventMembersRes.data ?? [],
    requirements: reqsRes.data ?? [],
    uploads: uploadsRes.data ?? [],
    payments: paymentsRes.data ?? [],
    members,
    eventEmails: eventEmailsRes.data ?? [],
    emailLogs: emailLogsRes.data ?? [],
    sentLast24hCount: Number.isInteger(quotaRes.count) ? quotaRes.count : 0,
  };
}

function buildEventDbRow(norm) {
  const usesPaypal = norm.paymentEnabled && (norm.paymentMethod === 'paypal' || norm.paymentMethod === 'all');
  const usesIban = norm.paymentEnabled && (norm.paymentMethod === 'iban' || norm.paymentMethod === 'all');
  const usesReference =
    norm.paymentEnabled &&
    (norm.paymentMethod === 'paypal' ||
      norm.paymentMethod === 'iban' ||
      (norm.paymentMethod === 'all' && Boolean(norm.paypalHandle || norm.iban)));

  return {
    title: norm.title,
    description: norm.description,
    deadline: norm.deadline,
    event_date: norm.eventDate,
    event_time: norm.eventTime,
    payment_enabled: norm.paymentEnabled,
    payment_method: norm.paymentEnabled ? norm.paymentMethod : null,
    payment_amount_cents: norm.paymentEnabled ? norm.amountCents : null,
    payment_currency: norm.paymentEnabled ? norm.currency : 'EUR',
    payment_paypal_handle: usesPaypal ? norm.paypalHandle : null,
    payment_iban_holder: usesIban ? norm.ibanHolder : null,
    payment_iban: usesIban ? norm.iban : null,
    payment_reference_prefix: usesReference ? norm.paymentReferencePrefix : null,
  };
}

export async function saveEvent(payload) {
  const validation = validateEventForm(payload);
  if (!validation.ok) {
    const firstError =
      Object.values(validation.errors)[0] || "Controlla i campi del modulo dell'evento.";
    const err = new Error(firstError);
    err.validationErrors = validation.errors;
    err.needsEventDateConfirmation = Boolean(validation.needsEventDateConfirmation);
    throw err;
  }

  const norm = validation.normalized;
  const eventId = typeof payload?.id === 'string' && payload.id.trim() ? payload.id.trim() : null;
  const hasEmailDrafts = !eventId && payload?.emailConfigs !== undefined && payload?.emailConfigs !== null;
  const emailValidation = hasEmailDrafts
    ? validateEventEmailDrafts(payload.emailConfigs, { deadlineIso: norm.deadline })
    : null;

  if (emailValidation && !emailValidation.ok) {
    const firstEmailErr =
      Object.values(emailValidation.errors)[0] ||
      'Controlla i campi delle email automatiche.';
    const err = new Error(firstEmailErr);
    err.validationErrors = emailValidation.errors;
    throw err;
  }

  const supabase = getSupabase();

  let targetMemberIds = norm.memberIds;
  if (norm.assignedAll) {
    const members = await listMembers();
    targetMemberIds = members
      .filter((m) => m.role === 'member' && m.is_active === true)
      .map((m) => m.id);
  }

  const eventDbRow = buildEventDbRow(norm);

  if (!eventId) {
    const insertRow = payload?.createdBy
      ? { ...eventDbRow, created_by: payload.createdBy }
      : eventDbRow;

    const { data: savedEvent, error: insertError } = await supabase
      .from('events')
      .insert(insertRow)
      .select(EVENT_COLS)
      .single();
    if (insertError) throw insertError;

    let creationEmailRow = null;
    try {
      if (targetMemberIds.length > 0) {
        const { error: membersError } = await supabase.from('event_members').insert(
          targetMemberIds.map((memberId) => ({
            event_id: savedEvent.id,
            member_id: memberId,
          })),
        );
        if (membersError) throw membersError;
      }

      if (norm.requirements.length > 0) {
        const { error: reqsError } = await supabase.from('document_requirements').insert(
          norm.requirements.map((req, index) => ({
            event_id: savedEvent.id,
            name: req.name,
            is_required: req.isRequired,
            sort_order: index,
          })),
        );
        if (reqsError) throw reqsError;
      }

      const { data: seededEmails, error: seededEmailsError } = await supabase
        .from('event_emails')
        .select(EVENT_EMAIL_COLS)
        .eq('event_id', savedEvent.id);
      if (seededEmailsError) throw seededEmailsError;

      const emailByType = new Map((seededEmails ?? []).map((row) => [row.email_type, row]));
      creationEmailRow = emailByType.get('creation') ?? null;

      if (emailValidation) {
        for (const emailType of ['creation', 'deadline', 'followup']) {
          const targetRow = emailByType.get(emailType);
          if (!targetRow) {
            throw new Error(
              "Configurazione delle email automatiche mancante: verifica di aver applicato tutte le migrazioni SQL.",
            );
          }
          const draft = emailValidation.normalized[emailType];
          const { error: emailUpdErr } = await supabase
            .from('event_emails')
            .update({
              enabled: draft.enabled,
              send_at: draft.send_at,
              subject: draft.subject,
              body_text: draft.body_text,
              body_unconfirmed_text: draft.body_unconfirmed_text,
            })
            .eq('id', targetRow.id);
          if (emailUpdErr) throw emailUpdErr;
        }
      }
    } catch (childErr) {
      try {
        await supabase.from('events').delete().eq('id', savedEvent.id);
      } catch {
        // Ignore rollback cleanup failure and surface original error.
      }
      throw childErr;
    }

    const sendCreationEmailNow = emailValidation
      ? emailValidation.normalized.creation.enabled &&
        emailValidation.normalized.creation.sendImmediately
      : payload?.sendCreationEmailNow !== false;

    let creationEmailResult = null;
    let creationEmailWarning = null;

    if (creationEmailRow) {
      if (!emailValidation && !sendCreationEmailNow) {
        const { error: disableErr } = await supabase
          .from('event_emails')
          .update({ enabled: false })
          .eq('id', creationEmailRow.id);
        if (disableErr) {
          creationEmailWarning =
            "Evento creato, ma non è stato possibile disattivare l'email di creazione automatica.";
        }
      } else if (sendCreationEmailNow) {
        try {
          const sendRes = await callSendEventEmails('send_now', {
            event_email_id: creationEmailRow.id,
          });
          creationEmailResult = sendRes?.result ?? sendRes ?? null;
        } catch (emailErr) {
          creationEmailWarning = `Evento creato, ma l'invio immediato dell'email di creazione non è riuscito: ${
            emailErr?.message || 'verifica la configurazione SMTP'
          }`;
        }
      }
    }

    return {
      ...savedEvent,
      creationEmailResult,
      creationEmailWarning,
    };
  }

  const { data: savedEvent, error: updateError } = await supabase
    .from('events')
    .update(eventDbRow)
    .eq('id', eventId)
    .select(EVENT_COLS)
    .single();
  if (updateError) throw updateError;

  const [existingMembersRes, existingReqsRes] = await Promise.all([
    supabase.from('event_members').select('member_id').eq('event_id', eventId),
    supabase
      .from('document_requirements')
      .select('id, name, is_required, sort_order')
      .eq('event_id', eventId),
  ]);

  if (existingMembersRes.error) throw existingMembersRes.error;
  if (existingReqsRes.error) throw existingReqsRes.error;

  const existingMemberSet = new Set((existingMembersRes.data ?? []).map((r) => r.member_id));
  const targetMemberSet = new Set(targetMemberIds);
  const removedMemberIds = [...existingMemberSet].filter((id) => !targetMemberSet.has(id));
  const addedMemberIds = targetMemberIds.filter((id) => !existingMemberSet.has(id));

  if (removedMemberIds.length > 0) {
    const { error: delMembersErr } = await supabase
      .from('event_members')
      .delete()
      .eq('event_id', eventId)
      .in('member_id', removedMemberIds);
    if (delMembersErr) throw delMembersErr;
  }

  if (addedMemberIds.length > 0) {
    const { error: addMembersErr } = await supabase.from('event_members').insert(
      addedMemberIds.map((memberId) => ({
        event_id: eventId,
        member_id: memberId,
      })),
    );
    if (addMembersErr) throw addMembersErr;
  }

  const existingReqMap = new Map((existingReqsRes.data ?? []).map((r) => [r.id, r]));
  const keptReqIds = new Set();
  const toUpdateReqs = [];
  const toInsertReqs = [];

  norm.requirements.forEach((req, index) => {
    if (req.id && existingReqMap.has(req.id)) {
      keptReqIds.add(req.id);
      const prev = existingReqMap.get(req.id);
      if (
        prev.name !== req.name ||
        prev.is_required !== req.isRequired ||
        prev.sort_order !== index
      ) {
        toUpdateReqs.push({
          id: req.id,
          name: req.name,
          is_required: req.isRequired,
          sort_order: index,
        });
      }
    } else {
      toInsertReqs.push({
        event_id: eventId,
        name: req.name,
        is_required: req.isRequired,
        sort_order: index,
      });
    }
  });

  const removedReqIds = [...existingReqMap.keys()].filter((id) => !keptReqIds.has(id));

  if (removedReqIds.length > 0) {
    const { error: delReqsErr } = await supabase
      .from('document_requirements')
      .delete()
      .eq('event_id', eventId)
      .in('id', removedReqIds);
    if (delReqsErr) throw delReqsErr;
  }

  if (toUpdateReqs.length > 0) {
    const updateResults = await Promise.all(
      toUpdateReqs.map((req) =>
        supabase
          .from('document_requirements')
          .update({
            name: req.name,
            is_required: req.is_required,
            sort_order: req.sort_order,
          })
          .eq('id', req.id)
          .eq('event_id', eventId),
      ),
    );
    for (const res of updateResults) {
      if (res.error) throw res.error;
    }
  }

  if (toInsertReqs.length > 0) {
    const { error: insReqsErr } = await supabase
      .from('document_requirements')
      .insert(toInsertReqs);
    if (insReqsErr) throw insReqsErr;
  }

  if (
    payload?.realignScheduledEmails === true &&
    payload?.previousDeadline &&
    savedEvent?.deadline
  ) {
    await realignScheduledEventEmails(eventId, {
      oldDeadline: payload.previousDeadline,
      newDeadline: savedEvent.deadline,
    });
  }

  return savedEvent;
}

export async function updateEventEmail(emailId, updates = {}) {
  const cleanId = typeof emailId === 'string' ? emailId.trim() : '';
  if (!cleanId) {
    throw new Error("ID dell'email obbligatorio.");
  }

  const subject = typeof updates.subject === 'string' ? updates.subject.trim() : '';
  if (!subject || subject.length > 200) {
    throw new Error("L'oggetto dell'email deve contenere tra 1 e 200 caratteri.");
  }

  const bodyText = typeof updates.body_text === 'string' ? updates.body_text.trim() : '';
  if (!bodyText || bodyText.length > 10000) {
    throw new Error("Il testo dell'email deve contenere tra 1 e 10000 caratteri.");
  }

  const hasVariants = updates.email_type === 'deadline' || updates.email_type === 'followup';
  let bodyUnconfirmedText = null;
  if (hasVariants) {
    bodyUnconfirmedText =
      typeof updates.body_unconfirmed_text === 'string'
        ? updates.body_unconfirmed_text.trim()
        : '';
    if (!bodyUnconfirmedText || bodyUnconfirmedText.length > 10000) {
      throw new Error(
        'Il testo per i membri "Non confermato" deve contenere tra 1 e 10000 caratteri.',
      );
    }
  }

  const sendAtDate = new Date(updates.send_at);
  if (!updates.send_at || Number.isNaN(sendAtDate.getTime())) {
    throw new Error("Data e ora di invio programmato dell'email non valide.");
  }

  const patch = {
    enabled: Boolean(updates.enabled),
    send_at: sendAtDate.toISOString(),
    subject,
    body_text: bodyText,
    body_unconfirmed_text: hasVariants ? bodyUnconfirmedText : null,
  };

  if (updates.currentStatus === 'failed') {
    patch.status = 'scheduled';
    patch.retry_count = 0;
    patch.last_error = null;
    patch.next_retry_at = null;
  }

  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('event_emails')
    .update(patch)
    .eq('id', cleanId)
    .select(EVENT_EMAIL_COLS)
    .single();

  if (error) {
    throw new Error(
      mapServerMessage(error.message, "Impossibile aggiornare le impostazioni dell'email."),
    );
  }
  return data;
}

export async function realignScheduledEventEmails(eventId, { oldDeadline, newDeadline } = {}) {
  const cleanId = typeof eventId === 'string' ? eventId.trim() : '';
  if (!cleanId || !newDeadline) return [];

  const supabase = getSupabase();
  const { data: rows, error } = await supabase
    .from('event_emails')
    .select(EVENT_EMAIL_COLS)
    .eq('event_id', cleanId)
    .in('email_type', ['deadline', 'followup'])
    .in('status', ['scheduled', 'failed']);

  if (error) throw error;
  if (!rows || rows.length === 0) return [];

  const newDeadlineMs = new Date(newDeadline).getTime();
  if (!Number.isFinite(newDeadlineMs)) return [];

  const updatedRows = await Promise.all(
    rows.map(async (row) => {
      const shiftedIso =
        computeRealignedSendAt({
          oldDeadlineIso: oldDeadline,
          newDeadlineIso: newDeadline,
          currentSendAtIso: row.send_at,
        }) ||
        new Date(
          newDeadlineMs +
            (row.email_type === 'followup' ? DEFAULT_FOLLOWUP_OFFSET_HOURS * 3600 * 1000 : 0),
        ).toISOString();

      const patch = {
        send_at: shiftedIso,
        ...(row.status === 'failed'
          ? { status: 'scheduled', retry_count: 0, last_error: null, next_retry_at: null }
          : {}),
      };

      const { data: updated, error: updErr } = await supabase
        .from('event_emails')
        .update(patch)
        .eq('id', row.id)
        .select(EVENT_EMAIL_COLS)
        .single();
      if (updErr) throw updErr;
      return updated;
    }),
  );

  return updatedRows;
}

export async function setEventArchived(eventId, isArchived) {
  const cleanId = typeof eventId === 'string' ? eventId.trim() : '';
  if (!cleanId) {
    throw new Error("ID dell'evento obbligatorio.");
  }
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('events')
    .update({ is_archived: Boolean(isArchived) })
    .eq('id', cleanId)
    .select(EVENT_COLS)
    .single();
  if (error) throw error;
  return data;
}

export async function getAdminStorageSummary() {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('admin_storage_summary');
  if (error) throw error;

  const row = Array.isArray(data) ? (data[0] ?? null) : (data ?? null);
  const fileCount = Number(row?.file_count ?? row?.fileCount ?? 0);
  const totalBytes = Number(row?.total_bytes ?? row?.totalBytes ?? 0);

  return {
    fileCount: Number.isFinite(fileCount) && fileCount >= 0 ? fileCount : 0,
    totalBytes: Number.isFinite(totalBytes) && totalBytes >= 0 ? totalBytes : 0,
  };
}

export async function listMemberEvents(memberId) {
  const cleanMemberId = typeof memberId === 'string' ? memberId.trim() : '';
  if (!cleanMemberId) {
    throw new Error('ID del membro obbligatorio.');
  }

  const supabase = getSupabase();

  const { data: memberLinks, error: linksError } = await supabase
    .from('event_members')
    .select(EVENT_MEMBER_COLS)
    .eq('member_id', cleanMemberId);

  if (linksError) throw linksError;

  const eventIds = [...new Set((memberLinks ?? []).map((row) => row.event_id).filter(Boolean))];
  if (eventIds.length === 0) {
    return [];
  }

  const [eventsRes, reqsRes, uploadsRes, paymentsRes] = await Promise.all([
    supabase
      .from('events')
      .select(EVENT_COLS)
      .in('id', eventIds)
      .order('deadline', { ascending: true }),
    supabase
      .from('document_requirements')
      .select(DOC_REQUIREMENT_COLS)
      .in('event_id', eventIds)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true }),
    supabase
      .from('document_uploads')
      .select(DOC_UPLOAD_COLS)
      .eq('member_id', cleanMemberId)
      .in('event_id', eventIds),
    supabase
      .from('payments')
      .select(PAYMENT_COLS)
      .eq('member_id', cleanMemberId)
      .in('event_id', eventIds),
  ]);

  if (eventsRes.error) throw eventsRes.error;
  if (reqsRes.error) throw reqsRes.error;
  if (uploadsRes.error) throw uploadsRes.error;
  if (paymentsRes.error) throw paymentsRes.error;

  const reqsByEvent = groupByEventId(reqsRes.data);
  const uploadsByEvent = groupByEventId(uploadsRes.data);
  const paymentByEvent = new Map((paymentsRes.data ?? []).map((p) => [p.event_id, p]));
  const linkByEvent = new Map((memberLinks ?? []).map((row) => [row.event_id, row]));

  return (eventsRes.data ?? []).map((ev) => {
    const requirements = [...(reqsByEvent.get(ev.id) ?? [])].sort(
      (a, b) =>
        (a.sort_order ?? 0) - (b.sort_order ?? 0) ||
        String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')),
    );
    const uploads = uploadsByEvent.get(ev.id) ?? [];
    const uploadByReqId = new Map(uploads.map((upload) => [upload.requirement_id, upload]));
    const link = linkByEvent.get(ev.id) ?? null;

    return {
      ...ev,
      participationResponse: link?.participation_response || 'pending',
      participationRespondedAt: link?.participation_responded_at || null,
      requirements,
      uploads,
      uploadByReqId,
      payment: paymentByEvent.get(ev.id) ?? null,
    };
  });
}

export async function updateMemberParticipation({ eventId, memberId, response } = {}) {
  const cleanEventId = typeof eventId === 'string' ? eventId.trim() : '';
  const cleanMemberId = typeof memberId === 'string' ? memberId.trim() : '';
  const cleanResponse = typeof response === 'string' ? response.trim().toLowerCase() : '';

  if (!cleanEventId || !cleanMemberId) {
    throw new Error('Evento e studente sono obbligatori.');
  }
  if (cleanResponse !== 'attending' && cleanResponse !== 'not_attending') {
    throw new Error("La scelta di partecipazione deve essere 'attending' o 'not_attending'.");
  }

  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('event_members')
    .update({ participation_response: cleanResponse })
    .eq('event_id', cleanEventId)
    .eq('member_id', cleanMemberId)
    .select(EVENT_MEMBER_COLS)
    .single();

  if (error) {
    throw new Error(
      mapServerMessage(error.message, 'Impossibile salvare la tua partecipazione.'),
    );
  }
  return data;
}

export async function uploadMemberDocument({
  eventId,
  memberId,
  requirementId,
  file,
  previousFilePath = null,
} = {}) {
  const cleanEventId = typeof eventId === 'string' ? eventId.trim() : '';
  const cleanMemberId = typeof memberId === 'string' ? memberId.trim() : '';
  const cleanRequirementId = typeof requirementId === 'string' ? requirementId.trim() : '';

  const validation = validateUploadFile(
    file,
    CONFIG.MAX_FILE_SIZE_BYTES,
    CONFIG.ALLOWED_MIME_TYPES,
  );
  if (!validation.ok) {
    throw new Error(validation.error || 'Seleziona un file PDF, JPG o PNG valido.');
  }

  const mimeType = file.type.trim().toLowerCase();
  const rawName = typeof file.name === 'string' ? file.name.trim() : '';
  const fileName =
    (rawName || `documento.${validation.ext}`).slice(0, 255).trim() ||
    `documento.${validation.ext}`;

  const newPath = buildStoragePath(
    cleanEventId,
    cleanMemberId,
    cleanRequirementId,
    file.type,
    globalThis.crypto?.randomUUID?.(),
  );

  const supabase = getSupabase();

  const { error: uploadError } = await supabase.storage
    .from(CONFIG.STORAGE_BUCKET)
    .upload(newPath, file, {
      contentType: mimeType,
      upsert: false,
    });
  if (uploadError) throw uploadError;

  const { data: savedUpload, error: upsertError } = await supabase
    .from('document_uploads')
    .upsert(
      {
        event_id: cleanEventId,
        requirement_id: cleanRequirementId,
        member_id: cleanMemberId,
        file_path: newPath,
        file_name: fileName.slice(0, 255),
        mime_type: mimeType,
        file_size_bytes: file.size,
        status: 'uploaded',
        review_note: null,
        reviewed_by: null,
        reviewed_at: null,
      },
      { onConflict: 'requirement_id,member_id' },
    )
    .select(DOC_UPLOAD_COLS)
    .single();

  if (upsertError) {
    try {
      await supabase.storage.from(CONFIG.STORAGE_BUCKET).remove([newPath]);
    } catch {
      // Best-effort cleanup of newly uploaded object when DB upsert fails.
    }
    throw upsertError;
  }

  const cleanPreviousPath = typeof previousFilePath === 'string' ? previousFilePath.trim() : '';
  if (cleanPreviousPath && cleanPreviousPath !== newPath) {
    try {
      await supabase.storage.from(CONFIG.STORAGE_BUCKET).remove([cleanPreviousPath]);
    } catch {
      // Best-effort cleanup of replaced object so storage quota isn't wasted.
    }
  }

  return savedUpload;
}

export async function createDocumentSignedUrl(filePath) {
  const cleanPath = typeof filePath === 'string' ? filePath.trim() : '';
  if (!cleanPath) {
    throw new Error('Percorso del documento obbligatorio.');
  }

  const supabase = getSupabase();
  const { data, error } = await supabase.storage
    .from(CONFIG.STORAGE_BUCKET)
    .createSignedUrl(cleanPath, CONFIG.SIGNED_URL_TTL_SECONDS);

  if (error) throw error;
  if (!data?.signedUrl) {
    throw new Error('Impossibile generare il link temporaneo di download.');
  }
  return data.signedUrl;
}

export async function markDocumentPaperDelivered({
  eventId,
  memberId,
  requirementId,
  reviewNote = '',
  previousFilePath = null,
} = {}) {
  const cleanEventId = typeof eventId === 'string' ? eventId.trim() : '';
  const cleanMemberId = typeof memberId === 'string' ? memberId.trim() : '';
  const cleanRequirementId = typeof requirementId === 'string' ? requirementId.trim() : '';
  if (!cleanEventId || !cleanMemberId || !cleanRequirementId) {
    throw new Error('Evento, membro e documento richiesto sono obbligatori.');
  }

  const trimmedNote = typeof reviewNote === 'string' ? reviewNote.trim() : '';
  if (trimmedNote.length > 1000) {
    throw new Error('La nota di revisione non può superare 1000 caratteri.');
  }

  const supabase = getSupabase();
  const { data: savedUpload, error: upsertError } = await supabase
    .from('document_uploads')
    .upsert(
      {
        event_id: cleanEventId,
        requirement_id: cleanRequirementId,
        member_id: cleanMemberId,
        file_path: null,
        file_name: null,
        mime_type: null,
        file_size_bytes: null,
        status: 'paper_delivered',
        review_note: trimmedNote || null,
      },
      { onConflict: 'requirement_id,member_id' },
    )
    .select(DOC_UPLOAD_COLS)
    .single();

  if (upsertError) throw upsertError;

  const cleanPreviousPath = typeof previousFilePath === 'string' ? previousFilePath.trim() : '';
  if (cleanPreviousPath) {
    try {
      await supabase.storage.from(CONFIG.STORAGE_BUCKET).remove([cleanPreviousPath]);
    } catch {
      // Best-effort cleanup of replaced digital file so storage quota isn't wasted.
    }
  }

  return savedUpload;
}

export async function removePaperDeliveredDocument({ uploadId } = {}) {
  const cleanUploadId = typeof uploadId === 'string' ? uploadId.trim() : '';
  if (!cleanUploadId) {
    throw new Error('ID del caricamento obbligatorio.');
  }

  const supabase = getSupabase();
  const { error } = await supabase
    .from('document_uploads')
    .delete()
    .eq('id', cleanUploadId)
    .eq('status', 'paper_delivered');
  if (error) throw error;
}

export async function reviewDocumentUpload({ uploadId, status, reviewNote = '' } = {}) {
  const cleanUploadId = typeof uploadId === 'string' ? uploadId.trim() : '';
  if (!cleanUploadId) {
    throw new Error('ID del caricamento obbligatorio.');
  }
  if (status !== 'approved' && status !== 'rejected') {
    throw new Error("Lo stato della revisione deve essere 'approved' o 'rejected'.");
  }

  const trimmedNote = typeof reviewNote === 'string' ? reviewNote.trim() : '';
  if (trimmedNote.length > 1000) {
    throw new Error('La nota di revisione non può superare 1000 caratteri.');
  }

  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('document_uploads')
    .update({
      status,
      review_note: trimmedNote || null,
    })
    .eq('id', cleanUploadId)
    .select(DOC_UPLOAD_COLS)
    .single();

  if (error) throw error;
  return data;
}

function isStorageNotFoundError(err) {
  if (!err) return false;
  const status = Number(err.statusCode ?? err.status);
  if (status === 404) return true;
  const msg = String(err.message || err.error || '');
  return /not\s*found|no\s*such\s*object|does\s*not\s*exist/i.test(msg);
}

export async function deleteDocumentUpload({ uploadId, filePath = '' } = {}) {
  const cleanUploadId = typeof uploadId === 'string' ? uploadId.trim() : '';
  if (!cleanUploadId) {
    throw new Error('ID del caricamento obbligatorio.');
  }

  const supabase = getSupabase();
  const cleanPath = typeof filePath === 'string' ? filePath.trim() : '';

  if (cleanPath) {
    const { error: storageError } = await supabase.storage
      .from(CONFIG.STORAGE_BUCKET)
      .remove([cleanPath]);
    if (storageError && !isStorageNotFoundError(storageError)) {
      throw storageError;
    }
  }

  const { error: dbError } = await supabase
    .from('document_uploads')
    .delete()
    .eq('id', cleanUploadId);
  if (dbError) throw dbError;
}

const VALID_PAYMENT_STATUSES = new Set(['to_pay', 'pending', 'paid']);

export async function markPaymentPendingByMember(paymentId) {
  const cleanPaymentId = typeof paymentId === 'string' ? paymentId.trim() : '';
  if (!cleanPaymentId) {
    throw new Error('ID del pagamento obbligatorio.');
  }

  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('payments')
    .update({ status: 'pending' })
    .eq('id', cleanPaymentId)
    .select(PAYMENT_COLS)
    .single();

  if (error) throw error;
  return data;
}

export async function updatePaymentStatusByAdmin(paymentId, { status, note } = {}) {
  const cleanPaymentId = typeof paymentId === 'string' ? paymentId.trim() : '';
  if (!cleanPaymentId) {
    throw new Error('ID del pagamento obbligatorio.');
  }

  const cleanStatus = typeof status === 'string' ? status.trim() : '';
  if (!VALID_PAYMENT_STATUSES.has(cleanStatus)) {
    throw new Error("Lo stato del pagamento deve essere 'to_pay', 'pending' o 'paid'.");
  }

  let trimmedNote = '';
  if (note !== undefined && note !== null) {
    if (typeof note !== 'string') {
      throw new Error('La nota del pagamento deve essere testo.');
    }
    trimmedNote = note.trim();
    if (trimmedNote.length > 500) {
      throw new Error('La nota del pagamento non può superare 500 caratteri.');
    }
  }

  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('payments')
    .update({
      status: cleanStatus,
      ...(note !== undefined ? { note: trimmedNote || null } : {}),
    })
    .eq('id', cleanPaymentId)
    .select(PAYMENT_COLS)
    .single();

  if (error) throw error;
  return data;
}
