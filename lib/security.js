'use strict';
// All security primitives live here so reviewers can audit them in one place.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

function loadMasterKey(dataDir) {
  if (process.env.DATA_KEY) {
    const k = Buffer.from(process.env.DATA_KEY, 'hex');
    if (k.length !== 32) throw new Error('DATA_KEY must be 64 hex characters');
    return k;
  }
  const file = path.join(dataDir, 'master.key');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
}

function makeVault(master) {
  const sub = (label) => Buffer.from(crypto.hkdfSync('sha256', master, 'educrm', label, 32));
  const encKey = sub('field-encryption');
  const idxKey = sub('blind-index');
  return {
    seal(text) {
      if (text == null || text === '') return null;
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', encKey, iv);
      const body = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
    },
    open(blob) {
      if (!blob) return '';
      const b = Buffer.from(blob, 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', encKey, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    },
    // Lets us find a student by phone or email without storing either in clear text.
    index(value) {
      return value ? crypto.createHmac('sha256', idxKey).update(value).digest('hex') : null;
    },
    mac: (value) => crypto.createHmac('sha256', idxKey).update(`audit:${value}`).digest('hex'),
  };
}

const normPhone = (p) => {
  const d = String(p || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : '';
};
const normEmail = (e) => {
  const v = String(e || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : '';
};
const maskPhone = (p) => (p ? `+91 ${p.slice(0, 2)}••• •••${p.slice(-2)}` : '');
const maskEmail = (e) => {
  if (!e) return '';
  const [user, domain] = e.split('@');
  return `${user.slice(0, 1)}•••@${domain}`;
};

// Contact details hidden inside free text (a student typing a number, or a counsellor
// trying to move a student to a personal phone). This raises the bar; it is not a proof.
const DIGIT_ZEROS = [0x0660, 0x06f0, 0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0be6, 0x0c66, 0x0ce6, 0x0d66];
const WORDS = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  shunya: '0', ek: '1', do: '2', teen: '3', char: '4', chaar: '4', paanch: '5', panch: '5', chhe: '6', che: '6', saat: '7', aath: '8', nau: '9',
};
const WORD = `(?:(?:double|triple)[\\s-]+)?(?:${Object.keys(WORDS).join('|')}|\\d)`;
const WORD_RUN = new RegExp(`\\b${WORD}(?:[\\s,.\\-]+${WORD}){5,}\\b`, 'gi');

function normaliseDigits(text) {
  return String(text || '')
    .normalize('NFKC') // full-width and styled digits
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/\p{Nd}/gu, (d) => {
      const zero = DIGIT_ZEROS.find((z) => d.codePointAt(0) >= z && d.codePointAt(0) <= z + 9);
      return zero ? String(d.codePointAt(0) - zero) : d;
    })
    .replace(WORD_RUN, (run) => {
      let out = '';
      let repeat = 1;
      for (const token of run.toLowerCase().split(/[\s,.\-]+/)) {
        if (token === 'double') repeat = 2;
        else if (token === 'triple') repeat = 3;
        else { out += (WORDS[token] ?? token).repeat(repeat); repeat = 1; }
      }
      return out;
    });
}

const CONTACT_PATTERNS = [
  /(?<!\d)(?:\+?91[\s\-.]{0,2})?[5-9](?:[\s\-.,:;()_*/\\|~'+=]{0,3}\d){9}(?!\d)/g,
  /[^\s@]+@[^\s@]{2,}/g, // email addresses and UPI handles
  /\b[\w.+-]+\s*(?:\(at\)|\[at\]|\bat\b)\s*(?:gmail|yahoo|outlook|hotmail|rediffmail|icloud)\s*(?:\.|\bdot\b|\(dot\))\s*(?:com|in)\b/gi,
  /\b(?:wa\.me|t\.me|chat\.whatsapp\.com|instagram\.com)\/\S+/gi,
];
// Money amounts such as 1,50,000 are not phone numbers.
// Never exempt anything as long as a phone number, or an amount that runs on into more digits.
const AMOUNT = /(?:(?:₹|\brs\.?|\binr)\s*\d[\d,]*(?![\d,]|[\s\-._]{0,3}\d)|\b\d{1,3}(?:,\d{2,3})*,\d?00\b)/gi;
const isLong = (m) => m.replace(/\D/g, '').length >= 10;

function redact(text) {
  const clean = normaliseDigits(text);
  const amounts = [];
  const held = clean.replace(AMOUNT, (m) => isLong(m) ? m : `\u0001${String.fromCharCode(0xe000 + amounts.push(m) - 1)}\u0001`);
  const hidden = CONTACT_PATTERNS.reduce((t, re) => t.replace(re, '[contact hidden]'), held);
  if (hidden === held) return String(text || '');
  return hidden.replace(/\u0001(.)\u0001/g, (m, c) => amounts[c.charCodeAt(0) - 0xe000]);
}
const containsContact = (text) => redact(text) !== String(text || '');

// A number sent in pieces across several short messages.
const fragment = (text) => {
  const t = normaliseDigits(text).replace(AMOUNT, (m) => (isLong(m) ? m : ' '));
  const digits = t.replace(/\D/g, '');
  const words = t.match(/\p{L}+/gu) || [];
  return digits.length >= 2 && words.length <= 3 ? digits : '';
};
function splitsAContact(recent, next) {
  let joined = fragment(next);
  if (!joined) return false;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const part = fragment(recent[i]);
    if (!part) break;
    joined = part + joined;
    if (/[5-9]\d{9}/.test(joined)) return true;
  }
  return false;
}

// Two-step sign-in (RFC 6238, works with any authenticator app).
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function newTotpSecret() {
  return [...crypto.randomBytes(32)].map((b) => B32[b % 32]).join('');
}
function totp(secret, counter = Math.floor(Date.now() / 30000)) {
  const bits = [...secret].map((c) => B32.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1e6).padStart(6, '0');
}
// Returns the time step that matched, so the same code cannot be used twice.
function checkTotp(secret, code, lastUsed = 0) {
  const now = Math.floor(Date.now() / 30000);
  return [now - 1, now, now + 1].find((c) => c > lastUsed && totp(secret, c) === String(code || '').trim()) || 0;
}

const hashPassword = (password, salt = crypto.randomBytes(16).toString('hex')) => ({
  salt,
  hash: crypto.scryptSync(password, salt, 32).toString('hex'),
});
const checkPassword = (password, salt, hash) =>
  crypto.timingSafeEqual(Buffer.from(hashPassword(password, salt).hash, 'hex'), Buffer.from(hash, 'hex'));

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

function makeNetworkGate(cidrs) {
  const list = new net.BlockList(); // used here as an allow list
  for (const entry of cidrs.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [ip, bits] = entry.split('/');
    const type = net.isIPv6(ip) ? 'ipv6' : 'ipv4';
    list.addSubnet(ip, Number(bits ?? (type === 'ipv6' ? 128 : 32)), type);
  }
  return (ip) => {
    const clean = String(ip || '').replace(/^::ffff:/, '');
    if (!net.isIP(clean)) return false;
    return list.check(clean, net.isIPv6(clean) ? 'ipv6' : 'ipv4');
  };
}

// Device binding: each office browser holds a non-extractable ECDSA key and signs every request.
function verifyDeviceSignature(jwk, message, signatureB64) {
  try {
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    return crypto.verify('sha256', Buffer.from(message), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signatureB64, 'base64'));
  } catch {
    return false;
  }
}

function makeLimiter() {
  const hits = new Map();
  return (key, max, windowMs) => {
    const now = Date.now();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    list.push(now);
    hits.set(key, list);
    return list.length <= max;
  };
}

module.exports = {
  loadMasterKey, makeVault, normPhone, normEmail, maskPhone, maskEmail, redact, containsContact,
  hashPassword, checkPassword, sha256, splitsAContact, normaliseDigits, newTotpSecret, totp, checkTotp, makeNetworkGate, verifyDeviceSignature, makeLimiter,
};
