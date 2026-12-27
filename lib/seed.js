'use strict';
// Synthetic data only. Phone numbers start with 5, which no Indian mobile does, so none can be real.
const { hashPassword } = require('./security');

const FIRST = ['Aarav', 'Diya', 'Vihaan', 'Ananya', 'Ishaan', 'Saanvi', 'Kabir', 'Meera', 'Arjun', 'Riya', 'Rohan', 'Tanvi', 'Dev', 'Nisha', 'Aditya', 'Pooja', 'Yash', 'Kavya', 'Neel', 'Sneha', 'Farhan', 'Zoya', 'Harpreet', 'Lakshmi'];
const LAST = ['Sharma', 'Patel', 'Iyer', 'Khan', 'Reddy', 'Nair', 'Gupta', 'Singh', 'Das', 'Joshi', 'Menon', 'Kulkarni', 'Bose', 'Chauhan', 'Pillai', 'Mehta'];
const CITY = ['Pune', 'Delhi', 'Gurgaon', 'Bengaluru', 'Indore', 'Jaipur', 'Lucknow', 'Nagpur', 'Kochi', 'Patna'];
const COURSE = ['B.Tech', 'BBA', 'MBA', 'B.Com', 'BCA', 'B.Des'];
const CH = ['whatsapp', 'webchat', 'email', 'call', 'sms', 'walkin'];
const ASK = [
  'Hi, what is the fee structure for this course?', 'Is hostel available for first-year students?',
  'What is the last date to apply?', 'Can I get a scholarship with 88% in Class 12?',
  'Can we visit the campus this Saturday with my parents?', 'Which documents are needed for admission?',
  'What were the placements like last year?',
];
const REPLY = [
  'Thanks for reaching out. I am sharing the fee structure and instalment options.',
  'Yes, hostel seats are available. Shall I block a campus visit for you?',
  'Applications close on 31 January. I can help you finish the form today.',
  'You are eligible to apply for the merit scholarship. I will guide you through it.',
  'You are welcome on Saturday at 11 AM. Please carry your marksheets.',
];

function seed(store, crm, vault, demoPassword) {
  let n = 0;
  const rnd = (list) => list[(n = (n * 1103515245 + 12345) & 0x7fffffff) % list.length | 0];
  const addUser = (username, name, role, leadId, courses = '') => {
    const { salt, hash } = hashPassword(demoPassword);
    return Number(store.run('INSERT INTO users(username,name,role,lead_id,salt,pw_hash,courses) VALUES(?,?,?,?,?,?,?)',
      username, name, role, leadId, salt, hash, courses).lastInsertRowid);
  };
  addUser('manager', 'Vikram Rao (Manager)', 'manager', null);
  const lead = addUser('lead', 'Neha Kapoor (Team Lead)', 'lead', null);
  const team = [
    addUser('counsellor', 'Priya Verma', 'counsellor', lead, 'B.Tech,BCA'),
    addUser('counsellor2', 'Rahul Sinha', 'counsellor', lead, 'BBA,MBA'),
    addUser('counsellor3', 'Asha Thomas', 'counsellor', lead, 'B.Com,B.Des'),
    addUser('counsellor4', 'Imran Sheikh', 'counsellor', lead, 'B.Tech,MBA'),
  ];
  const stages = ['New', 'New', 'Contacted', 'Contacted', 'Contacted', 'Counselled', 'Counselled', 'Applied', 'Admitted', 'Lost'];
  const HOUR = 3600e3;
  store.db.exec('BEGIN');
  for (let i = 0; i < 120; i += 1) {
    const name = `${FIRST[i % FIRST.length]} ${LAST[(i * 7 + Math.floor(i / 16)) % LAST.length]}`;
    const phone = `5${String(100000000 + i * 7919).slice(-9)}`;
    const source = CH[i % CH.length];
    const { student } = crm.upsertLead({
      name, phone, email: `${name.split(' ')[0].toLowerCase()}${i}@example.com`, city: CITY[(i * 3) % CITY.length],
      course: COURSE[(i * 5 + Math.floor(i / 6)) % COURSE.length], consent: true,
    }, source);
    const stage = stages[(i * 3) % stages.length];
    // New leads arrived minutes ago; older stages have been worked over the past fortnight.
    const born = stage === 'New' ? Date.now() - (4 + (i % 29)) * 60e3 : Date.now() - (((i % 14) + 1) * 24 + (i % 7)) * HOUR;
    store.run('UPDATE students SET created=?, owner_id=? WHERE id=?', born, team[i % team.length], student.id);
    store.run('DELETE FROM events WHERE student_id=?', student.id);
    crm.addEvent(student.id, source, 'in', ASK[i % ASK.length], { ts: born });
    if (stage !== 'New') {
      const channel = ['whatsapp', 'email', 'sms', 'call'][i % 4];
      crm.addEvent(student.id, channel, 'out', channel === 'call' ? 'Call connected. Discussed course and eligibility.' : REPLY[i % REPLY.length],
        { ts: born + (4 + (i % 25)) * 60e3, userId: team[i % team.length], meta: channel === 'call' ? { status: 'completed', seconds: 90 + i } : {} });
      if (i % 11 === 0 && !['Admitted', 'Lost'].includes(stage)) crm.addEvent(student.id, CH[(i + 2) % CH.length], 'in', rnd(ASK), { ts: Date.now() - (6 + (i % 40)) * 60e3 });
    }
    const follow = ['Counselled', 'Contacted'].includes(stage) && i % 2 === 0 ? Date.now() + ((i % 9) - 3) * 12 * HOUR : null;
    store.run('UPDATE students SET stage=?, followup_at=?, followup_note=?, lost_reason=?, updated=? WHERE id=?',
      stage, follow, follow ? 'Share scholarship details' : null, stage === 'Lost' ? 'Joined another college' : null, born, student.id);
  }
  store.db.exec('COMMIT');
  store.audit('system', '', '', 'seed', '', '120 synthetic students loaded');
}

module.exports = { seed };
