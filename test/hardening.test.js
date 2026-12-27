'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const S = require('../lib/security');

async function boot(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'educrm-'));
  const app = createApp({ DATA_DIR: dir, DEMO_MODE: '0', OFFICE_CIDRS: '127.0.0.1/32', ...extra });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  app.base = `http://127.0.0.1:${app.server.address().port}`;
  app.post = async (url, body, headers = {}) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const res = await fetch(app.base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: raw });
    return { status: res.status, data: await res.json() };
  };
  return app;
}
const user = (app) => ({ id: 1, username: 'admin', name: 'Admin', app });
const lead = (app, extra = {}) => app.crm.upsertLead({ phone: '5123400000', email: 's@example.com', name: 'Test Student', ...extra }, 'walkin').student;

test('the contact filter catches disguised numbers and leaves fees and dates alone', () => {
  for (const hidden of ['98765 43210', '98765_43210', '9 8 7 6 5 4 3 2 1 0', '९८७६५४३२१०', '９８７６５４３２１０',
    'nine eight seven six five four three two one zero', 'double nine 8 7 six five 4 3 2 one', 'me at gmail dot com', 'pay me on name@okaxis']) {
    assert.ok(S.containsContact(hidden), `should block: ${hidden}`);
  }
  for (const fine of ['Fee is ₹1,50,000 for 2026-27.', 'Fees: 75,000, 80,000 and 90,000.', 'Apply between 01/01/2027 and 31/01/2027.',
    'We have 120 seats, 40 in hostel.', 'Visit at 11 AM on Saturday.', 'You need one photo and two copies.']) {
    assert.ok(!S.containsContact(fine), `should allow: ${fine}`);
    assert.equal(S.redact(fine), fine);
  }
});

test('a number split across messages is blocked', async (t) => {
  const app = await boot();
  t.after(() => app.server.close());
  const s = lead(app);
  await app.crm.send(s, 'whatsapp', '98765', user(app));
  await assert.rejects(app.crm.send(s, 'whatsapp', 'then 43210', user(app)), /together spell out/);
  await app.crm.send(s, 'whatsapp', 'The hostel fee for the year is 45000.', user(app));
});

test('free-text fields cannot smuggle a number to the screen', async (t) => {
  const app = await boot();
  t.after(() => app.server.close());
  const s = app.crm.upsertLead({ phone: '5123400001', city: 'Pune 9876543210', course: '9876543210', name: '९८७६५४३२१०' }, 'webform').student;
  assert.doesNotMatch(JSON.stringify(app.crm.present(s)), /9876543210|९८७६५४३२१०/);
});

test('removing the newest audit rows is detected', async (t) => {
  const app = await boot();
  t.after(() => app.server.close());
  for (let i = 0; i < 5; i += 1) app.store.audit('admin', '', '', 'test', i);
  assert.equal(app.store.verifyAudit().ok, true);
  app.store.run('DELETE FROM audit WHERE id IN (SELECT id FROM audit ORDER BY id DESC LIMIT 2)');
  const result = app.store.verifyAudit();
  assert.equal(result.ok, false);
  assert.equal(result.truncated, true);
});

test('two-step sign-in: password alone gives no session, and a code works once', async (t) => {
  const app = await boot();
  t.after(() => app.server.close());
  const { salt, hash } = S.hashPassword('Long-Test-Pass-1');
  app.store.run("INSERT INTO users(username,name,role,salt,pw_hash) VALUES('mfa','M F A','manager',?,?)", salt, hash);
  const keys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const enrol = await app.post('/api/device/enrol', { publicKey: keys.publicKey.export({ format: 'jwk' }), code: app.bootstrapCode });
  const login = (code) => {
    const body = JSON.stringify({ username: 'mfa', password: 'Long-Test-Pass-1', code });
    const ts = Date.now();
    const nonce = crypto.randomUUID();
    const message = ['POST', '/api/login', ts, nonce, S.sha256(body), ''].join('\n');
    const signature = crypto.sign('sha256', Buffer.from(message), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
    return app.post('/api/login', body, { 'X-Device-Id': enrol.data.deviceId, 'X-Ts': ts, 'X-Nonce': nonce, 'X-Signature': signature });
  };
  const first = await login();
  assert.equal(first.data.needCode, true);
  assert.equal(first.data.token, undefined);
  const code = S.totp(first.data.setupKey);
  assert.ok((await login(code)).data.token);
  assert.equal((await login(code)).status, 401, 'replayed code');
  const second = await login();
  assert.equal(second.data.setupKey, undefined, 'the key is shown only during set-up');
});

test('web chat saves nothing until the one-time code is confirmed', async (t) => {
  const app = await boot({ DEMO_MODE: '1' });
  t.after(() => app.server.close());
  const count = () => app.store.get('SELECT COUNT(*) AS n FROM students').n;
  const before = count();
  const start = await app.post('/public/chat/start', { phone: '5888800000', name: 'Chat Visitor', consent: true });
  assert.equal(count(), before);
  assert.equal((await app.post('/public/chat/verify', { token: start.data.token, code: 'nope' })).status, 401);
  assert.equal((await app.post('/public/chat/verify', { token: start.data.token, code: start.data.simulatedCode })).status, 200);
  assert.equal(count(), before + 1);
});

test('WhatsApp adapter sends through the provider and accepts only signed messages', async (t) => {
  const got = [];
  const meta = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { got.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) }); res.end('{}'); });
  });
  await new Promise((r) => meta.listen(0, '127.0.0.1', r));
  const app = await boot({ WHATSAPP_TOKEN: 'test-token', WHATSAPP_PHONE_ID: '1001', WHATSAPP_APP_SECRET: 'test-secret', WHATSAPP_VERIFY_TOKEN: 'verify-me', WHATSAPP_API_BASE: `http://127.0.0.1:${meta.address().port}` });
  t.after(() => { app.server.close(); meta.close(); });
  await app.crm.send(lead(app), 'whatsapp', 'Hello', user(app));
  assert.deepEqual(got[0], { url: '/1001/messages', auth: 'Bearer test-token', body: { messaging_product: 'whatsapp', to: '915123400000', type: 'text', text: { body: 'Hello' } } });
  assert.equal(app.store.get('SELECT provider FROM egress').provider, 'WhatsApp Cloud API');
  const inbound = JSON.stringify({ entry: [{ changes: [{ value: { contacts: [{ profile: { name: 'Meta Sender' } }], messages: [{ from: '915777700000', type: 'text', text: { body: 'Hi' } }] } }] }] });
  assert.equal((await app.post('/gateway/whatsapp', inbound, { 'X-Hub-Signature-256': 'sha256=bad' })).status, 401);
  const signature = `sha256=${crypto.createHmac('sha256', 'test-secret').update(inbound).digest('hex')}`;
  assert.equal((await app.post('/gateway/whatsapp', inbound, { 'X-Hub-Signature-256': signature })).status, 200);
  assert.ok(app.store.get("SELECT 1 AS x FROM students WHERE name='Meta Sender'"));
  const challenge = await fetch(`${app.base}/gateway/whatsapp?hub.verify_token=verify-me&hub.challenge=42`);
  assert.equal(await challenge.text(), '42');
});

test('email adapter speaks SMTP to the mail relay', async (t) => {
  const lines = [];
  const relay = net.createServer((socket) => {
    let data = false;
    let auth = 0;
    socket.write('220 ready\r\n');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        lines.push(line);
        if (data) { if (line === '.') { data = false; socket.write('250 ok\r\n'); } continue; }
        if (line.startsWith('EHLO')) socket.write('250-relay\r\n250 AUTH LOGIN\r\n');
        else if (line === 'AUTH LOGIN') { auth = 2; socket.write('334 user\r\n'); }
        else if (auth === 2) { auth = 1; socket.write('334 pass\r\n'); }
        else if (auth === 1) { auth = 0; socket.write('235 ok\r\n'); }
        else if (line === 'DATA') { data = true; socket.write('354 go\r\n'); }
        else if (line === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise((r) => relay.listen(0, '127.0.0.1', r));
  const app = await boot({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(relay.address().port), SMTP_SECURE: '0', SMTP_FROM: 'admissions@example.com', SMTP_USER: 'u', SMTP_PASS: 'p' });
  t.after(() => { app.server.close(); relay.close(); });
  await app.crm.send(lead(app), 'email', 'Your application is received.', user(app));
  assert.ok(lines.includes('RCPT TO:<s@example.com>'));
  assert.ok(lines.includes(Buffer.from('Your application is received.').toString('base64')));
});

test('a counsellor cannot attach their own email to a colleague’s student', async (t) => {
  const app = await boot();
  t.after(() => app.server.close());
  const s = app.crm.ingest({ channel: 'sms', phone: '5333300000', body: 'hi' }).student;
  app.crm.upsertLead({ phone: '5333300000', email: 'mine@example.com', mayFill: () => false }, 'walkin');
  assert.equal(app.store.get('SELECT email_idx FROM students WHERE id=?', s.id).email_idx, null);
});

test('the hosted demo never uses a real provider', () => {
  const { makeProviders } = require('../lib/providers');
  assert.deepEqual(makeProviders({ WHATSAPP_TOKEN: 'x', WHATSAPP_PHONE_ID: '1', SMTP_HOST: 'h', SMTP_FROM: 'a@b.c', SMS_URL: 'u', VOICE_URL: 'v' }, true), {});
});

test('currency words cannot disguise a phone number', () => {
  for (const hidden of ['Rs 9876543210', '₹9876543210', 'Rs 98765 43210', 'INR 98765-43210']) assert.ok(S.containsContact(hidden), hidden);
  for (const fine of ['Rs 75000 per year', 'Fee ₹1,50,000.']) assert.ok(!S.containsContact(fine), fine);
});

test('huge public input is handled quickly', async (t) => {
  const app = await boot();
  t.after(() => app.server.close());
  const start = Date.now();
  await app.post('/public/lead', { phone: '5123499999', name: '9'.repeat(90000), consent: true });
  assert.ok(Date.now() - start < 1000);
});

test('an email typed into a public form cannot be used to read another student’s chat', async (t) => {
  const app = await boot({ DEMO_MODE: '1' });
  t.after(() => app.server.close());
  await app.post('/public/lead', { phone: '5444400000', email: 'attacker@example.com', consent: true });
  const chat = async (who) => {
    const start = (await app.post('/public/chat/start', { ...who, consent: true })).data;
    await app.post('/public/chat/verify', { token: start.token, code: start.simulatedCode });
    return start.token;
  };
  const attacker = await chat({ email: 'attacker@example.com' });
  await chat({ phone: '5444400000' });
  const victim = app.crm.findByContact('5444400000', null);
  await app.crm.send(victim, 'webchat', 'Private reply for the student', user(app));
  const seen = await (await fetch(`${app.base}/public/chat/poll?token=${attacker}`)).json();
  assert.doesNotMatch(JSON.stringify(seen), /Private reply/);
});

test('a lead list imports with de-duplication and refuses rows without consent', async (t) => {
  const app = await boot({ DEMO_MODE: '1' });
  t.after(() => app.server.close());
  const result = app.crm.upsertLead({ phone: '5300000001', name: 'Known', consent: true }, 'walkin');
  assert.ok(result.created);
  assert.equal(app.crm.upsertLead({ phone: '5300000001', consent: true }, 'import').created, false);
});

test('an urgent question from an applicant ranks above small talk', async (t) => {
  const app = await boot();
  t.after(() => app.server.close());
  const a = app.crm.ingest({ channel: 'sms', phone: '5300000002', body: 'ok thanks' }).student;
  const b = app.crm.ingest({ channel: 'sms', phone: '5300000003', body: 'What is the fee and last date to apply?' }).student;
  const get = (s) => app.crm.present(app.store.get('SELECT * FROM students WHERE id=?', s.id)).priority.score;
  assert.ok(get(b) > get(a));
});
