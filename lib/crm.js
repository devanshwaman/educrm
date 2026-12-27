'use strict';
// CRM rules: one gateway for every channel, identity matching, allocation and pipeline.
const { normPhone, normEmail, maskPhone, maskEmail, redact, containsContact, splitsAContact } = require('./security');

const STAGES = ['New', 'Contacted', 'Counselled', 'Applied', 'Admitted', 'Lost'];
const CHANNELS = ['call', 'whatsapp', 'sms', 'email', 'webchat', 'video', 'walkin'];
const OUTBOUND_TEXT = ['whatsapp', 'sms', 'email', 'webchat'];
// Channels whose content must pass through an outside network. Everything else stays on the office server.
const LEAVES_OFFICE = { whatsapp: 'WhatsApp Business provider', sms: 'DLT SMS provider', email: 'Mail relay', call: 'Telephony provider' };
const shortText = (value, max) => redact(String(value || '').slice(0, max * 2).replace(/[\r\n]+/g, ' ')).slice(0, max);

class Refused extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function makeCrm(store, vault, providers = {}) {
  const touch = () => { store.rev += 1; };

  function allocate(course) {
    const rows = store.all(`SELECT u.id, u.courses,
        (SELECT COUNT(*) FROM students s WHERE s.owner_id=u.id AND s.stage NOT IN ('Admitted','Lost') AND s.erased=0) AS load
      FROM users u WHERE u.role='counsellor' AND u.active=1`);
    const specialists = rows.filter((r) => r.courses.split(',').includes(course));
    const pool = specialists.length ? specialists : rows;
    return pool.sort((a, b) => a.load - b.load || a.id - b.id)[0]?.id ?? null;
  }

  function findByContact(phone, email) {
    const p = normPhone(phone);
    const e = normEmail(email);
    return (p && store.get('SELECT * FROM students WHERE phone_idx=? AND erased=0', vault.index(p)))
      || (e && store.get('SELECT * FROM students WHERE email_idx=? AND erased=0', vault.index(e)))
      || null;
  }

  // One person, one record, whichever channel they arrive on.
  function upsertLead(input, source) {
    const p = normPhone(String(input.phone || '').slice(0, 30));
    const e = normEmail(String(input.email || '').slice(0, 120));
    if (!p && !e) throw new Refused(400, 'A 10-digit phone number or an email address is required.');
    const found = findByContact(p, e);
    const now = Date.now();
    if (found) {
      // Only staff at the front desk may fill a gap. A public visitor who knows a student's phone
      // must not be able to attach their own email to that record (or the reverse).
      // ...and a counsellor must not attach their own email to a colleague's student.
      const staff = source === 'walkin' && (!input.mayFill || input.mayFill(found));
      const unverified = !staff && ['webform', 'webchat', 'walkin'].includes(source) && ((p && !found.phone_idx) || (e && !found.email_idx));
      if (unverified) addEvent(found.id, 'system', 'note', 'An extra contact was offered and not saved. Confirm it with the student.');
      if (staff && p && !found.phone_idx) store.run('UPDATE students SET phone_enc=?, phone_idx=? WHERE id=?', vault.seal(p), vault.index(p), found.id);
      if (staff && e && !found.email_idx) store.run('UPDATE students SET email_enc=?, email_idx=? WHERE id=?', vault.seal(e), vault.index(e), found.id);
      return { student: store.get('SELECT * FROM students WHERE id=?', found.id), created: false };
    }
    const course = shortText(input.course || 'Undecided', 40);
    const minor = input.under18 ? 1 : 0;
    const consent = minor ? 'guardian_pending' : input.consent ? 'granted' : 'enquiry';
    const r = store.run(`INSERT INTO students(name,phone_enc,phone_idx,email_enc,email_idx,city,course,source,owner_id,consent,minor,created,updated)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      shortText(input.name || 'New enquiry', 80), vault.seal(p), vault.index(p), vault.seal(e), vault.index(e), shortText(input.city, 40),
      course, source, allocate(course), consent, minor, now, now);
    const id = Number(r.lastInsertRowid);
    addEvent(id, 'system', 'note', `Lead captured from ${source} and allocated automatically.`);
    return { student: store.get('SELECT * FROM students WHERE id=?', id), created: true };
  }

  function addEvent(studentId, channel, direction, body, { meta = {}, userId = null, ts = Date.now() } = {}) {
    const r = store.run('INSERT INTO events(student_id,channel,direction,body_enc,meta,user_id,ts) VALUES(?,?,?,?,?,?,?)',
      studentId, channel, direction, vault.seal(body), JSON.stringify(meta), userId, ts);
    if (channel !== 'system' && channel !== 'note') {
      if (direction === 'in') store.run('UPDATE students SET last_in=?, first_in=COALESCE(first_in,?), updated=? WHERE id=?', ts, ts, ts, studentId);
      if (direction === 'out') {
        store.run('UPDATE students SET last_out=?, first_response=COALESCE(first_response,?), updated=? WHERE id=?', ts, ts, ts, studentId);
        store.run("UPDATE students SET stage='Contacted' WHERE id=? AND stage='New'", studentId);
      }
    }
    touch();
    return Number(r.lastInsertRowid);
  }

  // Someone proved with a one-time code that an email is theirs. If a public form had typed it onto
  // a record with a phone number, the two may be different people: take it off that record.
  function claimEmail(email) {
    const found = findByContact('', email);
    if (found && found.phone_idx && ['webform', 'webchat'].includes(found.source)) {
      store.run('UPDATE students SET email_enc=NULL, email_idx=NULL WHERE id=?', found.id);
      addEvent(found.id, 'system', 'note', 'The email on this record was verified by a separate web chat and has been moved there. Confirm it with the student.');
    }
  }

  // Inbound half of the gateway: web form, chat, simulator and provider webhooks all land here.
  function ingest({ channel, phone, email, name, body, course, meta }) {
    if (!CHANNELS.includes(channel)) throw new Refused(400, 'Unknown channel');
    const { student } = upsertLead({ phone, email, name, course }, channel);
    const text = String(body || '').slice(0, 2000);
    const eventId = addEvent(student.id, channel, 'in', text, { meta });
    if (/^\s*stop\s*$/i.test(text)) {
      store.run("UPDATE students SET consent='withdrawn' WHERE id=?", student.id);
      addEvent(student.id, 'system', 'note', 'Student replied STOP. Outreach is now blocked.');
    }
    return { student, eventId };
  }

  function assertMayContact(student) {
    if (student.erased) throw new Refused(409, 'This record has been erased.');
    if (student.consent === 'withdrawn') throw new Refused(409, 'Blocked: the student has withdrawn consent.');
    if (student.consent === 'guardian_pending') throw new Refused(409, 'Blocked: applicant is under 18. Record guardian consent first.');
  }

  function logEgress(student, channel, text, actor) {
    if (!LEAVES_OFFICE[channel]) return;
    const dest = channel === 'email' ? maskEmail(vault.open(student.email_enc)) : maskPhone(vault.open(student.phone_enc));
    const provider = providers[channel]?.name || `${LEAVES_OFFICE[channel]} (simulated)`;
    store.run('INSERT INTO egress(ts,channel,provider,destination,bytes,actor,student_id) VALUES(?,?,?,?,?,?,?)',
      Date.now(), channel, provider, dest, Buffer.byteLength(text), actor, student.id);
  }

  // Hands one item to the outside provider, if one is configured, and records what happened.
  async function deliver(student, channel, text, eventId, from) {
    if (!providers[channel]) return;
    const to = channel === 'email' ? vault.open(student.email_enc) : vault.open(student.phone_enc);
    try {
      await providers[channel].send(to, text, from);
      setMeta(eventId, { delivery: 'sent' });
    } catch {
      setMeta(eventId, { delivery: 'failed' });
      throw new Refused(502, 'The provider did not accept it. It is marked as failed; please try again.');
    }
  }

  // Outbound half of the gateway. The counsellor names a student and a channel, never a number.
  async function send(student, channel, body, user) {
    if (!OUTBOUND_TEXT.includes(channel)) throw new Refused(400, 'This channel does not send text.');
    const text = String(body || '').trim().slice(0, 2000);
    if (!text) throw new Refused(400, 'Message is empty.');
    assertMayContact(student);
    if (containsContact(text)) throw new Refused(422, 'Blocked: messages cannot contain phone numbers, email addresses or chat links.');
    if (channel === 'email' ? !student.email_enc : channel !== 'webchat' && !student.phone_enc) {
      throw new Refused(409, `No ${channel === 'email' ? 'email address' : 'phone number'} on this record.`);
    }
    const recent = store.all("SELECT body_enc FROM events WHERE student_id=? AND user_id=? AND direction='out' AND ts>? ORDER BY id DESC LIMIT 6",
      student.id, user.id, Date.now() - 10 * 60e3).reverse().map((e) => vault.open(e.body_enc));
    if (splitsAContact(recent, text)) throw new Refused(422, 'Blocked: these messages together spell out a phone number.');
    logEgress(student, channel, text, user.username);
    const eventId = addEvent(student.id, channel, 'out', text, { userId: user.id, meta: { by: user.name } });
    await deliver(student, channel, text, eventId);
    return eventId;
  }

  // What a member of staff is allowed to see. Full contact values never leave the server.
  // Who to reply to first. Plain rules, no model, and the reasons are shown to the counsellor.
  const INTENT = /fee|apply|application|admission|visit|seat|last date|hostel|scholarship|loan|interview|फीस|एडमिशन/i;
  function priority(s) {
    if (['Admitted', 'Lost'].includes(s.stage) || s.consent === 'withdrawn' || s.erased) return { score: 0, why: [] };
    const why = [];
    let score = 0;
    const waiting = s.last_in && s.last_in > (s.last_out || 0);
    if (waiting && Date.now() - s.last_in > 15 * 60e3) { score += 2; why.push('waiting over 15 min'); }
    const last = store.get("SELECT body_enc, channel FROM events WHERE student_id=? AND direction='in' ORDER BY id DESC LIMIT 1", s.id);
    if (waiting && last && INTENT.test(vault.open(last.body_enc))) { score += 2; why.push('asked about fees, admission or a visit'); }
    if (last && ['call', 'walkin'].includes(last.channel)) { score += 1; why.push('called or walked in'); }
    if (['Counselled', 'Applied'].includes(s.stage)) { score += 2; why.push(`already ${s.stage.toLowerCase()}`); }
    return { score, why };
  }

  function present(s, owners) {
    return {
      priority: priority(s),
      id: s.id, name: s.name, phone: maskPhone(vault.open(s.phone_enc)), email: maskEmail(vault.open(s.email_enc)),
      city: s.city, course: s.course, source: s.source, stage: s.stage, ownerId: s.owner_id,
      owner: owners?.get(s.owner_id) || 'Unassigned', consent: s.consent, minor: !!s.minor, lostReason: s.lost_reason,
      created: s.created, updated: s.updated, waitingSince: s.last_in && s.last_in > (s.last_out || 0) ? s.last_in : null,
      followupAt: s.followup_at, followupNote: redact(s.followup_note), erased: !!s.erased,
    };
  }

  function timeline(studentId) {
    return store.all('SELECT * FROM events WHERE student_id=? ORDER BY ts, id', studentId).map((e) => ({
      id: e.id, channel: e.channel, direction: e.direction, body: redact(vault.open(e.body_enc)), meta: JSON.parse(e.meta), ts: e.ts,
    }));
  }

  function setMeta(eventId, patch) {
    const row = store.get('SELECT meta FROM events WHERE id=?', eventId);
    store.run('UPDATE events SET meta=? WHERE id=?', JSON.stringify({ ...JSON.parse(row.meta), ...patch }), eventId);
    touch();
  }

  function erase(student) {
    store.run(`UPDATE students SET name='Erased on request', phone_enc=NULL, phone_idx=NULL, email_enc=NULL, email_idx=NULL, city='',
      consent='withdrawn', followup_at=NULL, followup_note=NULL, erased=1, updated=? WHERE id=?`, Date.now(), student.id);
    store.run('DELETE FROM events WHERE student_id=?', student.id);
    touch();
  }

  return { claimEmail, allocate, findByContact, upsertLead, addEvent, ingest, send, deliver, assertMayContact, logEgress, present, timeline, setMeta, erase, touch };
}

module.exports = { makeCrm, Refused, STAGES, CHANNELS };
