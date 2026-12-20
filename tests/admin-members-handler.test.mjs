import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  createAdminMembersHandler,
  generateSecurePassword,
} from '../supabase/functions/admin-members/handler.js';

const FUNCTION_URL = 'https://project.supabase.co/functions/v1/admin-members';
const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const SECOND_ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const MEMBER_ID = '33333333-3333-4333-8333-333333333333';
const MISSING_ID = '99999999-9999-4999-8999-999999999999';

function makeProfile(overrides = {}) {
  return {
    id: MEMBER_ID,
    email: 'member@example.com',
    full_name: 'Existing Member',
    role: 'member',
    is_active: true,
    archived_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function createMockSupabaseAdmin({
  tokens = {},
  profiles = {},
  users = {},
  eventMembers = [],
  hooks = {},
  omitMaybeSingle = false,
} = {}) {
  const calls = [];
  const tokenMap = new Map(Object.entries(tokens));
  const profileMap = new Map(
    Object.entries(profiles).map(([id, prof]) => [id.toLowerCase(), { ...prof }]),
  );
  const userMap = new Map(
    Object.entries(users).map(([id, usr]) => [id.toLowerCase(), { ...usr }]),
  );
  const eventMemberRows = eventMembers.map((r) => ({ ...r }));

  const supabaseAdmin = {
    calls,
    profileMap,
    userMap,
    auth: {
      async getUser(token) {
        calls.push({ op: 'auth.getUser', token });
        if (hooks.getUser) {
          return await hooks.getUser(token);
        }
        if (tokenMap.has(token)) {
          return tokenMap.get(token);
        }
        return { data: { user: null }, error: { message: 'Invalid JWT' } };
      },
      admin: {
        async createUser(payload) {
          calls.push({ op: 'auth.admin.createUser', payload: structuredClone(payload) });
          if (hooks.createUser) {
            return await hooks.createUser(payload);
          }
          const normalizedEmail = String(payload.email || '').trim().toLowerCase();
          for (const existing of userMap.values()) {
            if (String(existing.email || '').toLowerCase() === normalizedEmail) {
              return {
                data: { user: null },
                error: {
                  code: 'email_exists',
                  status: 422,
                  message: 'A user with this email address has already been registered',
                },
              };
            }
          }
          const id = randomUUID();
          const createdUser = {
            id,
            email: normalizedEmail,
            email_confirmed_at: payload.email_confirm ? new Date().toISOString() : null,
            user_metadata: payload.user_metadata ?? {},
          };
          userMap.set(id.toLowerCase(), createdUser);
          return { data: { user: createdUser }, error: null };
        },
        async updateUserById(userId, attributes) {
          calls.push({
            op: 'auth.admin.updateUserById',
            userId,
            attributes: structuredClone(attributes),
          });
          if (hooks.updateUserById) {
            return await hooks.updateUserById(userId, attributes);
          }
          const key = String(userId).toLowerCase();
          const user = userMap.get(key) ?? { id: userId, email: null };
          if (typeof attributes.email === 'string') {
            user.email = attributes.email;
          }
          if (typeof attributes.password === 'string') {
            user.password = attributes.password;
          }
          if (typeof attributes.ban_duration === 'string') {
            user.ban_duration = attributes.ban_duration;
          }
          userMap.set(key, user);
          return { data: { user }, error: null };
        },
        async deleteUser(userId) {
          calls.push({ op: 'auth.admin.deleteUser', userId });
          if (hooks.deleteUser) {
            return await hooks.deleteUser(userId);
          }
          userMap.delete(String(userId).toLowerCase());
          return { data: { user: null }, error: null };
        },
      },
    },
    async rpc(name, params) {
      calls.push({ op: 'rpc', name, params: structuredClone(params) });
      if (hooks.rpc) {
        return await hooks.rpc(name, params);
      }
      return { data: null, error: null };
    },
    from(table) {
      if (table === 'event_members') {
        return {
          select(columns) {
            return {
              eq(col, value) {
                return {
                  async limit(n) {
                    calls.push({ op: 'event_members.select', columns, eq: { [col]: value }, limit: n });
                    const matched = eventMemberRows
                      .filter((r) => String(r[col] || '').toLowerCase() === String(value).toLowerCase())
                      .slice(0, n);
                    return { data: matched, error: null };
                  },
                };
              },
            };
          },
        };
      }
      assert.equal(table, 'profiles');
      return {
        select(columns) {
          return {
            eq(col, value) {
              assert.equal(col, 'id');
              const resolveSelect = async (mode) => {
                calls.push({ op: 'profiles.select', mode, columns, eq: { [col]: value } });
                if (hooks.profileSelect) {
                  return await hooks.profileSelect(value, mode);
                }
                const found = profileMap.get(String(value).toLowerCase()) ?? null;
                if (mode === 'single' && !found) {
                  return {
                    data: null,
                    error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' },
                  };
                }
                return { data: found ? { ...found } : null, error: null };
              };

              const query = {
                single: () => resolveSelect('single'),
              };
              if (!omitMaybeSingle) {
                query.maybeSingle = () => resolveSelect('maybeSingle');
              }
              return query;
            },
          };
        },
        upsert(values, options) {
          return {
            select(columns) {
              return {
                async single() {
                  calls.push({
                    op: 'profiles.upsert',
                    columns,
                    values: structuredClone(values),
                    options: structuredClone(options),
                  });
                  if (hooks.profileUpsert) {
                    return await hooks.profileUpsert(values, options);
                  }
                  const now = new Date().toISOString();
                  const record = {
                    created_at: now,
                    updated_at: now,
                    ...values,
                  };
                  profileMap.set(String(values.id).toLowerCase(), record);
                  return { data: { ...record }, error: null };
                },
              };
            },
          };
        },
        update(values) {
          return {
            eq(col, value) {
              assert.equal(col, 'id');
              return {
                select(columns) {
                  return {
                    async single() {
                      calls.push({
                        op: 'profiles.update',
                        columns,
                        eq: { [col]: value },
                        values: structuredClone(values),
                      });
                      if (hooks.profileUpdate) {
                        return await hooks.profileUpdate(values, value);
                      }
                      const key = String(value).toLowerCase();
                      const existing = profileMap.get(key);
                      if (!existing) {
                        return { data: null, error: { code: 'PGRST116', message: 'Not found' } };
                      }
                      const updated = {
                        ...existing,
                        ...values,
                        updated_at: new Date().toISOString(),
                      };
                      profileMap.set(key, updated);
                      return { data: { ...updated }, error: null };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  return supabaseAdmin;
}

function createStandardMock(overrides = {}) {
  const adminProfile = makeProfile({
    id: ADMIN_ID,
    email: 'admin@example.com',
    full_name: 'Group Admin',
    role: 'admin',
    is_active: true,
  });
  const secondAdminProfile = makeProfile({
    id: SECOND_ADMIN_ID,
    email: 'admin2@example.com',
    full_name: 'Second Admin',
    role: 'admin',
    is_active: true,
  });
  const inactiveAdminId = '44444444-4444-4444-8444-444444444444';
  const inactiveAdminProfile = makeProfile({
    id: inactiveAdminId,
    email: 'inactive-admin@example.com',
    full_name: 'Inactive Admin',
    role: 'admin',
    is_active: false,
  });
  const memberProfile = makeProfile({
    id: MEMBER_ID,
    email: 'member@example.com',
    full_name: 'Existing Member',
    role: 'member',
    is_active: true,
  });

  return createMockSupabaseAdmin({
    tokens: {
      'admin-jwt': { data: { user: { id: ADMIN_ID, email: adminProfile.email } }, error: null },
      'member-jwt': { data: { user: { id: MEMBER_ID, email: memberProfile.email } }, error: null },
      'inactive-admin-jwt': {
        data: { user: { id: inactiveAdminId, email: inactiveAdminProfile.email } },
        error: null,
      },
      ...overrides.tokens,
    },
    profiles: {
      [ADMIN_ID]: adminProfile,
      [SECOND_ADMIN_ID]: secondAdminProfile,
      [inactiveAdminId]: inactiveAdminProfile,
      [MEMBER_ID]: memberProfile,
      ...overrides.profiles,
    },
    users: {
      [ADMIN_ID]: { id: ADMIN_ID, email: adminProfile.email },
      [SECOND_ADMIN_ID]: { id: SECOND_ADMIN_ID, email: secondAdminProfile.email },
      [inactiveAdminId]: { id: inactiveAdminId, email: inactiveAdminProfile.email },
      [MEMBER_ID]: { id: MEMBER_ID, email: memberProfile.email },
      ...overrides.users,
    },
    eventMembers: overrides.eventMembers,
    hooks: overrides.hooks,
    omitMaybeSingle: overrides.omitMaybeSingle,
  });
}

function makePostRequest(body, { token = 'admin-jwt', headers = {} } = {}) {
  const reqHeaders = new Headers(headers);
  if (token !== null && !reqHeaders.has('authorization')) {
    reqHeaders.set('Authorization', `Bearer ${token}`);
  }
  if (!reqHeaders.has('content-type')) {
    reqHeaders.set('Content-Type', 'application/json');
  }
  return new Request(FUNCTION_URL, {
    method: 'POST',
    headers: reqHeaders,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function readJson(response) {
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

test('createAdminMembersHandler requires supabaseAdmin', () => {
  assert.throws(() => createAdminMembersHandler({}), /supabaseAdmin client is required/);
});

test('OPTIONS CORS preflight returns 204 with CORS and Cache-Control: no-store headers', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({
    supabaseAdmin,
    allowedOrigin: 'https://group-hub.github.io',
  });

  const res = await handler(new Request(FUNCTION_URL, { method: 'OPTIONS' }));
  assert.equal(res.status, 204);
  assert.equal(await res.text(), '');
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://group-hub.github.io');
  assert.equal(res.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
  assert.equal(
    res.headers.get('access-control-allow-headers'),
    'authorization, x-client-info, apikey, content-type',
  );
  assert.equal(res.headers.get('vary'), 'Origin');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(supabaseAdmin.calls.length, 0);
});

test('non-POST requests return 405 with Allow header and no-store cache policy', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
    const res = await handler(new Request(FUNCTION_URL, { method }));
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST, OPTIONS');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const body = await readJson(res);
    assert.equal(body.error, 'Method not allowed');
  }
  assert.equal(supabaseAdmin.calls.length, 0);
});

test('missing or malformed Authorization header returns 401', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const invalidAuthHeaders = [
    undefined,
    '',
    'Basic dXNlcjpwYXNz',
    'Bearer',
    'Bearer    ',
    'Token admin-jwt',
  ];

  for (const authValue of invalidAuthHeaders) {
    const headers = authValue === undefined ? {} : { Authorization: authValue };
    const res = await handler(makePostRequest({ action: 'create_member' }, { token: null, headers }));
    assert.equal(res.status, 401);
    const body = await readJson(res);
    assert.match(body.error, /missing authorization bearer token/i);
  }
  assert.equal(supabaseAdmin.calls.length, 0);
});

test('invalid JWT (auth.getUser returns error or null user) returns 401', async () => {
  const supabaseAdmin = createStandardMock({
    tokens: {
      'null-user-jwt': { data: { user: null }, error: null },
      'error-jwt': { data: { user: null }, error: { message: 'Token expired' } },
    },
  });
  const handler = createAdminMembersHandler({ supabaseAdmin });

  for (const token of ['null-user-jwt', 'error-jwt', 'unrecognized-jwt']) {
    const res = await handler(makePostRequest({ action: 'create_member' }, { token }));
    assert.equal(res.status, 401);
    const body = await readJson(res);
    assert.match(body.error, /invalid or expired authorization token/i);
  }
});

test('non-admin caller (role: member) returns 403', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const res = await handler(
    makePostRequest(
      { action: 'create_member', email: 'new@example.com', full_name: 'New Person' },
      { token: 'member-jwt' },
    ),
  );
  assert.equal(res.status, 403);
  const body = await readJson(res);
  assert.match(body.error, /forbidden/i);
  assert.equal(
    supabaseAdmin.calls.some((c) => c.op === 'auth.admin.createUser'),
    false,
  );
});

test('inactive admin (role: admin, is_active: false) returns 403', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const res = await handler(
    makePostRequest(
      { action: 'create_member', email: 'new@example.com', full_name: 'New Person' },
      { token: 'inactive-admin-jwt' },
    ),
  );
  assert.equal(res.status, 403);
  const body = await readJson(res);
  assert.match(body.error, /forbidden/i);
});

test('caller profile lookup fallback works when maybeSingle is absent', async () => {
  const supabaseAdmin = createStandardMock({ omitMaybeSingle: true });
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const res = await handler(makePostRequest({ action: 'nonexistent' }));
  assert.equal(res.status, 400);
  const selectCall = supabaseAdmin.calls.find((c) => c.op === 'profiles.select');
  assert.equal(selectCall.mode, 'single');
});

test('generateSecurePassword satisfies strength, charset, min-length, and uniqueness guarantees', () => {
  const generated = new Set();
  const ambiguousRe = /[0O1lI]/;
  const symbolRe = /[!@#$%^&*\-_=+?]/;

  for (let i = 0; i < 50; i += 1) {
    const pw = generateSecurePassword();
    assert.ok(pw.length >= 16, `Expected length >= 16, got ${pw.length}`);
    assert.match(pw, /[A-Z]/, 'Missing uppercase character');
    assert.match(pw, /[a-z]/, 'Missing lowercase character');
    assert.match(pw, /[0-9]/, 'Missing digit character');
    assert.match(pw, symbolRe, 'Missing symbol character');
    assert.equal(ambiguousRe.test(pw), false, `Found ambiguous char in ${pw}`);
    generated.add(pw);
  }
  assert.equal(generated.size, 50, 'Expected unique passwords across calls');

  const pw12 = generateSecurePassword(12);
  assert.equal(pw12.length, 12);
  const pw24 = generateSecurePassword(24);
  assert.equal(pw24.length, 24);

  for (const invalidLen of [0, 8, 11, -1, 12.5, '16', null]) {
    assert.throws(() => generateSecurePassword(invalidLen), RangeError);
  }
});

test('create_member normalizes email, creates confirmed user + member profile -> 201 with temporary_password', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const res = await handler(
    makePostRequest({
      action: 'create_member',
      email: '  Alice.Rossi+Hub@Example.COM  ',
      full_name: '  Alice Rossi  ',
    }),
  );

  assert.equal(res.status, 201);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await readJson(res);
  assert.equal(body.member.email, 'alice.rossi+hub@example.com');
  assert.equal(body.member.full_name, 'Alice Rossi');
  assert.equal(body.member.role, 'member');
  assert.equal(body.member.is_active, true);
  assert.equal(body.member.archived_at, null);
  assert.ok(typeof body.temporary_password === 'string' && body.temporary_password.length >= 16);
  assert.equal(/[0O1lI]/.test(body.temporary_password), false);

  const createUserCall = supabaseAdmin.calls.find((c) => c.op === 'auth.admin.createUser');
  assert.ok(createUserCall);
  assert.equal(createUserCall.payload.email, 'alice.rossi+hub@example.com');
  assert.equal(createUserCall.payload.password, body.temporary_password);
  assert.equal(createUserCall.payload.email_confirm, true);
  assert.deepEqual(createUserCall.payload.user_metadata, { full_name: 'Alice Rossi' });

  const upsertCall = supabaseAdmin.calls.find((c) => c.op === 'profiles.upsert');
  assert.ok(upsertCall);
  assert.equal(upsertCall.values.email, 'alice.rossi+hub@example.com');
  assert.equal(upsertCall.values.full_name, 'Alice Rossi');
  assert.equal(upsertCall.values.role, 'member');
  assert.deepEqual(upsertCall.options, { onConflict: 'id' });
});

test('create_member returns 409 on duplicate email and 400 on invalid email or empty name', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const dupRes = await handler(
    makePostRequest({
      action: 'create_member',
      email: 'MEMBER@EXAMPLE.COM',
      full_name: 'Duplicate Member',
    }),
  );
  assert.equal(dupRes.status, 409);
  const dupBody = await readJson(dupRes);
  assert.match(dupBody.error, /already exists/i);
  assert.equal(
    supabaseAdmin.calls.some((c) => c.op === 'profiles.upsert'),
    false,
  );

  const badInputs = [
    { email: 'not-an-email', full_name: 'Valid Name' },
    { email: 'two..dots@example.com', full_name: 'Valid Name' },
    { email: '.leading@example.com', full_name: 'Valid Name' },
    { email: '', full_name: 'Valid Name' },
    { email: 'valid@example.com', full_name: '' },
    { email: 'valid@example.com', full_name: '   ' },
    { email: 'valid@example.com', full_name: 'x'.repeat(121) },
  ];

  for (const input of badInputs) {
    const res = await handler(makePostRequest({ action: 'create_member', ...input }));
    assert.equal(res.status, 400);
  }
});

test('update_member without email change skips credential grant and updates profile', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const res = await handler(
    makePostRequest({
      action: 'update_member',
      user_id: MEMBER_ID,
      full_name: '  Updated Member Name  ',
      email: '  MEMBER@Example.COM ',
    }),
  );

  assert.equal(res.status, 200);
  const body = await readJson(res);
  assert.equal(body.member.full_name, 'Updated Member Name');
  assert.equal(body.member.email, 'member@example.com');

  assert.equal(
    supabaseAdmin.calls.some((c) => c.op === 'rpc'),
    false,
  );
  assert.equal(
    supabaseAdmin.calls.some((c) => c.op === 'auth.admin.updateUserById'),
    false,
  );
  const updateCall = supabaseAdmin.calls.find((c) => c.op === 'profiles.update');
  assert.ok(updateCall);
  assert.deepEqual(updateCall.values, {
    full_name: 'Updated Member Name',
    email: 'member@example.com',
  });
});

test('update_member with email change grants credential change, updates auth user, clears grant in finally, and updates profile', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const res = await handler(
    makePostRequest({
      action: 'update_member',
      user_id: MEMBER_ID,
      full_name: 'Renamed Member',
      email: 'NEW.Email@Example.COM',
    }),
  );

  assert.equal(res.status, 200);
  const body = await readJson(res);
  assert.equal(body.member.email, 'new.email@example.com');
  assert.equal(body.member.full_name, 'Renamed Member');

  const ops = supabaseAdmin.calls.map((c) => (c.op === 'rpc' ? `rpc:${c.name}` : c.op));
  assert.deepEqual(ops, [
    'auth.getUser',
    'profiles.select',
    'profiles.select',
    'rpc:admin_grant_credential_change',
    'auth.admin.updateUserById',
    'rpc:admin_clear_credential_change',
    'profiles.update',
  ]);

  const grantCall = supabaseAdmin.calls.find(
    (c) => c.op === 'rpc' && c.name === 'admin_grant_credential_change',
  );
  assert.deepEqual(grantCall.params, { p_user_id: MEMBER_ID, p_ttl_seconds: 15 });

  const updateAuthCall = supabaseAdmin.calls.find((c) => c.op === 'auth.admin.updateUserById');
  assert.equal(updateAuthCall.userId, MEMBER_ID);
  assert.deepEqual(updateAuthCall.attributes, {
    email: 'new.email@example.com',
    email_confirm: true,
  });

  const clearCall = supabaseAdmin.calls.find(
    (c) => c.op === 'rpc' && c.name === 'admin_clear_credential_change',
  );
  assert.deepEqual(clearCall.params, { p_user_id: MEMBER_ID });
});

test('update_member clears credential grant in finally even when updateUserById fails or throws', async () => {
  for (const mode of ['error', 'throw']) {
    const supabaseAdmin = createStandardMock({
      hooks: {
        async updateUserById() {
          if (mode === 'throw') {
            throw new Error('Unexpected transport failure');
          }
          return { data: null, error: { message: 'Auth update rejected' } };
        },
      },
    });
    const handler = createAdminMembersHandler({ supabaseAdmin });

    const res = await handler(
      makePostRequest({
        action: 'update_member',
        user_id: MEMBER_ID,
        full_name: 'Member Name',
        email: 'changed@example.com',
      }),
    );

    assert.equal(res.status, 500);
    const ops = supabaseAdmin.calls.map((c) => (c.op === 'rpc' ? `rpc:${c.name}` : c.op));
    assert.deepEqual(ops, [
      'auth.getUser',
      'profiles.select',
      'profiles.select',
      'rpc:admin_grant_credential_change',
      'auth.admin.updateUserById',
      'rpc:admin_clear_credential_change',
    ]);
    assert.equal(
      supabaseAdmin.calls.some((c) => c.op === 'profiles.update'),
      false,
    );
  }
});

test('update_member targeting an admin returns 403', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const res = await handler(
    makePostRequest({
      action: 'update_member',
      user_id: SECOND_ADMIN_ID,
      full_name: 'Should Not Update',
      email: 'other@example.com',
    }),
  );

  assert.equal(res.status, 403);
  const body = await readJson(res);
  assert.match(body.error, /not a member/i);
  assert.equal(
    supabaseAdmin.calls.some((c) => c.op === 'rpc' || c.op === 'auth.admin.updateUserById' || c.op === 'profiles.update'),
    false,
  );
});

test('reset_password grants credential change, updates password, clears grant in finally, and revokes sessions -> 200', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const res = await handler(
    makePostRequest({
      action: 'reset_password',
      user_id: MEMBER_ID,
    }),
  );

  assert.equal(res.status, 200);
  const body = await readJson(res);
  assert.equal(body.user_id, MEMBER_ID);
  assert.ok(typeof body.temporary_password === 'string' && body.temporary_password.length >= 16);
  assert.equal(/[0O1lI]/.test(body.temporary_password), false);

  const ops = supabaseAdmin.calls.map((c) => (c.op === 'rpc' ? `rpc:${c.name}` : c.op));
  assert.deepEqual(ops, [
    'auth.getUser',
    'profiles.select',
    'profiles.select',
    'rpc:admin_grant_credential_change',
    'auth.admin.updateUserById',
    'rpc:admin_clear_credential_change',
    'rpc:admin_revoke_user_sessions',
  ]);

  const updateAuthCall = supabaseAdmin.calls.find((c) => c.op === 'auth.admin.updateUserById');
  assert.deepEqual(updateAuthCall.attributes, { password: body.temporary_password });

  const revokeCall = supabaseAdmin.calls.find(
    (c) => c.op === 'rpc' && c.name === 'admin_revoke_user_sessions',
  );
  assert.deepEqual(revokeCall.params, { p_user_id: MEMBER_ID });
});

test('reset_password clears credential grant even on updateUserById error and skips session revocation', async () => {
  for (const mode of ['error', 'throw']) {
    const supabaseAdmin = createStandardMock({
      hooks: {
        async updateUserById() {
          if (mode === 'throw') {
            throw new Error('Auth service down');
          }
          return { data: null, error: { message: 'Password update failed' } };
        },
      },
    });
    const handler = createAdminMembersHandler({ supabaseAdmin });

    const res = await handler(
      makePostRequest({
        action: 'reset_password',
        user_id: MEMBER_ID,
      }),
    );

    assert.equal(res.status, 500);
    const ops = supabaseAdmin.calls.map((c) => (c.op === 'rpc' ? `rpc:${c.name}` : c.op));
    assert.deepEqual(ops, [
      'auth.getUser',
      'profiles.select',
      'profiles.select',
      'rpc:admin_grant_credential_change',
      'auth.admin.updateUserById',
      'rpc:admin_clear_credential_change',
    ]);
    assert.equal(
      supabaseAdmin.calls.some((c) => c.op === 'rpc' && c.name === 'admin_revoke_user_sessions'),
      false,
    );
  }
});

test('reset_password targeting an admin returns 403', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const res = await handler(
    makePostRequest({
      action: 'reset_password',
      user_id: SECOND_ADMIN_ID,
    }),
  );

  assert.equal(res.status, 403);
  const body = await readJson(res);
  assert.match(body.error, /not a member/i);
  assert.equal(
    supabaseAdmin.calls.some((c) => c.op === 'rpc' || c.op === 'auth.admin.updateUserById'),
    false,
  );
});

test('set_member_active deactivating bans user (876600h), revokes sessions, and sets is_active: false', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const res = await handler(
    makePostRequest({
      action: 'set_member_active',
      user_id: MEMBER_ID,
      is_active: false,
    }),
  );

  assert.equal(res.status, 200);
  const body = await readJson(res);
  assert.equal(body.member.is_active, false);
  assert.ok(typeof body.member.archived_at === 'string' && !Number.isNaN(Date.parse(body.member.archived_at)));

  const ops = supabaseAdmin.calls.map((c) => (c.op === 'rpc' ? `rpc:${c.name}` : c.op));
  assert.deepEqual(ops, [
    'auth.getUser',
    'profiles.select',
    'profiles.select',
    'auth.admin.updateUserById',
    'rpc:admin_revoke_user_sessions',
    'profiles.update',
  ]);

  const banCall = supabaseAdmin.calls.find((c) => c.op === 'auth.admin.updateUserById');
  assert.deepEqual(banCall.attributes, { ban_duration: '876600h' });

  const revokeCall = supabaseAdmin.calls.find(
    (c) => c.op === 'rpc' && c.name === 'admin_revoke_user_sessions',
  );
  assert.deepEqual(revokeCall.params, { p_user_id: MEMBER_ID });

  const updateCall = supabaseAdmin.calls.find((c) => c.op === 'profiles.update');
  assert.equal(updateCall.values.is_active, false);
  assert.ok(typeof updateCall.values.archived_at === 'string');
});

test('set_member_active reactivating clears ban (none) and sets is_active: true without revoking sessions', async () => {
  const supabaseAdmin = createStandardMock({
    profiles: {
      [MEMBER_ID]: makeProfile({
        id: MEMBER_ID,
        is_active: false,
        archived_at: '2026-02-01T12:00:00.000Z',
      }),
    },
  });
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const res = await handler(
    makePostRequest({
      action: 'set_member_active',
      user_id: MEMBER_ID,
      is_active: true,
    }),
  );

  assert.equal(res.status, 200);
  const body = await readJson(res);
  assert.equal(body.member.is_active, true);
  assert.equal(body.member.archived_at, null);

  const ops = supabaseAdmin.calls.map((c) => (c.op === 'rpc' ? `rpc:${c.name}` : c.op));
  assert.deepEqual(ops, [
    'auth.getUser',
    'profiles.select',
    'profiles.select',
    'auth.admin.updateUserById',
    'profiles.update',
  ]);

  const unbanCall = supabaseAdmin.calls.find((c) => c.op === 'auth.admin.updateUserById');
  assert.deepEqual(unbanCall.attributes, { ban_duration: 'none' });
  assert.deepEqual(
    supabaseAdmin.calls.find((c) => c.op === 'profiles.update').values,
    { is_active: true, archived_at: null },
  );
});

test('set_member_active rejects admin targeting self or another admin with 403', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const selfRes = await handler(
    makePostRequest({
      action: 'set_member_active',
      user_id: ADMIN_ID.toUpperCase(),
      is_active: false,
    }),
  );
  assert.equal(selfRes.status, 403);
  const selfBody = await readJson(selfRes);
  assert.match(selfBody.error, /cannot modify your own active status/i);

  const otherAdminRes = await handler(
    makePostRequest({
      action: 'set_member_active',
      user_id: SECOND_ADMIN_ID,
      is_active: false,
    }),
  );
  assert.equal(otherAdminRes.status, 403);
  const otherAdminBody = await readJson(otherAdminRes);
  assert.match(otherAdminBody.error, /not a member/i);

  assert.equal(
    supabaseAdmin.calls.some((c) => c.op === 'auth.admin.updateUserById' || c.op === 'profiles.update'),
    false,
  );
});

test('unknown or missing action and malformed JSON bodies return 400', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  for (const body of [{ action: 'delete_member' }, { action: 'deactivate_member' }, {}]) {
    const res = await handler(makePostRequest(body));
    assert.equal(res.status, 400);
    const json = await readJson(res);
    assert.equal(json.error, 'Unknown or missing action');
  }

  const badJsonRes = await handler(makePostRequest('{bad json'));
  assert.equal(badJsonRes.status, 400);

  const arrayBodyRes = await handler(makePostRequest(['create_member']));
  assert.equal(arrayBodyRes.status, 400);

  const missingTargetRes = await handler(
    makePostRequest({ action: 'reset_password', user_id: MISSING_ID }),
  );
  assert.equal(missingTargetRes.status, 404);
});

test('create_member supports teacher role, defaults to member, and rejects invalid or admin roles', async () => {
  const supabaseAdmin = createStandardMock();
  const handler = createAdminMembersHandler({ supabaseAdmin });

  const teacherRes = await handler(
    makePostRequest({
      action: 'create_member',
      email: 'prof.bianchi@scuola.it',
      full_name: 'Prof. Bianchi',
      role: 'TEACHER',
    }),
  );
  assert.equal(teacherRes.status, 201);
  const teacherBody = await readJson(teacherRes);
  assert.equal(teacherBody.member.role, 'teacher');
  assert.equal(teacherBody.member.email, 'prof.bianchi@scuola.it');

  for (const badRole of ['admin', 'superadmin', 123]) {
    const res = await handler(
      makePostRequest({
        action: 'create_member',
        email: 'badrole@scuola.it',
        full_name: 'Bad Role',
        role: badRole,
      }),
    );
    assert.equal(res.status, 400);
  }
});

test('update_member, reset_password, and set_member_active manage teachers and block member->teacher when assigned to events', async () => {
  const TEACHER_ID = '55555555-5555-4555-8555-555555555555';
  const supabaseAdmin = createStandardMock({
    profiles: {
      [TEACHER_ID]: makeProfile({
        id: TEACHER_ID,
        email: 'docente@scuola.it',
        full_name: 'Docente Rossi',
        role: 'teacher',
      }),
    },
    users: {
      [TEACHER_ID]: { id: TEACHER_ID, email: 'docente@scuola.it' },
    },
    eventMembers: [{ event_id: 'evt-1', member_id: MEMBER_ID }],
  });
  const handler = createAdminMembersHandler({ supabaseAdmin });

  // member -> teacher while assigned to an event => 409 Conflict
  const conflictRes = await handler(
    makePostRequest({
      action: 'update_member',
      user_id: MEMBER_ID,
      full_name: 'Existing Member',
      email: 'member@example.com',
      role: 'teacher',
    }),
  );
  assert.equal(conflictRes.status, 409);

  // teacher -> member succeeds
  const demoteRes = await handler(
    makePostRequest({
      action: 'update_member',
      user_id: TEACHER_ID,
      full_name: 'Docente Convertito',
      email: 'docente@scuola.it',
      role: 'member',
    }),
  );
  assert.equal(demoteRes.status, 200);
  const demoteBody = await readJson(demoteRes);
  assert.equal(demoteBody.member.role, 'member');

  // reset_password and deactivate work on teacher role
  supabaseAdmin.profileMap.get(TEACHER_ID.toLowerCase()).role = 'teacher';
  const resetRes = await handler(
    makePostRequest({ action: 'reset_password', user_id: TEACHER_ID }),
  );
  assert.equal(resetRes.status, 200);

  const deactRes = await handler(
    makePostRequest({
      action: 'set_member_active',
      user_id: TEACHER_ID,
      is_active: false,
    }),
  );
  assert.equal(deactRes.status, 200);
  assert.equal((await readJson(deactRes)).member.is_active, false);
});
