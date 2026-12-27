'use strict';
// Device key: generated in this browser, marked non-extractable, never leaves it.
const Device = (() => {
  const enc = new TextEncoder();
  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
  let db;
  const open = () => new Promise((res, rej) => {
    const r = indexedDB.open('educrm-device', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('k');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const tx = async (mode, fn) => {
    db ||= await open();
    return new Promise((res, rej) => {
      const t = db.transaction('k', mode);
      const req = fn(t.objectStore('k'));
      t.oncomplete = () => res(req.result);
      t.onerror = () => rej(t.error);
    });
  };
  const newKey = () => crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  let offset = 0;
  let background = false;
  let token = sessionStorage.getItem('token') || '';

  async function call(method, url, body, opts = {}) {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const id = await tx('readonly', (s) => s.get('id'));
    const keys = opts.keys || (await tx('readonly', (s) => s.get('keys')));
    const headers = {};
    if (raw) headers['Content-Type'] = 'application/json';
    if (id && keys) {
      const ts = Date.now() + offset;
      const nonce = crypto.randomUUID();
      const digest = hex(await crypto.subtle.digest('SHA-256', enc.encode(raw)));
      const message = [method, url, ts, nonce, digest, token].join('\n');
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, enc.encode(message));
      Object.assign(headers, { 'X-Device-Id': id, 'X-Ts': ts, 'X-Nonce': nonce, 'X-Signature': b64(sig) });
    }
    if (token) headers.Authorization = `Bearer ${token}`;
    if (opts.outside) headers['X-Demo-Network'] = 'outside';
    if (background) headers['X-Background'] = '1'; // automatic refresh, not a person
    const res = await fetch(url, { method, headers, body: raw || undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { status: res.status });
    return data;
  }

  return {
    call,
    newKey,
    async quietly(fn) { background = true; try { return await fn(); } finally { background = false; } },
    get: (url, opts) => call('GET', url, undefined, opts),
    post: (url, body = {}, opts) => call('POST', url, body, opts),
    setToken(t) { token = t || ''; if (t) sessionStorage.setItem('token', t); else sessionStorage.removeItem('token'); },
    hasToken: () => !!token,
    setClock(serverTime) { offset = serverTime - Date.now(); },
    async status() {
      const id = await tx('readonly', (s) => s.get('id'));
      if (!id) return 'none';
      const r = await call('GET', `/api/device/status?id=${encodeURIComponent(id)}`);
      return r.status;
    },
    async enrol(label, code) {
      const keys = await newKey();
      const publicKey = await crypto.subtle.exportKey('jwk', keys.publicKey);
      const r = await call('POST', '/api/device/enrol', { publicKey, label, code });
      await tx('readwrite', (s) => s.put(keys, 'keys'));
      await tx('readwrite', (s) => s.put(r.deviceId, 'id'));
      return r.status;
    },
  };
})();
