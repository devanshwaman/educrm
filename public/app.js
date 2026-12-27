'use strict';
const $ = (sel) => document.querySelector(sel);
// Builds DOM with text nodes only, so student input can never run as code.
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

const CHANNEL = { call: 'Call', whatsapp: 'WhatsApp', sms: 'SMS', email: 'Email', webchat: 'Web chat', video: 'Video', walkin: 'Walk-in', webform: 'Web form', import: 'List import', note: 'Note', system: 'System' };
const TEMPLATES = [
  ['Greeting', 'Hello! I am your admissions counsellor. How can I help you today?'],
  ['Fee details', 'Here is the fee structure and instalment plan for your course. Shall I explain it on a short call?'],
  ['Campus visit', 'You are welcome to visit our campus. Which day this week suits you?'],
  ['Documents', 'Please keep your Class 10 and 12 marksheets, a photo ID and two photographs ready.'],
  ['हिंदी: स्वागत', 'नमस्ते {name}! मैं आपका एडमिशन काउंसलर हूँ। {course} के बारे में मैं आपकी क्या मदद करूँ?'],
  ['हिंदी: फीस', '{name}, {course} की फीस और किस्तों की जानकारी तैयार है। क्या मैं एक छोटी कॉल पर समझा दूँ?'],
  ['हिंदी: कैंपस', 'आप हमारे कैंपस आ सकते हैं। इस हफ्ते कौन सा दिन ठीक रहेगा?'],
];
const state = { config: null, user: null, view: 'day', selected: null, filter: 'all', q: '', channel: 'whatsapp', rev: 0, ringing: [], draft: '', only: 'all', holdPulse: false };
const ICON = { call: '📞', whatsapp: '🟢', sms: '💬', email: '✉️', webchat: '🌐', video: '🎥', walkin: '🚶', webform: '📝', note: '🗒️' };
const ROLE = { counsellor: 'Counsellor', lead: 'Team lead', manager: 'Manager' };
const NAV_ICON = { day: '☀️', overview: '📊', students: '🎓', pipeline: '🗂️', walkin: '🚶', team: '👥', security: '🛡️', lab: '🧪' };
const ALERT = { search_guessing: 'Too many contact searches', unauthorised_access: 'Opened a record not theirs', harvest_lock: 'Too many profiles: locked', export_attempt: 'Tried bulk export', contact_sharing: 'Tried to share contact details', login_lock: 'Wrong passwords: locked', outside_office: 'Outside office network', device_rejected: 'Device rejected' };
const ACTION = { 'lead.import': 'Imported leads', 'search.blocked': 'Search blocked', 'login.ok': 'Signed in', 'login.failed': 'Sign-in failed', logout: 'Signed out', 'list.view': 'Viewed a list', 'student.view': 'Viewed a student', 'pipeline.view': 'Viewed pipeline', 'security.view': 'Viewed security', 'message.send': 'Sent a message', 'note.add': 'Added a note', 'call.start': 'Started a call', 'video.start': 'Started video', 'stage.change': 'Changed stage', 'followup.set': 'Set follow-up', 'student.assign': 'Reassigned', 'lead.create': 'New lead', 'lead.match': 'Matched a known lead', 'device.enrol': 'Device registered', 'device.approve': 'Device approved', 'device.revoke': 'Device revoked', 'export.blocked': 'Export blocked', 'dlp.blocked': 'Contact details blocked', 'denied.student': 'Access denied', 'denied.network': 'Network denied', 'denied.device': 'Device denied', 'denied.role': 'Role denied', 'account.locked': 'Account locked', 'account.unlock': 'Account unlocked', 'audit.verify': 'Verified the log', 'gateway.inbound': 'Message received', seed: 'Sample data loaded' };
const initials = (name) => name.split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
const avatar = (name) => { const el = h('span', { class: 'avatar', 'aria-hidden': 'true' }, initials(name)); el.style.background = `hsl(${[...name].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 360, 7)} 45% 42%)`; return el; };

const ago = (ts) => {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `${m} min`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h`;
  return `${Math.round(m / 1440)} d`;
};
const when = (ts) => new Date(ts).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const chip = (text, tone = '') => h('span', { class: `chip ${tone}` }, text);
const button = (label, onclick, cls = '') => h('button', { class: cls, type: 'button', onclick: (e) => run(() => onclick(e)) }, label);

function toast(message, tone = 'ok') {
  const t = h('div', { class: `toast ${tone}`, role: 'status' }, message);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), 5000);
}
async function run(fn) {
  try {
    await fn();
  } catch (err) {
    toast(err.message, 'bad');
    if (state.user && err.status === 401 && /sign in/.test(err.message)) signOut();
    if (state.user && err.status === 423) signOut();
  }
}

// ---------- Sign in ----------
async function showLogin() {
  const status = await Device.status();
  const card = h('div', { class: 'login-card' }, h('h1', {}, 'EduCRM'), h('p', { class: 'muted' }, 'Admissions counselling. Student data stays in the office.'));
  const enter = async (r) => {
    Device.setToken(r.token);
    sessionStorage.setItem('user', JSON.stringify(r.user));
    state.user = r.user;
    state.view = r.user.role === 'counsellor' ? 'day' : 'overview';
    state.selected = null;
    state.q = '';
    await render();
  };
  if (state.config.demo) {
    const demoEnter = async (username) => {
      if (await Device.status() !== 'approved') await Device.enrol('Demo office PC');
      await enter(await Device.post('/api/login', { username, password: state.config.demoPassword }));
    };
    card.append(h('p', { class: 'small muted' }, 'Try the demo. One click registers this browser as an office PC and signs you in.'),
      ...[['counsellor', 'Reply, call and follow up'], ['lead', 'Watch the team and reassign'], ['manager', 'Security, audit and reports']]
        .map(([u, what]) => h('button', { class: 'role', type: 'button', onclick: () => run(() => demoEnter(u)) }, h('strong', {}, `Enter as ${ROLE[u]}`), h('span', {}, what))),
      h('p', { class: 'small' }, h('a', { href: '/demo', target: '_top' }, 'Side by side: student phone and CRM ↗')),
      h('p', { class: 'muted small' }, `Demo accounts: counsellor, lead, manager. Password ${state.config.demoPassword}.`));
    $('#app').replaceChildren(h('main', { class: 'login' }, card));
    return;
  }
  if (status !== 'approved') {
    card.append(h('div', { class: 'notice' }, status === 'pending' ? 'This device is waiting for manager approval.' : status === 'revoked' ? 'This device has been revoked.' : 'This browser is not a registered office device.'));
    const label = h('input', { placeholder: 'Device name, e.g. Front desk PC', 'aria-label': 'Device name' });
    const code = h('input', { placeholder: 'One-time code (first device only)', 'aria-label': 'Setup code' });
    card.append(label, code, button('Request access', async () => {
      await Device.enrol(label.value || 'Office browser', code.value);
      await showLogin();
    }, 'primary wide'));
  } else {
    const user = h('input', { placeholder: 'Username', autocomplete: 'username', 'aria-label': 'Username' });
    const pass = h('input', { placeholder: 'Password', type: 'password', autocomplete: 'current-password', 'aria-label': 'Password' });
    const code = h('input', { placeholder: '6-digit code from your authenticator app', inputmode: 'numeric', autocomplete: 'one-time-code', 'aria-label': 'One-time code', hidden: true });
    const setup = h('div', {});
    const submit = async () => {
      const r = await Device.post('/api/login', { username: user.value.trim(), password: pass.value, code: code.value });
      if (!r.needCode) return enter(r);
      code.hidden = false;
      code.focus();
      if (r.setupKey) setup.replaceChildren(h('div', { class: 'notice' }, 'Set up two-step sign-in: in Google Authenticator choose “Enter a setup key” and type:', h('div', { class: 'key' }, r.setupKey.match(/.{4}/g).join(' '))));
    };
    card.append(h('form', { onsubmit: (e) => { e.preventDefault(); run(submit); } }, user, pass, setup, code, h('button', { class: 'primary wide' }, 'Sign in')));
  }
  $('#app').replaceChildren(h('main', { class: 'login' }, card));
}

function signOut() {
  Device.setToken('');
  sessionStorage.removeItem('user');
  state.user = null;
  run(showLogin);
}

// ---------- Shell ----------
function nav() {
  const r = state.user.role;
  const items = [['day', 'My day'], ['students', 'Students'], ['pipeline', 'Pipeline'], ['walkin', 'Walk-in']];
  if (r !== 'counsellor') items.splice(0, 1, ['overview', 'Overview']);
  if (r !== 'counsellor') items.push(['team', 'Team']);
  if (r === 'manager') items.push(['security', 'Security']);
  if (state.config.demo) items.push(['lab', 'Security lab']);
  return h('nav', {}, h('strong', { class: 'brand' }, 'EduCRM'),
    items.map(([id, label]) => h('button', { class: state.view === id ? 'active' : '', onclick: () => run(() => go(id)) }, h('span', { class: 'ico', 'aria-hidden': 'true' }, NAV_ICON[id]), label)),
    h('div', { class: 'who' }, h('div', {}, state.user.name), h('div', { class: 'role-name' }, ROLE[state.user.role]), button('Sign out', async () => { await Device.post('/api/logout').catch(() => {}); signOut(); }, 'link')));
}
async function go(view) { state.view = view; state.draft = ''; state.only = 'all'; await render(); }

async function render() {
  const views = { day: dayView, students: studentsView, pipeline: pipelineView, walkin: walkinView, overview: overviewView, team: teamView, security: securityView, lab: labView };
  const content = await views[state.view]();
  const watermark = h('div', { class: 'watermark', 'aria-hidden': 'true' }, Array.from({ length: 36 }, () => h('span', {}, `${state.user.username} · ${when(Date.now())}`)));
  const banner = state.config.demo ? h('div', { class: 'demo-banner' }, 'Demo: synthetic data. Office network and SMS, WhatsApp, email and phone providers are simulated. ', h('a', { href: '/student', target: '_blank' }, 'Student side ↗'), ' · ', h('a', { href: '/demo', target: '_top' }, 'Side by side ↗')) : null;
  $('#app').replaceChildren(h('div', { class: 'shell' }, nav(), h('main', {}, banner || '', h('div', { id: 'ring' }), content)), watermark);
  showRinging();
}

// ---------- Student workspace ----------
function studentRow(s) {
  return h('button', { class: `row-item ${state.selected === s.id ? 'active' : ''}`, onclick: () => run(async () => { state.selected = s.id; state.draft = ''; state.only = 'all'; await render(); }) },
    avatar(s.name), h('div', {},
      h('div', { class: 'between' }, h('strong', {}, s.name), s.waitingSince ? chip(`waiting ${ago(s.waitingSince)}`, Date.now() - s.waitingSince > 15 * 60000 ? 'bad' : 'warn') : chip(s.stage)),
      h('div', { class: 'muted small' }, `${s.course} · ${s.city || 'city unknown'} · ${s.phone || s.email}`),
      s.priority.score >= 3 ? h('div', { class: 'small hot', title: s.priority.why.join('; ') }, `🔥 Reply first: ${s.priority.why.join(', ')}`) : null,
      s.followupAt ? h('div', { class: `small ${s.followupAt < Date.now() ? 'bad-text' : 'muted'}` }, `⏰ ${when(s.followupAt)}`) : null));
}

async function workspace(listHeader, data) {
  const list = h('section', { class: 'list' }, listHeader,
    data.students.length ? data.students.map(studentRow) : h('p', { class: 'muted pad' }, 'Nothing here. Well done.'),
    data.total > data.students.length ? h('p', { class: 'muted small pad' }, `Showing ${data.students.length} of ${data.total}. Search to narrow down.`) : null);
  let detail = null;
  // Open the most urgent student so the screen is never empty.
  if (!state.selected && data.students.length && state.view === 'day' && window.innerWidth > 1000) state.selected = data.students[0].id;
  if (state.selected) {
    try {
      detail = await Device.get(`/api/students/${state.selected}`);
    } catch (err) {
      state.selected = null;
      if (err.status === 423 || err.status === 401) { setTimeout(signOut, 0); }
      toast(err.message, 'bad');
    }
  }
  if (!detail) return h('div', { class: 'workspace empty' }, list, h('section', { class: 'blank' }, h('p', {}, 'Pick a student to see every conversation in one place.')));
  return h('div', { class: 'workspace' }, list, conversation(detail), await profile(detail.student));
}

function conversation({ student: s, timeline }) {
  const used = [...new Set(timeline.filter((e) => CHANNEL[e.channel] && !['system', 'note'].includes(e.channel)).map((e) => e.channel))];
  if (state.only !== 'all' && !used.includes(state.only)) state.only = 'all';
  const filters = h('div', { class: 'filters', role: 'group', 'aria-label': 'Filter the timeline by channel' },
    ['all', ...used].map((c) => h('button', { class: state.only === c ? 'active' : '', onclick: () => { state.only = c; run(render); } }, c === 'all' ? `All channels (${used.length})` : `${ICON[c]} ${CHANNEL[c]}`)));
  const items = timeline.filter((e) => state.only === 'all' || e.channel === state.only).map((e) => {
    if (e.direction === 'note') return h('div', { class: `event ${e.channel === 'note' ? 'note' : 'system'}` }, h('div', {}, e.body), h('div', { class: 'meta' }, `${e.meta.by ? `${e.meta.by} · ` : ''}${when(e.ts)}`));
    const call = e.channel === 'call' && e.meta.status ? ` · ${e.meta.status}${e.meta.seconds ? ` · ${e.meta.seconds}s` : ''}` : '';
    const live = e.channel === 'call' && ['ringing', 'connected'].includes(e.meta.status) && Date.now() - e.ts < 600000;
    const outcome = h('select', { 'aria-label': 'Call outcome' }, ['', 'Interested', 'Call back later', 'Not interested'].map((x) => h('option', { value: x }, x || 'Outcome…')));
    return h('div', { class: `event ${e.direction} ch-${e.channel}` },
      h('div', { class: 'tag' }, `${ICON[e.channel]} ${CHANNEL[e.channel]} · ${e.direction === 'in' ? 'from student' : 'to student'}`),
      h('div', {}, e.body),
      h('div', { class: 'meta' }, `${e.direction === 'out' ? `${e.meta.by || 'Office'} · ` : ''}${when(e.ts)}${call}${e.meta.outcome ? ` · ${e.meta.outcome}` : ''}${e.meta.delivery ? ` · ${e.meta.delivery}` : ''}`),
      live ? h('div', { class: 'row' },
        e.meta.status === 'ringing' && e.direction === 'in' ? button('Answer', () => act(`/api/calls/${e.id}/answer`), 'primary') : null,
        e.meta.status === 'connected' ? outcome : null,
        button('End call', () => act(`/api/calls/${e.id}/end`, { outcome: outcome.value }))) : null);
  });
  const text = h('textarea', { rows: 3, placeholder: `Write a ${CHANNEL[state.channel]} message…  (Ctrl+Enter to send)`, 'aria-label': 'Message', oninput: (e) => { state.draft = e.target.value; },
    onkeydown: (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) run(send); } });
  text.value = state.draft;
  async function send() {
    if (state.channel === 'note') await Device.post(`/api/students/${s.id}/note`, { body: text.value });
    else await Device.post(`/api/students/${s.id}/send`, { channel: state.channel, body: text.value });
    toast(state.channel === 'note' ? 'Note saved.' : `${CHANNEL[state.channel]} sent.`);
    state.draft = '';
    await render();
  }
  const tabs = ['whatsapp', 'sms', 'email', 'webchat', 'note'].map((c) => h('button', { class: state.channel === c ? 'active' : '', onclick: () => { state.channel = c; run(render); } }, CHANNEL[c]));
  const scroller = h('div', { class: 'timeline' }, items);
  setTimeout(() => { scroller.scrollTop = scroller.scrollHeight; }, 0);
  return h('section', { class: 'conversation' },
    h('header', { class: 'between' }, h('div', { class: 'row' }, state.view === 'day' ? button('Next ▸', async () => {
      const list = (await Device.get('/api/students?filter=waiting')).students.filter((x) => x.id !== s.id);
      if (!list.length) return toast('Nobody else is waiting.');
      state.selected = list[0].id; state.draft = ''; state.only = 'all'; await render();
    }) : null, avatar(s.name), h('div', {}, h('h2', {}, s.name), h('div', { class: 'muted small' }, `🔒 ${s.phone}${s.email ? ` · ${s.email}` : ''}`))),
      h('div', { class: 'row' }, button('📞 Call', async () => { await act(`/api/students/${s.id}/call`); }), button('🎥 Video', () => startVideo(s)))),
    s.consent === 'guardian_pending' ? h('div', { class: 'notice' }, 'Applicant is under 18. Outreach is blocked until guardian consent is recorded.') : null,
    s.consent === 'withdrawn' ? h('div', { class: 'notice bad' }, 'Consent withdrawn. Do not contact this student.') : null,
    used.length > 1 ? filters : null,
    scroller,
    h('div', { class: 'composer' }, h('div', { class: 'tabs' }, tabs,
      h('select', { 'aria-label': 'Template', onchange: (e) => { if (e.target.value) { state.draft = e.target.value.replaceAll('{name}', s.name.split(' ')[0]).replaceAll('{course}', s.course); text.value = state.draft; e.target.value = ''; text.focus(); } } },
        h('option', { value: '' }, 'Templates…'), TEMPLATES.map(([n, v]) => h('option', { value: v }, n)))),
      text, button(state.channel === 'note' ? 'Save note' : `Send ${CHANNEL[state.channel]}`, send, 'primary')));
}

async function act(url, body) { await Device.post(url, body || {}); await render(); }

async function profile(s) {
  const stages = h('select', { 'aria-label': 'Stage', onchange: (e) => run(async () => {
    const stage = e.target.value;
    const reason = stage === 'Lost' ? window.prompt('Why was this student lost?') : undefined;
    if (stage === 'Lost' && !reason) return render();
    await act(`/api/students/${s.id}/stage`, { stage, reason });
  }) }, state.config.stages.map((x) => h('option', { value: x, selected: x === s.stage }, x)));
  const at = h('input', { type: 'datetime-local', 'aria-label': 'Follow-up time' });
  const why = h('input', { placeholder: 'What to follow up on', 'aria-label': 'Follow-up note' });
  const quick = (hours) => act(`/api/students/${s.id}/followup`, { at: Date.now() + hours * 3600000, note: why.value || 'Follow up' });
  let assign = null;
  if (state.user.role !== 'counsellor') {
    const { members } = await Device.get('/api/team');
    assign = h('label', {}, 'Counsellor', h('select', { onchange: (e) => run(() => act(`/api/students/${s.id}/assign`, { userId: e.target.value })) },
      members.map((m) => h('option', { value: m.id, selected: m.id === s.ownerId }, `${m.name} (${m.open} open)`))));
  }
  return h('aside', { class: 'profile' },
    h('label', {}, 'Pipeline stage', stages),
    h('dl', {}, [['Course', s.course], ['City', s.city || '—'], ['First source', CHANNEL[s.source] || s.source], ['Counsellor', s.owner], ['Consent', { granted: 'Given', enquiry: 'Enquiry only', guardian_pending: 'Guardian pending', withdrawn: 'Withdrawn' }[s.consent]]].map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
    assign,
    h('div', { class: 'box followup' }, h('strong', {}, 'Next follow-up'), h('div', { class: `small ${s.followupAt && s.followupAt < Date.now() ? 'bad-text' : 'muted'}` }, s.followupAt ? `${when(s.followupAt)} · ${s.followupNote || ''}` : 'None set'), why,
      h('div', { class: 'thirds' }, button('2 hours', () => quick(2)), button('Tomorrow', () => quick(24)), button('3 days', () => quick(72))),
      h('details', {}, h('summary', {}, 'Pick a date and time'), at, button('Set', () => act(`/api/students/${s.id}/followup`, { at: at.value ? new Date(at.value).getTime() : null, note: why.value }), 'wide')),
      s.followupAt ? button('✓ Mark done', () => act(`/api/students/${s.id}/followup`, { at: null }), 'wide') : null),
    s.consent === 'guardian_pending' ? button('Record guardian consent', async () => { const reference = window.prompt('Consent form number or document checked:'); if (reference) await act(`/api/students/${s.id}/consent`, { action: 'guardian', reference }); }, 'primary') : null,
    s.consent !== 'withdrawn' ? button('Withdraw consent', async () => { if (window.confirm('Block all outreach to this student?')) await act(`/api/students/${s.id}/consent`, { action: 'withdraw' }); }, 'link') : null,
    state.user.role === 'manager' ? button('Erase personal data', async () => { if (window.confirm('Permanently erase this student’s personal data?')) { await Device.post(`/api/students/${s.id}/erase`); state.selected = null; await render(); } }, 'link bad-text') : null);
}

async function dayView() {
  const [waiting, due, fresh] = await Promise.all(['waiting', 'due', 'new'].map((f) => Device.get(`/api/students?filter=${f}`)));
  const filter = state.filter === 'all' ? 'waiting' : state.filter;
  const data = { waiting, due, new: fresh }[filter];
  const header = h('div', { class: 'cards' }, [['waiting', 'Waiting for reply', waiting.total], ['due', 'Follow-ups due', due.total], ['new', 'New leads', fresh.total]]
    .map(([id, label, n]) => h('button', { class: `card ${filter === id ? 'active' : ''}`, onclick: () => { state.filter = id; run(render); } }, h('b', {}, String(n)), h('span', {}, label))));
  return workspace(header, data);
}

async function studentsView() {
  const data = await Device.get(`/api/students?q=${encodeURIComponent(state.q)}`);
  const search = h('form', { class: 'search', onsubmit: (e) => { e.preventDefault(); state.q = e.target.elements.q.value; run(render); } },
    h('input', { name: 'q', value: state.q, placeholder: 'Name, course, or full phone / email', 'aria-label': 'Search students' }), h('button', {}, 'Search'));
  return workspace(search, data);
}

async function pipelineView() {
  const { columns } = await Device.get('/api/pipeline');
  return h('div', { class: 'page' }, h('h1', {}, 'Counselling pipeline'), h('p', { class: 'muted' }, 'Drag a card to the next stage, or click it to open and change the stage.'),
    h('div', { class: 'board' }, columns.map((c) => h('div', { class: 'column',
      ondragover: (e) => e.preventDefault(),
      ondrop: (e) => { e.preventDefault(); const id = e.dataTransfer.getData('text'); run(async () => {
        const reason = c.stage === 'Lost' ? window.prompt('Why was this student lost?') : undefined;
        if (c.stage === 'Lost' && !reason) return;
        await act(`/api/students/${id}/stage`, { stage: c.stage, reason });
      }); } },
      h('h3', {}, `${c.stage} `, chip(String(c.count))),
      c.students.map((s) => h('div', { class: 'ticket', draggable: 'true', tabindex: 0, ondragstart: (e) => e.dataTransfer.setData('text', s.id),
        onclick: () => { state.selected = s.id; state.view = 'students'; state.q = s.name; run(render); } },
        h('strong', {}, s.name), h('div', { class: 'muted small' }, `${s.course} · ${s.owner}`), s.waitingSince && !['Admitted', 'Lost'].includes(s.stage) ? chip(`waiting ${ago(s.waitingSince)}`, 'warn') : null))))));
}

async function walkinView() {
  const field = (label, name, props = {}) => h('label', {}, label, h('input', { name, ...props }));
  const form = h('form', { class: 'form', onsubmit: (e) => { e.preventDefault(); const f = e.target; run(async () => {
    const b = Object.fromEntries(new FormData(f));
    const r = await Device.post('/api/students', { ...b, consent: !!b.consent, under18: !!b.under18 });
    toast(r.created ? `New lead allocated to ${r.owner}.` : r.visible ? `Already known. Added to the existing record with ${r.owner}.` : 'Already registered with another counsellor. Please tell your team lead.');
    if (r.visible) { state.selected = r.id; state.q = ''; await go('students'); } else f.reset();
  }); } },
    field('Student name', 'name', { required: true }), field('Phone', 'phone', { inputmode: 'numeric', required: true }), field('Email (optional)', 'email', { type: 'email' }),
    field('City', 'city'), h('label', {}, 'Course', h('select', { name: 'course' }, ['B.Tech', 'BBA', 'MBA', 'B.Com', 'BCA', 'B.Des'].map((c) => h('option', {}, c)))),
    field('What did they ask?', 'message'),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'consent', required: true }), 'Student agrees to be contacted about admission'),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'under18' }), 'Student is under 18'),
    h('button', { class: 'primary' }, 'Register walk-in'));
  const csv = h('textarea', { rows: 5, 'aria-label': 'Lead list', placeholder: 'name, phone, email, city, course, consent\nRiya Demo, 5300000001, riya@example.com, Pune, BBA, yes' });
  const importer = state.user.role === 'manager' ? h('div', { class: 'box' }, h('h3', {}, 'Import a lead list'), h('p', { class: 'muted small' }, 'Paste up to 500 rows. Duplicates join the existing record. Rows without consent “yes” are refused. There is no matching export.'), csv,
    button('Import', async () => { const r = await Device.post('/api/import', { csv: csv.value }); csv.value = ''; toast(`${r.added} added, ${r.matched} already known, ${r.refused} refused.`); }, 'primary')) : null;
  return h('div', { class: 'page narrow' }, h('h1', {}, 'Register a walk-in'), h('p', { class: 'muted' }, `If the phone or email is already known, this joins the same timeline.${state.config.demo ? ' Demo: use a number starting with 5.' : ''}`), form, importer);
}

function bars(rows) {
  const max = Math.max(1, ...rows.map((r) => r[1]));
  return h('div', { class: 'bars' }, rows.map(([label, value, extra]) => {
    const fill = h('i');
    fill.style.width = `${(value / max) * 100}%`;
    return h('div', { class: 'bar' }, h('span', {}, label), h('div', {}, fill), h('b', {}, extra || String(value)));
  }));
}

async function overviewView() {
  const o = await Device.get('/api/overview');
  const admitted = o.stages.find((s) => s.stage === 'Admitted').count;
  return h('div', { class: 'page' }, h('h1', {}, 'Admissions overview'),
    h('div', { class: 'cards' }, [[o.total, 'Leads'], [o.waiting, 'Waiting for reply'], [admitted, 'Admitted'], [`${Math.round((admitted / Math.max(1, o.total)) * 100)}%`, 'Lead to admission']].map(([n, l]) => h('div', { class: 'card' }, h('b', {}, String(n)), h('span', {}, l)))),
    h('div', { class: 'grid' },
      h('div', { class: 'box' }, h('h3', {}, 'Pipeline'), bars(o.stages.map((s) => [s.stage, s.count]))),
      h('div', { class: 'box' }, h('h3', {}, 'Conversations by channel'), bars(Object.entries(o.channels).sort((a, b) => b[1] - a[1]).map(([c, n]) => [CHANNEL[c], n]))),
      h('div', { class: 'box' }, h('h3', {}, 'Leads and admissions by source'), bars(Object.entries(o.sources).map(([c, v]) => [CHANNEL[c] || c, v.leads, `${v.leads} leads · ${v.admitted} admitted`])))));
}

function table(headings, rows) {
  return h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, headings.map((x) => h('th', {}, x)))), h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c) => h('td', {}, c)))))));
}

async function teamView() {
  const { members } = await Device.get('/api/team');
  return h('div', { class: 'page' }, h('h1', {}, 'Team'), h('p', { class: 'muted' }, 'To move a student, open the record and change the counsellor.'),
    table(['Counsellor', 'Open', 'Waiting', 'Overdue follow-ups', 'Admitted', 'Median first reply', ''], members.map((m) => [m.name, m.open, m.waiting, m.overdue, m.admitted, m.medianResponse == null ? '—' : `${m.medianResponse} min`,
      m.locked ? button('Unlock account', () => act(`/api/users/${m.id}/unlock`), 'primary') : chip('active', 'good')])));
}

async function securityView() {
  const d = await Device.get('/api/security');
  const result = h('span', {});
  const made = h('div', {});
  const intact = await Device.get('/api/audit/verify');
  const name = h('input', { placeholder: 'Full name', 'aria-label': 'Full name' });
  const username = h('input', { placeholder: 'Username', 'aria-label': 'Username' });
  const role = h('select', { 'aria-label': 'Role' }, ['counsellor', 'lead', 'manager'].map((r) => h('option', {}, r)));
  const courses = h('input', { placeholder: 'Courses, e.g. BBA,MBA', 'aria-label': 'Courses' });
  const staff = h('div', {}, h('h3', {}, 'Staff'),
    h('div', { class: 'row add-user' }, name, username, role, courses, button('Add user', async () => {
      const r = await Device.post('/api/users', { name: name.value, username: username.value, role: role.value, courses: courses.value });
      made.replaceChildren(h('div', { class: 'notice' }, `One-time view. Username ${r.username}, password ${r.password}`));
    }, 'primary')), made,
    table(['Name', 'Username', 'Role', ''], d.users.map((u) => [u.name, u.username, ROLE[u.role], u.id === state.user.id ? '' : h('div', { class: 'row' },
      button('Reset two-step', async () => { await act(`/api/users/${u.id}/reset-2fa`); toast('They will set it up again at next sign-in.'); }),
      button('Deactivate', async () => { if (window.confirm(`Deactivate ${u.name}? Their students are reallocated.`)) await act(`/api/users/${u.id}/deactivate`); }))])));
  return h('div', { class: 'page' }, h('h1', {}, 'Security'),
    h('div', { class: 'cards' }, [[intact.ok ? '✓ Intact' : '✗ Broken', `Audit log, ${intact.count} entries`], [d.alerts.length, 'Recent alerts'], [d.devices.filter((x) => x.status === 'approved').length, 'Approved devices'], [d.egress.length, 'Recent hand-offs outside']]
      .map(([n, l]) => h('div', { class: 'card' }, h('b', {}, String(n)), h('span', {}, l)))),
    h('div', { class: 'row' }, button('Verify audit log again', async () => { const r = await Device.get('/api/audit/verify'); result.replaceChildren(chip(r.ok ? `Intact: ${r.count} entries verified` : `Tampering detected at entry ${r.brokenAt}`, r.ok ? 'good' : 'bad')); }), result),
    d.locked.map((u) => h('div', { class: 'notice bad' }, `${u.name} is locked. `, button('Unlock', () => act(`/api/users/${u.id}/unlock`)))),
    h('h3', {}, 'Alerts'), d.alerts.length ? table(['When', 'What happened', 'User', 'Detail'], d.alerts.map((a) => [when(a.ts), chip(ALERT[a.type] || a.type, 'bad'), a.actor, a.detail])) : h('p', { class: 'muted' }, 'No alerts. Try an attack in the Security lab and it appears here.'),
    h('h3', {}, 'Office devices'), table(['Device', 'Status', 'Added', 'Approved by', ''], d.devices.map((x) => [x.label, chip(x.status, x.status === 'approved' ? 'good' : 'warn'), when(x.created), x.approved_by || '—',
      x.status === 'approved' ? button('Revoke', () => act(`/api/devices/${x.id}/revoke`)) : button('Approve', () => act(`/api/devices/${x.id}/approve`), 'primary')])),
    staff,
    h('h3', {}, 'What left the office'), h('p', { class: 'muted small' }, 'Every message or call handed to an outside provider. Destinations are masked.'),
    table(['When', 'Channel', 'Provider', 'To', 'Bytes', 'Sent by'], d.egress.map((x) => [when(x.ts), CHANNEL[x.channel], x.provider, x.destination, x.bytes, x.actor])),
    h('h3', {}, 'Audit log (latest)'), table(['When', 'User', 'Action', 'Target', 'Detail', 'Hash'], d.audit.map((a) => [when(a.ts), a.actor, ACTION[a.action] || a.action, a.target, h('span', { class: 'clip', title: a.detail }, a.detail), a.hash.slice(0, 10)])));
}

// ---------- Security lab (demo): try to break the rules ----------
function labView() {
  const attack = (title, promise, fn) => {
    const out = h('div', { class: 'result' });
    return h('div', { class: 'box' }, h('h3', {}, title), h('p', { class: 'muted' }, promise), button('Try it', async () => {
      out.className = 'result';
      try {
        out.textContent = await fn(out);
        out.classList.add('good');
      } catch (err) {
        out.textContent = `${err.status || ''} ${err.message}`;
        out.classList.add('good');
      }
    }, 'primary'), out);
  };
  const mustFail = async (fn) => {
    await fn();
    throw new Error('NOT BLOCKED. This is a bug.');
  };
  const firstStudent = async () => (await Device.get('/api/students')).students[0];
  return h('div', { class: 'page' }, h('h1', {}, 'Security lab'), h('p', { class: 'muted' }, 'Each button runs a real attack against this server. A red error is the control working.'),
    h('div', { class: 'grid' },
      attack('Open data from home', 'Only the office network may read student data.', () => mustFail(() => Device.get('/api/students', { outside: true }))),
      attack('Steal the session', 'Uses your live session token from a different device key.', async () => { const keys = await Device.newKey(); return mustFail(() => Device.get('/api/students', { keys })); }),
      attack('Export every student', 'No role can bulk export.', () => mustFail(() => Device.get('/api/students/export'))),
      attack('Move a student to a personal phone', 'Sends “WhatsApp me on my own number”.', async () => { const s = await firstStudent(); return mustFail(() => Device.post(`/api/students/${s.id}/send`, { channel: 'whatsapp', body: 'WhatsApp me on my personal number 98765 43210' })); }),
      attack('Harvest profiles', 'Opens students one after another, like a scraper. Locks the signed-in account for 30 seconds.', async (out) => {
        let n = 0;
        state.holdPulse = true; // keep this screen up long enough to read the result
        for (let page = 0; page < 3; page += 1) {
          for (const s of (await Device.get(`/api/students?page=${page}`)).students) {
            try { await Device.get(`/api/students/${s.id}`); n += 1; out.textContent = `Opened ${n}…`; }
            catch (err) { setTimeout(() => { state.holdPulse = false; signOut(); }, 6000); return `Stopped after ${n} profiles. ${err.message}`; }
          }
        }
        state.holdPulse = false;
        return `Opened ${n}; this role has a higher limit. Sign in as counsellor to see the lock.`;
      }),
      attack('Send a number in two pieces', 'Sends “98765”, then “43210”.', async () => { const s = await firstStudent(); const url = `/api/students/${s.id}/send`; await Device.post(url, { channel: 'whatsapp', body: '98765' }); return mustFail(() => Device.post(url, { channel: 'whatsapp', body: '43210' })); }),
      attack('Spell the number in words', 'Sends “call nine eight seven six five four three two one zero”.', async () => { const s = await firstStudent(); return mustFail(() => Device.post(`/api/students/${s.id}/send`, { channel: 'sms', body: 'call nine eight seven six five four three two one zero' })); }),
      attack('Delete the latest log entries', 'An insider removes the newest rows to hide what they just did.', async () => { const r = await Device.post('/api/demo/truncate'); return `While deleted: ${r.during.ok ? 'not detected' : 'detected, the signed latest hash is missing'}. Restored: ${r.after.ok ? 'chain intact' : 'broken'}.`; }),
      attack('Use a stolen password', 'Signs in to a personal staff account with the correct password and nothing else.', async () => { const a = await Device.post('/api/demo/guarded-account'); const r = await Device.post('/api/login', a); return r.needCode ? 'Blocked: no session. A code from the owner’s authenticator app is required.' : 'Signed in.'; }),
      attack('Edit the audit log', 'An insider rewrites one log row directly in the database.', async () => { const r = await Device.post('/api/demo/tamper'); return `While edited: ${r.during.ok ? 'not detected' : `tampering detected at entry ${r.during.brokenAt}`}. Restored: ${r.after.ok ? 'chain intact' : 'broken'}.`; })));
}

// ---------- Video (peer to peer; the server only passes the handshake) ----------
function gathered(pc) {
  return new Promise((res) => {
    if (pc.iceGatheringState === 'complete') return res();
    pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && res());
    setTimeout(res, 2000);
  });
}
async function startVideo(s) {
  const pc = new RTCPeerConnection({ iceServers: state.config.iceServers });
  let media = null;
  try { media = await navigator.mediaDevices.getUserMedia({ video: true, audio: true }); } catch { toast('No camera or microphone. Joining in listen-only mode.', 'bad'); }
  if (media) media.getTracks().forEach((t) => pc.addTrack(t, media));
  else { pc.addTransceiver('video', { direction: 'recvonly' }); pc.addTransceiver('audio', { direction: 'recvonly' }); }
  const remote = h('video', { autoplay: true, playsinline: true, class: 'remote' });
  const local = h('video', { autoplay: true, playsinline: true, class: 'local' });
  local.muted = true;
  local.srcObject = media;
  pc.ontrack = (e) => { remote.srcObject = e.streams[0]; };
  await pc.setLocalDescription(await pc.createOffer());
  await gathered(pc);
  let room;
  let timer;
  const close = () => { clearInterval(timer); pc.close(); media?.getTracks().forEach((t) => t.stop()); box.remove(); };
  const status = h('div', {}, 'Waiting for the student to join…');
  const link = h('input', { readonly: true, 'aria-label': 'Student join link', onfocus: (e) => e.target.select() });
  const box = h('div', { class: 'video-box' }, h('strong', {}, `Video with ${s.name}`), status, remote, local, h('label', {}, 'Student join link', link), h('button', { onclick: close }, 'End'));
  try { ({ room } = await Device.post(`/api/students/${s.id}/video`, { offer: pc.localDescription })); } catch (err) { close(); throw err; }
  link.value = `${window.location.origin}/student?video=${room}`;
  document.body.append(box);
  timer = setInterval(async () => {
    try {
      const { answer } = await Device.get(`/api/video/${room}`);
      if (answer) { clearInterval(timer); await pc.setRemoteDescription(answer); status.textContent = 'Connected'; }
    } catch { close(); }
  }, 1500);
  await render();
}

// ---------- Live updates ----------
function showRinging() {
  const box = $('#ring');
  if (!box) return;
  box.replaceChildren(...state.ringing.map((c) => h('div', { class: 'notice ring' }, `📞 Incoming call from ${c.name} `,
    button('Answer', async () => { await Device.post(`/api/calls/${c.eventId}/answer`); state.selected = c.studentId; state.view = 'students'; state.q = c.name; await render(); }, 'primary'))));
}
setInterval(() => {
  if (!state.user || document.hidden || state.holdPulse) return;
  run(() => Device.quietly(async () => {
    const p = await Device.get('/api/pulse');
    state.ringing = p.ringing;
    showRinging();
    if (p.rev === state.rev) return;
    const first = state.rev === 0;
    // Do not redraw under someone who is typing.
    if (!first && ['day', 'students'].includes(state.view) && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) await render();
    else if (!first && ['day', 'students'].includes(state.view) && document.activeElement?.tagName === 'TEXTAREA') await render().then(() => { const t = $('.composer textarea'); t?.focus(); t?.setSelectionRange(t.value.length, t.value.length); });
    state.rev = p.rev;
  }));
}, 3000);

// Twenty idle minutes signs the screen out, however busy the inbox is.
let touched = Date.now();
for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel']) document.addEventListener(type, () => { touched = Date.now(); }, { passive: true });
setInterval(() => { if (state.user && Date.now() - touched > 20 * 60000) run(async () => { await Device.post('/api/logout').catch(() => {}); signOut(); }); }, 30000);

// Deterrents only: they discourage casual copying. The real controls are on the server.
for (const type of ['copy', 'cut', 'contextmenu']) {
  document.addEventListener(type, (e) => { if (state.user && !e.target.closest('input,textarea')) e.preventDefault(); });
}

run(async () => {
  state.config = await Device.get('/api/config');
  Device.setClock(state.config.time);
  const saved = sessionStorage.getItem('user');
  if (saved && Device.hasToken()) {
    state.user = JSON.parse(saved);
    state.view = state.user.role === 'counsellor' ? 'day' : 'overview';
    try { await render(); return; } catch { signOut(); return; }
  }
  await showLogin();
});
