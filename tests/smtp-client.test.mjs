import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GMAIL_SMTP_HOST,
  GMAIL_SMTP_PORT,
  createGmailSmtpTransport,
  dotStuffSmtpBody,
  encodeBase64Utf8,
  encodeMimeHeaderUtf8,
  normalizeGmailAppPassword,
  redactSecrets,
} from '../supabase/functions/send-event-emails/smtp.js';

function createScriptedTlsMock(steps = []) {
  const writtenChunks = [];
  let responseBuffer = '';
  let writeCursor = 0;
  let authState = 'none'; // 'none' -> 'user' -> 'pass' -> 'done'
  let closed = false;
  let inDataBody = false;
  let dataBodyBuffer = '';

  const pushResponse = (text) => {
    responseBuffer += text;
  };

  const greetingStep = steps.find((s) => s.initialGreeting);
  pushResponse(greetingStep ? greetingStep.initialGreeting : '220 smtp.gmail.com ESMTP ready\r\n');

  const handleLine = (line) => {
    if (authState === 'user') {
      authState = 'pass';
      pushResponse('334 UGFzc3dvcmQ6\r\n');
      return;
    }
    if (authState === 'pass') {
      authState = 'done';
      const authFail = steps.find((s) => s.match === 'AUTH_PASS');
      pushResponse(authFail?.reply ?? '235 2.7.0 Accepted\r\n');
      return;
    }
    if (line.startsWith('EHLO ')) {
      pushResponse('250-smtp.gmail.com at your service\r\n250-SIZE 35882577\r\n250 AUTH LOGIN\r\n');
    } else if (line === 'AUTH LOGIN') {
      authState = 'user';
      pushResponse('334 VXNlcm5hbWU6\r\n');
    } else if (line.startsWith('MAIL FROM:')) {
      pushResponse('250 2.1.0 OK\r\n');
    } else if (line.startsWith('RCPT TO:')) {
      pushResponse('250 2.1.5 OK\r\n');
    } else if (line === 'DATA') {
      inDataBody = true;
      dataBodyBuffer = '';
      pushResponse('354 Go ahead\r\n');
    } else if (line === 'QUIT') {
      pushResponse('221 2.0.0 closing connection\r\n');
    }
  };

  return {
    get writtenText() {
      return Buffer.concat(writtenChunks).toString('utf8');
    },
    get closed() {
      return closed;
    },
    conn: {
      async read(targetBuf) {
        if (!responseBuffer) {
          return null;
        }
        const rawBytes = Buffer.from(responseBuffer, 'utf8');
        // Feed small chunks (< response length) to verify line reassembly across TLS reads.
        const maxBytes = Math.min(targetBuf.length, rawBytes.length, 13);
        const slice = rawBytes.subarray(0, maxBytes);
        targetBuf.set(slice, 0);
        responseBuffer = rawBytes.subarray(maxBytes).toString('utf8');
        return slice.length;
      },
      async write(data) {
        const half = Math.max(1, Math.floor(data.length / 2));
        const chunk = Buffer.from(data.subarray(0, half));
        writtenChunks.push(chunk);

        if (inDataBody) {
          dataBodyBuffer += chunk.toString('utf8');
          if (dataBodyBuffer.endsWith('\r\n.\r\n')) {
            inDataBody = false;
            writeCursor = Buffer.concat(writtenChunks).length;
            const custom = steps.find((s) => s.match === 'DATA_END');
            pushResponse(custom?.reply ?? '250 2.0.0 OK queued\r\n');
          }
          return half;
        }

        const totalStr = Buffer.concat(writtenChunks).toString('utf8');
        while (!inDataBody) {
          const idx = totalStr.indexOf('\r\n', writeCursor);
          if (idx === -1) break;
          const line = totalStr.slice(writeCursor, idx);
          writeCursor = idx + 2;
          handleLine(line);
        }
        return half;
      },
      async close() {
        closed = true;
      },
    },
  };
}

test('encodeBase64Utf8, MIME header encoding, dot-stuffing, and secret normalization work accurately', () => {
  const sample = 'È scaduto — conferma per l’evento "Gita è più"';
  assert.equal(encodeBase64Utf8(sample), Buffer.from(sample, 'utf8').toString('base64'));

  const encodedSubject = encodeMimeHeaderUtf8(sample);
  assert.match(encodedSubject, /^=\?UTF-8\?B\?/);
  for (const part of encodedSubject.split('\r\n ')) {
    assert.ok(part.length <= 75, `Encoded-word exceeds 75 chars: ${part.length}`);
  }

  assert.equal(dotStuffSmtpBody('.prima riga\nseconda\n.terza'), '..prima riga\r\nseconda\r\n..terza');
  assert.equal(normalizeGmailAppPassword(' abcd efgh ijkl mnop '), 'abcdefghijklmnop');
  assert.equal(
    redactSecrets('Err auth fail abcd efgh ijkl mnop and abcdefghijklmnop', [
      'abcd efgh ijkl mnop',
      'abcdefghijklmnop',
    ]),
    'Err auth fail [REDACTED] and [REDACTED]',
  );
});

test('createGmailSmtpTransport sends RFC 5322 email over port 465 implicit TLS with stripped App Password', async () => {
  const tlsMock = createScriptedTlsMock();
  let capturedTlsOpts = null;

  const transport = createGmailSmtpTransport({
    user: 'admin.gruppo@gmail.com',
    appPassword: 'abcd efgh ijkl mnop',
    ehloDomain: 'hub.esempio.it',
    connectTls: async (opts) => {
      capturedTlsOpts = opts;
      return tlsMock.conn;
    },
    nowFn: () => new Date('2026-12-06T12:00:00.000Z'),
    uuidFn: () => 'uuid-1234',
  });

  const res = await transport.sendEmail({
    to: 'membro@esempio.it',
    subject: 'Nuovo evento: Città & Èlite',
    text: 'Ciao Mario,\n\nÈ stato pubblicato il nuovo evento.',
  });

  assert.equal(res.ok, true);
  assert.equal(res.to, 'membro@esempio.it');
  assert.deepEqual(capturedTlsOpts, {
    hostname: GMAIL_SMTP_HOST,
    port: GMAIL_SMTP_PORT,
  });
  assert.equal(tlsMock.closed, true);

  const wire = tlsMock.writtenText;
  assert.match(wire, /EHLO hub\.esempio\.it\r\n/);
  assert.match(wire, /AUTH LOGIN\r\n/);
  assert.ok(wire.includes(`${Buffer.from('admin.gruppo@gmail.com').toString('base64')}\r\n`));
  assert.ok(wire.includes(`${Buffer.from('abcdefghijklmnop').toString('base64')}\r\n`));
  assert.match(wire, /MAIL FROM:<admin\.gruppo@gmail\.com>\r\n/);
  assert.match(wire, /RCPT TO:<membro@esempio\.it>\r\n/);
  assert.match(wire, /Content-Type: text\/plain; charset=UTF-8\r\n/);
  assert.match(wire, /Content-Transfer-Encoding: base64\r\n/);
  assert.match(wire, /\r\n\.\r\nQUIT\r\n$/);

  const expectedBodyB64 = Buffer.from(
    'Ciao Mario,\r\n\r\nÈ stato pubblicato il nuovo evento.',
    'utf8',
  ).toString('base64');
  assert.ok(wire.includes(expectedBodyB64));
});

test('createGmailSmtpTransport blocks header/CRLF injection before opening TLS connection', async () => {
  let connectCalled = false;
  const transport = createGmailSmtpTransport({
    user: 'admin.gruppo@gmail.com',
    appPassword: 'abcdefghijklmnop',
    connectTls: async () => {
      connectCalled = true;
      return {};
    },
  });

  await assert.rejects(
    () =>
      transport.sendEmail({
        to: 'membro@esempio.it',
        subject: 'Oggetto lecito\r\nBcc: attaccante@evil.com',
        text: 'Ciao',
      }),
    /control characters/i,
  );
  await assert.rejects(
    () =>
      transport.sendEmail({
        to: 'membro@esempio.it\r\n',
        subject: 'Oggetto',
        text: 'Ciao',
      }),
    /invalid/i,
  );
  assert.equal(connectCalled, false);

  assert.throws(
    () =>
      createGmailSmtpTransport({
        user: 'admin@gmail.com',
        appPassword: 'abcdefghijklmnop',
        port: 587,
        connectTls: async () => ({}),
      }),
    /465/,
  );
});

test('createGmailSmtpTransport redacts secrets on 535 auth error and closes TLS socket on timeout', async () => {
  const secretPass = 'qwer tyui opas dfgh';
  const tlsMock = createScriptedTlsMock([
    { initialGreeting: '220 smtp.gmail.com ESMTP ready\r\n' },
    {
      match: 'AUTH_PASS',
      reply: `535 5.7.8 Rejected ${secretPass} qwertyuiopasdfgh ${Buffer.from('qwertyuiopasdfgh').toString('base64')}\r\n`,
    },
  ]);

  const transport = createGmailSmtpTransport({
    user: 'admin.gruppo@gmail.com',
    appPassword: secretPass,
    connectTls: async () => tlsMock.conn,
  });

  let caught = null;
  try {
    await transport.sendEmail({
      to: 'membro@esempio.it',
      subject: 'Test',
      text: 'Corpo',
    });
  } catch (err) {
    caught = err;
  }

  assert.ok(caught);
  assert.equal(tlsMock.closed, true);
  assert.equal(caught.message.includes('qwer'), false);
  assert.equal(caught.message.includes('qwertyuiopasdfgh'), false);
  assert.equal(caught.message.includes('[REDACTED]'), true);

  let slowClosed = false;
  const slowTransport = createGmailSmtpTransport({
    user: 'admin.gruppo@gmail.com',
    appPassword: 'abcdefghijklmnop',
    timeoutMs: 25,
    connectTls: async () => ({
      async read() {
        return await new Promise(() => {});
      },
      async write(buf) {
        return buf.length;
      },
      async close() {
        slowClosed = true;
      },
    }),
  });

  await assert.rejects(
    () => slowTransport.sendEmail({ to: 'membro@esempio.it', subject: 'Hi', text: 'Test' }),
    /timed out/i,
  );
  assert.equal(slowClosed, true);
});
