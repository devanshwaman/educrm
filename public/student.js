'use strict';
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(3).filter((c) => c != null && c !== false));
  return el;
}
const $ = (s) => document.querySelector(s);
const api = async (url, body) => {
  const res = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
};
const toast = (m, tone = 'ok') => { const t = h('div', { class: `toast ${tone}` }, m); $('#toasts').append(t); setTimeout(() => t.remove(), 4000); };
const run = (fn) => fn().catch((e) => toast(e.message, 'bad'));

let demo = false;
let ice = [];
let pending = null; // web chat waiting for its one-time code
let tab = 'form';
let chatToken = sessionStorage.getItem('chat') || '';
let lastSnapshot = '';
const me = JSON.parse(sessionStorage.getItem('me') || 'null') || { name: 'Aisha Demo', phone: `5${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`, email: 'aisha.demo@example.com', course: 'B.Tech' };
const save = () => sessionStorage.setItem('me', JSON.stringify(me));

const identity = () => h('div', { class: 'box' }, h('strong', {}, demo ? 'You are the student (synthetic identity)' : 'Your details'),
  h('div', { class: 'form two' }, [['Name', 'name'], ['Phone', 'phone'], ['Email', 'email']].map(([label, key]) => h('label', {}, label, h('input', { value: me[key], oninput: (e) => { me[key] = e.target.value; save(); lastSnapshot = ''; } }))),
    h('label', {}, 'Course', h('select', { onchange: (e) => { me.course = e.target.value; save(); } }, ['B.Tech', 'BBA', 'MBA', 'B.Com', 'BCA', 'B.Des'].map((c) => h('option', { selected: c === me.course }, c))))));

function composer(placeholder, onSend) {
  const input = h('input', { placeholder, 'aria-label': 'Message' });
  return h('form', { class: 'search', onsubmit: (e) => { e.preventDefault(); const text = input.value.trim(); if (!text) return; input.value = ''; run(() => onSend(text)); } }, input, h('button', { class: 'primary' }, 'Send'));
}

function formPane() {
  const msg = h('input', { placeholder: 'What would you like to know?' });
  const consent = h('input', { type: 'checkbox' });
  const minor = h('input', { type: 'checkbox' });
  return h('div', { class: 'box' }, h('h3', {}, 'Admission enquiry'), h('label', {}, 'Question', msg),
    h('label', { class: 'check' }, consent, 'I agree that the college may contact me about my admission. I can withdraw any time by replying STOP.'),
    h('label', { class: 'check' }, minor, 'I am under 18'),
    h('button', { class: 'primary', onclick: () => run(async () => { await api('/public/lead', { ...me, message: msg.value, consent: consent.checked, under18: minor.checked }); toast('Thank you. A counsellor will contact you.'); msg.value = ''; }) }, 'Submit enquiry'));
}

function chatPane() {
  const log = h('div', { class: 'phone-log', id: 'log' });
  if (!chatToken && pending) {
    const code = h('input', { placeholder: '6-digit code', inputmode: 'numeric', 'aria-label': 'Verification code' });
    return h('div', { class: 'box' }, h('h3', {}, 'Confirm it is you'), h('p', { class: 'muted' }, `We sent a code by ${pending.via === 'sms' ? 'SMS' : 'email'}.`),
      pending.simulatedCode ? h('div', { class: 'notice ring' }, `Simulated ${pending.via === 'sms' ? 'SMS' : 'email'} on your phone: your code is ${pending.simulatedCode}`) : null, code,
      h('button', { class: 'primary', onclick: () => run(async () => { await api('/public/chat/verify', { token: pending.token, code: code.value }); chatToken = pending.token; pending = null; sessionStorage.setItem('chat', chatToken); draw(); }) }, 'Verify and chat'),
      h('button', { class: 'link', onclick: () => { pending = null; draw(); } }, 'Start again'));
  }
  if (!chatToken) {
    const consent = h('input', { type: 'checkbox' });
    return h('div', { class: 'box' }, h('h3', {}, 'Chat with a counsellor'), h('label', { class: 'check' }, consent, 'I agree to be contacted about admission'),
      h('button', { class: 'primary', onclick: () => run(async () => { pending = await api('/public/chat/start', { ...me, consent: consent.checked }); draw(); }) }, 'Start chat'));
  }
  return h('div', { class: 'box' }, h('h3', {}, 'Web chat'), log, composer('Type a message', async (body) => { await api('/public/chat/send', { token: chatToken, body }); await poll(); }));
}

function channelPane(channel, label) {
  return h('div', { class: 'box' }, h('h3', {}, label), h('div', { class: 'phone-log', id: 'log' }), composer(`Send a ${label}`, async (body) => { await api('/sim/send', { channel, ...me, body }); await poll(); }));
}

function callPane() {
  return h('div', { class: 'box' }, h('h3', {}, 'Phone'), h('div', { id: 'log' }), h('button', { class: 'primary', onclick: () => run(async () => { await api('/sim/send', { channel: 'call', ...me }); await poll(); }) }, '📞 Call the college'));
}

const videoPane = () => h('div', { class: 'box' }, h('h3', {}, 'Video counselling'), h('div', { id: 'log' }, h('p', { class: 'muted' }, 'When your counsellor starts a video session, a Join button appears here.')));

function draw() {
  const tabs = demo ? [['form', 'Enquiry form'], ['chat', 'Web chat'], ['whatsapp', 'WhatsApp'], ['sms', 'SMS'], ['email', 'Email'], ['call', 'Phone'], ['video', 'Video']] : [['form', 'Enquiry form'], ['chat', 'Web chat']];
  const panes = { form: formPane, chat: chatPane, whatsapp: () => channelPane('whatsapp', 'WhatsApp'), sms: () => channelPane('sms', 'SMS'), email: () => channelPane('email', 'email'), call: callPane, video: videoPane };
  lastSnapshot = '';
  $('#app').replaceChildren(h('main', { class: 'page narrow' }, h('h1', {}, demo ? 'Student side' : 'Admissions'),
    demo ? h('p', { class: 'muted' }, 'This stands in for the student’s phone. Everything here reaches one timeline in the CRM.') : null,
    identity(), h('div', { class: 'tabs' }, tabs.map(([id, label]) => h('button', { class: tab === id ? 'active' : '', onclick: () => { tab = id; draw(); run(poll); } }, label))), panes[tab]()));
}

const bubble = (m) => h('div', { class: `event ${m.from === 'me' ? 'out' : 'in'}` }, m.body);

async function join(room) {
  const { offer } = await api(`/public/video/${room}`);
  const pc = new RTCPeerConnection({ iceServers: ice });
  const media = await navigator.mediaDevices.getUserMedia({ video: true, audio: true }).catch(() => null);
  const remote = h('video', { autoplay: true, playsinline: true, class: 'remote' });
  const local = h('video', { autoplay: true, playsinline: true, class: 'local' });
  local.muted = true;
  local.srcObject = media;
  pc.ontrack = (e) => { remote.srcObject = e.streams[0]; };
  await pc.setRemoteDescription(offer);
  if (media) media.getTracks().forEach((t) => pc.addTrack(t, media));
  await pc.setLocalDescription(await pc.createAnswer());
  await new Promise((res) => { if (pc.iceGatheringState === 'complete') res(); pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && res(); setTimeout(res, 2000); });
  await api(`/public/video/${room}/answer`, { answer: pc.localDescription });
  const box = h('div', { class: 'video-box' }, h('strong', {}, 'Counsellor'), remote, local, h('button', { onclick: () => { pc.close(); media?.getTracks().forEach((t) => t.stop()); box.remove(); } }, 'Leave'));
  document.body.append(box);
}

async function poll() {
  const log = $('#log');
  if (!log) return;
  if (tab === 'chat' && chatToken) {
    try {
      const { messages } = await api(`/public/chat/poll?token=${encodeURIComponent(chatToken)}`);
      log.replaceChildren(...messages.map(bubble));
    } catch { chatToken = ''; sessionStorage.removeItem('chat'); draw(); }
    return;
  }
  if (!demo || tab === 'form') return;
  const data = await api(`/sim/inbox?phone=${encodeURIComponent(me.phone)}`);
  const snapshot = tab + JSON.stringify(data);
  if (snapshot === lastSnapshot) return;
  lastSnapshot = snapshot;
  if (['whatsapp', 'sms', 'email'].includes(tab)) log.replaceChildren(...data.messages.filter((m) => m.channel === tab).map(bubble));
  if (tab === 'call') {
    const c = data.call;
    const act = (a) => () => run(async () => { await api(`/sim/call/${c.eventId}/${a}`, { phone: me.phone }); await poll(); });
    log.replaceChildren(c ? h('div', { class: 'notice ring' }, c.status === 'connected' ? 'Call connected ' : c.direction === 'out' ? 'The college is calling you ' : 'Calling the college… ',
      c.status === 'ringing' && c.direction === 'out' ? h('button', { class: 'primary', onclick: act('answer') }, 'Answer') : null,
      h('button', { onclick: act('end') }, 'Hang up')) : h('p', { class: 'muted' }, 'No active call. The college’s number is the only one you see.'));
  }
  if (tab === 'video') log.replaceChildren(data.video ? h('button', { class: 'primary', onclick: () => run(() => join(data.video)) }, 'Join video session') : h('p', { class: 'muted' }, 'No video session yet.'));
}

run(async () => {
  const config = await api('/api/config');
  demo = config.demo;
  ice = config.iceServers;
  save();
  draw();
  const room = new URLSearchParams(window.location.search).get('video');
  if (room) $('#app').prepend(h('div', { class: 'notice ring' }, 'Your counsellor invited you to a video session. ', h('button', { class: 'primary', onclick: (e) => { e.target.parentElement.remove(); run(() => join(room)); } }, 'Join now')));
  setInterval(() => run(poll), 2500);
});
