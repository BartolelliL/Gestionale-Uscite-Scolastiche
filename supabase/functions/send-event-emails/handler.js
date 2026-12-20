import { evaluateMemberParticipation } from './participation.js';
import {
  createGmailSmtpTransport,
  encodeBase64Utf8,
  normalizeGmailAppPassword,
  redactSecrets,
  resolveEhloDomain,
  validateEmailAddress,
} from './smtp.js';
import {
  buildEmailTemplateContext,
  renderEmailTemplate,
} from './templates.js';

export const DEFAULT_MAX_DAILY_EMAILS = 450;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_THROTTLE_DELAY_MS = 350;
export const DEFAULT_STALE_SENDING_MINUTES = 10;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RETRY_BACKOFF_MINUTES = [5, 15, 30];

function buildCorsHeaders(allowedOrigin) {
  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Headers':
      'authorization, x-client-info, apikey, content-type, x-cron-secret',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
    'Cache-Control': 'no-store',
  };
}

function jsonResponse(status, body, allowedOrigin, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...buildCorsHeaders(allowedOrigin),
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function extractBearerToken(req) {
  const authHeader = req.headers.get('authorization');
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

function normalizeUuid(raw) {
  if (typeof raw !== 'string') return null;
  const id = raw.trim().toLowerCase();
  return UUID_RE.test(id) ? id : null;
}

export function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const encoder = new TextEncoder();
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i += 1) {
    const ba = i < bytesA.length ? bytesA[i] : 0;
    const bb = i < bytesB.length ? bytesB[i] : 0;
    diff |= ba ^ bb;
  }
  return diff === 0;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function trimSiteUrl(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\/+$/, '');
}

function sanitizeRenderedSubject(raw) {
  const clean = String(raw ?? '')
    .replace(/[\r\n\x00]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean ? clean.slice(0, 240) : 'Aggiornamento evento';
}

async function fetchProfileById(supabaseAdmin, userId) {
  const query = supabaseAdmin
    .from('profiles')
    .select('id, email, full_name, role, is_active')
    .eq('id', userId);

  if (typeof query.maybeSingle === 'function') {
    return await query.maybeSingle();
  }
  const res = await query.single();
  if (res?.error?.code === 'PGRST116') {
    return { data: null, error: null };
  }
  return res;
}

async function fetchEventById(supabaseAdmin, eventId) {
  const query = supabaseAdmin.from('events').select('*').eq('id', eventId);
  if (typeof query.maybeSingle === 'function') {
    return await query.maybeSingle();
  }
  const res = await query.single();
  if (res?.error?.code === 'PGRST116') {
    return { data: null, error: null };
  }
  return res;
}

async function fetchEventEmailById(supabaseAdmin, emailId) {
  const query = supabaseAdmin.from('event_emails').select('*').eq('id', emailId);
  if (typeof query.maybeSingle === 'function') {
    return await query.maybeSingle();
  }
  const res = await query.single();
  if (res?.error?.code === 'PGRST116') {
    return { data: null, error: null };
  }
  return res;
}

async function countSentLast24h(supabaseAdmin, nowMs) {
  const sinceIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
  const res = await supabaseAdmin
    .from('event_email_logs')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'sent')
    .gte('sent_at', sinceIso);

  if (res.error) {
    throw new Error(res.error.message || 'Errore nella verifica della quota giornaliera Gmail.');
  }
  if (Number.isInteger(res.count)) {
    return res.count;
  }
  return Array.isArray(res.data) ? res.data.length : 0;
}

async function loadEventDeliveryContext(supabaseAdmin, eventId) {
  const [eventRes, eventMembersRes, reqsRes, uploadsRes, paymentsRes] = await Promise.all([
    fetchEventById(supabaseAdmin, eventId),
    supabaseAdmin
      .from('event_members')
      .select('event_id, member_id, participation_response')
      .eq('event_id', eventId),
    supabaseAdmin
      .from('document_requirements')
      .select('id, event_id, name, is_required, sort_order, created_at')
      .eq('event_id', eventId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true }),
    supabaseAdmin
      .from('document_uploads')
      .select('id, event_id, member_id, requirement_id, status')
      .eq('event_id', eventId),
    supabaseAdmin
      .from('payments')
      .select('id, event_id, member_id, status')
      .eq('event_id', eventId),
  ]);

  if (eventRes.error) throw new Error(eventRes.error.message || 'Errore lettura evento.');
  if (eventMembersRes.error) {
    throw new Error(eventMembersRes.error.message || 'Errore lettura membri assegnati.');
  }
  if (reqsRes.error) throw new Error(reqsRes.error.message || 'Errore lettura documenti richiesti.');
  if (uploadsRes.error) throw new Error(uploadsRes.error.message || 'Errore lettura caricamenti.');
  if (paymentsRes.error) throw new Error(paymentsRes.error.message || 'Errore lettura pagamenti.');

  const eventMemberRows = eventMembersRes.data ?? [];
  const memberIds = [
    ...new Set(eventMemberRows.map((row) => row.member_id).filter(Boolean)),
  ];
  const participationResponseByMember = new Map();
  for (const row of eventMemberRows) {
    if (row?.member_id) {
      participationResponseByMember.set(row.member_id, row.participation_response || 'pending');
    }
  }

  let profiles = [];
  if (memberIds.length > 0) {
    const profRes = await supabaseAdmin
      .from('profiles')
      .select('id, email, full_name, role, is_active')
      .in('id', memberIds)
      .eq('is_active', true);

    if (profRes.error) {
      throw new Error(profRes.error.message || 'Errore lettura profili membri.');
    }
    profiles = (profRes.data ?? []).filter(
      (p) => p?.is_active === true && p?.role === 'member' && Boolean(validateEmailAddress(p.email)),
    );
  }

  const uploadsByMember = new Map();
  for (const upload of uploadsRes.data ?? []) {
    if (!upload?.member_id) continue;
    let bucket = uploadsByMember.get(upload.member_id);
    if (!bucket) {
      bucket = [];
      uploadsByMember.set(upload.member_id, bucket);
    }
    bucket.push(upload);
  }

  const paymentByMember = new Map();
  for (const payment of paymentsRes.data ?? []) {
    if (payment?.member_id) {
      paymentByMember.set(payment.member_id, payment);
    }
  }

  return {
    event: eventRes.data,
    assignedMemberIds: new Set(memberIds),
    participationResponseByMember,
    activeRecipients: profiles,
    requirements: reqsRes.data ?? [],
    uploadsByMember,
    paymentByMember,
  };
}

function selectBodyTemplate(emailRow, participation) {
  if (emailRow.email_type === 'creation') {
    return emailRow.body_text;
  }
  if (participation?.confirmed) {
    return emailRow.body_text;
  }
  return emailRow.body_unconfirmed_text || emailRow.body_text;
}

async function finalizeEmailFailed({
  supabaseAdmin,
  emailRow,
  nowMs,
  maxRetries,
  errorMessage,
  incrementRetry = true,
  fixedRetryDelayMs = null,
}) {
  const prevRetry = Number(emailRow.retry_count || 0);
  const nextRetry = incrementRetry ? Math.min(prevRetry + 1, 20) : Math.min(prevRetry, 20);

  let nextRetryAt = null;
  if (fixedRetryDelayMs !== null) {
    nextRetryAt = new Date(nowMs + fixedRetryDelayMs).toISOString();
  } else if (nextRetry < maxRetries) {
    const idx = Math.min(Math.max(nextRetry - 1, 0), RETRY_BACKOFF_MINUTES.length - 1);
    nextRetryAt = new Date(nowMs + RETRY_BACKOFF_MINUTES[idx] * 60 * 1000).toISOString();
  }

  const updateRes = await supabaseAdmin
    .from('event_emails')
    .update({
      status: 'failed',
      retry_count: nextRetry,
      last_error: String(errorMessage || 'Errore sconosciuto durante l’invio.').slice(0, 1000),
      next_retry_at: nextRetryAt,
      sending_started_at: null,
    })
    .eq('id', emailRow.id);

  if (updateRes?.error) {
    throw new Error(updateRes.error.message || 'Errore aggiornamento stato email.');
  }
}

async function recordEmailLog(supabaseAdmin, row) {
  const res = await supabaseAdmin.from('event_email_logs').insert(row);
  if (res?.error) {
    const code = String(res.error.code || '');
    const msg = String(res.error.message || '').toLowerCase();
    // 23505 on event_email_logs_auto_sent_uidx confirms at-most-once delivery on concurrent runs.
    if (code === '23505' || msg.includes('duplicate key')) {
      return { duplicate: true };
    }
    throw new Error(res.error.message || 'Errore durante la registrazione del log email.');
  }
  return { duplicate: false };
}

/**
 * Create a Request handler for the send-event-emails Edge Function.
 */
export function createSendEventEmailsHandler({
  supabaseAdmin,
  allowedOrigin = '*',
  gmailUser = '',
  gmailAppPassword = '',
  cronSecret = '',
  siteUrl = '',
  transport = null,
  connectTls = null,
  maxDailyEmails = DEFAULT_MAX_DAILY_EMAILS,
  maxRetries = DEFAULT_MAX_RETRIES,
  throttleDelayMs = DEFAULT_THROTTLE_DELAY_MS,
  staleSendingMinutes = DEFAULT_STALE_SENDING_MINUTES,
  nowFn = () => new Date(),
  sleepFn = defaultSleep,
}) {
  if (!supabaseAdmin) {
    throw new Error('supabaseAdmin client is required.');
  }

  const origin =
    typeof allowedOrigin === 'string' && allowedOrigin.trim().length > 0
      ? allowedOrigin.trim()
      : '*';

  const cleanGmailUser = validateEmailAddress(gmailUser);
  const cleanGmailAppPassword = normalizeGmailAppPassword(gmailAppPassword);
  const cleanCronSecret = typeof cronSecret === 'string' ? cronSecret.trim() : '';
  const effectiveSiteUrl = trimSiteUrl(siteUrl);

  const secretsToRedact = [
    gmailAppPassword,
    cleanGmailAppPassword,
    cleanGmailAppPassword ? encodeBase64Utf8(cleanGmailAppPassword) : '',
    cleanGmailUser ? encodeBase64Utf8(cleanGmailUser) : '',
    cleanCronSecret,
  ].filter(Boolean);

  const redact = (msg) => redactSecrets(msg, secretsToRedact);

  const resolveTransport = () => {
    if (transport) return transport;
    if (!cleanGmailUser || !cleanGmailAppPassword || typeof connectTls !== 'function') {
      return null;
    }
    return createGmailSmtpTransport({
      user: cleanGmailUser,
      appPassword: cleanGmailAppPassword,
      connectTls,
      ehloDomain: resolveEhloDomain(effectiveSiteUrl),
      nowFn,
    });
  };

  const deliverEventEmail = async (emailRow, smtp, { bypassRetryCap = false } = {}) => {
    const nowDate = nowFn();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();

    let claimQuery = supabaseAdmin
      .from('event_emails')
      .update({
        status: 'sending',
        sending_started_at: nowIso,
        last_error: null,
      })
      .eq('id', emailRow.id)
      .eq('status', emailRow.status);

    if (emailRow.status === 'sending' && emailRow.sending_started_at) {
      claimQuery = claimQuery.eq('sending_started_at', emailRow.sending_started_at);
    }

    const claimSelect = claimQuery.select('*');
    const claimRes =
      typeof claimSelect.maybeSingle === 'function'
        ? await claimSelect.maybeSingle()
        : await claimSelect.single();

    const claimed = claimRes?.error?.code === 'PGRST116' ? null : claimRes?.data ?? null;
    if (claimRes?.error && claimRes.error.code !== 'PGRST116') {
      throw new Error(redact(claimRes.error.message || 'Errore blocco email per invio.'));
    }
    if (!claimed) {
      return { ok: true, skipped: true, reason: 'already_claimed', emailId: emailRow.id };
    }

    try {
      const ctx = await loadEventDeliveryContext(supabaseAdmin, claimed.event_id);
      if (!ctx.event || ctx.event.is_archived) {
        await supabaseAdmin
          .from('event_emails')
          .update({
            status: emailRow.status === 'failed' ? 'failed' : 'scheduled',
            sending_started_at: null,
          })
          .eq('id', claimed.id);
        return { ok: false, skipped: true, reason: 'event_archived', emailId: claimed.id };
      }

      const logsRes = await supabaseAdmin
        .from('event_email_logs')
        .select('member_id, status, is_manual_resend')
        .eq('event_email_id', claimed.id)
        .eq('status', 'sent')
        .eq('is_manual_resend', false);

      if (logsRes.error) {
        throw new Error(logsRes.error.message || 'Errore lettura storico invii.');
      }

      const alreadySentIds = new Set(
        (logsRes.data ?? []).map((row) => row.member_id).filter(Boolean),
      );

      const skippedAlreadySentCount = ctx.activeRecipients.filter((m) =>
        alreadySentIds.has(m.id),
      ).length;
      let skippedDeclinedCount = 0;

      const pendingRecipients = ctx.activeRecipients.filter((m) => {
        if (alreadySentIds.has(m.id)) return false;
        if (
          claimed.email_type !== 'creation' &&
          ctx.participationResponseByMember.get(m.id) === 'not_attending'
        ) {
          skippedDeclinedCount += 1;
          return false;
        }
        return true;
      });

      if (pendingRecipients.length === 0) {
        await supabaseAdmin
          .from('event_emails')
          .update({
            status: 'sent',
            sent_at: nowIso,
            sending_started_at: null,
            last_error: null,
            next_retry_at: null,
          })
          .eq('id', claimed.id);

        return {
          ok: true,
          emailId: claimed.id,
          emailType: claimed.email_type,
          sentCount: 0,
          skippedAlreadySentCount,
          skippedDeclinedCount,
          failedCount: 0,
        };
      }

      const sentLast24h = await countSentLast24h(supabaseAdmin, nowMs);
      if (sentLast24h + pendingRecipients.length > maxDailyEmails) {
        const quotaMsg = `Quota giornaliera Gmail raggiunta o insufficiente (${sentLast24h}/${maxDailyEmails} email inviate nelle ultime 24 ore; destinatari in coda: ${pendingRecipients.length}). Invio rimandato per rispettare il limite Gmail.`;
        await finalizeEmailFailed({
          supabaseAdmin,
          emailRow: claimed,
          nowMs,
          maxRetries: bypassRetryCap ? Number(claimed.retry_count || 0) + 1 : maxRetries,
          errorMessage: quotaMsg,
          incrementRetry: false,
          fixedRetryDelayMs: 60 * 60 * 1000,
        });
        return {
          ok: false,
          quotaExceeded: true,
          statusCode: 429,
          emailId: claimed.id,
          emailType: claimed.email_type,
          error: quotaMsg,
          sentLast24h,
          maxDailyEmails,
        };
      }

      const attemptNumber = Number(claimed.retry_count || 0) + 1;
      let sentCount = 0;
      let failCount = 0;
      let lastErrorMsg = '';

      for (let i = 0; i < pendingRecipients.length; i += 1) {
        const member = pendingRecipients[i];
        const recipientEmail = validateEmailAddress(member.email);
        if (!recipientEmail) continue;

        if (i > 0 && throttleDelayMs > 0) {
          await sleepFn(throttleDelayMs);
        }

        const uploads = ctx.uploadsByMember.get(member.id) ?? [];
        const payment = ctx.paymentByMember.get(member.id) ?? null;
        const participation = evaluateMemberParticipation({
          event: ctx.event,
          requirements: ctx.requirements,
          uploads,
          payment,
          participationResponse: ctx.participationResponseByMember.get(member.id) ?? 'pending',
        });

        const templateContext = buildEmailTemplateContext({
          event: ctx.event,
          member,
          requirements: ctx.requirements,
          participation,
          siteUrl: effectiveSiteUrl,
        });

        const renderedSubject = sanitizeRenderedSubject(
          renderEmailTemplate(claimed.subject, templateContext),
        );
        const bodyTemplate = selectBodyTemplate(claimed, participation);
        const renderedText = renderEmailTemplate(bodyTemplate, templateContext);
        const sendTimestamp = nowFn().toISOString();

        try {
          await smtp.sendEmail({
            to: recipientEmail,
            subject: renderedSubject,
            text: renderedText,
          });

          await recordEmailLog(supabaseAdmin, {
            event_email_id: claimed.id,
            event_id: claimed.event_id,
            member_id: member.id,
            email_type: claimed.email_type,
            recipient_email: recipientEmail,
            recipient_name: String(member.full_name || '').slice(0, 140),
            participation_status:
              claimed.email_type === 'creation' ? null : participation.status,
            status: 'sent',
            is_manual_resend: false,
            attempt_number: attemptNumber,
            error_message: null,
            sent_at: sendTimestamp,
          });
          sentCount += 1;
        } catch (sendErr) {
          const safeErr = redact(sendErr?.message || String(sendErr)).slice(0, 1000);
          failCount += 1;
          lastErrorMsg = safeErr;

          await recordEmailLog(supabaseAdmin, {
            event_email_id: claimed.id,
            event_id: claimed.event_id,
            member_id: member.id,
            email_type: claimed.email_type,
            recipient_email: recipientEmail,
            recipient_name: String(member.full_name || '').slice(0, 140),
            participation_status:
              claimed.email_type === 'creation' ? null : participation.status,
            status: 'failed',
            is_manual_resend: false,
            attempt_number: attemptNumber,
            error_message: safeErr,
            sent_at: null,
          });
        }
      }

      if (failCount === 0) {
        await supabaseAdmin
          .from('event_emails')
          .update({
            status: 'sent',
            sent_at: nowFn().toISOString(),
            sending_started_at: null,
            last_error: null,
            next_retry_at: null,
          })
          .eq('id', claimed.id);

        return {
          ok: true,
          emailId: claimed.id,
          emailType: claimed.email_type,
          sentCount,
          skippedAlreadySentCount,
          skippedDeclinedCount,
          failedCount: 0,
        };
      }

      const summaryErr = `Invio fallito per ${failCount} destinatari: ${lastErrorMsg}`;
      await finalizeEmailFailed({
        supabaseAdmin,
        emailRow: claimed,
        nowMs: nowFn().getTime(),
        maxRetries,
        errorMessage: summaryErr,
        incrementRetry: true,
      });

      return {
        ok: false,
        emailId: claimed.id,
        emailType: claimed.email_type,
        sentCount,
        skippedAlreadySentCount,
        failedCount: failCount,
        error: summaryErr,
      };
    } catch (err) {
      const safeErr = redact(err?.message || String(err));
      await finalizeEmailFailed({
        supabaseAdmin,
        emailRow: claimed,
        nowMs: nowFn().getTime(),
        maxRetries,
        errorMessage: safeErr,
        incrementRetry: true,
      });
      return {
        ok: false,
        emailId: claimed.id,
        emailType: claimed.email_type,
        error: safeErr,
      };
    }
  };

  return async function sendEventEmailsHandler(req) {
    try {
      if (req.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: buildCorsHeaders(origin),
        });
      }

      if (req.method !== 'POST') {
        return jsonResponse(
          405,
          { error: 'Method not allowed' },
          origin,
          { Allow: 'POST, OPTIONS' },
        );
      }

      // Authenticate caller via either x-cron-secret or active admin JWT.
      let callerAuth = null;
      const providedCronSecret = req.headers.get('x-cron-secret');
      if (providedCronSecret !== null) {
        const trimmedProvided = providedCronSecret.trim();
        if (!cleanCronSecret || !timingSafeEqualStrings(trimmedProvided, cleanCronSecret)) {
          return jsonResponse(401, { error: 'Invalid cron secret' }, origin);
        }
        callerAuth = { kind: 'cron' };
      } else {
        const token = extractBearerToken(req);
        if (!token) {
          return jsonResponse(401, { error: 'Missing authorization bearer token' }, origin);
        }

        const { data: authData, error: authError } = await supabaseAdmin.auth.getUser(token);
        const caller = authData?.user;
        if (authError || !caller?.id) {
          return jsonResponse(401, { error: 'Invalid or expired authorization token' }, origin);
        }

        const { data: callerProfile, error: callerProfileError } = await fetchProfileById(
          supabaseAdmin,
          caller.id,
        );
        if (callerProfileError) {
          return jsonResponse(500, { error: 'Failed to verify caller permissions' }, origin);
        }
        if (
          !callerProfile ||
          callerProfile.role !== 'admin' ||
          callerProfile.is_active !== true
        ) {
          return jsonResponse(403, { error: 'Forbidden: active admin required' }, origin);
        }
        callerAuth = { kind: 'admin', userId: caller.id };
      }

      let body;
      try {
        body = await req.json();
      } catch {
        return jsonResponse(400, { error: 'Invalid JSON request body' }, origin);
      }

      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return jsonResponse(400, { error: 'Request body must be a JSON object' }, origin);
      }

      switch (body.action) {
        case 'test_smtp': {
          const smtp = resolveTransport();
          if (!smtp) {
            return jsonResponse(
              503,
              {
                error:
                  'Configurazione SMTP Gmail mancante o non valida nei segreti Supabase (GMAIL_USER / GMAIL_APP_PASSWORD).',
              },
              origin,
            );
          }

          const targetTo =
            typeof body.to === 'string' && body.to.trim()
              ? validateEmailAddress(body.to)
              : cleanGmailUser;
          if (!targetTo) {
            return jsonResponse(400, { error: 'Indirizzo email destinatario non valido.' }, origin);
          }

          const sentQuota = await countSentLast24h(supabaseAdmin, nowFn().getTime());
          if (sentQuota + 1 > maxDailyEmails) {
            return jsonResponse(
              429,
              {
                error: `Quota giornaliera Gmail raggiunta (${sentQuota}/${maxDailyEmails} invii nelle ultime 24 ore).`,
              },
              origin,
            );
          }

          const startMs = Date.now();
          try {
            await smtp.sendEmail({
              to: targetTo,
              subject: 'Group Hub — Test SMTP Gmail porta 465',
              text: [
                'Questo è un messaggio di prova inviato dalla Edge Function send-event-emails di Group Hub.',
                `Host: ${smtp.host || 'smtp.gmail.com'} | Porta: ${smtp.port || 465} (TLS implicito)`,
                `Data UTC: ${nowFn().toISOString()}`,
              ].join('\n\n'),
            });
            return jsonResponse(
              200,
              {
                ok: true,
                host: smtp.host || 'smtp.gmail.com',
                port: smtp.port || 465,
                to: targetTo,
                elapsedMs: Math.max(0, Date.now() - startMs),
              },
              origin,
            );
          } catch (err) {
            return jsonResponse(
              502,
              {
                error: `Test SMTP porta 465 non riuscito: ${redact(err?.message || String(err))}`,
                host: smtp.host || 'smtp.gmail.com',
                port: smtp.port || 465,
              },
              origin,
            );
          }
        }

        case 'process_due': {
          const smtp = resolveTransport();
          if (!smtp) {
            return jsonResponse(
              503,
              {
                error:
                  'Configurazione SMTP Gmail mancante o non valida nei segreti Supabase (GMAIL_USER / GMAIL_APP_PASSWORD).',
              },
              origin,
            );
          }

          const nowMs = nowFn().getTime();
          const nowIso = new Date(nowMs).toISOString();
          const staleCutoffMs = nowMs - staleSendingMinutes * 60 * 1000;

          const [{ data: activeEvents, error: eventsErr }, { data: candidates, error: queryErr }] =
            await Promise.all([
              supabaseAdmin.from('events').select('id').eq('is_archived', false),
              supabaseAdmin
                .from('event_emails')
                .select('*')
                .eq('enabled', true)
                .in('status', ['scheduled', 'failed', 'sending'])
                .lte('send_at', nowIso)
                .order('send_at', { ascending: true }),
            ]);

          if (eventsErr) {
            return jsonResponse(
              500,
              { error: redact(eventsErr.message || 'Errore lettura eventi attivi.') },
              origin,
            );
          }

          if (queryErr) {
            return jsonResponse(
              500,
              { error: redact(queryErr.message || 'Errore lettura email programmate.') },
              origin,
            );
          }

          const activeEventIds = new Set((activeEvents ?? []).map((ev) => ev.id).filter(Boolean));

          const dueEmails = (candidates ?? [])
            .filter((row) => {
              if (!activeEventIds.has(row.event_id)) return false;
              if (row.status === 'scheduled') return true;
              if (row.status === 'failed') {
                if (Number(row.retry_count || 0) >= maxRetries) return false;
                if (row.next_retry_at && new Date(row.next_retry_at).getTime() > nowMs) {
                  return false;
                }
                return true;
              }
              if (row.status === 'sending') {
                if (Number(row.retry_count || 0) >= maxRetries) return false;
                const startedMs = row.sending_started_at
                  ? new Date(row.sending_started_at).getTime()
                  : 0;
                return startedMs > 0 && startedMs <= staleCutoffMs;
              }
              return false;
            })
            .slice(0, 5);

          const results = [];
          for (const emailRow of dueEmails) {
            const res = await deliverEventEmail(emailRow, smtp);
            results.push(res);
            if (res.quotaExceeded) {
              break;
            }
          }

          return jsonResponse(
            200,
            {
              ok: true,
              processedCount: results.length,
              results,
            },
            origin,
          );
        }

        case 'send_now': {
          if (callerAuth.kind !== 'admin') {
            return jsonResponse(403, { error: 'Forbidden: admin JWT required for send_now' }, origin);
          }

          const emailId = normalizeUuid(body.event_email_id);
          if (!emailId) {
            return jsonResponse(400, { error: 'event_email_id deve essere un UUID valido.' }, origin);
          }

          const smtp = resolveTransport();
          if (!smtp) {
            return jsonResponse(
              503,
              {
                error:
                  'Configurazione SMTP Gmail mancante o non valida nei segreti Supabase (GMAIL_USER / GMAIL_APP_PASSWORD).',
              },
              origin,
            );
          }

          const { data: emailRow, error: fetchErr } = await fetchEventEmailById(
            supabaseAdmin,
            emailId,
          );
          if (fetchErr) {
            return jsonResponse(500, { error: redact(fetchErr.message || 'Errore lettura email.') }, origin);
          }
          if (!emailRow) {
            return jsonResponse(404, { error: 'Email evento non trovata.' }, origin);
          }
          if (emailRow.status === 'sent') {
            return jsonResponse(409, { error: 'Questa email risulta già inviata.' }, origin);
          }
          if (emailRow.status === 'sending') {
            return jsonResponse(409, { error: 'Invio già in corso per questa email.' }, origin);
          }

          const result = await deliverEventEmail(emailRow, smtp, { bypassRetryCap: true });
          if (result.skipped && result.reason === 'event_archived') {
            return jsonResponse(
              400,
              { error: 'Non è possibile inviare email automatiche per un evento archiviato.' },
              origin,
            );
          }
          if (result.quotaExceeded) {
            return jsonResponse(429, { error: result.error, result }, origin);
          }
          if (!result.ok) {
            return jsonResponse(502, { error: result.error || 'Invio fallito.', result }, origin);
          }

          return jsonResponse(200, { ok: true, result }, origin);
        }

        case 'resend_member': {
          if (callerAuth.kind !== 'admin') {
            return jsonResponse(
              403,
              { error: 'Forbidden: admin JWT required for resend_member' },
              origin,
            );
          }

          const emailId = normalizeUuid(body.event_email_id);
          const memberId = normalizeUuid(body.member_id);
          if (!emailId || !memberId) {
            return jsonResponse(
              400,
              { error: 'event_email_id e member_id devono essere UUID validi.' },
              origin,
            );
          }

          const smtp = resolveTransport();
          if (!smtp) {
            return jsonResponse(
              503,
              {
                error:
                  'Configurazione SMTP Gmail mancante o non valida nei segreti Supabase (GMAIL_USER / GMAIL_APP_PASSWORD).',
              },
              origin,
            );
          }

          const { data: emailRow, error: fetchErr } = await fetchEventEmailById(
            supabaseAdmin,
            emailId,
          );
          if (fetchErr) {
            return jsonResponse(500, { error: redact(fetchErr.message || 'Errore lettura email.') }, origin);
          }
          if (!emailRow) {
            return jsonResponse(404, { error: 'Email evento non trovata.' }, origin);
          }

          const ctx = await loadEventDeliveryContext(supabaseAdmin, emailRow.event_id);
          if (!ctx.event || ctx.event.is_archived) {
            return jsonResponse(
              400,
              { error: 'Non è possibile reinviare email per un evento archiviato.' },
              origin,
            );
          }

          if (!ctx.assignedMemberIds.has(memberId)) {
            return jsonResponse(
              400,
              { error: 'Il membro selezionato non è assegnato a questo evento.' },
              origin,
            );
          }

          const recipient = ctx.activeRecipients.find((m) => m.id === memberId);
          if (!recipient) {
            return jsonResponse(
              400,
              { error: 'Il membro selezionato è disattivato o privo di email valida.' },
              origin,
            );
          }

          const recipientEmail = validateEmailAddress(recipient.email);
          const nowMs = nowFn().getTime();
          const sentLast24h = await countSentLast24h(supabaseAdmin, nowMs);
          if (sentLast24h + 1 > maxDailyEmails) {
            return jsonResponse(
              429,
              {
                error: `Quota giornaliera Gmail raggiunta (${sentLast24h}/${maxDailyEmails} invii nelle ultime 24 ore). Riprova più tardi.`,
              },
              origin,
            );
          }

          const uploads = ctx.uploadsByMember.get(memberId) ?? [];
          const payment = ctx.paymentByMember.get(memberId) ?? null;
          const participation = evaluateMemberParticipation({
            event: ctx.event,
            requirements: ctx.requirements,
            uploads,
            payment,
            participationResponse: ctx.participationResponseByMember.get(memberId) ?? 'pending',
          });

          const templateContext = buildEmailTemplateContext({
            event: ctx.event,
            member: recipient,
            requirements: ctx.requirements,
            participation,
            siteUrl: effectiveSiteUrl,
          });

          const renderedSubject = sanitizeRenderedSubject(
            renderEmailTemplate(emailRow.subject, templateContext),
          );
          const renderedText = renderEmailTemplate(
            selectBodyTemplate(emailRow, participation),
            templateContext,
          );

          try {
            await smtp.sendEmail({
              to: recipientEmail,
              subject: renderedSubject,
              text: renderedText,
            });

            await recordEmailLog(supabaseAdmin, {
              event_email_id: emailRow.id,
              event_id: emailRow.event_id,
              member_id: recipient.id,
              email_type: emailRow.email_type,
              recipient_email: recipientEmail,
              recipient_name: String(recipient.full_name || '').slice(0, 140),
              participation_status:
                emailRow.email_type === 'creation' ? null : participation.status,
              status: 'sent',
              is_manual_resend: true,
              attempt_number: 1,
              error_message: null,
              sent_at: nowFn().toISOString(),
            });

            return jsonResponse(
              200,
              {
                ok: true,
                memberId: recipient.id,
                recipientEmail,
                participationStatus:
                  emailRow.email_type === 'creation' ? null : participation.status,
              },
              origin,
            );
          } catch (sendErr) {
            const safeErr = redact(sendErr?.message || String(sendErr)).slice(0, 1000);
            await recordEmailLog(supabaseAdmin, {
              event_email_id: emailRow.id,
              event_id: emailRow.event_id,
              member_id: recipient.id,
              email_type: emailRow.email_type,
              recipient_email: recipientEmail,
              recipient_name: String(recipient.full_name || '').slice(0, 140),
              participation_status:
                emailRow.email_type === 'creation' ? null : participation.status,
              status: 'failed',
              is_manual_resend: true,
              attempt_number: 1,
              error_message: safeErr,
              sent_at: null,
            });
            return jsonResponse(502, { error: safeErr }, origin);
          }
        }

        default:
          return jsonResponse(400, { error: 'Unknown or missing action' }, origin);
      }
    } catch (err) {
      return jsonResponse(
        500,
        { error: redact(err?.message || 'Internal server error') },
        origin,
      );
    }
  };
}
