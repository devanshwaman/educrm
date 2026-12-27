'use strict';
process.removeAllListeners('warning'); // node:sqlite prints an "experimental" notice on Node 22
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { sha256 } = require('./security');

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT UNIQUE, name TEXT, role TEXT, lead_id INTEGER,
  salt TEXT, pw_hash TEXT, courses TEXT DEFAULT '', active INTEGER DEFAULT 1, locked_until INTEGER DEFAULT 0, failed INTEGER DEFAULT 0,
  totp_enc TEXT, totp_last INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, label TEXT, public_key TEXT, status TEXT, created INTEGER, approved_by TEXT, ip TEXT);
CREATE TABLE IF NOT EXISTS students(id INTEGER PRIMARY KEY, name TEXT, phone_enc TEXT, phone_idx TEXT, email_enc TEXT, email_idx TEXT,
  city TEXT, course TEXT, source TEXT, stage TEXT DEFAULT 'New', owner_id INTEGER, consent TEXT DEFAULT 'enquiry',
  minor INTEGER DEFAULT 0, lost_reason TEXT, created INTEGER, updated INTEGER, last_in INTEGER, last_out INTEGER,
  first_in INTEGER, first_response INTEGER, followup_at INTEGER, followup_note TEXT, erased INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS i_phone ON students(phone_idx);
CREATE INDEX IF NOT EXISTS i_email ON students(email_idx);
CREATE INDEX IF NOT EXISTS i_owner ON students(owner_id);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, student_id INTEGER, channel TEXT, direction TEXT, body_enc TEXT,
  meta TEXT DEFAULT '{}', user_id INTEGER, ts INTEGER);
CREATE INDEX IF NOT EXISTS i_events ON events(student_id, ts);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, ts INTEGER, actor TEXT, device TEXT, ip TEXT, action TEXT, target TEXT, detail TEXT, prev TEXT, hash TEXT);
CREATE TABLE IF NOT EXISTS egress(id INTEGER PRIMARY KEY, ts INTEGER, channel TEXT, provider TEXT, destination TEXT, bytes INTEGER, actor TEXT, student_id INTEGER);
CREATE TABLE IF NOT EXISTS alerts(id INTEGER PRIMARY KEY, ts INTEGER, type TEXT, actor TEXT, detail TEXT);
`;

// The newest audit hash is also kept, signed, outside the database. Without it, someone who
// deletes the latest rows would leave a chain that still looks perfect.
function openStore(file, sign) {
  const anchorFile = `${file}.anchor`;
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  const cache = new Map();
  const stmt = (sql) => {
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    return cache.get(sql);
  };
  const store = {
    db,
    rev: 1, // bumps on every change so screens know when to refresh
    all: (sql, ...a) => stmt(sql).all(...a),
    get: (sql, ...a) => stmt(sql).get(...a),
    run: (sql, ...a) => stmt(sql).run(...a),
    // Hash-chained audit trail: editing or deleting any row breaks every hash after it.
    audit(actor, device, ip, action, target = '', detail = '') {
      const ts = Date.now();
      const prev = stmt('SELECT hash FROM audit ORDER BY id DESC LIMIT 1').get()?.hash || 'genesis';
      const row = [ts, actor || 'anonymous', device || '', ip || '', action, String(target), String(detail)];
      stmt('INSERT INTO audit(ts,actor,device,ip,action,target,detail,prev,hash) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(...row, prev, sha256(JSON.stringify([prev, ...row])));
      const head = `${stmt('SELECT COUNT(*) AS n FROM audit').get().n}|${sha256(JSON.stringify([prev, ...row]))}`;
      fs.writeFileSync(anchorFile, `${head}|${sign(head)}`, { mode: 0o600 });
    },
    verifyAudit() {
      let prev = 'genesis';
      let count = 0;
      for (const r of stmt('SELECT * FROM audit ORDER BY id').all()) {
        const expected = sha256(JSON.stringify([prev, r.ts, r.actor, r.device, r.ip, r.action, r.target, r.detail]));
        if (r.prev !== prev || r.hash !== expected) return { ok: false, brokenAt: r.id, count };
        prev = r.hash;
        count += 1;
      }
      if (count) {
        const [n, hash, mac] = (fs.existsSync(anchorFile) ? fs.readFileSync(anchorFile, 'utf8') : '||').split('|');
        const row = stmt('SELECT hash FROM audit ORDER BY id LIMIT 1 OFFSET ?').get(Number(n) - 1);
        if (mac !== sign(`${n}|${hash}`) || row?.hash !== hash) return { ok: false, brokenAt: count + 1, count, truncated: true };
      }
      return { ok: true, count };
    },
    alert(type, actor, detail) {
      stmt('INSERT INTO alerts(ts,type,actor,detail) VALUES(?,?,?,?)').run(Date.now(), type, actor || 'unknown', detail);
    },
  };
  return store;
}

module.exports = { openStore };
