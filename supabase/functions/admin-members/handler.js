const UPPER_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER_CHARS = 'abcdefghijkmnopqrstuvwxyz';
const DIGIT_CHARS = '23456789';
const SYMBOL_CHARS = '!@#$%^&*-_=+?';
const ALL_CHARS = UPPER_CHARS + LOWER_CHARS + DIGIT_CHARS + SYMBOL_CHARS;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]{1,64}@(?:[^\s@.]+\.)+[^\s@.]{2,}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PROFILE_SELECT_COLS = 'id, email, full_name, role, is_active, archived_at, created_at, updated_at';

/**
 * Return an unbiased random integer in [0, maxExclusive) using rejection sampling.
 */
function randomInt(maxExclusive, cryptoObj) {
  if (!Number.isInteger(maxExclusive) || maxExclusive <= 0 || maxExclusive > 0x100000000) {
    throw new RangeError('maxExclusive must be an integer between 1 and 2^32.');
  }
  if (maxExclusive === 1) return 0;

  const limit = 0x100000000 - (0x100000000 % maxExclusive);
  const buf = new Uint32Array(1);

  while (true) {
    cryptoObj.getRandomValues(buf);
    const value = buf[0];
    if (value < limit) {
      return value % maxExclusive;
    }
  }
}

function pickChar(charset, cryptoObj) {
  return charset[randomInt(charset.length, cryptoObj)];
}

/**
 * Generate an unambiguous, cryptographically random password containing at least
 * one uppercase letter, lowercase letter, digit, and symbol.
 */
export function generateSecurePassword(length = 16, cryptoObj = globalThis.crypto) {
  if (!Number.isInteger(length) || length < 12) {
    throw new RangeError('Password length must be an integer >= 12.');
  }
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
    throw new Error('A crypto implementation with getRandomValues is required.');
  }

  const chars = [
    pickChar(UPPER_CHARS, cryptoObj),
    pickChar(LOWER_CHARS, cryptoObj),
    pickChar(DIGIT_CHARS, cryptoObj),
    pickChar(SYMBOL_CHARS, cryptoObj),
  ];

  for (let i = chars.length; i < length; i += 1) {
    chars.push(pickChar(ALL_CHARS, cryptoObj));
  }

  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1, cryptoObj);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }

  return chars.join('');
}

function buildCorsHeaders(allowedOrigin) {
  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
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

function normalizeEmail(raw) {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  if (email.length === 0 || email.length > 254) return null;
  if (
    CONTROL_CHAR_RE.test(email) ||
    email.startsWith('.') ||
    email.includes('..') ||
    email.includes('.@') ||
    !EMAIL_RE.test(email)
  ) {
    return null;
  }
  return email;
}

function normalizeFullName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (name.length < 1 || name.length > 120) return null;
  return name;
}

function normalizeUuid(raw) {
  if (typeof raw !== 'string') return null;
  const id = raw.trim().toLowerCase();
  return UUID_RE.test(id) ? id : null;
}

function normalizeManagedRole(raw, { defaultRole = null } = {}) {
  if (raw === undefined || raw === null) return defaultRole;
  if (typeof raw !== 'string') return null;
  const role = raw.trim().toLowerCase();
  if (role === '') return defaultRole;
  if (role === 'member' || role === 'teacher') return role;
  return null;
}

function isDuplicateEmailError(err) {
  if (!err) return false;
  const code = String(err.code || '').toLowerCase();
  const status = Number(err.status || 0);
  const msg = String(err.message || '').toLowerCase();
  return (
    code === 'email_exists' ||
    code === 'user_already_exists' ||
    code === '23505' ||
    status === 409 ||
    msg.includes('already been registered') ||
    msg.includes('already exists') ||
    msg.includes('email_exists') ||
    msg.includes('duplicate key')
  );
}

async function fetchProfileById(supabaseAdmin, userId) {
  const query = supabaseAdmin
    .from('profiles')
    .select(PROFILE_SELECT_COLS)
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

async function runWithCredentialGrant(supabaseAdmin, userId, fn) {
  const { error: grantError } = await supabaseAdmin.rpc('admin_grant_credential_change', {
    p_user_id: userId,
    p_ttl_seconds: 15,
  });

  if (grantError) {
    return { grantError, opError: null, threw: false };
  }

  let opError = null;
  let threw = false;

  try {
    const result = await fn();
    opError = result?.error ?? null;
  } catch {
    threw = true;
  } finally {
    try {
      await supabaseAdmin.rpc('admin_clear_credential_change', {
        p_user_id: userId,
      });
    } catch {
      // Best-effort clear; grant also expires automatically after TTL.
    }
  }

  return { grantError: null, opError, threw };
}

async function handleCreateMember({ body, supabaseAdmin, cryptoObj, origin }) {
  const email = normalizeEmail(body.email);
  const fullName = normalizeFullName(body.full_name);
  const role = normalizeManagedRole(body.role, { defaultRole: 'member' });

  if (!email) {
    return jsonResponse(400, { error: 'Valid email (<= 254 chars) is required' }, origin);
  }
  if (!fullName) {
    return jsonResponse(400, { error: 'full_name must be 1..120 characters' }, origin);
  }
  if (!role) {
    return jsonResponse(400, { error: "role must be 'member' or 'teacher'" }, origin);
  }

  const password = generateSecurePassword(16, cryptoObj);

  const { data: createdData, error: createError } = await supabaseAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: fullName },
  });

  if (createError) {
    if (isDuplicateEmailError(createError)) {
      return jsonResponse(409, { error: 'A member with this email already exists' }, origin);
    }
    return jsonResponse(500, { error: 'Failed to create member auth account' }, origin);
  }

  const createdUserId = createdData?.user?.id;
  if (!createdUserId) {
    return jsonResponse(500, { error: 'Failed to create member auth account' }, origin);
  }

  const { data: member, error: upsertError } = await supabaseAdmin
    .from('profiles')
    .upsert(
      {
        id: createdUserId,
        email,
        full_name: fullName,
        role,
        is_active: true,
        archived_at: null,
      },
      { onConflict: 'id' },
    )
    .select(PROFILE_SELECT_COLS)
    .single();

  if (upsertError || !member) {
    try {
      await supabaseAdmin.auth.admin.deleteUser(createdUserId);
    } catch {
      // Best-effort rollback of orphan auth user.
    }
    if (isDuplicateEmailError(upsertError)) {
      return jsonResponse(409, { error: 'A member with this email already exists' }, origin);
    }
    return jsonResponse(500, { error: 'Failed to save member profile' }, origin);
  }

  return jsonResponse(201, { member, temporary_password: password }, origin);
}

async function handleUpdateMember({ body, supabaseAdmin, origin }) {
  const userId = normalizeUuid(body.user_id);
  const fullName = normalizeFullName(body.full_name);
  const email = normalizeEmail(body.email);

  if (!userId) {
    return jsonResponse(400, { error: 'Valid user_id UUID is required' }, origin);
  }
  if (!fullName) {
    return jsonResponse(400, { error: 'full_name must be 1..120 characters' }, origin);
  }
  if (!email) {
    return jsonResponse(400, { error: 'Valid email (<= 254 chars) is required' }, origin);
  }

  const { data: existing, error: loadError } = await fetchProfileById(supabaseAdmin, userId);
  if (loadError) {
    return jsonResponse(500, { error: 'Failed to load member profile' }, origin);
  }
  if (!existing) {
    return jsonResponse(404, { error: 'Member not found' }, origin);
  }
  if (existing.role !== 'member' && existing.role !== 'teacher') {
    return jsonResponse(403, { error: 'Forbidden: target account is not a member or teacher' }, origin);
  }

  const nextRole = normalizeManagedRole(body.role, { defaultRole: existing.role });
  if (!nextRole) {
    return jsonResponse(400, { error: "role must be 'member' or 'teacher'" }, origin);
  }

  if (existing.role === 'member' && nextRole === 'teacher') {
    const { data: assignedRows, error: assignedError } = await supabaseAdmin
      .from('event_members')
      .select('event_id')
      .eq('member_id', userId)
      .limit(1);

    if (assignedError) {
      return jsonResponse(500, { error: 'Failed to check student event assignments' }, origin);
    }
    if (Array.isArray(assignedRows) && assignedRows.length > 0) {
      return jsonResponse(
        409,
        { error: 'Cannot change role to teacher while student is assigned to events' },
        origin,
      );
    }
  }

  if (email !== String(existing.email || '').trim().toLowerCase()) {
    const { grantError, opError, threw } = await runWithCredentialGrant(
      supabaseAdmin,
      userId,
      () =>
        supabaseAdmin.auth.admin.updateUserById(userId, {
          email,
          email_confirm: true,
        }),
    );

    if (grantError) {
      return jsonResponse(500, { error: 'Failed to authorize email update' }, origin);
    }
    if (threw) {
      return jsonResponse(500, { error: 'Failed to update member email' }, origin);
    }
    if (opError) {
      if (isDuplicateEmailError(opError)) {
        return jsonResponse(409, { error: 'A member with this email already exists' }, origin);
      }
      return jsonResponse(500, { error: 'Failed to update member email' }, origin);
    }
  }

  const { data: member, error: updateError } = await supabaseAdmin
    .from('profiles')
    .update({
      full_name: fullName,
      email,
      ...(nextRole !== existing.role ? { role: nextRole } : {}),
    })
    .eq('id', userId)
    .select(PROFILE_SELECT_COLS)
    .single();

  if (updateError || !member) {
    if (isDuplicateEmailError(updateError)) {
      return jsonResponse(409, { error: 'A member with this email already exists' }, origin);
    }
    return jsonResponse(500, { error: 'Failed to update member profile' }, origin);
  }

  return jsonResponse(200, { member }, origin);
}

async function handleResetPassword({ body, supabaseAdmin, cryptoObj, origin }) {
  const userId = normalizeUuid(body.user_id);
  if (!userId) {
    return jsonResponse(400, { error: 'Valid user_id UUID is required' }, origin);
  }

  const { data: existing, error: loadError } = await fetchProfileById(supabaseAdmin, userId);
  if (loadError) {
    return jsonResponse(500, { error: 'Failed to load member profile' }, origin);
  }
  if (!existing) {
    return jsonResponse(404, { error: 'Member not found' }, origin);
  }
  if (existing.role !== 'member' && existing.role !== 'teacher') {
    return jsonResponse(403, { error: 'Forbidden: target account is not a member or teacher' }, origin);
  }

  const password = generateSecurePassword(16, cryptoObj);

  const { grantError, opError, threw } = await runWithCredentialGrant(
    supabaseAdmin,
    userId,
    () =>
      supabaseAdmin.auth.admin.updateUserById(userId, {
        password,
      }),
  );

  if (grantError) {
    return jsonResponse(500, { error: 'Failed to authorize password reset' }, origin);
  }
  if (threw || opError) {
    return jsonResponse(500, { error: 'Failed to reset member password' }, origin);
  }

  const { error: revokeError } = await supabaseAdmin.rpc('admin_revoke_user_sessions', {
    p_user_id: userId,
  });

  if (revokeError) {
    return jsonResponse(500, { error: 'Password updated, but session revocation failed' }, origin);
  }

  return jsonResponse(200, { user_id: userId, temporary_password: password }, origin);
}

async function handleSetMemberActive({ body, callerId, supabaseAdmin, origin }) {
  const userId = normalizeUuid(body.user_id);
  if (!userId) {
    return jsonResponse(400, { error: 'Valid user_id UUID is required' }, origin);
  }
  if (typeof body.is_active !== 'boolean') {
    return jsonResponse(400, { error: 'is_active boolean is required' }, origin);
  }
  if (userId === callerId) {
    return jsonResponse(403, { error: 'Forbidden: cannot modify your own active status' }, origin);
  }

  const { data: existing, error: loadError } = await fetchProfileById(supabaseAdmin, userId);
  if (loadError) {
    return jsonResponse(500, { error: 'Failed to load member profile' }, origin);
  }
  if (!existing) {
    return jsonResponse(404, { error: 'Member not found' }, origin);
  }
  if (existing.role !== 'member' && existing.role !== 'teacher') {
    return jsonResponse(403, { error: 'Forbidden: target account is not a member or teacher' }, origin);
  }

  const isActive = body.is_active;

  if (!isActive) {
    const { error: banError } = await supabaseAdmin.auth.admin.updateUserById(userId, {
      ban_duration: '876600h',
    });
    if (banError) {
      return jsonResponse(500, { error: 'Failed to deactivate member account' }, origin);
    }

    const { error: revokeError } = await supabaseAdmin.rpc('admin_revoke_user_sessions', {
      p_user_id: userId,
    });
    if (revokeError) {
      return jsonResponse(500, { error: 'Failed to revoke deactivated member sessions' }, origin);
    }
  } else {
    const { error: unbanError } = await supabaseAdmin.auth.admin.updateUserById(userId, {
      ban_duration: 'none',
    });
    if (unbanError) {
      return jsonResponse(500, { error: 'Failed to reactivate member account' }, origin);
    }
  }

  const { data: member, error: updateError } = await supabaseAdmin
    .from('profiles')
    .update({
      is_active: isActive,
      archived_at: isActive ? null : new Date().toISOString(),
    })
    .eq('id', userId)
    .select(PROFILE_SELECT_COLS)
    .single();

  if (updateError || !member) {
    return jsonResponse(500, { error: 'Failed to update member status' }, origin);
  }

  return jsonResponse(200, { member }, origin);
}

/**
 * Create a Request handler for the admin-members Edge Function.
 */
export function createAdminMembersHandler({
  supabaseAdmin,
  allowedOrigin = '*',
  cryptoObj = globalThis.crypto,
}) {
  if (!supabaseAdmin) {
    throw new Error('supabaseAdmin client is required.');
  }

  const origin =
    typeof allowedOrigin === 'string' && allowedOrigin.trim().length > 0
      ? allowedOrigin.trim()
      : '*';

  return async function adminMembersHandler(req) {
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
      if (!callerProfile || callerProfile.role !== 'admin' || callerProfile.is_active !== true) {
        return jsonResponse(403, { error: 'Forbidden: active admin required' }, origin);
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

      const callerId = String(caller.id).toLowerCase();

      switch (body.action) {
        case 'create_member':
          return await handleCreateMember({ body, supabaseAdmin, cryptoObj, origin });
        case 'update_member':
          return await handleUpdateMember({ body, supabaseAdmin, origin });
        case 'reset_password':
          return await handleResetPassword({ body, supabaseAdmin, cryptoObj, origin });
        case 'set_member_active':
          return await handleSetMemberActive({ body, callerId, supabaseAdmin, origin });
        default:
          return jsonResponse(400, { error: 'Unknown or missing action' }, origin);
      }
    } catch {
      return jsonResponse(500, { error: 'Internal server error' }, origin);
    }
  };
}
