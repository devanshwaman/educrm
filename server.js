'use strict';
// EduCRM: a single office server. No third-party packages, no CDN, no outside database.
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const S = require('./lib/security');
const { openStore } = require('./lib/store');
const { makeCrm, Refused, STAGES } = require('./lib/crm');
const { seed } = require('./lib/seed');
const { makeProviders } = require('./lib/providers');

function createApp(options = {}) {
  const env = { ...process.env, ...options };
  const DEMO = env.DEMO_MODE === '1';
  const dataDir = env.DATA_DIR || path.join(__dirname, 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dbFile = path.join(dataDir, DEMO ? 'demo.db' : 'educrm.db');
  if (DEMO) for (const f of ['', '-wal', '-shm', '.anchor']) fs.rmSync(dbFile + f, { force: true });

  const vault = S.makeVault(S.loadMasterKey(dataDir));
  const store = openStore(dbFile, vault.mac);
  const providers = makeProviders(env, DEMO);
  const crm = makeCrm(store, vault, providers);
  const MFA = env.MFA !== '0';
  const pendingMfa = new Map(); // user id -> new secret waiting for its first code
  const otps = new Map(); // web-chat token -> pending one-time code
  const ICE = (env.STUN_URL ?? (DEMO ? 'stun:stun.l.google.com:19302' : '')) || '';
  const inOffice = S.makeNetworkGate(env.OFFICE_CIDRS || '127.0.0.1/32,::1/128,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12');
  const limit = S.makeLimiter();
  const HARVEST_LIMIT = Number(env.HARVEST_LIMIT || (DEMO ? 25 : 60));
  const LOCK_MS = DEMO ? 30e3 : 15 * 60e3;
  const IDLE_MS = 20 * 60e3;
  const demoPassword = env.DEMO_PASSWORD || 'Demo@2026';
  const sessions = new Map();
  const nonces = new Map();
  const opened = new Map(); // user id -> Map(student id -> last opened)
  const chats = new Map(); // web-chat token -> { studentId, since }
  const rooms = new Map(); // video room id -> signalling state
  const bootstrapCode = crypto.randomBytes(5).toString('hex');

  if (!store.get('SELECT 1 AS x FROM users LIMIT 1')) {
    if (DEMO) seed(store, crm, vault, demoPassword);
    else {
      const password = crypto.randomBytes(9).toString('base64url');
      const { salt, hash } = S.hashPassword(password);
      store.run("INSERT INTO users(username,name,role,salt,pw_hash) VALUES('admin','Administrator','manager',?,?)", salt, hash);
      console.log(`First run. Sign in as "admin" with password: ${password}`);
    }
  }
  if (!DEMO && !store.get("SELECT 1 AS x FROM devices WHERE status='approved'")) {
    console.log(`Register the first office device with this one-time code: ${bootstrapCode}`);
  }

  const owners = () => new Map(store.all('SELECT id,name FROM users').map((u) => [u.id, u.name]));
  const clientIp = (req) => {
    if (env.TRUST_PROXY === '1') return String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    return req.socket.remoteAddress || '';
  };
  const teamIds = (u) => store.all('SELECT id FROM users WHERE lead_id=?', u.id).map((r) => r.id);
  const canSee = (u, s) => u.role === 'manager' || s.owner_id === u.id || (u.role === 'lead' && teamIds(u).includes(s.owner_id));
  const visible = (u) => store.all('SELECT * FROM students ORDER BY updated DESC').filter((s) => canSee(u, s));

  function requireStudent(ctx, id) {
    const s = store.get('SELECT * FROM students WHERE id=?', Number(id));
    if (!s || !canSee(ctx.user, s)) {
      if (s) {
        ctx.audit('denied.student', s.id, 'not allocated to this user');
        store.alert('unauthorised_access', ctx.user.username, `Tried to open student #${s.id}`);
      }
      throw new Refused(404, 'Student not found.');
    }
    return s;
  }

  // Stops someone paging through the whole database one profile at a time.
  function countOpen(ctx, studentId) {
    const now = Date.now();
    // Demo visitors share accounts, so the demo counts per browser; production counts per person.
    const key = DEMO ? `${ctx.user.id}:${ctx.device.id}` : ctx.user.id;
    const seen = opened.get(key) || new Map();
    for (const [id, t] of seen) if (now - t > 3600e3) seen.delete(id);
    seen.set(studentId, now);
    opened.set(key, seen);
    const max = ctx.user.role === 'counsellor' ? HARVEST_LIMIT : HARVEST_LIMIT * 4;
    if (seen.size > max) {
      store.run('UPDATE users SET locked_until=? WHERE id=?', now + LOCK_MS, ctx.user.id);
      opened.delete(key);
      store.alert('harvest_lock', ctx.user.username, `Opened more than ${max} different students in an hour`);
      ctx.audit('account.locked', ctx.user.username, 'profile harvesting limit');
      throw new Refused(423, `Account locked: more than ${max} different students opened within an hour.`);
    }
  }

  const routes = [];
  const route = (method, pattern, access, handler) => routes.push({ method, re: new RegExp(`^${pattern}$`), access, handler });

  // ---------- Public: enrolment, lead capture, web chat, video join ----------
  route('GET', '/api/config', 'open', () => ({ demo: DEMO, time: Date.now(), demoPassword: DEMO ? demoPassword : undefined, stages: STAGES, iceServers: ICE ? [{ urls: ICE }] : [] }));

  route('POST', '/api/device/enrol', 'office', (ctx) => {
    if (!limit(`enrol:${ctx.ip}`, DEMO ? 60 : 5, 600e3)) throw new Refused(429, 'Too many registrations.');
    const { publicKey, label, code } = ctx.body;
    if (publicKey?.kty !== 'EC' || publicKey.crv !== 'P-256' || publicKey.d) throw new Refused(400, 'Invalid device key.');
    const first = !DEMO && code === bootstrapCode && !store.get("SELECT 1 AS x FROM devices WHERE status='approved'");
    const status = DEMO || first ? 'approved' : 'pending';
    const id = crypto.randomUUID();
    store.run('INSERT INTO devices(id,label,public_key,status,created,approved_by,ip) VALUES(?,?,?,?,?,?,?)',
      id, S.redact(String(label || 'Office browser')).slice(0, 60), JSON.stringify(publicKey), status, Date.now(), DEMO ? 'demo auto-approval' : first ? 'bootstrap code' : null, ctx.ip);
    store.audit('device', id, ctx.ip, 'device.enrol', id, status);
    return { deviceId: id, status };
  });
  route('GET', '/api/device/status', 'office', (ctx) => ({ status: store.get('SELECT status FROM devices WHERE id=?', ctx.query.get('id') || '')?.status || 'unknown' }));

  // The hosted demo must never collect anyone's real contact details.
  const testDataOnly = (b) => {
    if (!DEMO) return;
    if (b.phone && !S.normPhone(b.phone).startsWith('5')) throw new Refused(400, 'Demo: use a test number starting with 5.');
    if (b.email && !/@example\.com$/i.test(String(b.email).trim())) throw new Refused(400, 'Demo: use an @example.com email.');
  };

  const publicLimit = (ctx, name, max) => { if (!limit(`${name}:${ctx.ip}`, max, 60e3)) throw new Refused(429, 'Too many requests. Please wait a minute.'); };

  route('POST', '/public/lead', 'open', (ctx) => {
    publicLimit(ctx, 'lead', 20);
    const b = ctx.body;
    if (!b.consent) throw new Refused(400, 'Please tick the consent box so we may contact you.');
    testDataOnly(b);
    const { student, created } = crm.upsertLead(b, 'webform');
    crm.addEvent(student.id, 'webchat', 'in', `Web enquiry form: ${String(b.message || 'Interested in admission').slice(0, 500)}`, { meta: { form: true } });
    store.audit('public', '', ctx.ip, created ? 'lead.create' : 'lead.match', student.id, 'web form');
    return { ok: true }; // never say whether the number was already known
  });

  route('POST', '/public/chat/start', 'open', (ctx) => {
    publicLimit(ctx, 'chat', 20);
    const b = ctx.body;
    if (!b.consent) throw new Refused(400, 'Please tick the consent box so we may contact you.');
    testDataOnly(b);
    // Nothing is saved until the visitor proves the phone or email is theirs.
    const phone = S.normPhone(b.phone);
    const email = S.normEmail(b.email);
    const contact = phone || email;
    if (!contact) throw new Refused(400, 'A 10-digit phone number or an email address is required.');
    if (!limit(`otp:${vault.index(contact)}`, DEMO ? 20 : 3, 600e3)) throw new Refused(429, 'Too many codes sent. Try again later.');
    const token = crypto.randomBytes(24).toString('base64url');
    const code = String(crypto.randomInt(1e6)).padStart(6, '0');
    const channel = phone ? 'sms' : 'email';
    otps.set(token, { code, tries: 0, at: Date.now(), lead: { name: b.name, course: b.course, consent: true, under18: !!b.under18, phone, email: phone ? '' : email } });
    store.run('INSERT INTO egress(ts,channel,provider,destination,bytes,actor,student_id) VALUES(?,?,?,?,?,?,?)', Date.now(), channel,
      providers[channel]?.name || 'One-time code (simulated)', phone ? S.maskPhone(phone) : S.maskEmail(email), 6, 'web chat', null);
    providers[channel]?.send(contact, `Your admission chat code is ${code}. It works for 10 minutes.`).catch(() => {});
    return { token, via: channel, simulatedCode: DEMO ? code : undefined };
  });
  route('POST', '/public/chat/verify', 'open', (ctx) => {
    publicLimit(ctx, 'verify', 30);
    const pending = otps.get(ctx.body.token);
    if (!pending || Date.now() - pending.at > 600e3 || pending.tries >= 5) throw new Refused(404, 'That code has expired. Start the chat again.');
    pending.tries += 1;
    if (String(ctx.body.code || '').trim() !== pending.code) throw new Refused(401, 'Wrong code.');
    otps.delete(ctx.body.token);
    if (!pending.lead.phone) crm.claimEmail(pending.lead.email);
    const { student } = crm.upsertLead(pending.lead, 'webchat');
    chats.set(ctx.body.token, { studentId: student.id, since: Date.now() });
    crm.addEvent(student.id, 'system', 'note', 'Web chat started. Contact verified with a one-time code.');
    return { ok: true };
  });
  const chatFor = (token) => {
    const c = chats.get(token);
    if (!c) throw new Refused(404, 'Chat session expired.');
    return c;
  };
  route('POST', '/public/chat/send', 'open', (ctx) => {
    publicLimit(ctx, 'chatmsg', 40);
    const c = chatFor(ctx.body.token);
    const text = String(ctx.body.body || '').trim().slice(0, 1000);
    if (text) crm.addEvent(c.studentId, 'webchat', 'in', text);
    return { ok: true };
  });
  // A visitor only ever sees messages from their own chat session, never the student's history.
  route('GET', '/public/chat/poll', 'open', (ctx) => {
    const c = chatFor(ctx.query.get('token'));
    return { messages: crm.timeline(c.studentId).filter((e) => e.channel === 'webchat' && e.ts >= c.since && !e.meta.form).map((e) => ({ from: e.direction === 'in' ? 'me' : 'them', body: e.body, ts: e.ts })) };
  });

  const roomFor = (id) => {
    const r = rooms.get(id);
    if (!r || Date.now() - r.created > 3600e3) throw new Refused(404, 'This video link has expired.');
    return r;
  };
  route('GET', '/public/video/([\\w-]+)', 'open', (ctx, id) => ({ offer: roomFor(id).offer }));
  route('POST', '/public/video/([\\w-]+)/answer', 'open', (ctx, id) => {
    const r = roomFor(id);
    if (r.answer) throw new Refused(409, 'Someone has already joined this call.');
    r.answer = ctx.body.answer;
    crm.addEvent(r.studentId, 'video', 'in', 'Student joined the video call.');
    return { ok: true };
  });

  // Real providers post here. Signed with GATEWAY_SECRET.
  route('POST', '/gateway/inbound', 'open', (ctx) => {
    if (!env.GATEWAY_SECRET) throw new Refused(503, 'Provider webhook is not configured.');
    const expected = crypto.createHmac('sha256', env.GATEWAY_SECRET).update(ctx.raw).digest('hex');
    const given = String(ctx.req.headers['x-gateway-signature'] || '');
    if (given.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) throw new Refused(401, 'Bad signature.');
    const { student } = crm.ingest(ctx.body);
    store.audit('gateway', '', ctx.ip, 'gateway.inbound', student.id, ctx.body.channel);
    return { ok: true };
  });

  // WhatsApp Cloud API: Meta checks the address once, then posts each student message.
  route('GET', '/gateway/whatsapp', 'open', (ctx) => {
    if (!env.WHATSAPP_VERIFY_TOKEN || ctx.query.get('hub.verify_token') !== env.WHATSAPP_VERIFY_TOKEN) throw new Refused(403, 'Verification failed.');
    return { plain: String(ctx.query.get('hub.challenge') || '') };
  });
  route('POST', '/gateway/whatsapp', 'open', (ctx) => {
    if (!env.WHATSAPP_APP_SECRET) throw new Refused(503, 'WhatsApp is not configured.');
    const expected = `sha256=${crypto.createHmac('sha256', env.WHATSAPP_APP_SECRET).update(ctx.raw).digest('hex')}`;
    const given = String(ctx.req.headers['x-hub-signature-256'] || '');
    if (given.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) throw new Refused(401, 'Bad signature.');
    for (const value of (ctx.body.entry || []).flatMap((e) => e.changes || []).map((c) => c.value || {})) {
      for (const m of value.messages || []) {
        const { student } = crm.ingest({ channel: 'whatsapp', phone: m.from, name: value.contacts?.[0]?.profile?.name, body: m.text?.body || `[${m.type} message]` });
        store.audit('gateway', '', ctx.ip, 'gateway.inbound', student.id, 'whatsapp');
      }
    }
    return { ok: true };
  });

  // ---------- Staff sign-in ----------
  route('POST', '/api/login', 'device', (ctx) => {
    if (!limit(`login:${ctx.ip}`, DEMO ? 100 : 20, 600e3)) throw new Refused(429, 'Too many attempts.');
    const u = store.get('SELECT * FROM users WHERE username=? AND active=1', String(ctx.body.username || ''));
    if (u && u.locked_until > Date.now()) throw new Refused(423, `Account locked. Try again in ${Math.ceil((u.locked_until - Date.now()) / 1000)} seconds or ask your manager.`);
    if (!u || !S.checkPassword(String(ctx.body.password || ''), u.salt, u.pw_hash)) {
      if (u) {
        const failed = u.failed + 1;
        store.run('UPDATE users SET failed=?, locked_until=? WHERE id=?', failed >= 5 ? 0 : failed, failed >= 5 ? Date.now() + LOCK_MS : 0, u.id);
        if (failed >= 5) store.alert('login_lock', u.username, 'Five wrong passwords');
      }
      ctx.audit('login.failed', String(ctx.body.username || '').slice(0, 40));
      throw new Refused(401, 'Wrong username or password.');
    }
    // Two-step sign-in for every real account. The six shared demo logins skip it.
    if (MFA && !(DEMO && u.id <= 6)) {
      const code = String(ctx.body.code || '').trim();
      const secret = u.totp_enc ? vault.open(u.totp_enc) : pendingMfa.get(u.id) || S.newTotpSecret();
      if (!code) {
        if (!u.totp_enc) pendingMfa.set(u.id, secret);
        return { needCode: true, setupKey: u.totp_enc ? undefined : secret };
      }
      const step = S.checkTotp(secret, code, u.totp_last);
      if (!step) {
        const failed = u.failed + 1;
        store.run('UPDATE users SET failed=?, locked_until=? WHERE id=?', failed >= 5 ? 0 : failed, failed >= 5 ? Date.now() + LOCK_MS : 0, u.id);
        ctx.audit('login.failed', u.username, 'wrong one-time code');
        throw new Refused(401, 'Wrong one-time code.');
      }
      store.run('UPDATE users SET totp_enc=?, totp_last=? WHERE id=?', vault.seal(secret), step, u.id);
      pendingMfa.delete(u.id);
    }
    store.run('UPDATE users SET failed=0 WHERE id=?', u.id);
    const token = crypto.randomBytes(32).toString('base64url');
    sessions.set(S.sha256(token), { userId: u.id, deviceId: ctx.device.id, seen: Date.now() });
    store.audit(u.username, ctx.device.id, ctx.ip, 'login.ok', u.username);
    return { token, user: { id: u.id, name: u.name, role: u.role, username: u.username } };
  });
  route('POST', '/api/logout', 'staff', (ctx) => { sessions.delete(ctx.sessionKey); ctx.audit('logout'); return { ok: true }; });

  // ---------- Students ----------
  route('GET', '/api/students', 'staff', (ctx) => {
    const q = (ctx.query.get('q') || '').trim().toLowerCase();
    const filter = ctx.query.get('filter') || 'all';
    const page = Math.max(0, Number(ctx.query.get('page')) || 0);
    let list = visible(ctx.user).filter((s) => !s.erased);
    if (q) {
      // Full number or email matches exactly (useful for walk-ins). Partial numbers match nothing.
      const p = /^[+\d\s-]{10,}$/.test(q) ? vault.index(S.normPhone(q)) : null;
      const e = vault.index(S.normEmail(q.slice(0, 120)));
      // Without a limit, someone could guess the hidden digits one search at a time.
      if ((p || e) && !limit(`contact-search:${ctx.user.id}`, 10, 600e3)) {
        ctx.audit('search.blocked', 'contact', 'too many phone or email searches');
        store.alert('search_guessing', ctx.user.username, 'Too many phone or email searches');
        throw new Refused(429, 'Too many phone or email searches. Search by name, or wait ten minutes.');
      }
      list = list.filter((s) => s.name.toLowerCase().includes(q) || s.course.toLowerCase().includes(q) || (p && s.phone_idx === p) || (e && s.email_idx === e));
    }
    if (filter === 'waiting') list = list.filter((s) => s.last_in > (s.last_out || 0) && !['Admitted', 'Lost'].includes(s.stage))
      .map((s) => ({ s, score: crm.present(s).priority.score })).sort((a, b) => b.score - a.score || a.s.last_in - b.s.last_in).map((x) => x.s);
    if (filter === 'due') list = list.filter((s) => s.followup_at && s.followup_at < Date.now() + 12 * 3600e3).sort((a, b) => a.followup_at - b.followup_at);
    if (filter === 'new') list = list.filter((s) => s.stage === 'New');
    const shown = list.slice(page * 40, page * 40 + 40);
    ctx.audit('list.view', filter, `page ${page}, ${q ? 'search' : 'no search'}, records ${shown.map((s) => s.id).join(' ') || 'none'}`);
    const names = owners();
    return { total: list.length, page, students: shown.map((s) => crm.present(s, names)) };
  });

  // Lists go in, never out. Rows without recorded consent are refused.
  route('POST', '/api/import', 'manager', (ctx) => {
    const rows = String(ctx.body.csv || '').split(/\r?\n/).map((l) => l.split(',').map((c) => c.trim())).filter((r) => r.some(Boolean));
    if (rows[0]?.[0]?.toLowerCase() === 'name') rows.shift();
    if (!rows.length || rows.length > 500) throw new Refused(400, 'Paste 1 to 500 rows: name, phone, email, city, course, consent.');
    const result = { added: 0, matched: 0, refused: 0 };
    for (const [name, phone, email, city, course, consent] of rows) {
      const b = { name, phone, email, city, course, consent: /^(yes|y|true)$/i.test(consent || '') };
      try {
        testDataOnly(b);
        if (!b.consent) throw new Refused(400, 'no consent');
        result[crm.upsertLead(b, 'import').created ? 'added' : 'matched'] += 1;
      } catch (err) {
        if (!(err instanceof Refused) && !err.status) throw err;
        result.refused += 1;
      }
    }
    ctx.audit('lead.import', '', `${result.added} added, ${result.matched} already known, ${result.refused} refused`);
    return result;
  });

  route('GET', '/api/students/export', 'staff', (ctx) => {
    ctx.audit('export.blocked', 'students');
    store.alert('export_attempt', ctx.user.username, 'Tried to bulk export student data');
    throw new Refused(403, 'Bulk export is disabled for every role. This attempt has been logged.');
  });

  route('GET', '/api/students/(\\d+)', 'staff', (ctx, id) => {
    const s = requireStudent(ctx, id);
    countOpen(ctx, s.id);
    ctx.audit('student.view', s.id);
    return { student: crm.present(s, owners()), timeline: crm.timeline(s.id) };
  });

  route('POST', '/api/students', 'staff', (ctx) => {
    const b = ctx.body;
    testDataOnly(b);
    if (!limit(`walkin:${ctx.user.id}`, 30, 600e3)) {
      store.alert('search_guessing', ctx.user.username, 'Too many walk-in registrations');
      throw new Refused(429, 'Too many registrations. Wait a few minutes.');
    }
    const known = crm.findByContact(b.phone, b.email);
    if (known && !canSee(ctx.user, known)) {
      ctx.audit('denied.student', known.id, 'walk-in matched a record not allocated to this user');
      store.alert('unauthorised_access', ctx.user.username, `Walk-in matched student #${known.id}`);
      return { created: false, visible: false };
    }
    const { student, created } = crm.upsertLead({ ...b, consent: !!b.consent, mayFill: (s) => canSee(ctx.user, s) }, 'walkin');
    crm.addEvent(student.id, 'walkin', 'in', `Walk-in at the front desk. ${String(b.message || '').slice(0, 500)}`);
    ctx.audit(created ? 'lead.create' : 'lead.match', student.id, 'walk-in');
    return { id: student.id, created, owner: owners().get(student.owner_id), visible: canSee(ctx.user, student) };
  });

  route('POST', '/api/students/(\\d+)/send', 'staff', async (ctx, id) => {
    const s = requireStudent(ctx, id);
    try {
      await crm.send(s, ctx.body.channel, ctx.body.body, ctx.user);
    } catch (err) {
      if (err.status === 422) {
        ctx.audit('dlp.blocked', s.id, ctx.body.channel);
        store.alert('contact_sharing', ctx.user.username, `Tried to send contact details to student #${s.id}`);
      }
      throw err;
    }
    ctx.audit('message.send', s.id, ctx.body.channel);
    return { ok: true };
  });

  route('POST', '/api/students/(\\d+)/note', 'staff', (ctx, id) => {
    const s = requireStudent(ctx, id);
    const text = String(ctx.body.body || '').trim().slice(0, 1000);
    if (!text) throw new Refused(400, 'Note is empty.');
    crm.addEvent(s.id, 'note', 'note', text, { userId: ctx.user.id, meta: { by: ctx.user.name } });
    ctx.audit('note.add', s.id);
    return { ok: true };
  });

  route('POST', '/api/students/(\\d+)/call', 'staff', async (ctx, id) => {
    const s = requireStudent(ctx, id);
    crm.assertMayContact(s);
    if (!s.phone_enc) throw new Refused(409, 'No phone number on this record.');
    crm.logEgress(s, 'call', '', ctx.user.username);
    const eventId = crm.addEvent(s.id, 'call', 'out', 'Outgoing call through the office gateway.', { userId: ctx.user.id, meta: { status: 'ringing' } });
    ctx.audit('call.start', s.id);
    await crm.deliver(s, 'call', '', eventId, ctx.user.username);
    return { eventId };
  });
  route('POST', '/api/calls/(\\d+)/(answer|end)', 'staff', (ctx, eventId, action) => {
    const e = store.get("SELECT * FROM events WHERE id=? AND channel='call'", Number(eventId));
    if (!e) throw new Refused(404, 'Call not found.');
    requireStudent(ctx, e.student_id);
    const meta = JSON.parse(e.meta);
    if (action === 'answer') {
      crm.setMeta(e.id, { status: 'connected', answeredAt: Date.now() });
      store.run('UPDATE students SET last_out=?, first_response=COALESCE(first_response,?) WHERE id=?', Date.now(), Date.now(), e.student_id);
    } else {
      crm.setMeta(e.id, { status: meta.answeredAt ? 'completed' : 'not answered', seconds: meta.answeredAt ? Math.round((Date.now() - meta.answeredAt) / 1000) : 0, outcome: S.redact(String(ctx.body.outcome || '')).slice(0, 100) });
      // A missed call must not be forgotten.
      if (!meta.answeredAt && meta.status === 'ringing') {
        store.run("UPDATE students SET followup_at=?, followup_note='Call back: missed call' WHERE id=?", Date.now(), e.student_id);
      }
    }
    ctx.audit(`call.${action}`, e.student_id);
    return { ok: true };
  });

  route('POST', '/api/students/(\\d+)/video', 'staff', (ctx, id) => {
    const s = requireStudent(ctx, id);
    crm.assertMayContact(s);
    if (!ctx.body.offer?.sdp) throw new Refused(400, 'Missing video offer.');
    const room = crypto.randomBytes(18).toString('base64url');
    rooms.set(room, { studentId: s.id, offer: ctx.body.offer, created: Date.now() });
    crm.logEgress(s, 'sms', 'video invite link', ctx.user.username);
    crm.addEvent(s.id, 'video', 'out', 'Video counselling invite sent.', { userId: ctx.user.id, meta: { room } });
    ctx.audit('video.start', s.id);
    return { room };
  });
  route('GET', '/api/video/([\\w-]+)', 'staff', (ctx, id) => {
    const r = roomFor(id);
    requireStudent(ctx, r.studentId);
    return { answer: r.answer || null };
  });

  route('POST', '/api/students/(\\d+)/stage', 'staff', (ctx, id) => {
    const s = requireStudent(ctx, id);
    const { stage, reason } = ctx.body;
    if (!STAGES.includes(stage)) throw new Refused(400, 'Unknown stage.');
    if (stage === 'Lost' && !String(reason || '').trim()) throw new Refused(400, 'Give a reason when marking a student as lost.');
    store.run('UPDATE students SET stage=?, lost_reason=?, updated=? WHERE id=?', stage, stage === 'Lost' ? S.redact(reason).slice(0, 100) : null, Date.now(), s.id);
    crm.addEvent(s.id, 'system', 'note', `Stage changed: ${s.stage} → ${stage}`, { userId: ctx.user.id });
    ctx.audit('stage.change', s.id, `${s.stage} > ${stage}`);
    return { ok: true };
  });

  route('POST', '/api/students/(\\d+)/followup', 'staff', (ctx, id) => {
    const s = requireStudent(ctx, id);
    const at = ctx.body.at ? Number(ctx.body.at) : null;
    store.run('UPDATE students SET followup_at=?, followup_note=? WHERE id=?', at, at ? String(ctx.body.note || '').slice(0, 200) : null, s.id);
    crm.touch();
    ctx.audit('followup.set', s.id);
    return { ok: true };
  });

  route('POST', '/api/students/(\\d+)/assign', 'lead', (ctx, id) => {
    const s = requireStudent(ctx, id);
    const to = store.get("SELECT * FROM users WHERE id=? AND role='counsellor'", Number(ctx.body.userId));
    if (!to || (ctx.user.role === 'lead' && to.lead_id !== ctx.user.id)) throw new Refused(400, 'Pick a counsellor in your team.');
    store.run('UPDATE students SET owner_id=?, updated=? WHERE id=?', to.id, Date.now(), s.id);
    crm.addEvent(s.id, 'system', 'note', `Reassigned to ${to.name}.`, { userId: ctx.user.id });
    ctx.audit('student.assign', s.id, to.username);
    return { ok: true };
  });

  route('POST', '/api/students/(\\d+)/consent', 'staff', (ctx, id) => {
    const s = requireStudent(ctx, id);
    const action = ctx.body.action;
    if (action === 'guardian') {
      if (s.consent !== 'guardian_pending') throw new Refused(409, 'Guardian consent is not pending.');
      const ref = String(ctx.body.reference || '').trim();
      if (!ref) throw new Refused(400, 'Record how consent was verified (form number or document).');
      store.run("UPDATE students SET consent='granted' WHERE id=?", s.id);
      crm.addEvent(s.id, 'system', 'note', `Guardian consent recorded. Reference: ${ref.slice(0, 100)}`, { userId: ctx.user.id });
    } else if (action === 'withdraw') {
      store.run("UPDATE students SET consent='withdrawn' WHERE id=?", s.id);
      crm.addEvent(s.id, 'system', 'note', 'Consent withdrawn. Outreach is now blocked.', { userId: ctx.user.id });
    } else throw new Refused(400, 'Unknown action.');
    ctx.audit(`consent.${action}`, s.id);
    return { ok: true };
  });

  route('POST', '/api/students/(\\d+)/erase', 'manager', (ctx, id) => {
    const s = requireStudent(ctx, id);
    crm.erase(s);
    ctx.audit('student.erase', s.id, 'data principal request');
    return { ok: true };
  });

  // ---------- Screens ----------
  route('GET', '/api/pulse', 'staff', (ctx) => {
    const ringing = store.all("SELECT e.id, e.student_id, e.meta, s.name, s.owner_id FROM events e JOIN students s ON s.id=e.student_id WHERE e.channel='call' AND e.direction='in' AND e.ts>?", Date.now() - 120e3)
      .filter((e) => JSON.parse(e.meta).status === 'ringing' && canSee(ctx.user, e))
      .map((e) => ({ eventId: e.id, studentId: e.student_id, name: e.name }));
    return { rev: store.rev, ringing };
  });

  route('GET', '/api/pipeline', 'staff', (ctx) => {
    const names = owners();
    const list = visible(ctx.user).filter((s) => !s.erased);
    ctx.audit('pipeline.view', 'board', `records ${STAGES.flatMap((stage) => list.filter((s) => s.stage === stage).slice(0, 15).map((s) => s.id)).join(' ')}`);
    return { columns: STAGES.map((stage) => {
      const inStage = list.filter((s) => s.stage === stage);
      return { stage, count: inStage.length, students: inStage.slice(0, 15).map((s) => crm.present(s, names)) };
    }) };
  });

  route('GET', '/api/team', 'lead', (ctx) => {
    const members = store.all("SELECT * FROM users WHERE role='counsellor'").filter((u) => ctx.user.role === 'manager' || u.lead_id === ctx.user.id);
    const students = store.all('SELECT * FROM students WHERE erased=0');
    return { members: members.map((u) => {
      const own = students.filter((s) => s.owner_id === u.id);
      const open = own.filter((s) => !['Admitted', 'Lost'].includes(s.stage));
      const times = own.filter((s) => s.first_response && s.first_in && s.first_response >= s.first_in).map((s) => (s.first_response - s.first_in) / 60e3).sort((a, b) => a - b);
      return {
        id: u.id, name: u.name, locked: u.locked_until > Date.now(), open: open.length,
        waiting: open.filter((s) => s.last_in > (s.last_out || 0)).length,
        overdue: open.filter((s) => s.followup_at && s.followup_at < Date.now()).length,
        admitted: own.filter((s) => s.stage === 'Admitted').length,
        medianResponse: times.length ? Math.round(times[Math.floor(times.length / 2)]) : null,
      };
    }) };
  });

  route('GET', '/api/overview', 'lead', (ctx) => {
    const list = visible(ctx.user).filter((s) => !s.erased);
    const ids = new Set(list.map((s) => s.id));
    const channels = {};
    for (const e of store.all("SELECT student_id, channel FROM events WHERE channel NOT IN ('system','note')")) {
      if (ids.has(e.student_id)) channels[e.channel] = (channels[e.channel] || 0) + 1;
    }
    const sources = {};
    for (const s of list) {
      sources[s.source] ||= { leads: 0, admitted: 0 };
      sources[s.source].leads += 1;
      if (s.stage === 'Admitted') sources[s.source].admitted += 1;
    }
    return { total: list.length, waiting: list.filter((s) => s.last_in > (s.last_out || 0) && !['Admitted', 'Lost'].includes(s.stage)).length,
      stages: STAGES.map((stage) => ({ stage, count: list.filter((s) => s.stage === stage).length })), channels, sources };
  });

  // ---------- Manager: security ----------
  route('GET', '/api/security', 'manager', (ctx) => {
    ctx.audit('security.view');
    return {
      devices: store.all('SELECT id,label,status,created,approved_by,ip FROM devices ORDER BY created DESC LIMIT 20'),
      alerts: store.all('SELECT * FROM alerts ORDER BY id DESC LIMIT 25'),
      egress: store.all('SELECT * FROM egress ORDER BY id DESC LIMIT 25'),
      audit: store.all('SELECT ts,actor,action,target,detail,hash FROM audit ORDER BY id DESC LIMIT 40'),
      users: store.all('SELECT id,name,username,role FROM users WHERE active=1 ORDER BY id'),
      locked: store.all('SELECT id,name FROM users WHERE locked_until>?', Date.now()),
    };
  });
  route('GET', '/api/audit/verify', 'manager', (ctx) => { const r = store.verifyAudit(); ctx.audit('audit.verify', '', r.ok ? 'intact' : 'broken'); return r; });
  route('POST', '/api/devices/([\\w-]+)/(approve|revoke)', 'manager', (ctx, id, action) => {
    if (id === ctx.device.id && action === 'revoke') throw new Refused(409, 'You cannot revoke the device you are using.');
    store.run('UPDATE devices SET status=?, approved_by=? WHERE id=?', action === 'approve' ? 'approved' : 'revoked', ctx.user.username, id);
    ctx.audit(`device.${action}`, id);
    return { ok: true };
  });
  route('POST', '/api/users/(\\d+)/unlock', 'lead', (ctx, id) => {
    const u = store.get('SELECT * FROM users WHERE id=?', Number(id));
    if (!u || (ctx.user.role === 'lead' && u.lead_id !== ctx.user.id)) throw new Refused(404, 'User not found.');
    store.run('UPDATE users SET locked_until=0, failed=0 WHERE id=?', u.id);
    ctx.audit('account.unlock', u.username);
    return { ok: true };
  });

  route('POST', '/api/users', 'manager', (ctx) => {
    const b = ctx.body;
    const username = String(b.username || '').trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,30}$/.test(username) || !String(b.name || '').trim()) throw new Refused(400, 'Give a name and a username of 3 to 30 letters or digits.');
    if (!['counsellor', 'lead', 'manager'].includes(b.role)) throw new Refused(400, 'Pick a role.');
    if (store.get('SELECT 1 AS x FROM users WHERE username=?', username)) throw new Refused(409, 'That username is taken.');
    const password = crypto.randomBytes(9).toString('base64url');
    const { salt, hash } = S.hashPassword(password);
    const lead = b.role === 'counsellor' ? store.get("SELECT id FROM users WHERE role='lead' AND active=1 ORDER BY id")?.id ?? null : null;
    store.run('INSERT INTO users(username,name,role,lead_id,salt,pw_hash,courses) VALUES(?,?,?,?,?,?,?)',
      username, String(b.name).trim().slice(0, 60), b.role, lead, salt, hash, String(b.courses || '').replace(/\s/g, '').slice(0, 100));
    ctx.audit('user.create', username, b.role);
    return { username, password };
  });
  route('POST', '/api/users/(\\d+)/reset-2fa', 'manager', (ctx, id) => {
    const u = store.get('SELECT * FROM users WHERE id=?', Number(id));
    if (!u) throw new Refused(404, 'User not found.');
    store.run('UPDATE users SET totp_enc=NULL, totp_last=0 WHERE id=?', u.id);
    pendingMfa.delete(u.id);
    ctx.audit('user.2fa_reset', u.username);
    return { ok: true };
  });

  route('POST', '/api/users/(\\d+)/deactivate', 'manager', (ctx, id) => {
    if (Number(id) === ctx.user.id) throw new Refused(409, 'You cannot deactivate yourself.');
    const u = store.get('SELECT * FROM users WHERE id=?', Number(id));
    if (!u) throw new Refused(404, 'User not found.');
    if (DEMO && Number(id) <= 6) throw new Refused(409, 'The shared demo accounts cannot be removed.');
    store.run('UPDATE users SET active=0 WHERE id=?', u.id);
    // Hand their open students to colleagues so nobody is left waiting.
    for (const s of store.all("SELECT id, course FROM students WHERE owner_id=? AND stage NOT IN ('Admitted','Lost')", u.id)) {
      store.run('UPDATE students SET owner_id=? WHERE id=?', crm.allocate(s.course), s.id);
    }
    crm.touch();
    ctx.audit('user.deactivate', u.username);
    return { ok: true };
  });

  // Demo only: shows judges that an edited log is detected, then puts the row back.
  if (DEMO) route('POST', '/api/demo/tamper', 'staff', () => {
    const row = store.get('SELECT id, detail FROM audit ORDER BY id LIMIT 1');
    store.run('UPDATE audit SET detail=? WHERE id=?', 'edited by an insider', row.id);
    const during = store.verifyAudit();
    store.run('UPDATE audit SET detail=? WHERE id=?', row.detail, row.id);
    return { during, after: store.verifyAudit() };
  });

  if (DEMO) route('POST', '/api/demo/truncate', 'staff', () => {
    store.db.exec('BEGIN');
    store.run('DELETE FROM audit WHERE id IN (SELECT id FROM audit ORDER BY id DESC LIMIT 3)');
    const during = store.verifyAudit();
    store.db.exec('ROLLBACK');
    return { during, after: store.verifyAudit() };
  });

  // A personal staff account (not one of the shared demo logins), so two-step sign-in can be tried.
  if (DEMO) {
    const guardPassword = crypto.randomBytes(12).toString('base64url');
    const { salt, hash } = S.hashPassword(guardPassword);
    route('POST', '/api/demo/guarded-account', 'staff', () => {
      if (!store.get("SELECT 1 AS x FROM users WHERE username='guarded'")) {
        store.run("INSERT INTO users(username,name,role,salt,pw_hash) VALUES('guarded','Guarded account (demo)','lead',?,?)", salt, hash);
      }
      return { username: 'guarded', password: guardPassword };
    });
  }

  // ---------- Demo only: the student's side of each channel ----------
  if (DEMO) {
    route('GET', '/sim/inbox', 'open', (ctx) => {
      const s = crm.findByContact(ctx.query.get('phone'), null);
      if (!s) return { messages: [], call: null, video: null };
      const t = crm.timeline(s.id);
      const messages = t.filter((e) => ['whatsapp', 'sms', 'email'].includes(e.channel)).slice(-12)
        .map((e) => ({ channel: e.channel, from: e.direction === 'in' ? 'me' : 'them', body: e.body, ts: e.ts }));
      const call = [...t].reverse().find((e) => e.channel === 'call' && ['ringing', 'connected'].includes(e.meta.status) && Date.now() - e.ts < 600e3);
      const video = [...t].reverse().find((e) => e.meta.room && rooms.has(e.meta.room) && !rooms.get(e.meta.room).answer);
      return { messages, call: call ? { eventId: call.id, status: call.meta.status, direction: call.direction } : null, video: video ? video.meta.room : null };
    });
    route('POST', '/sim/send', 'open', (ctx) => {
      publicLimit(ctx, 'sim', 60);
      const { channel, phone, email, name, body } = ctx.body;
      if (!['whatsapp', 'sms', 'email', 'call'].includes(channel)) throw new Refused(400, 'Unsupported channel.');
      if (!S.normPhone(phone).startsWith('5')) throw new Refused(400, 'Demo numbers must start with 5, so no real number is ever stored.');
      testDataOnly({ phone, email });
      crm.ingest({ channel, phone, email, name, body: channel === 'call' ? 'Incoming call.' : body, meta: channel === 'call' ? { status: 'ringing' } : {} });
      return { ok: true };
    });
    route('POST', '/sim/call/(\\d+)/(answer|end)', 'open', (ctx, id, action) => {
      const e = store.get("SELECT * FROM events WHERE id=? AND channel='call'", Number(id));
      const s = crm.findByContact(ctx.body.phone, null);
      if (!e || !s || e.student_id !== s.id) throw new Refused(404, 'Call not found.');
      const meta = JSON.parse(e.meta);
      crm.setMeta(e.id, action === 'answer' ? { status: 'connected', answeredAt: Date.now() }
        : { status: meta.answeredAt ? 'completed' : 'not answered', seconds: meta.answeredAt ? Math.round((Date.now() - meta.answeredAt) / 1000) : 0 });
      return { ok: true };
    });
  }

  // ---------- HTTP plumbing ----------
  const PUBLIC_DIR = path.join(__dirname, 'public');
  const FILES = { '/': 'index.html', '/student': 'student.html', ...(DEMO && { '/demo': 'demo.html', '/demo.js': 'demo.js' }), '/app.js': 'app.js', '/api.js': 'api.js', '/student.js': 'student.js', '/styles.css': 'styles.css' };
  const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
  const HEADERS = {
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
    'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=()', 'Strict-Transport-Security': 'max-age=31536000',
  };
  // The demo's side-by-side page frames our own two screens. Nothing else may frame them.
  if (DEMO) {
    HEADERS['X-Frame-Options'] = 'SAMEORIGIN';
    HEADERS['Content-Security-Policy'] = HEADERS['Content-Security-Policy'].replace("frame-ancestors 'none'", "frame-ancestors 'self'");
  }

  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 100_000) { reject(new Refused(413, 'Request too large.')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

  function officeCheck(ctx) {
    // In demo mode the network is simulated so reviewers can get in from anywhere.
    const ok = DEMO ? ctx.req.headers['x-demo-network'] !== 'outside' : inOffice(ctx.ip);
    if (ok) return;
    ctx.audit('denied.network', ctx.path);
    store.alert('outside_office', ctx.user?.username, `Blocked a request from outside the office network (${ctx.ip})`);
    throw new Refused(403, 'Blocked: student data opens only on the office network.');
  }

  function deviceCheck(ctx) {
    const h = ctx.req.headers;
    const device = store.get('SELECT * FROM devices WHERE id=?', String(h['x-device-id'] || ''));
    const token = String(h.authorization || '').replace(/^Bearer /, '');
    const ts = Number(h['x-ts']);
    const nonce = String(h['x-nonce'] || '');
    const message = [ctx.req.method, ctx.req.url, ts, nonce, S.sha256(ctx.raw), token].join('\n');
    const fail = (why) => {
      ctx.audit('denied.device', ctx.path, why);
      store.alert('device_rejected', ctx.user?.username, `Request refused: ${why}`);
      throw new Refused(401, `Blocked: ${why}.`);
    };
    if (!device || device.status !== 'approved') fail('this device is not registered and approved');
    if (!(Math.abs(Date.now() - ts) < 120e3)) fail('request timestamp is stale');
    if (!S.verifyDeviceSignature(JSON.parse(device.public_key), message, String(h['x-signature'] || ''))) fail('device signature does not match');
    if (!nonce || nonces.has(nonce)) fail('request was replayed');
    nonces.set(nonce, Date.now());
    ctx.device = device;
    ctx.token = token;
  }

  function sessionCheck(ctx) {
    ctx.sessionKey = S.sha256(ctx.token);
    const session = sessions.get(ctx.sessionKey);
    if (!session || session.deviceId !== ctx.device.id || Date.now() - session.seen > IDLE_MS) throw new Refused(401, 'Please sign in again.');
    const user = store.get('SELECT * FROM users WHERE id=? AND active=1', session.userId);
    if (!user) throw new Refused(401, 'Please sign in again.');
    ctx.user = user;
    // Background polling does not keep an idle screen signed in.
    if (ctx.path !== '/api/pulse' && ctx.req.headers['x-background'] !== '1') session.seen = Date.now();
    if (user.locked_until > Date.now()) throw new Refused(423, 'Account locked. Ask your team lead or wait.');
  }

  async function handle(req, res) {
    const reply = (status, data, type = 'application/json') => {
      res.writeHead(status, { ...HEADERS, 'Content-Type': `${type}; charset=utf-8` });
      res.end(type === 'application/json' ? JSON.stringify(data) : data);
    };
    try {
      const url = new URL(req.url, 'http://office');
      const file = FILES[url.pathname];
      if (req.method === 'GET' && file) return reply(200, fs.readFileSync(path.join(PUBLIC_DIR, file)), TYPES[path.extname(file)]);
      const match = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
      if (!match) return reply(404, { error: 'Not found' });
      const raw = req.method === 'POST' ? await readBody(req) : '';
      let body = {};
      if (raw) {
        // Requiring JSON also stops other websites submitting plain forms here.
        if (!String(req.headers['content-type']).startsWith('application/json')) throw new Refused(415, 'Send JSON.');
        try { body = JSON.parse(raw) || {}; } catch { throw new Refused(400, 'Bad JSON.'); }
      }
      const ctx = { req, raw, body, path: url.pathname, query: url.searchParams, ip: clientIp(req) };
      ctx.audit = (action, target, detail) => store.audit(ctx.user?.username, ctx.device?.id, ctx.ip, action, target, detail);
      const access = match.access;
      if (access !== 'open') officeCheck(ctx);
      if (['device', 'staff', 'lead', 'manager'].includes(access)) deviceCheck(ctx);
      if (['staff', 'lead', 'manager'].includes(access)) sessionCheck(ctx);
      if ((access === 'manager' && ctx.user.role !== 'manager') || (access === 'lead' && ctx.user.role === 'counsellor')) {
        ctx.audit('denied.role', ctx.path);
        throw new Refused(403, 'Your role cannot do this.');
      }
      const data = await match.handler(ctx, ...url.pathname.match(match.re).slice(1));
      if (typeof data?.plain === 'string') return reply(200, data.plain, 'text/plain');
      reply(200, data);
    } catch (err) {
      if (err instanceof Refused) return reply(err.status, { error: err.message });
      console.error(err);
      reply(500, { error: 'Something went wrong.' });
    }
  }

  const tls = env.TLS_CERT && env.TLS_KEY;
  const server = tls ? https.createServer({ cert: fs.readFileSync(env.TLS_CERT), key: fs.readFileSync(env.TLS_KEY) }, handle) : http.createServer(handle);
  const sweep = setInterval(() => { for (const [n, t] of nonces) if (Date.now() - t > 300e3) nonces.delete(n); }, 60e3);
  sweep.unref();
  server.on('close', () => { clearInterval(sweep); store.db.close(); });
  return { server, store, crm, bootstrapCode };
}

if (require.main === module) {
  if (process.argv.includes('--demo')) process.env.DEMO_MODE = '1';
  const port = Number(process.env.PORT || 3000);
  createApp().server.listen(port, () => console.log(`EduCRM running on port ${port}${process.env.DEMO_MODE === '1' ? ' (DEMO: synthetic data, simulated network and providers)' : ''}`));
}

module.exports = { createApp };
