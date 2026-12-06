export const GMAIL_SMTP_HOST = 'smtp.gmail.com';
export const GMAIL_SMTP_PORT = 465;

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const EMAIL_RE = /^[^\s@]{1,64}@(?:[^\s@.]+\.)+[^\s@.]{2,}$/;

export function encodeBase64Bytes(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('bytes must be a Uint8Array');
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1] : 0;
    const b2 = hasB2 ? bytes[i + 2] : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;

    out += BASE64_ALPHABET[(triplet >> 18) & 0x3f];
    out += BASE64_ALPHABET[(triplet >> 12) & 0x3f];
    out += hasB1 ? BASE64_ALPHABET[(triplet >> 6) & 0x3f] : '=';
    out += hasB2 ? BASE64_ALPHABET[triplet & 0x3f] : '=';
  }
  return out;
}

export function encodeBase64Utf8(str) {
  return encodeBase64Bytes(new TextEncoder().encode(String(str ?? '')));
}

export function wrapBase64Lines(base64Str, lineLength = 76) {
  const clean = String(base64Str ?? '');
  if (!clean) return '';
  const lines = [];
  for (let i = 0; i < clean.length; i += lineLength) {
    lines.push(clean.slice(i, i + lineLength));
  }
  return lines.join('\r\n');
}

export function sanitizeHeaderValue(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Header value must be a string.');
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error('Header value contains forbidden control characters.');
  }
  return raw.trim();
}

export function validateEmailAddress(raw) {
  if (typeof raw !== 'string') return null;
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  if (
    email.startsWith('.') ||
    email.includes('..') ||
    email.includes('.@') ||
    !EMAIL_RE.test(email)
  ) {
    return null;
  }
  return email;
}

export function normalizeGmailAppPassword(raw) {
  if (typeof raw !== 'string') return '';
  if (/[\r\n\x00]/.test(raw)) return '';
  const compact = raw.replace(/\s+/g, '').trim();
  if (!compact || CONTROL_CHAR_RE.test(compact)) return '';
  return compact;
}

/**
 * Encode an RFC 5322 header value using UTF-8 Base64 encoded-words (RFC 2047)
 * when non-ASCII characters are present, keeping each encoded-word <= 75 chars.
 */
export function encodeMimeHeaderUtf8(raw) {
  const clean = sanitizeHeaderValue(raw);
  if (!clean) return '';
  if (/^[\x20-\x7e]*$/.test(clean) && clean.length <= 75) {
    return clean;
  }

  const encoder = new TextEncoder();
  const maxRawBytesPerWord = 42; // 42 bytes -> 56 base64 chars -> "=?UTF-8?B?" (10) + 56 + "?=" (2) = 68 chars
  const chunks = [];
  let currentBytes = [];

  for (const ch of clean) {
    const chBytes = encoder.encode(ch);
    if (currentBytes.length + chBytes.length > maxRawBytesPerWord && currentBytes.length > 0) {
      chunks.push(`=?UTF-8?B?${encodeBase64Bytes(new Uint8Array(currentBytes))}?=`);
      currentBytes = [];
    }
    for (const b of chBytes) {
      currentBytes.push(b);
    }
  }
  if (currentBytes.length > 0) {
    chunks.push(`=?UTF-8?B?${encodeBase64Bytes(new Uint8Array(currentBytes))}?=`);
  }
  return chunks.join('\r\n ');
}

function formatFromHeader(fromName, userEmail) {
  const safeName = typeof fromName === 'string' ? sanitizeHeaderValue(fromName).replace(/["<>\\]/g, '') : '';
  if (!safeName) {
    return `<${userEmail}>`;
  }
  if (/^[A-Za-z0-9 ._-]+$/.test(safeName)) {
    return `${safeName} <${userEmail}>`;
  }
  return `${encodeMimeHeaderUtf8(safeName)} <${userEmail}>`;
}

export function dotStuffSmtpBody(raw) {
  const normalized = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n/g, '\r\n');
  return normalized.replace(/(^|\r\n)\./g, '$1..');
}

export function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  const unique = [...new Set((secrets ?? []).map((s) => (typeof s === 'string' ? s : '')).filter((s) => s.length >= 4))];
  unique.sort((a, b) => b.length - a.length);
  for (const secret of unique) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

export function resolveEhloDomain(siteUrl = '') {
  if (typeof siteUrl === 'string' && siteUrl.trim()) {
    try {
      const parsed = new URL(siteUrl.trim());
      if (/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(parsed.hostname)) {
        return parsed.hostname.toLowerCase();
      }
    } catch {
      // Fallback below.
    }
  }
  return 'group-hub.local';
}

function withTimeout(promise, timeoutMs, label) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  });
}

async function writeAll(conn, payload, timeoutMs) {
  const bytes = new TextEncoder().encode(payload);
  let offset = 0;
  while (offset < bytes.length) {
    const written = await withTimeout(conn.write(bytes.subarray(offset)), timeoutMs, 'SMTP write');
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error('SMTP connection closed while writing.');
    }
    offset += written;
  }
}

function createLineReader(conn, timeoutMs) {
  const decoder = new TextDecoder();
  let buffer = '';
  let eof = false;

  const readLine = async () => {
    while (true) {
      const nlIdx = buffer.indexOf('\n');
      if (nlIdx !== -1) {
        const line = buffer.slice(0, nlIdx).replace(/\r$/, '');
        buffer = buffer.slice(nlIdx + 1);
        return line;
      }
      if (eof) {
        if (buffer.length > 0) {
          const tail = buffer.replace(/\r$/, '');
          buffer = '';
          return tail;
        }
        return null;
      }

      const chunk = new Uint8Array(4096);
      const n = await withTimeout(conn.read(chunk), timeoutMs, 'SMTP read');
      if (n === null || n === 0) {
        eof = true;
      } else {
        buffer += decoder.decode(chunk.subarray(0, n), { stream: true });
      }
    }
  };

  return {
    async readResponse() {
      const lines = [];
      let responseCode = null;

      while (true) {
        const line = await readLine();
        if (line === null) {
          throw new Error('Unexpected EOF from SMTP server.');
        }
        lines.push(line);
        const match = line.match(/^(\d{3})([ -])(.*)$/);
        if (!match) {
          if (lines.length > 20) {
            throw new Error('Malformed multi-line response from SMTP server.');
          }
          continue;
        }
        responseCode = Number(match[1]);
        const sep = match[2];
        if (sep === ' ') {
          return { code: responseCode, lines };
        }
      }
    },
  };
}

async function runCommand(conn, reader, cmd, expectedCodes, timeoutMs) {
  if (/[\r\n\x00]/.test(cmd)) {
    throw new Error('SMTP command contains invalid control characters.');
  }
  await writeAll(conn, `${cmd}\r\n`, timeoutMs);
  const res = await reader.readResponse();
  if (!expectedCodes.includes(res.code)) {
    const err = new Error(`SMTP error ${res.code}: ${res.lines.join(' | ')}`);
    err.smtpCode = res.code;
    throw err;
  }
  return res;
}

/**
 * Create a Gmail SMTP transport strictly using implicit TLS on port 465.
 */
export function createGmailSmtpTransport({
  user,
  appPassword,
  fromName = 'Group Hub',
  host = GMAIL_SMTP_HOST,
  port = GMAIL_SMTP_PORT,
  ehloDomain = 'group-hub.local',
  connectTls,
  timeoutMs = 15000,
  nowFn = () => new Date(),
  uuidFn = () => globalThis.crypto.randomUUID(),
} = {}) {
  const cleanUser = validateEmailAddress(user);
  const cleanPassword = normalizeGmailAppPassword(appPassword);

  if (!cleanUser) {
    throw new Error('GMAIL_USER is missing or invalid.');
  }
  if (!cleanPassword) {
    throw new Error('GMAIL_APP_PASSWORD is missing or invalid.');
  }
  if (typeof connectTls !== 'function') {
    throw new Error('connectTls implementation is required for port 465 SMTP.');
  }
  if (Number(port) !== 465) {
    throw new Error('Only implicit TLS on port 465 is allowed for Gmail SMTP.');
  }

  const cleanDomain =
    typeof ehloDomain === 'string' && /^[a-z0-9.-]+$/i.test(ehloDomain.trim())
      ? ehloDomain.trim().toLowerCase()
      : 'group-hub.local';

  const b64User = encodeBase64Utf8(cleanUser);
  const b64Password = encodeBase64Utf8(cleanPassword);
  const secretsToRedact = [appPassword, cleanPassword, b64Password, b64User];

  return {
    host,
    port: GMAIL_SMTP_PORT,
    async sendEmail({ to, subject, text }) {
      const cleanTo = validateEmailAddress(to);
      if (!cleanTo) {
        throw new Error('Recipient email address is invalid.');
      }

      const cleanSubject = sanitizeHeaderValue(String(subject ?? ''));
      if (!cleanSubject || cleanSubject.length > 250) {
        throw new Error('Email subject must be 1..250 characters.');
      }

      const normalizedBody = String(text ?? '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/\n/g, '\r\n');

      const encodedBody = wrapBase64Lines(encodeBase64Utf8(normalizedBody), 76);
      const safeBody = dotStuffSmtpBody(encodedBody);

      const now = nowFn();
      const dateHeader = (now instanceof Date ? now : new Date(now)).toUTCString();
      const msgId = `${String(uuidFn()).replace(/[^a-zA-Z0-9.-]/g, '')}@${cleanDomain}`;

      const mimeMessage = [
        `From: ${formatFromHeader(fromName, cleanUser)}`,
        `To: <${cleanTo}>`,
        `Subject: ${encodeMimeHeaderUtf8(cleanSubject)}`,
        `Date: ${dateHeader}`,
        `Message-ID: <${msgId}>`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=UTF-8',
        'Content-Transfer-Encoding: base64',
        'X-Mailer: Group-Hub',
        '',
        safeBody,
        '.',
      ].join('\r\n');

      let conn = null;
      try {
        conn = await withTimeout(
          connectTls({ hostname: host, port: GMAIL_SMTP_PORT }),
          timeoutMs,
          'SMTP TLS connect',
        );
        const reader = createLineReader(conn, timeoutMs);

        const greeting = await reader.readResponse();
        if (greeting.code !== 220) {
          throw new Error(`SMTP greeting error ${greeting.code}: ${greeting.lines.join(' | ')}`);
        }

        await runCommand(conn, reader, `EHLO ${cleanDomain}`, [250], timeoutMs);
        await runCommand(conn, reader, 'AUTH LOGIN', [334], timeoutMs);
        await runCommand(conn, reader, b64User, [334], timeoutMs);
        await runCommand(conn, reader, b64Password, [235], timeoutMs);
        await runCommand(conn, reader, `MAIL FROM:<${cleanUser}>`, [250], timeoutMs);
        await runCommand(conn, reader, `RCPT TO:<${cleanTo}>`, [250, 251], timeoutMs);
        await runCommand(conn, reader, 'DATA', [354], timeoutMs);

        await writeAll(conn, `${mimeMessage}\r\n`, timeoutMs);
        const dataRes = await reader.readResponse();
        if (dataRes.code !== 250) {
          const err = new Error(`SMTP DATA error ${dataRes.code}: ${dataRes.lines.join(' | ')}`);
          err.smtpCode = dataRes.code;
          throw err;
        }

        try {
          await writeAll(conn, 'QUIT\r\n', Math.min(timeoutMs, 3000));
          await reader.readResponse();
        } catch {
          // Best-effort QUIT; message is already accepted with 250.
        }

        return { ok: true, to: cleanTo };
      } catch (err) {
        const sanitized = redactSecrets(err?.message || String(err), secretsToRedact);
        const wrapped = new Error(sanitized);
        if (err?.smtpCode) {
          wrapped.smtpCode = err.smtpCode;
        }
        throw wrapped;
      } finally {
        if (conn) {
          try {
            await conn.close?.();
          } catch {
            // Ignore close errors.
          }
        }
      }
    },
  };
}
