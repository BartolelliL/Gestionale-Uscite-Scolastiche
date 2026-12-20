import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { runRlsVerificationSuite } from '../scripts/verify-rls.mjs';

const SILENT_LOGGER = {
  log() {},
  error() {},
};

const MODERN_PUBLIC_KEY = 'sb_publishable_test_public_123';
const MODERN_SECRET_KEY = 'sb_secret_test_secret_456';
const LEGACY_PUBLIC_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiJ9.legacy_public_sig';
const LEGACY_SECRET_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.legacy_secret_sig';

const ALLOWED_STORAGE_MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png']);

function readHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return headers.get(name) || '';
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return String(value ?? '');
    }
  }
  return '';
}

function jsonResponse(status, payload) {
  if (status === 204) {
    return new Response(null, { status: 204 });
  }
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function filterRows(rows, url) {
  let out = [...rows];
  for (const [key, value] of url.searchParams.entries()) {
    if (key === 'select' || key === 'limit' || key === 'order') continue;
    if (value.startsWith('eq.')) {
      const expected = value.slice(3);
      out = out.filter((row) => String(row?.[key] ?? '') === expected);
    }
  }
  return out;
}

function filterAndProject(rows, url) {
  let out = filterRows(rows, url);

  const limitRaw = url.searchParams.get('limit');
  if (limitRaw !== null) {
    const limit = Number(limitRaw);
    if (Number.isFinite(limit) && limit >= 0) {
      out = out.slice(0, limit);
    }
  }

  const selectRaw = url.searchParams.get('select');
  if (selectRaw && selectRaw !== '*') {
    const cols = selectRaw
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    out = out.map((row) => {
      const picked = {};
      for (const col of cols) {
        if (col in row) {
          picked[col] = row[col];
        }
      }
      return picked;
    });
  }

  return out;
}

function createMockSupabaseFetch({
  publicKey,
  secretKey,
  existingAdmin = null,
  edgeFunctionStatus = 403,
  emailEdgeFunctionStatus = 403,
  leakCrossMemberReads = false,
  leakEmailTables = false,
  allowSelfApproveUpload = false,
  allowMemberPaperDelivered = false,
  allowSelfMarkPaid = false,
  allowDeactivatedMemberRead = false,
  allowTeacherMutation = false,
  allowCrossStudentParticipation = false,
}) {
  const users = new Map();
  const profiles = new Map();
  const sessions = new Map();
  const refreshTokens = new Map();
  const events = new Map();
  let eventMembers = [];
  const requirements = new Map();
  const uploads = new Map();
  const payments = new Map();
  const eventEmails = new Map();
  const eventEmailLogs = new Map();
  const storageObjects = new Map();

  const authHeadersSeen = [];
  const createdUserIds = [];
  const deletedUserIds = [];
  const deletedEventIds = [];
  const deletedStoragePaths = [];
  let secretInAuthHeader = false;
  let publishableInAuthHeader = false;

  if (existingAdmin) {
    const cleanEmail = existingAdmin.email.trim().toLowerCase();
    users.set(existingAdmin.id, {
      id: existingAdmin.id,
      email: cleanEmail,
      password: existingAdmin.password,
      banned: false,
    });
    profiles.set(existingAdmin.id, {
      id: existingAdmin.id,
      email: cleanEmail,
      full_name: existingAdmin.full_name || 'Existing Admin',
      role: 'admin',
      is_active: true,
      archived_at: null,
    });
  }

  function resolveAuth(headers) {
    const apikey = readHeader(headers, 'apikey');
    const auth = readHeader(headers, 'authorization');

    const isServiceRole =
      apikey === secretKey &&
      (secretKey.startsWith('sb_secret_') ? !auth : auth === `Bearer ${secretKey}`);
    if (isServiceRole) {
      return { kind: 'service_role', user: null, profile: null };
    }

    if (apikey !== publicKey) {
      return { kind: 'unauthorized', user: null, profile: null };
    }

    if (!auth) {
      return { kind: 'anon', user: null, profile: null };
    }

    if (!publicKey.startsWith('sb_publishable_') && auth === `Bearer ${publicKey}`) {
      return { kind: 'anon', user: null, profile: null };
    }

    if (!auth.startsWith('Bearer ')) {
      return { kind: 'unauthorized', user: null, profile: null };
    }

    const token = auth.slice('Bearer '.length).trim();
    const userId = sessions.get(token);
    if (!userId) {
      return { kind: 'unauthorized', user: null, profile: null };
    }

    const user = users.get(userId) || null;
    const profile = profiles.get(userId) || null;
    if (!user || !profile) {
      return { kind: 'unauthorized', user: null, profile: null };
    }

    return { kind: 'user', user, profile };
  }

  function isAssigned(memberId, eventId) {
    return eventMembers.some((em) => em.member_id === memberId && em.event_id === eventId);
  }

  function canReadUserScope(ctx) {
    if (ctx.kind !== 'user') return false;
    return allowDeactivatedMemberRead || ctx.profile.is_active === true;
  }

  const fetchImpl = async (urlString, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const headers = options.headers || {};
    const authHeader = readHeader(headers, 'authorization');

    if (authHeader) {
      authHeadersSeen.push(authHeader);
      if (secretKey.startsWith('sb_secret_') && authHeader.includes(secretKey)) {
        secretInAuthHeader = true;
      }
      if (publicKey.startsWith('sb_publishable_') && authHeader.includes(publicKey)) {
        publishableInAuthHeader = true;
      }
      if (
        authHeader.startsWith('Bearer sb_secret_') ||
        authHeader.startsWith('Bearer sb_publishable_')
      ) {
        return jsonResponse(401, { message: 'Invalid JWT' });
      }
    }

    const url = new URL(urlString);
    const pathname = url.pathname;
    let body = {};
    if (typeof options.body === 'string' && options.body.length > 0) {
      body = JSON.parse(options.body);
    }

    const ctx = resolveAuth(headers);
    if (ctx.kind === 'unauthorized') {
      return jsonResponse(401, { message: 'Unauthorized' });
    }

    // Auth: admin create user
    if (method === 'POST' && pathname === '/auth/v1/admin/users') {
      if (ctx.kind !== 'service_role') {
        return jsonResponse(401, { message: 'Unauthorized' });
      }
      const id = randomUUID();
      const email = String(body.email || '').trim().toLowerCase();
      users.set(id, {
        id,
        email,
        password: body.password,
        banned: false,
      });
      profiles.set(id, {
        id,
        email,
        full_name: body.user_metadata?.full_name || '',
        role: 'member',
        is_active: true,
        archived_at: null,
      });
      createdUserIds.push(id);
      return jsonResponse(200, { id, email, user: { id, email } });
    }

    // Auth: admin update/delete user
    const adminUserMatch = pathname.match(/^\/auth\/v1\/admin\/users\/([^/]+)$/);
    if (adminUserMatch) {
      if (ctx.kind !== 'service_role') {
        return jsonResponse(401, { message: 'Unauthorized' });
      }
      const targetId = adminUserMatch[1];
      const user = users.get(targetId);
      if (!user) {
        return jsonResponse(404, { message: 'User not found' });
      }

      if (method === 'PUT') {
        if (typeof body.ban_duration === 'string') {
          user.banned = body.ban_duration !== 'none';
        }
        return jsonResponse(200, { id: user.id, email: user.email });
      }

      if (method === 'DELETE') {
        users.delete(targetId);
        profiles.delete(targetId);
        for (const [tok, uid] of sessions.entries()) {
          if (uid === targetId) sessions.delete(tok);
        }
        for (const [rt, uid] of refreshTokens.entries()) {
          if (uid === targetId) refreshTokens.delete(rt);
        }
        deletedUserIds.push(targetId);
        return jsonResponse(200, {});
      }
    }

    // Auth: token password login
    if (method === 'POST' && pathname === '/auth/v1/token') {
      if (url.searchParams.get('grant_type') !== 'password') {
        return jsonResponse(400, { error_description: 'Unsupported grant_type' });
      }
      const email = String(body.email || '').trim().toLowerCase();
      const user = [...users.values()].find((u) => u.email === email);
      if (!user || user.password !== body.password || user.banned) {
        return jsonResponse(400, { error_description: 'Invalid login credentials' });
      }
      const accessToken = `eyJhbGciOiJIUzI1NiJ9.${randomUUID()}.sig`;
      const refreshToken = `rt_${randomUUID()}`;
      sessions.set(accessToken, user.id);
      refreshTokens.set(refreshToken, user.id);
      return jsonResponse(200, {
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: 'bearer',
        user: { id: user.id, email: user.email },
      });
    }

    // Edge Function: admin-members
    if (method === 'POST' && pathname === '/functions/v1/admin-members') {
      if (edgeFunctionStatus === 404) {
        return jsonResponse(404, { message: 'Function not found' });
      }
      if (edgeFunctionStatus === 403) {
        return jsonResponse(403, { error: 'Forbidden: admin access required.' });
      }
      return jsonResponse(edgeFunctionStatus, { ok: true, member: { id: randomUUID() } });
    }

    // Edge Function: send-event-emails
    if (method === 'POST' && pathname === '/functions/v1/send-event-emails') {
      if (emailEdgeFunctionStatus === 404) {
        return jsonResponse(404, { message: 'Function not found' });
      }
      const cronHeader = readHeader(headers, 'x-cron-secret');
      if (cronHeader) {
        return jsonResponse(401, { error: 'Invalid cron secret' });
      }
      if (emailEdgeFunctionStatus === 403) {
        return jsonResponse(403, { error: 'Forbidden: active admin required' });
      }
      return jsonResponse(emailEdgeFunctionStatus, { ok: true });
    }

    // RPC: health_ping
    if (method === 'POST' && pathname === '/rest/v1/rpc/health_ping') {
      return jsonResponse(200, true);
    }

    // RPC: admin_storage_summary
    if (method === 'POST' && pathname === '/rest/v1/rpc/admin_storage_summary') {
      const isAdminOrService =
        ctx.kind === 'service_role' ||
        (ctx.kind === 'user' && ctx.profile.is_active === true && ctx.profile.role === 'admin');
      if (!isAdminOrService && !allowTeacherMutation) {
        return jsonResponse(403, { message: 'Forbidden' });
      }
      return jsonResponse(200, [{ file_count: 0, total_bytes: 0 }]);
    }

    // Storage: sign URL
    const signMatch = pathname.match(/^\/storage\/v1\/object\/sign\/event-documents\/(.+)$/);
    if (method === 'POST' && signMatch) {
      const objectPath = signMatch[1];
      if (!storageObjects.has(objectPath)) {
        return jsonResponse(404, { error: 'Object not found' });
      }
      const parts = objectPath.split('/');
      const pathMemberId = parts[1];
      const allowed =
        ctx.kind === 'service_role' ||
        (canReadUserScope(ctx) &&
          (ctx.profile.role === 'admin' || ctx.user.id === pathMemberId));
      if (!allowed) {
        return jsonResponse(403, { error: 'Forbidden' });
      }
      return jsonResponse(200, {
        signedURL: `/storage/v1/object/sign/event-documents/${objectPath}?token=sig_${randomUUID()}`,
      });
    }

    // Storage: authenticated download
    const downloadMatch = pathname.match(
      /^\/storage\/v1\/object\/authenticated\/event-documents\/(.+)$/,
    );
    if (method === 'GET' && downloadMatch) {
      const objectPath = downloadMatch[1];
      const stored = storageObjects.get(objectPath);
      if (!stored) {
        return jsonResponse(404, { error: 'Object not found' });
      }
      const pathMemberId = objectPath.split('/')[1];
      const allowed =
        ctx.kind === 'service_role' ||
        (canReadUserScope(ctx) &&
          (ctx.profile.role === 'admin' || ctx.user.id === pathMemberId));
      if (!allowed) {
        return jsonResponse(403, { error: 'Forbidden' });
      }
      return new Response(stored.bytes, {
        status: 200,
        headers: { 'Content-Type': stored.contentType },
      });
    }

    // Storage: upload / overwrite / delete object
    const storageObjMatch = pathname.match(/^\/storage\/v1\/object\/event-documents\/(.+)$/);
    if (storageObjMatch) {
      const objectPath = storageObjMatch[1];
      const [pathEventId, pathMemberId, pathReqId] = objectPath.split('/');

      if (method === 'DELETE') {
        if (ctx.kind !== 'service_role') {
          return jsonResponse(403, { error: 'Forbidden' });
        }
        storageObjects.delete(objectPath);
        deletedStoragePaths.push(objectPath);
        return jsonResponse(200, { message: 'Deleted' });
      }

      if (method === 'PUT') {
        if (ctx.kind !== 'service_role') {
          return jsonResponse(403, { error: 'Direct object overwrite is blocked' });
        }
        return jsonResponse(200, { Key: `event-documents/${objectPath}` });
      }

      if (method === 'POST') {
        const contentType = readHeader(headers, 'content-type').split(';')[0].trim().toLowerCase();
        if (!ALLOWED_STORAGE_MIMES.has(contentType)) {
          return jsonResponse(400, { error: `Disallowed MIME type: ${contentType}` });
        }

        if (ctx.kind !== 'service_role') {
          const isOwner =
            ctx.kind === 'user' &&
            ctx.profile.is_active === true &&
            ctx.profile.role === 'member' &&
            ctx.user.id === pathMemberId &&
            isAssigned(ctx.user.id, pathEventId);
          if (!isOwner && !(allowTeacherMutation && ctx.profile?.role === 'teacher')) {
            return jsonResponse(403, { error: 'Storage RLS violation' });
          }

          const hasLockedUpload = [...uploads.values()].some(
            (u) =>
              u.event_id === pathEventId &&
              u.member_id === pathMemberId &&
              u.requirement_id === pathReqId &&
              (u.status === 'approved' || u.status === 'paper_delivered'),
          );
          if (hasLockedUpload) {
            return jsonResponse(403, { error: 'Approved or paper-delivered document cannot be replaced' });
          }
        }

        const bytes =
          options.body instanceof Uint8Array
            ? options.body
            : Buffer.from(String(options.body || ''), 'utf8');
        storageObjects.set(objectPath, { contentType, bytes });
        return jsonResponse(200, { Key: `event-documents/${objectPath}` });
      }
    }

    // REST: profiles
    if (pathname === '/rest/v1/profiles') {
      if (method === 'GET') {
        let visible = [];
        if (ctx.kind === 'service_role') {
          visible = [...profiles.values()];
        } else if (canReadUserScope(ctx)) {
          if (ctx.profile.role === 'admin' || leakCrossMemberReads) {
            visible = [...profiles.values()];
          } else if (ctx.profile.role === 'teacher') {
            visible = [...profiles.values()].filter(
              (p) => p.id === ctx.user.id || p.role === 'member',
            );
          } else {
            visible = [...profiles.values()].filter((p) => p.id === ctx.user.id);
          }
        }
        return jsonResponse(200, filterAndProject(visible, url));
      }

      if (method === 'PATCH') {
        if (ctx.kind !== 'service_role') {
          return jsonResponse(403, { message: 'Profile self-escalation blocked by RLS' });
        }
        const matched = filterRows([...profiles.values()], url);
        const updated = [];
        for (const row of matched) {
          const current = profiles.get(row.id);
          Object.assign(current, body);
          updated.push({ ...current });
        }
        return jsonResponse(200, updated);
      }
    }

    // REST: events
    if (pathname === '/rest/v1/events') {
      if (method === 'GET') {
        let visible = [];
        if (ctx.kind === 'service_role') {
          visible = [...events.values()];
        } else if (canReadUserScope(ctx)) {
          if (
            ctx.profile.role === 'admin' ||
            ctx.profile.role === 'teacher' ||
            leakCrossMemberReads
          ) {
            visible = [...events.values()];
          } else {
            visible = [...events.values()].filter((ev) => isAssigned(ctx.user.id, ev.id));
          }
        }
        return jsonResponse(200, filterAndProject(visible, url));
      }

      if (method === 'POST') {
        const canCreate =
          ctx.kind === 'service_role' ||
          (ctx.kind === 'user' && ctx.profile.is_active === true && ctx.profile.role === 'admin');
        if (!canCreate) {
          return jsonResponse(403, { message: 'Only admins can create events' });
        }
        const ev = {
          id: randomUUID(),
          ...body,
        };
        events.set(ev.id, ev);
        const seedEmailId = randomUUID();
        eventEmails.set(seedEmailId, {
          id: seedEmailId,
          event_id: ev.id,
          email_type: 'deadline',
          subject: 'Esito partecipazione',
        });
        return jsonResponse(201, [{ ...ev }]);
      }

      if (method === 'DELETE') {
        if (ctx.kind !== 'service_role') {
          return jsonResponse(403, { message: 'Forbidden' });
        }
        const idEq = url.searchParams.get('id');
        const targetId = idEq?.startsWith('eq.') ? idEq.slice(3) : null;
        if (targetId && events.has(targetId)) {
          events.delete(targetId);
          deletedEventIds.push(targetId);
          eventMembers = eventMembers.filter((em) => em.event_id !== targetId);
          for (const [rid, r] of requirements.entries()) {
            if (r.event_id === targetId) requirements.delete(rid);
          }
          for (const [uid, u] of uploads.entries()) {
            if (u.event_id === targetId) uploads.delete(uid);
          }
          for (const [pid, p] of payments.entries()) {
            if (p.event_id === targetId) payments.delete(pid);
          }
          for (const [eid, ee] of eventEmails.entries()) {
            if (ee.event_id === targetId) eventEmails.delete(eid);
          }
          for (const [lid, lg] of eventEmailLogs.entries()) {
            if (lg.event_id === targetId) eventEmailLogs.delete(lid);
          }
        }
        return jsonResponse(200, []);
      }
    }

    // REST: event_members
    if (pathname === '/rest/v1/event_members') {
      if (method === 'GET') {
        let visible = [];
        if (ctx.kind === 'service_role') {
          visible = [...eventMembers];
        } else if (canReadUserScope(ctx)) {
          if (
            ctx.profile.role === 'admin' ||
            ctx.profile.role === 'teacher' ||
            leakCrossMemberReads
          ) {
            visible = [...eventMembers];
          } else {
            visible = eventMembers.filter((em) => em.member_id === ctx.user.id);
          }
        }
        return jsonResponse(200, filterAndProject(visible, url));
      }

      if (method === 'POST') {
        const canAssign =
          ctx.kind === 'service_role' ||
          (ctx.kind === 'user' && ctx.profile.is_active === true && ctx.profile.role === 'admin');
        if (!canAssign) {
          return jsonResponse(403, { message: 'Forbidden' });
        }
        const targetProfile = profiles.get(body.member_id);
        if (!targetProfile || targetProfile.role !== 'member') {
          return jsonResponse(403, { message: 'Only student accounts can be assigned to events' });
        }
        const link = {
          event_id: body.event_id,
          member_id: body.member_id,
          assigned_at: new Date().toISOString(),
          participation_response: 'pending',
          participation_responded_at: null,
        };
        eventMembers.push(link);

        // Simulate DB trigger auto-seeding payment row when event has payment_enabled
        const ev = events.get(body.event_id);
        if (ev?.payment_enabled) {
          const payment = {
            id: randomUUID(),
            event_id: ev.id,
            member_id: body.member_id,
            method: ev.payment_method,
            amount_cents: ev.payment_amount_cents,
            currency: ev.payment_currency,
            status: 'to_pay',
            member_marked_pending_at: null,
            marked_by: null,
            marked_at: null,
            note: null,
          };
          payments.set(payment.id, payment);
        }

        return jsonResponse(201, [link]);
      }

      if (method === 'PATCH') {
        const matched = filterRows(eventMembers, url);
        if (matched.length === 0) {
          return jsonResponse(200, []);
        }
        const isAdminOrService =
          ctx.kind === 'service_role' ||
          (ctx.kind === 'user' && ctx.profile.is_active === true && ctx.profile.role === 'admin');
        const updated = [];
        for (const row of matched) {
          if (!isAdminOrService) {
            if (ctx.profile.role === 'teacher') {
              if (!allowTeacherMutation) {
                return jsonResponse(403, { message: 'Teachers are read-only' });
              }
            } else {
              const isSelf =
                ctx.kind === 'user' &&
                ctx.profile.is_active === true &&
                ctx.profile.role === 'member' &&
                row.member_id === ctx.user.id;
              if (!isSelf && !allowCrossStudentParticipation) {
                return jsonResponse(403, { message: 'Forbidden event membership update' });
              }
              if (
                body.participation_response !== 'attending' &&
                body.participation_response !== 'not_attending'
              ) {
                return jsonResponse(403, {
                  message: 'Students may only set participation to attending or not_attending',
                });
              }
            }
          }
          row.participation_response = body.participation_response;
          row.participation_responded_at =
            body.participation_response === 'pending' ? null : new Date().toISOString();
          updated.push({ ...row });
        }
        return jsonResponse(200, updated);
      }
    }

    // REST: document_requirements
    if (pathname === '/rest/v1/document_requirements') {
      if (method === 'GET') {
        let visible = [];
        if (ctx.kind === 'service_role') {
          visible = [...requirements.values()];
        } else if (canReadUserScope(ctx)) {
          if (
            ctx.profile.role === 'admin' ||
            ctx.profile.role === 'teacher' ||
            leakCrossMemberReads
          ) {
            visible = [...requirements.values()];
          } else {
            visible = [...requirements.values()].filter((req) =>
              isAssigned(ctx.user.id, req.event_id),
            );
          }
        }
        return jsonResponse(200, filterAndProject(visible, url));
      }

      if (method === 'POST') {
        const canCreate =
          ctx.kind === 'service_role' ||
          (ctx.kind === 'user' && ctx.profile.is_active === true && ctx.profile.role === 'admin');
        if (!canCreate) {
          return jsonResponse(403, { message: 'Forbidden' });
        }
        const reqRow = {
          id: randomUUID(),
          ...body,
        };
        requirements.set(reqRow.id, reqRow);
        return jsonResponse(201, [{ ...reqRow }]);
      }
    }

    // REST: document_uploads
    if (pathname === '/rest/v1/document_uploads') {
      if (method === 'GET') {
        let visible = [];
        if (ctx.kind === 'service_role') {
          visible = [...uploads.values()];
        } else if (canReadUserScope(ctx)) {
          if (
            ctx.profile.role === 'admin' ||
            ctx.profile.role === 'teacher' ||
            leakCrossMemberReads
          ) {
            visible = [...uploads.values()];
          } else {
            visible = [...uploads.values()].filter((u) => u.member_id === ctx.user.id);
          }
        }
        return jsonResponse(200, filterAndProject(visible, url));
      }

      if (method === 'POST') {
        const isAdminOrService =
          ctx.kind === 'service_role' ||
          (ctx.kind === 'user' && ctx.profile.is_active === true && ctx.profile.role === 'admin');
        const isMemberAllowed =
          ctx.kind === 'user' &&
          ctx.profile.is_active === true &&
          body.member_id === ctx.user.id &&
          isAssigned(ctx.user.id, body.event_id) &&
          (body.status === 'uploaded' ||
            (allowMemberPaperDelivered && body.status === 'paper_delivered'));
        const isAllowed =
          (isAdminOrService &&
            (body.status === 'uploaded' || body.status === 'paper_delivered')) ||
          isMemberAllowed;
        if (!isAllowed) {
          return jsonResponse(403, { message: 'Upload insert rejected by RLS' });
        }
        const status = body.status === 'paper_delivered' ? 'paper_delivered' : 'uploaded';
        const row = {
          id: randomUUID(),
          requirement_id: body.requirement_id,
          event_id: body.event_id,
          member_id: body.member_id,
          file_path: status === 'paper_delivered' ? null : body.file_path,
          file_name: status === 'paper_delivered' ? null : body.file_name,
          mime_type: status === 'paper_delivered' ? null : body.mime_type,
          file_size_bytes: status === 'paper_delivered' ? null : body.file_size_bytes,
          status,
          review_note: status === 'paper_delivered' ? (body.review_note ?? null) : null,
          reviewed_by:
            status === 'paper_delivered' ? (ctx.user?.id ?? 'service_role') : null,
          reviewed_at: status === 'paper_delivered' ? new Date().toISOString() : null,
        };
        uploads.set(row.id, row);
        return jsonResponse(201, [{ ...row }]);
      }

      if (method === 'DELETE') {
        const idEq = url.searchParams.get('id');
        const targetId = idEq?.startsWith('eq.') ? idEq.slice(3) : null;
        const isAdminOrService =
          ctx.kind === 'service_role' ||
          (ctx.kind === 'user' && ctx.profile.is_active === true && ctx.profile.role === 'admin');
        if (!isAdminOrService) {
          return jsonResponse(403, { message: 'Forbidden' });
        }
        if (targetId) {
          uploads.delete(targetId);
        }
        return jsonResponse(200, []);
      }

      if (method === 'PATCH') {
        const idEq = url.searchParams.get('id');
        const targetId = idEq?.startsWith('eq.') ? idEq.slice(3) : null;
        const row = targetId ? uploads.get(targetId) : null;
        if (!row) {
          return jsonResponse(200, []);
        }

        const isAdminOrService =
          ctx.kind === 'service_role' ||
          (ctx.kind === 'user' && ctx.profile.is_active === true && ctx.profile.role === 'admin');

        if (isAdminOrService) {
          Object.assign(row, body);
          if (
            body.status === 'approved' ||
            body.status === 'rejected' ||
            body.status === 'paper_delivered'
          ) {
            row.reviewed_by = ctx.user?.id ?? 'service_role';
            row.reviewed_at = new Date().toISOString();
          }
          return jsonResponse(200, [{ ...row }]);
        }

        const isOwner =
          ctx.kind === 'user' &&
          ctx.profile.is_active === true &&
          row.member_id === ctx.user.id;
        if (!isOwner) {
          return jsonResponse(403, { message: 'Forbidden' });
        }

        if (row.status === 'approved' || row.status === 'paper_delivered') {
          return jsonResponse(403, { message: 'Approved or paper-delivered uploads are locked' });
        }

        const touchesReviewFields =
          (body.status !== undefined && body.status !== 'uploaded') ||
          'review_note' in body ||
          'reviewed_by' in body ||
          'reviewed_at' in body;

        if (touchesReviewFields && !(allowSelfApproveUpload && body.status === 'approved')) {
          return jsonResponse(403, { message: 'Members cannot approve or review uploads' });
        }

        Object.assign(row, body);
        return jsonResponse(200, [{ ...row }]);
      }
    }

    // REST: payments
    if (pathname === '/rest/v1/payments') {
      if (method === 'GET') {
        let visible = [];
        if (ctx.kind === 'service_role') {
          visible = [...payments.values()];
        } else if (canReadUserScope(ctx)) {
          if (
            ctx.profile.role === 'admin' ||
            ctx.profile.role === 'teacher' ||
            leakCrossMemberReads
          ) {
            visible = [...payments.values()];
          } else {
            visible = [...payments.values()].filter((p) => p.member_id === ctx.user.id);
          }
        }
        return jsonResponse(200, filterAndProject(visible, url));
      }

      if (method === 'PATCH') {
        const idEq = url.searchParams.get('id');
        const targetId = idEq?.startsWith('eq.') ? idEq.slice(3) : null;
        const row = targetId ? payments.get(targetId) : null;
        if (!row) {
          return jsonResponse(200, []);
        }

        const isAdminOrService =
          ctx.kind === 'service_role' ||
          (ctx.kind === 'user' && ctx.profile.is_active === true && ctx.profile.role === 'admin');

        if (isAdminOrService) {
          Object.assign(row, body);
          if (body.status === 'paid') {
            row.marked_by = ctx.user?.id ?? 'service_role';
            row.marked_at = new Date().toISOString();
          }
          return jsonResponse(200, [{ ...row }]);
        }

        const isOwner =
          ctx.kind === 'user' &&
          ctx.profile.is_active === true &&
          row.member_id === ctx.user.id;
        if (!isOwner) {
          return jsonResponse(403, { message: 'Forbidden' });
        }

        if (body.status === 'paid') {
          if (!allowSelfMarkPaid) {
            return jsonResponse(403, { message: 'Members cannot mark payments paid' });
          }
          row.status = 'paid';
          return jsonResponse(200, [{ ...row }]);
        }

        if (
          body.status === 'pending' &&
          row.status === 'to_pay' &&
          ['paypal', 'iban', 'all'].includes(row.method)
        ) {
          row.status = 'pending';
          row.member_marked_pending_at = new Date().toISOString();
          return jsonResponse(200, [{ ...row }]);
        }

        return jsonResponse(403, { message: 'Invalid payment status transition for member' });
      }
    }

    // REST: event_emails
    if (pathname === '/rest/v1/event_emails') {
      const isAdminOrService =
        ctx.kind === 'service_role' ||
        (ctx.kind === 'user' && ctx.profile.is_active === true && ctx.profile.role === 'admin');
      if (method === 'GET') {
        const visible = isAdminOrService || leakEmailTables ? [...eventEmails.values()] : [];
        return jsonResponse(200, filterAndProject(visible, url));
      }
      if (!isAdminOrService && !leakEmailTables) {
        return jsonResponse(403, { message: 'Only admin can modify event_emails' });
      }
      if (method === 'POST') {
        const row = { id: randomUUID(), ...body };
        eventEmails.set(row.id, row);
        return jsonResponse(201, [{ ...row }]);
      }
      if (method === 'PATCH') {
        const matched = filterRows([...eventEmails.values()], url);
        const updated = matched.map((r) => ({ ...r, ...body }));
        return jsonResponse(200, updated);
      }
    }

    // REST: event_email_logs
    if (pathname === '/rest/v1/event_email_logs') {
      const isAdminOrService =
        ctx.kind === 'service_role' ||
        (ctx.kind === 'user' && ctx.profile.is_active === true && ctx.profile.role === 'admin');
      if (method === 'GET') {
        const visible = isAdminOrService || leakEmailTables ? [...eventEmailLogs.values()] : [];
        return jsonResponse(200, filterAndProject(visible, url));
      }
      if (method === 'POST') {
        if (ctx.kind !== 'service_role' && !leakEmailTables) {
          return jsonResponse(403, { message: 'Only backend sender can insert event_email_logs' });
        }
        const row = { id: randomUUID(), ...body };
        eventEmailLogs.set(row.id, row);
        return jsonResponse(201, [{ ...row }]);
      }
    }

    return jsonResponse(404, { message: `Unhandled mock route: ${method} ${pathname}` });
  };

  return {
    fetchImpl,
    state: {
      users,
      profiles,
      events,
      get eventMembers() {
        return eventMembers;
      },
      requirements,
      uploads,
      payments,
      storageObjects,
      authHeadersSeen,
      createdUserIds,
      deletedUserIds,
      deletedEventIds,
      deletedStoragePaths,
      get secretInAuthHeader() {
        return secretInAuthHeader;
      },
      get publishableInAuthHeader() {
        return publishableInAuthHeader;
      },
    },
  };
}

test('Happy path 1: fresh DB (0 admins) + sb_publishable_/sb_secret_ keys + Edge Function 403 passes all checks and cleans up all temp state', async () => {
  const mock = createMockSupabaseFetch({
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    edgeFunctionStatus: 403,
  });

  const summary = await runRlsVerificationSuite({
    supabaseUrl: 'https://mock.supabase.local',
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    fetchImpl: mock.fetchImpl,
    logger: SILENT_LOGGER,
  });

  assert.equal(summary.passed, true);
  assert.equal(summary.results.length, 19);
  assert.equal(
    summary.results.every((r) => r.ok === true && r.skipped === false),
    true,
  );

  // Never put sb_secret_ or sb_publishable_ in Authorization headers
  assert.equal(mock.state.secretInAuthHeader, false);
  assert.equal(mock.state.publishableInAuthHeader, false);
  assert.equal(
    mock.state.authHeadersSeen.some(
      (h) => h.includes(MODERN_SECRET_KEY) || h.includes(MODERN_PUBLIC_KEY),
    ),
    false,
  );

  // Secrets must not leak into summary details
  const joinedDetails = summary.results.map((r) => r.detail).join(' ');
  assert.equal(joinedDetails.includes(MODERN_SECRET_KEY), false);
  assert.equal(joinedDetails.includes(MODERN_PUBLIC_KEY), false);

  // Temp admin + Member A + Member B + Teacher + event + storage all cleaned up in finally
  assert.equal(mock.state.createdUserIds.length, 4);
  assert.equal(mock.state.deletedUserIds.length, 4);
  assert.equal(mock.state.deletedEventIds.length, 2);
  assert.equal(mock.state.deletedStoragePaths.length, 1);
  assert.equal(mock.state.users.size, 0);
  assert.equal(mock.state.profiles.size, 0);
  assert.equal(mock.state.events.size, 0);
  assert.equal(mock.state.eventMembers.length, 0);
  assert.equal(mock.state.requirements.size, 0);
  assert.equal(mock.state.uploads.size, 0);
  assert.equal(mock.state.payments.size, 0);
  assert.equal(mock.state.storageObjects.size, 0);
});

test('Happy path 2: existing admin without ADMIN_EMAIL/ADMIN_PASSWORD + legacy JWT keys + Edge Function 404 passes with 10a and 12 skipped and preserves real admin', async () => {
  const existingAdmin = {
    id: 'real-admin-uuid-001',
    email: 'owner@group.example',
    password: 'RealAdminSecretPassword!1',
    full_name: 'Real Group Admin',
  };
  const mock = createMockSupabaseFetch({
    publicKey: LEGACY_PUBLIC_JWT,
    secretKey: LEGACY_SECRET_JWT,
    existingAdmin,
    edgeFunctionStatus: 404,
    emailEdgeFunctionStatus: 404,
  });

  const summary = await runRlsVerificationSuite({
    supabaseUrl: 'https://mock.supabase.local',
    publicKey: LEGACY_PUBLIC_JWT,
    secretKey: LEGACY_SECRET_JWT,
    fetchImpl: mock.fetchImpl,
    logger: SILENT_LOGGER,
  });

  assert.equal(summary.passed, true);
  assert.equal(summary.results.length, 19);

  const check10a = summary.results.find((r) => r.id === '10a');
  const check10b = summary.results.find((r) => r.id === '10b');
  const check12 = summary.results.find((r) => r.id === 12);
  const check13a = summary.results.find((r) => r.id === '13a');
  const check13b = summary.results.find((r) => r.id === '13b');

  assert.equal(check10a?.skipped, true);
  assert.equal(check10a?.ok, true);
  assert.equal(check10b?.skipped, false);
  assert.equal(check10b?.ok, true);
  assert.equal(check12?.skipped, true);
  assert.equal(check12?.ok, true);
  assert.equal(check13a?.skipped, false);
  assert.equal(check13a?.ok, true);
  assert.equal(check13b?.skipped, true);
  assert.equal(check13b?.ok, true);

  for (const r of summary.results) {
    assert.equal(r.ok, true);
    if (r.id !== '10a' && r.id !== 12 && r.id !== '13b') {
      assert.equal(r.skipped, false, `Expected check ${r.id} not to be skipped`);
    }
  }

  // Pre-existing real admin must NOT be deleted; only Member A, B & Teacher are created and deleted
  assert.equal(mock.state.createdUserIds.length, 3);
  assert.equal(mock.state.deletedUserIds.length, 3);
  assert.equal(mock.state.deletedUserIds.includes(existingAdmin.id), false);
  assert.equal(mock.state.users.has(existingAdmin.id), true);
  assert.equal(mock.state.profiles.has(existingAdmin.id), true);
  assert.equal(mock.state.users.size, 1);
  assert.equal(mock.state.events.size, 0);
  assert.equal(mock.state.storageObjects.size, 0);
});

test('Happy path 3: existing admin WITH ADMIN_EMAIL/ADMIN_PASSWORD runs Check 10a actively and preserves real admin', async () => {
  const existingAdmin = {
    id: 'real-admin-uuid-002',
    email: 'owner@group.example',
    password: 'RealAdminSecretPassword!2',
    full_name: 'Real Group Admin',
  };
  const mock = createMockSupabaseFetch({
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    existingAdmin,
    edgeFunctionStatus: 403,
  });

  const summary = await runRlsVerificationSuite({
    supabaseUrl: 'https://mock.supabase.local',
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    adminEmail: '  OWNER@GROUP.EXAMPLE  ',
    adminPassword: existingAdmin.password,
    fetchImpl: mock.fetchImpl,
    logger: SILENT_LOGGER,
  });

  assert.equal(summary.passed, true);
  assert.equal(summary.results.length, 19);

  const check10a = summary.results.find((r) => r.id === '10a');
  assert.equal(check10a?.skipped, false);
  assert.equal(check10a?.ok, true);
  assert.equal(
    summary.results.every((r) => r.ok === true && r.skipped === false),
    true,
  );

  // Real admin preserved; only Member A, B & Teacher deleted
  assert.equal(mock.state.createdUserIds.length, 3);
  assert.equal(mock.state.deletedUserIds.length, 3);
  assert.equal(mock.state.deletedUserIds.includes(existingAdmin.id), false);
  assert.equal(mock.state.users.has(existingAdmin.id), true);
  assert.equal(mock.state.profiles.has(existingAdmin.id), true);
  assert.equal(mock.state.events.size, 0);
  assert.equal(mock.state.storageObjects.size, 0);
});

test('Regression: cross-member DB leak fails Check 3 and still cleans up all temp state in finally', async () => {
  const mock = createMockSupabaseFetch({
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    leakCrossMemberReads: true,
  });

  const summary = await runRlsVerificationSuite({
    supabaseUrl: 'https://mock.supabase.local',
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    fetchImpl: mock.fetchImpl,
    logger: SILENT_LOGGER,
  });

  assert.equal(summary.passed, false);
  const check3 = summary.results.find((r) => r.id === 3);
  assert.equal(check3?.ok, false);

  assert.equal(mock.state.deletedUserIds.length, 4);
  assert.equal(mock.state.users.size, 0);
  assert.equal(mock.state.events.size, 0);
  assert.equal(mock.state.storageObjects.size, 0);
});

test('Regression: self-approve upload allowed fails Check 8 and still cleans up all temp state in finally', async () => {
  const mock = createMockSupabaseFetch({
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    allowSelfApproveUpload: true,
  });

  const summary = await runRlsVerificationSuite({
    supabaseUrl: 'https://mock.supabase.local',
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    fetchImpl: mock.fetchImpl,
    logger: SILENT_LOGGER,
  });

  assert.equal(summary.passed, false);
  const check8 = summary.results.find((r) => r.id === 8);
  assert.equal(check8?.ok, false);

  assert.equal(mock.state.deletedUserIds.length, 4);
  assert.equal(mock.state.users.size, 0);
  assert.equal(mock.state.events.size, 0);
  assert.equal(mock.state.storageObjects.size, 0);
});

test('Regression: self-mark-paid allowed fails Check 9 and still cleans up all temp state in finally', async () => {
  const mock = createMockSupabaseFetch({
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    allowSelfMarkPaid: true,
  });

  const summary = await runRlsVerificationSuite({
    supabaseUrl: 'https://mock.supabase.local',
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    fetchImpl: mock.fetchImpl,
    logger: SILENT_LOGGER,
  });

  assert.equal(summary.passed, false);
  const check9 = summary.results.find((r) => r.id === 9);
  assert.equal(check9?.ok, false);

  assert.equal(mock.state.deletedUserIds.length, 4);
  assert.equal(mock.state.users.size, 0);
  assert.equal(mock.state.events.size, 0);
  assert.equal(mock.state.storageObjects.size, 0);
});

test('Regression: deactivated Member A still able to read own data fails Check 11 and still cleans up all temp state in finally', async () => {
  const mock = createMockSupabaseFetch({
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    allowDeactivatedMemberRead: true,
  });

  const summary = await runRlsVerificationSuite({
    supabaseUrl: 'https://mock.supabase.local',
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    fetchImpl: mock.fetchImpl,
    logger: SILENT_LOGGER,
  });

  assert.equal(summary.passed, false);
  const check11 = summary.results.find((r) => r.id === 11);
  assert.equal(check11?.ok, false);

  assert.equal(mock.state.deletedUserIds.length, 4);
  assert.equal(mock.state.users.size, 0);
  assert.equal(mock.state.events.size, 0);
  assert.equal(mock.state.storageObjects.size, 0);
});

test('Regression: member inserting paper_delivered fails Check 8b and still cleans up all temp state in finally', async () => {
  const mock = createMockSupabaseFetch({
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    allowMemberPaperDelivered: true,
  });

  const summary = await runRlsVerificationSuite({
    supabaseUrl: 'https://mock.supabase.local',
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    fetchImpl: mock.fetchImpl,
    logger: SILENT_LOGGER,
  });

  assert.equal(summary.passed, false);
  const check8b = summary.results.find((r) => r.id === '8b');
  assert.equal(check8b?.ok, false);

  assert.equal(mock.state.deletedUserIds.length, 4);
  assert.equal(mock.state.users.size, 0);
  assert.equal(mock.state.events.size, 0);
  assert.equal(mock.state.uploads.size, 0);
  assert.equal(mock.state.storageObjects.size, 0);
});

test('Regression: leaking event_emails/event_email_logs fails Check 13a and cleans up temp state', async () => {
  const mock = createMockSupabaseFetch({
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    leakEmailTables: true,
  });

  const summary = await runRlsVerificationSuite({
    supabaseUrl: 'https://mock.supabase.local',
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    fetchImpl: mock.fetchImpl,
    logger: SILENT_LOGGER,
  });

  assert.equal(summary.passed, false);
  const check13a = summary.results.find((r) => r.id === '13a');
  assert.equal(check13a?.ok, false);
  assert.equal(mock.state.deletedUserIds.length, 4);
  assert.equal(mock.state.events.size, 0);
});

test('Regression: Teacher write/storage/RPC access fails Check 14 and cross-student participation fails Check 15', async () => {
  const mockTeacher = createMockSupabaseFetch({
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    allowTeacherMutation: true,
  });
  const summaryTeacher = await runRlsVerificationSuite({
    supabaseUrl: 'https://mock.supabase.local',
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    fetchImpl: mockTeacher.fetchImpl,
    logger: SILENT_LOGGER,
  });
  assert.equal(summaryTeacher.passed, false);
  assert.equal(summaryTeacher.results.find((r) => r.id === 14)?.ok, false);
  assert.equal(mockTeacher.state.deletedUserIds.length, 4);

  const mockCross = createMockSupabaseFetch({
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    allowCrossStudentParticipation: true,
  });
  const summaryCross = await runRlsVerificationSuite({
    supabaseUrl: 'https://mock.supabase.local',
    publicKey: MODERN_PUBLIC_KEY,
    secretKey: MODERN_SECRET_KEY,
    fetchImpl: mockCross.fetchImpl,
    logger: SILENT_LOGGER,
  });
  assert.equal(summaryCross.passed, false);
  assert.equal(summaryCross.results.find((r) => r.id === 15)?.ok, false);
  assert.equal(mockCross.state.deletedUserIds.length, 4);
});
