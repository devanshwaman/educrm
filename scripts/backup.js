'use strict';
// Consistent copy of the live database. Run nightly, to a second disk inside the office.
// Usage: node scripts/backup.js /mnt/backup-disk
process.removeAllListeners('warning');
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const target = process.argv[2];
if (!target) throw new Error('Give a backup folder.');
fs.mkdirSync(target, { recursive: true });
const source = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'educrm.db');
const out = path.join(target, `educrm-${new Date().toISOString().slice(0, 10)}.db`);
fs.rmSync(out, { force: true });
// The signed latest log hash travels with the copy. Taken first, so it is never ahead of the database.
if (fs.existsSync(`${source}.anchor`)) fs.copyFileSync(`${source}.anchor`, `${out}.anchor`);
new DatabaseSync(source).exec(`VACUUM INTO '${out.replaceAll("'", "''")}'`);
console.log(`Backed up to ${out}. Store master.key separately from the backup.`);
