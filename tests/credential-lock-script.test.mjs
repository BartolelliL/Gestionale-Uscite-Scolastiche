import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { buildKeyHeaders, runCredentialLockSuite } from '../scripts/test-credential-lock.mjs';

const SILENT_LOGGER = {
  log() {},
  error() {},
};

const LEGACY_PUBLIC_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiJ9.legacy_public_sig';
const LEGACY_SECRET_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.legacy_secret_sig';

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  if (status === 204) {
    res.end();
    return;
  }
  res.end(JSON.stringify(payload));
}

async function startMockSupabaseServer({
  publicKey,
  secretKey,
  allowMemberPasswordChange = false,
  allowMemberEmailChange = false,
  allowRecover = false,
  rpcDenyStatus = 403,
}) {
  const users = new Map();
  const sessions = new Map();
  const refreshTokens = new Map();
  const grants = new Map();
  const deletedUserIds = [];
  let secretInAuthHeader = false;

  const isSecretAuthorized = (req) => {
    const apikey = req.headers.apikey;
    const auth = req.headers.authorization || '';
    if (apikey !== secretKey) return false;
    if (secretKey.startsWith('sb_secret_')) {
      return !auth;
    }
    return auth === `Bearer ${secretKey}`;
  };

  const hasValidPublicKey = (req) => req.headers.apikey === publicKey;

  const getBearerUser = (req) => {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ')) return null;
    const token = auth.slice('Bearer '.length);
    const userId = sessions.get(token);
    if (!userId) return null;
    return users.get(userId) || null;
  };

  const hasValidGrant = (userId) => {
    const exp = grants.get(userId);
    return typeof exp === 'number' && exp > Date.now();
  };

  const server = http.createServer(async (req, res) => {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer sb_secret_') || authHeader.startsWith('Bearer sb_publishable_')) {
      if (authHeader === `Bearer ${secretKey}`) {
        secretInAuthHeader = true;
      }
      sendJson(res, 401, { message: 'Invalid JWT' });
      return;
    }
    if (authHeader === `Bearer ${secretKey}` && secretKey.startsWith('sb_secret_')) {
      secretInAuthHeader = true;
    }

    const url = new URL(req.url, 'http://127.0.0.1');
    const body = await readJsonBody(req);

    // Admin create user
    if (req.method === 'POST' && url.pathname === '/auth/v1/admin/users') {
      if (!isSecretAuthorized(req)) {
        sendJson(res, 401, { message: 'Unauthorized' });
        return;
      }
      const id = randomUUID();
      const user = {
        id,
        email: body.email,
        new_email: '',
        password: body.password,
        banned: false,
      };
      users.set(id, user);
      sendJson(res, 200, { id: user.id, email: user.email });
      return;
    }

    // Admin inspect / update / delete user
    const adminUserMatch = url.pathname.match(/^\/auth\/v1\/admin\/users\/([^/]+)$/);
    if (adminUserMatch) {
      if (!isSecretAuthorized(req)) {
        sendJson(res, 401, { message: 'Unauthorized' });
        return;
      }
      const userId = adminUserMatch[1];
      const user = users.get(userId);
      if (!user) {
        sendJson(res, 404, { message: 'User not found' });
        return;
      }

      if (req.method === 'GET') {
        sendJson(res, 200, {
          id: user.id,
          email: user.email,
          new_email: user.new_email,
        });
        return;
      }

      if (req.method === 'PUT') {
        const credentialChanged =
          (typeof body.password === 'string' && body.password !== user.password) ||
          (typeof body.email === 'string' && body.email !== user.email);

        if (credentialChanged && !hasValidGrant(userId)) {
          sendJson(res, 403, { message: 'Credential changes are restricted to administrators.' });
          return;
        }
        if (typeof body.password === 'string') {
          user.password = body.password;
        }
        if (typeof body.email === 'string') {
          user.email = body.email;
        }
        if (typeof body.ban_duration === 'string') {
          user.banned = body.ban_duration !== 'none';
        }
        sendJson(res, 200, { id: user.id, email: user.email });
        return;
      }

      if (req.method === 'DELETE') {
        users.delete(userId);
        grants.delete(userId);
        deletedUserIds.push(userId);
        sendJson(res, 200, {});
        return;
      }
    }

    // Token endpoint (password and refresh_token)
    if (req.method === 'POST' && url.pathname === '/auth/v1/token') {
      if (!hasValidPublicKey(req)) {
        sendJson(res, 401, { message: 'Invalid API key' });
        return;
      }
      const grantType = url.searchParams.get('grant_type');
      if (grantType === 'password') {
        const user = [...users.values()].find((u) => u.email === body.email);
        if (!user || user.password !== body.password || user.banned) {
          sendJson(res, 400, { error_description: 'Invalid login credentials' });
          return;
        }
        const accessToken = `eyJhbGciOiJIUzI1NiJ9.${randomUUID()}.sig`;
        const refreshToken = `rt_${randomUUID()}`;
        sessions.set(accessToken, user.id);
        refreshTokens.set(refreshToken, user.id);
        sendJson(res, 200, {
          access_token: accessToken,
          refresh_token: refreshToken,
          token_type: 'bearer',
        });
        return;
      }

      if (grantType === 'refresh_token') {
        const userId = refreshTokens.get(body.refresh_token);
        const user = userId ? users.get(userId) : null;
        if (!user || user.banned) {
          sendJson(res, 400, { error_description: 'Invalid Refresh Token' });
          return;
        }
        const accessToken = `eyJhbGciOiJIUzI1NiJ9.${randomUUID()}.sig`;
        const nextRefreshToken = `rt_${randomUUID()}`;
        refreshTokens.delete(body.refresh_token);
        sessions.set(accessToken, user.id);
        refreshTokens.set(nextRefreshToken, user.id);
        sendJson(res, 200, {
          access_token: accessToken,
          refresh_token: nextRefreshToken,
          token_type: 'bearer',
        });
        return;
      }
    }

    // Member self-update
    if (req.method === 'PUT' && url.pathname === '/auth/v1/user') {
      if (!hasValidPublicKey(req)) {
        sendJson(res, 401, { message: 'Invalid API key' });
        return;
      }
      const user = getBearerUser(req);
      if (!user) {
        sendJson(res, 401, { message: 'Unauthorized' });
        return;
      }
      if (typeof body.password === 'string') {
        if (allowMemberPasswordChange || hasValidGrant(user.id)) {
          user.password = body.password;
          sendJson(res, 200, { id: user.id, email: user.email });
          return;
        }
        sendJson(res, 403, { message: 'Credential changes are restricted to administrators.' });
        return;
      }
      if (typeof body.email === 'string') {
        if (allowMemberEmailChange || hasValidGrant(user.id)) {
          user.new_email = body.email;
          sendJson(res, 200, { id: user.id, email: user.email, new_email: user.new_email });
          return;
        }
        sendJson(res, 403, { message: 'Credential changes are restricted to administrators.' });
        return;
      }
    }

    // Member recover
    if (req.method === 'POST' && url.pathname === '/auth/v1/recover') {
      if (!hasValidPublicKey(req)) {
        sendJson(res, 401, { message: 'Invalid API key' });
        return;
      }
      const user = [...users.values()].find((u) => u.email === body.email);
      if (!user) {
        sendJson(res, 404, { message: 'Not found' });
        return;
      }
      if (allowRecover || hasValidGrant(user.id)) {
        sendJson(res, 200, {});
        return;
      }
      sendJson(res, 403, { message: 'Self-service credential recovery and email change are disabled.' });
      return;
    }

    // Admin RPCs
    if (req.method === 'POST' && url.pathname === '/rest/v1/rpc/admin_grant_credential_change') {
      if (!isSecretAuthorized(req)) {
        sendJson(res, rpcDenyStatus, { message: 'Forbidden' });
        return;
      }
      const ttl = Math.max(1, Math.min(Number(body.p_ttl_seconds ?? 15), 60));
      grants.set(body.p_user_id, Date.now() + ttl * 1000);
      sendJson(res, 204, null);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/rest/v1/rpc/admin_clear_credential_change') {
      if (!isSecretAuthorized(req)) {
        sendJson(res, rpcDenyStatus, { message: 'Forbidden' });
        return;
      }
      grants.delete(body.p_user_id);
      sendJson(res, 204, null);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/rest/v1/rpc/admin_revoke_user_sessions') {
      if (!isSecretAuthorized(req)) {
        sendJson(res, rpcDenyStatus, { message: 'Forbidden' });
        return;
      }
      for (const [token, uid] of sessions.entries()) {
        if (uid === body.p_user_id) sessions.delete(token);
      }
      for (const [rt, uid] of refreshTokens.entries()) {
        if (uid === body.p_user_id) refreshTokens.delete(rt);
      }
      sendJson(res, 204, null);
      return;
    }

    sendJson(res, 404, { message: `Unhandled mock route: ${req.method} ${url.pathname}` });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    state: {
      deletedUserIds,
      get secretInAuthHeader() {
        return secretInAuthHeader;
      },
    },
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test('buildKeyHeaders handles opaque sb_* keys and legacy JWT keys safely', () => {
  const secretHeaders = buildKeyHeaders('sb_secret_abc123');
  assert.deepEqual(secretHeaders, {
    apikey: 'sb_secret_abc123',
    'Content-Type': 'application/json',
  });
  assert.equal('Authorization' in secretHeaders, false);

  const pubHeaders = buildKeyHeaders('sb_publishable_xyz789');
  assert.deepEqual(pubHeaders, {
    apikey: 'sb_publishable_xyz789',
    'Content-Type': 'application/json',
  });
  assert.equal('Authorization' in pubHeaders, false);

  const legacyHeaders = buildKeyHeaders(LEGACY_SECRET_JWT);
  assert.deepEqual(legacyHeaders, {
    apikey: LEGACY_SECRET_JWT,
    Authorization: `Bearer ${LEGACY_SECRET_JWT}`,
    'Content-Type': 'application/json',
  });

  const userHeaders = buildKeyHeaders('sb_publishable_xyz789', 'user.jwt.token');
  assert.deepEqual(userHeaders, {
    apikey: 'sb_publishable_xyz789',
    Authorization: 'Bearer user.jwt.token',
    'Content-Type': 'application/json',
  });

  assert.throws(() => buildKeyHeaders(''), /non-empty/);
});

test('runCredentialLockSuite passes all 8 checks with modern sb_publishable_/sb_secret_ keys', async () => {
  const publicKey = 'sb_publishable_test_key_123';
  const secretKey = 'sb_secret_test_key_456';
  const mock = await startMockSupabaseServer({ publicKey, secretKey });

  try {
    const summary = await runCredentialLockSuite({
      supabaseUrl: mock.url,
      publicKey,
      secretKey,
      logger: SILENT_LOGGER,
    });

    assert.equal(summary.passed, true);
    assert.equal(summary.results.length, 8);
    assert.equal(summary.results.every((r) => r.ok === true), true);
    assert.equal(mock.state.secretInAuthHeader, false);
    assert.equal(mock.state.deletedUserIds.length, 1);
  } finally {
    await mock.close();
  }
});

test('runCredentialLockSuite passes all 8 checks with legacy JWT keys and PostgREST 404 RPC hiding', async () => {
  const mock = await startMockSupabaseServer({
    publicKey: LEGACY_PUBLIC_JWT,
    secretKey: LEGACY_SECRET_JWT,
    rpcDenyStatus: 404,
  });

  try {
    const summary = await runCredentialLockSuite({
      supabaseUrl: mock.url,
      publicKey: LEGACY_PUBLIC_JWT,
      secretKey: LEGACY_SECRET_JWT,
      logger: SILENT_LOGGER,
    });

    assert.equal(summary.passed, true);
    assert.equal(summary.results.length, 8);
    assert.equal(summary.results.every((r) => r.ok === true), true);
    assert.equal(mock.state.deletedUserIds.length, 1);
  } finally {
    await mock.close();
  }
});

test('runCredentialLockSuite fails Check 3 and still cleans up if member password change is allowed', async () => {
  const publicKey = 'sb_publishable_test_key_123';
  const secretKey = 'sb_secret_test_key_456';
  const mock = await startMockSupabaseServer({
    publicKey,
    secretKey,
    allowMemberPasswordChange: true,
  });

  try {
    const summary = await runCredentialLockSuite({
      supabaseUrl: mock.url,
      publicKey,
      secretKey,
      logger: SILENT_LOGGER,
    });

    assert.equal(summary.passed, false);
    assert.equal(summary.results[2].id, 3);
    assert.equal(summary.results[2].ok, false);
    assert.equal(mock.state.deletedUserIds.length, 1);
  } finally {
    await mock.close();
  }
});

test('runCredentialLockSuite fails Check 4 and still cleans up if member email change is allowed', async () => {
  const publicKey = 'sb_publishable_test_key_123';
  const secretKey = 'sb_secret_test_key_456';
  const mock = await startMockSupabaseServer({
    publicKey,
    secretKey,
    allowMemberEmailChange: true,
  });

  try {
    const summary = await runCredentialLockSuite({
      supabaseUrl: mock.url,
      publicKey,
      secretKey,
      logger: SILENT_LOGGER,
    });

    assert.equal(summary.passed, false);
    assert.equal(summary.results[3].id, 4);
    assert.equal(summary.results[3].ok, false);
    assert.equal(mock.state.deletedUserIds.length, 1);
  } finally {
    await mock.close();
  }
});

test('runCredentialLockSuite fails Check 5 and still cleans up if member password recovery is allowed', async () => {
  const publicKey = 'sb_publishable_test_key_123';
  const secretKey = 'sb_secret_test_key_456';
  const mock = await startMockSupabaseServer({
    publicKey,
    secretKey,
    allowRecover: true,
  });

  try {
    const summary = await runCredentialLockSuite({
      supabaseUrl: mock.url,
      publicKey,
      secretKey,
      logger: SILENT_LOGGER,
    });

    assert.equal(summary.passed, false);
    assert.equal(summary.results[4].id, 5);
    assert.equal(summary.results[4].ok, false);
    assert.equal(mock.state.deletedUserIds.length, 1);
  } finally {
    await mock.close();
  }
});
