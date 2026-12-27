'use strict';
// The only code that sends anything out of the office. A channel with no keys stays simulated,
// and the hosted demo is always simulated. Keys come from the environment, never from the code.
const tls = require('node:tls');
const net = require('node:net');

const oneLine = (v) => String(v).replace(/[\r\n]+/g, ' ');

async function postJson(url, token, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`provider answered ${res.status}`);
}

// Small SMTP client: TLS, AUTH LOGIN, one recipient, plain text.
function sendMail(env, to, body) {
  return new Promise((resolve, reject) => {
    const host = env.SMTP_HOST;
    const port = Number(env.SMTP_PORT || 465);
    const secure = env.SMTP_SECURE !== '0'; // 0 is for the local test server only
    const socket = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    const b64 = (v) => Buffer.from(v).toString('base64');
    const message = [
      `From: ${oneLine(env.SMTP_FROM)}`, `To: ${oneLine(to)}`, 'Subject: About your admission enquiry', 'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
      b64(body).replace(/.{76}/g, '$&\r\n'), '.',
    ].join('\r\n');
    const steps = [
      [220, 'EHLO educrm'], [250, 'AUTH LOGIN'], [334, b64(env.SMTP_USER || '')], [334, b64(env.SMTP_PASS || '')],
      [235, `MAIL FROM:<${oneLine(env.SMTP_FROM)}>`], [250, `RCPT TO:<${oneLine(to)}>`], [250, 'DATA'], [354, message], [250, 'QUIT'],
    ];
    let buffer = '';
    const fail = (why) => { socket.destroy(); reject(new Error(why)); };
    socket.setTimeout(10000, () => fail('mail server timed out'));
    socket.on('error', (e) => fail(e.message));
    socket.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (line[3] === '-') continue; // more lines follow
        const [expect, command] = steps.shift() || [];
        if (!expect) return;
        if (Number(line.slice(0, 3)) !== expect) return fail(`mail server answered ${line.slice(0, 3)}`);
        socket.write(`${command}\r\n`);
        if (!steps.length) { socket.end(); resolve(); }
      }
    });
  });
}

function makeProviders(env, demo) {
  const real = {};
  if (!demo && env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_ID) {
    const base = env.WHATSAPP_API_BASE || 'https://graph.facebook.com/v23.0';
    real.whatsapp = {
      name: 'WhatsApp Cloud API',
      send: (to, text) => postJson(`${base}/${env.WHATSAPP_PHONE_ID}/messages`, env.WHATSAPP_TOKEN,
        { messaging_product: 'whatsapp', to: `91${to}`, type: 'text', text: { body: text } }),
    };
  }
  if (!demo && env.SMTP_HOST && env.SMTP_FROM) real.email = { name: 'Mail relay (SMTP)', send: (to, text) => sendMail(env, to, text) };
  if (!demo && env.SMS_URL) real.sms = { name: 'SMS gateway', send: (to, text) => postJson(env.SMS_URL, env.SMS_TOKEN, { to: `91${to}`, text }) };
  if (!demo && env.VOICE_URL) real.call = { name: 'Telephony bridge', send: (to, _text, from) => postJson(env.VOICE_URL, env.VOICE_TOKEN, { customer: `91${to}`, agent: from }) };
  return real;
}

module.exports = { makeProviders, sendMail };
