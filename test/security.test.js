'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { seed } = require('../lib/seed');
const { makeVault, loadMasterKey } = require('../lib/security');

async function boot(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'educrm-'));
  const app = createApp({ DATA_DIR: dir, DEMO_MODE: '0', OFFICE_CIDRS: '127.0.0.1/32', MFA: '0', ...extra });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  app.base = `http://127.0.0.1:${app.server.address().port}`;
  app.dir = dir;
  return app;
}

// A minimal office browser: same signing steps as public/api.js.
function client(app) {
  const keys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const c = { token: '', id: '' };
  c.call = async (method, url, body, opts = {}) => {
    const raw = body ? JSON.stringify(body) : '';
    const headers = body ? { 'Content-Type': 'application/json' } : {};
    if (c.id) {
      const ts = opts.ts || Date.now();
      const nonce = opts.nonce || crypto.randomUUID();
      const msg = [method, url, ts, nonce, crypto.createHash('sha256').update(raw).digest('hex'), c.token].join('\n');
      const key = opts.key || keys.privateKey;
      Object.assign(headers, { 'X-Device-Id': c.id, 'X-Ts': ts, 'X-Nonce': nonce, 'X-Signature': crypto.sign('sha256', Buffer.from(msg), { key, dsaEncoding: 'ieee-p1363' }).toString('base64') });
    }
    if (c.token) headers.Authorization = `Bearer ${c.token}`;
    const res = await fetch(app.base + url, { method, headers: { ...headers, ...opts.headers }, body: raw || undefined });
    return { status: res.status, data: await res.json() };
  };
  c.enrol = async (code) => {
    const r = await c.call('POST', '/api/device/enrol', { publicKey: keys.publicKey.export({ format: 'jwk' }), label: 'Test PC', code });
    c.id = r.data.deviceId;
    return r.data.status;
  };
  c.login = async (username, password, code) => {
    const r = await c.call('POST', '/api/login', { username, password, code });
    c.token = r.data.token || '';
    return r.status;
  };
  return c;
}

async function office() {
  const app = await boot();
  const vault = makeVault(loadMasterKey(app.dir));
  app.store.run("DELETE FROM users");
  seed(app.store, app.crm, vault, 'Test@12345');
  const manager = client(app);
  assert.equal(await manager.enrol(app.bootstrapCode), 'approved');
  assert.equal(await manager.login('manager', 'Test@12345'), 200);
  const pc = client(app);
  assert.equal(await pc.enrol(), 'pending');
  await manager.call('POST', `/api/devices/${pc.id}/approve`, {});
  assert.equal(await pc.login('counsellor', 'Test@12345'), 200);
  const own = (await pc.call('GET', '/api/students')).data.students;
  return { app, manager, pc, own, vault };
}

test('outside the office network everything staff-facing is refused', async (t) => {
  const app = await boot({ OFFICE_CIDRS: '10.9.9.0/24' });
  t.after(() => app.server.close());
  const c = client(app);
  assert.equal((await c.call('POST', '/api/device/enrol', {})).status, 403);
  assert.equal((await c.call('GET', '/api/students')).status, 403);
});

test('a forwarded-for header cannot fake the office network', async (t) => {
  const app = await boot({ OFFICE_CIDRS: '10.9.9.0/24' });
  t.after(() => app.server.close());
  assert.equal((await client(app).call('GET', '/api/students', null, { headers: { 'X-Forwarded-For': '10.9.9.5' } })).status, 403);
});

test('device binding, approval, replay and stolen sessions', async (t) => {
  const { app, pc } = await office();
  t.after(() => app.server.close());
  const stranger = client(app);
  assert.equal(await stranger.enrol(), 'pending');
  assert.equal(await stranger.login('counsellor', 'Test@12345'), 401);
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  assert.equal((await pc.call('GET', '/api/students', null, { key: other })).status, 401);
  assert.equal((await pc.call('GET', '/api/students', null, { nonce: 'same' })).status, 200);
  assert.equal((await pc.call('GET', '/api/students', null, { nonce: 'same' })).status, 401);
  assert.equal((await pc.call('GET', '/api/students', null, { ts: Date.now() - 600000 })).status, 401);
});

test('contacts are masked, export is blocked, records are private, views are logged', async (t) => {
  const { app, manager, pc, own } = await office();
  t.after(() => app.server.close());
  const detail = await pc.call('GET', `/api/students/${own[0].id}`);
  assert.match(detail.data.student.phone, /•/);
  assert.doesNotMatch(JSON.stringify(detail.data) + JSON.stringify(own), /(?<!\d)5\d{9}(?!\d)/);
  assert.equal((await pc.call('GET', '/api/students/export')).status, 403);
  const foreign = (await manager.call('GET', '/api/students')).data.students.find((s) => !own.some((o) => o.id === s.id) && s.owner !== 'Priya Verma');
  assert.equal((await pc.call('GET', `/api/students/${foreign.id}`)).status, 404);
  assert.equal((await pc.call('GET', '/api/security')).status, 403);
  assert.ok(app.store.get("SELECT 1 AS x FROM audit WHERE action='student.view' AND actor='counsellor'"));
});

test('contact sharing is blocked and hidden', async (t) => {
  const { app, pc, own } = await office();
  t.after(() => app.server.close());
  for (const body of ['Call me on 98765 43210', 'Mail me at me@gmail.com', 'https://wa.me/919876543210']) {
    assert.equal((await pc.call('POST', `/api/students/${own[0].id}/send`, { channel: 'whatsapp', body })).status, 422, body);
  }
  app.crm.addEvent(own[0].id, 'whatsapp', 'in', 'my other number is +91 91234-56789');
  const t2 = (await pc.call('GET', `/api/students/${own[0].id}`)).data.timeline;
  assert.equal(t2.at(-1).body, 'my other number is [contact hidden]');
  assert.equal((await pc.call('POST', `/api/students/${own[0].id}/send`, { channel: 'whatsapp', body: 'Fee is ₹1,50,000 for 2026-27.' })).status, 200);
});

test('phone and email are encrypted in the database file', async (t) => {
  const { app } = await office();
  app.server.close();
  t.after(() => {});
  const raw = ['educrm.db', 'educrm.db-wal'].map((f) => path.join(app.dir, f)).filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, 'latin1')).join('');
  assert.doesNotMatch(raw, /500000000|@example\.com|fee structure/);
});

test('harvesting profiles locks the account', async (t) => {
  const { app, manager } = await office();
  t.after(() => app.server.close());
  app.store.run("UPDATE students SET owner_id=(SELECT id FROM users WHERE username='counsellor')");
  const pc = client(app);
  await pc.enrol();
  await manager.call('POST', `/api/devices/${pc.id}/approve`, {});
  await pc.login('counsellor', 'Test@12345');
  let status = 200;
  let opened = 0;
  for (let id = 1; id <= 100 && status === 200; id += 1) {
    ({ status } = await pc.call('GET', `/api/students/${id}`));
    if (status === 200) opened += 1;
  }
  assert.equal(status, 423);
  assert.equal(opened, 60);
});

test('one person on four channels stays one record; STOP and under-18 block outreach', async (t) => {
  const { app, manager } = await office();
  t.after(() => app.server.close());
  const count = () => app.store.get('SELECT COUNT(*) AS n FROM students').n;
  const before = count();
  const a = app.crm.ingest({ channel: 'whatsapp', phone: '5123412341', name: 'One Person', body: 'hi' });
  app.crm.ingest({ channel: 'sms', phone: '+91 51234 12341', body: 'hi again' });
  app.crm.ingest({ channel: 'walkin', phone: '5123412341', email: 'one@example.com', body: 'here' });
  const d = app.crm.ingest({ channel: 'email', email: 'ONE@example.com', body: 'mail' });
  assert.equal(count(), before + 1);
  assert.equal(d.student.id, a.student.id);
  app.crm.ingest({ channel: 'sms', phone: '5123412341', body: 'STOP' });
  assert.equal((await manager.call('POST', `/api/students/${a.student.id}/send`, { channel: 'sms', body: 'hello' })).status, 409);
  const minor = app.crm.upsertLead({ phone: '5999988887', under18: true, consent: true }, 'webform').student;
  assert.equal((await manager.call('POST', `/api/students/${minor.id}/send`, { channel: 'sms', body: 'hello' })).status, 409);
  await manager.call('POST', `/api/students/${minor.id}/consent`, { action: 'guardian', reference: 'Form G-12' });
  assert.equal((await manager.call('POST', `/api/students/${minor.id}/send`, { channel: 'sms', body: 'hello' })).status, 200);
});

test('audit log detects tampering and erasure removes personal data', async (t) => {
  const { app, manager, own } = await office();
  t.after(() => app.server.close());
  assert.equal((await manager.call('GET', '/api/audit/verify')).data.ok, true);
  await manager.call('POST', `/api/students/${own[0].id}/erase`, {});
  const row = app.store.get('SELECT * FROM students WHERE id=?', own[0].id);
  assert.equal(row.phone_enc, null);
  assert.equal(app.store.get('SELECT COUNT(*) AS n FROM events WHERE student_id=?', own[0].id).n, 0);
  app.store.run("UPDATE audit SET actor='nobody' WHERE id=2");
  assert.equal((await manager.call('GET', '/api/audit/verify')).data.ok, false);
});

test('public endpoints do not reveal existing records or history', async (t) => {
  const { app } = await office();
  t.after(() => app.server.close());
  const anon = client(app);
  const known = await anon.call('POST', '/public/lead', { phone: '5100000000', consent: true });
  const unknown = await anon.call('POST', '/public/lead', { phone: '5777777777', consent: true });
  assert.deepEqual(known.data, unknown.data);
  const { token, simulatedCode } = (await anon.call('POST', '/public/chat/start', { phone: '5100000000', consent: true })).data;
  assert.equal(simulatedCode, undefined, 'the code is never returned outside the demo');
  assert.equal((await anon.call('GET', `/public/chat/poll?token=${token}`)).status, 404, 'no chat before the code is confirmed');
  assert.equal((await anon.call('GET', '/sim/inbox?phone=5100000000')).status, 404);
});

test('manager can add staff; counsellors cannot', async (t) => {
  const { app, manager, pc } = await office();
  t.after(() => app.server.close());
  assert.equal((await pc.call('POST', '/api/users', { name: 'X Y', username: 'xy.z', role: 'manager' })).status, 403);
  const made = await manager.call('POST', '/api/users', { name: 'New Hire', username: 'newhire', role: 'counsellor' });
  assert.equal(made.status, 200);
  const other = client(app);
  await other.enrol();
  await manager.call('POST', `/api/devices/${other.id}/approve`, {});
  assert.equal(await other.login('newhire', made.data.password), 200);
});

test('a public form cannot attach a new contact to an existing student', async (t) => {
  const { app } = await office();
  t.after(() => app.server.close());
  const first = app.crm.ingest({ channel: 'sms', phone: '5222200000', body: 'hi' }).student;
  await client(app).call('POST', '/public/lead', { phone: '5222200000', email: 'intruder@example.com', consent: true });
  assert.equal(app.store.get('SELECT email_idx FROM students WHERE id=?', first.id).email_idx, null);
});

test('hidden digits cannot be guessed through search, and walk-in reveals nothing about others', async (t) => {
  const { app, manager, pc, own } = await office();
  t.after(() => app.server.close());
  let status = 200;
  for (let i = 0; i < 11; i += 1) ({ status } = await pc.call('GET', `/api/students?q=51000000${String(i).padStart(2, '0')}`));
  assert.equal(status, 429);
  const foreign = app.crm.ingest({ channel: 'sms', phone: '5666600000', body: 'hi' }).student;
  app.store.run("UPDATE students SET owner_id=(SELECT id FROM users WHERE username='counsellor2') WHERE id=?", foreign.id);
  const before = app.store.get('SELECT COUNT(*) AS n FROM events WHERE student_id=?', foreign.id).n;
  const res = await pc.call('POST', '/api/students', { phone: '5666600000', message: 'mine now' });
  assert.deepEqual(res.data, { created: false, visible: false });
  assert.equal(app.store.get('SELECT COUNT(*) AS n FROM events WHERE student_id=?', foreign.id).n, before);
});
