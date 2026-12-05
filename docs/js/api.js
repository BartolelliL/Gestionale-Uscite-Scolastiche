import { CONFIG } from '../config.js';
import { getSupabase } from './supabase.js';
import { buildStoragePath, normalizeEmail, validateEventForm, validateUploadFile } from './utils.js';

const EVENT_COLS =
  'id, title, description, deadline, payment_enabled, payment_method, payment_amount_cents, payment_currency, payment_paypal_handle, payment_iban_holder, payment_iban, payment_reference_prefix, is_archived, created_by, created_at, updated_at';
const EVENT_MEMBER_COLS = 'event_id, member_id, assigned_at';
const DOC_REQUIREMENT_COLS = 'id, event_id, name, is_required, sort_order, created_at';
const DOC_UPLOAD_COLS =
  'id, requirement_id, event_id, member_id, file_path, file_name, mime_type, file_size_bytes, status, review_note, reviewed_by, reviewed_at, uploaded_at, updated_at';
const PAYMENT_COLS =
  'id, event_id, member_id, method, amount_cents, currency, status, member_marked_pending_at, marked_by, marked_at, note, created_at, updated_at';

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

export async function callAdminMembers(action, payload = {}) {
  const session = await getSession();
  if (!session?.access_token) {
    const err = new Error('Your session has expired. Please sign in again.');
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
    const message =
      data?.error_description ||
      data?.error ||
      data?.message ||
      data?.msg ||
      `Request failed (HTTP ${response.status}).`;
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

export async function listAdminEvents() {
  const supabase = getSupabase();

  const [eventsRes, membersRes, reqsRes, uploadsRes, paymentsRes] = await Promise.all([
    supabase.from('events').select(EVENT_COLS).order('deadline', { ascending: true }),
    supabase.from('event_members').select('event_id, member_id'),
    supabase.from('document_requirements').select('id, event_id, is_required'),
    supabase.from('document_uploads').select('id, event_id, status'),
    supabase.from('payments').select('id, event_id, member_id, status'),
  ]);

  if (eventsRes.error) throw eventsRes.error;
  if (membersRes.error) throw membersRes.error;
  if (reqsRes.error) throw reqsRes.error;
  if (uploadsRes.error) throw uploadsRes.error;
  if (paymentsRes.error) throw paymentsRes.error;

  const membersByEvent = groupByEventId(membersRes.data);
  const reqsByEvent = groupByEventId(reqsRes.data);
  const uploadsByEvent = groupByEventId(uploadsRes.data);
  const paymentsByEvent = groupByEventId(paymentsRes.data);

  return (eventsRes.data ?? []).map((ev) => {
    const eventMembers = membersByEvent.get(ev.id) ?? [];
    const reqs = reqsByEvent.get(ev.id) ?? [];
    const uploads = uploadsByEvent.get(ev.id) ?? [];
    const payments = paymentsByEvent.get(ev.id) ?? [];

    let requiredCount = 0;
    for (const req of reqs) {
      if (req.is_required) requiredCount += 1;
    }

    let pendingReviewCount = 0;
    for (const upload of uploads) {
      if (upload.status === 'uploaded') pendingReviewCount += 1;
    }

    let paidCount = 0;
    let pendingPaymentCount = 0;
    let unpaidCount = 0;
    for (const payment of payments) {
      if (payment.status === 'paid') {
        paidCount += 1;
      } else {
        unpaidCount += 1;
        if (payment.status === 'pending') {
          pendingPaymentCount += 1;
        }
      }
    }

    return {
      ...ev,
      assignedCount: eventMembers.length,
      reqCount: reqs.length,
      requiredCount,
      uploadsCount: uploads.length,
      pendingReviewCount,
      paidCount,
      pendingPaymentCount,
      unpaidCount,
    };
  });
}

export async function getAdminEventDetail(eventId) {
  const cleanId = typeof eventId === 'string' ? eventId.trim() : '';
  if (!cleanId) {
    throw new Error('Event ID is required.');
  }

  const supabase = getSupabase();

  const [eventRes, eventMembersRes, reqsRes, uploadsRes, paymentsRes, members] = await Promise.all([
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
  ]);

  if (eventRes.error) throw eventRes.error;
  if (eventMembersRes.error) throw eventMembersRes.error;
  if (reqsRes.error) throw reqsRes.error;
  if (uploadsRes.error) throw uploadsRes.error;
  if (paymentsRes.error) throw paymentsRes.error;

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
  };
}

function buildEventDbRow(norm) {
  return {
    title: norm.title,
    description: norm.description,
    deadline: norm.deadline,
    payment_enabled: norm.paymentEnabled,
    payment_method: norm.paymentEnabled ? norm.paymentMethod : null,
    payment_amount_cents: norm.paymentEnabled ? norm.amountCents : null,
    payment_currency: norm.paymentEnabled ? norm.currency : 'EUR',
    payment_paypal_handle:
      norm.paymentEnabled && norm.paymentMethod === 'paypal' ? norm.paypalHandle : null,
    payment_iban_holder:
      norm.paymentEnabled && norm.paymentMethod === 'iban' ? norm.ibanHolder : null,
    payment_iban: norm.paymentEnabled && norm.paymentMethod === 'iban' ? norm.iban : null,
    payment_reference_prefix:
      norm.paymentEnabled && (norm.paymentMethod === 'paypal' || norm.paymentMethod === 'iban')
        ? norm.paymentReferencePrefix
        : null,
  };
}

export async function saveEvent(payload) {
  const validation = validateEventForm(payload);
  if (!validation.ok) {
    const firstError =
      Object.values(validation.errors)[0] || 'Please check the event form fields.';
    const err = new Error(firstError);
    err.validationErrors = validation.errors;
    throw err;
  }

  const norm = validation.normalized;
  const supabase = getSupabase();

  let targetMemberIds = norm.memberIds;
  if (norm.assignedAll) {
    const members = await listMembers();
    targetMemberIds = members
      .filter((m) => m.role === 'member' && m.is_active === true)
      .map((m) => m.id);
  }

  const eventId = typeof payload?.id === 'string' && payload.id.trim() ? payload.id.trim() : null;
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
    } catch (childErr) {
      try {
        await supabase.from('events').delete().eq('id', savedEvent.id);
      } catch {
        // Ignore rollback cleanup failure and surface original error.
      }
      throw childErr;
    }

    return savedEvent;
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

  return savedEvent;
}

export async function setEventArchived(eventId, isArchived) {
  const cleanId = typeof eventId === 'string' ? eventId.trim() : '';
  if (!cleanId) {
    throw new Error('Event ID is required.');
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
    throw new Error('Member ID is required.');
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

  return (eventsRes.data ?? []).map((ev) => {
    const requirements = [...(reqsByEvent.get(ev.id) ?? [])].sort(
      (a, b) =>
        (a.sort_order ?? 0) - (b.sort_order ?? 0) ||
        String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')),
    );
    const uploads = uploadsByEvent.get(ev.id) ?? [];
    const uploadByReqId = new Map(uploads.map((upload) => [upload.requirement_id, upload]));

    return {
      ...ev,
      requirements,
      uploads,
      uploadByReqId,
      payment: paymentByEvent.get(ev.id) ?? null,
    };
  });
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
    throw new Error(validation.error || 'Please select a valid PDF, JPG, or PNG file.');
  }

  const mimeType = file.type.trim().toLowerCase();
  const rawName = typeof file.name === 'string' ? file.name.trim() : '';
  const fileName =
    (rawName || `document.${validation.ext}`).slice(0, 255).trim() ||
    `document.${validation.ext}`;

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
    throw new Error('Document file path is required.');
  }

  const supabase = getSupabase();
  const { data, error } = await supabase.storage
    .from(CONFIG.STORAGE_BUCKET)
    .createSignedUrl(cleanPath, CONFIG.SIGNED_URL_TTL_SECONDS);

  if (error) throw error;
  if (!data?.signedUrl) {
    throw new Error('Could not generate a temporary download link.');
  }
  return data.signedUrl;
}

export async function reviewDocumentUpload({ uploadId, status, reviewNote = '' } = {}) {
  const cleanUploadId = typeof uploadId === 'string' ? uploadId.trim() : '';
  if (!cleanUploadId) {
    throw new Error('Upload ID is required.');
  }
  if (status !== 'approved' && status !== 'rejected') {
    throw new Error("Review status must be 'approved' or 'rejected'.");
  }

  const trimmedNote = typeof reviewNote === 'string' ? reviewNote.trim() : '';
  if (trimmedNote.length > 1000) {
    throw new Error('Review note must be 1000 characters or fewer.');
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
    throw new Error('Upload ID is required.');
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
    throw new Error('Payment ID is required.');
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
    throw new Error('Payment ID is required.');
  }

  const cleanStatus = typeof status === 'string' ? status.trim() : '';
  if (!VALID_PAYMENT_STATUSES.has(cleanStatus)) {
    throw new Error("Payment status must be 'to_pay', 'pending', or 'paid'.");
  }

  let trimmedNote = '';
  if (note !== undefined && note !== null) {
    if (typeof note !== 'string') {
      throw new Error('Payment note must be text.');
    }
    trimmedNote = note.trim();
    if (trimmedNote.length > 500) {
      throw new Error('Payment note must be 500 characters or fewer.');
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
