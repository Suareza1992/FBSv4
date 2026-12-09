// Repair the by-value copies left behind by the 2026-12-08 library prune.
//
//   node scripts/repair-dead-video-slots.mjs                        # DRY RUN
//   node scripts/repair-dead-video-slots.mjs --apply --backup f.json
//
// WHY THIS EXISTS. Deleting an exercise from the library does NOT clean up the
// clients and programs that already hold it, because both store the exercise
// BY VALUE:
//
//   ClientWorkout.exercises[] -> { name, videoUrl, ... }
//   Program.weeks[].days{}[]  -> { name, video,    ... }
//
// So after the prune, 9 client slots still render a dead YouTube embed and 7
// program templates will keep stamping that dead link onto every NEW client
// assigned to them. The library is clean; the copies are not.
//
// Each dead movement has a surviving twin that is the same exercise with a
// working video -- and the data already agrees with the mapping: two program
// slots for "Single Leg Dumbbell Deadlifts" were ALREADY pointing at
// IlOrGu1qzWs, the surviving twin's video. This script finishes that job.
//
// "Weighted Swiss Ball Crunches" had no surviving twin -- no swiss-ball movement
// made it through the prune -- so its replacement was a coaching call rather than
// a mechanical one. Angel chose Weighted Decline Sit Ups on 2026-12-09.
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import fs from 'fs';
dotenv.config({ quiet: true });

const APPLY  = process.argv.includes('--apply');
const bIdx   = process.argv.indexOf('--backup');
const BACKUP = bIdx !== -1 ? process.argv[bIdx + 1] : null;

// dead name (lowercase) -> surviving library exercise to rewrite the slot to
const MAP = {
  'single leg dumbbell deadlifts':          'Single Leg Dumbbell Romanian Deadlifts',
  'single leg romanian deadlift':           'Single Leg Dumbbell Romanian Deadlifts',
  'dumbbell wide grip chest supported row': 'Wide Grip Chest Supported Row',
  'weighted swiss ball crunches':           'Weighted Decline Sit Ups',   // Angel's pick, 2026-12-09
};

await mongoose.connect(process.env.MONGO_URI);
const db = mongoose.connection;

// Resolve every target against the live library, so we can never write a name
// that is not swappable. A typo here would recreate the exact bug we just fixed.
const targets = {};
for (const [dead, wanted] of Object.entries(MAP)) {
  const row = await db.collection('exercises').findOne({ name: wanted });
  if (!row) { console.log(`ABORT: target "${wanted}" is not in the library.`); process.exit(1); }
  if (!String(row.videoUrl || '').includes('youtu')) {
    console.log(`ABORT: target "${wanted}" has no usable video (${row.videoUrl}).`); process.exit(1);
  }
  targets[dead] = { name: row.name, video: row.videoUrl };
}
console.log('resolved targets:');
Object.entries(targets).forEach(([d, t]) => console.log(`  ${d.padEnd(42)} -> ${t.name}`));

const backup = { clientworkouts: [], programs: [] };
let cwEdits = 0, cwDocs = 0, pEdits = 0, pDocs = 0;

// ── client days ───────────────────────────────────────────────────────────
for await (const w of db.collection('clientworkouts').find({})) {
  let touched = false;
  for (const ex of (w.exercises || [])) {
    const t = targets[String(ex?.name || '').toLowerCase()];
    if (!t) continue;
    if (!touched) { backup.clientworkouts.push(JSON.parse(JSON.stringify(w))); touched = true; }
    ex.name = t.name; ex.videoUrl = t.video; cwEdits++;
  }
  if (!touched) continue;
  cwDocs++;
  if (APPLY && BACKUP) {
    await db.collection('clientworkouts')
            .updateOne({ _id: w._id }, { $set: { exercises: w.exercises } });
  }
}

// ── program templates (weeks[].days is a Map of Mixed -> walk the raw tree) ──
for await (const p of db.collection('programs').find({})) {
  let touched = false;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    const t = typeof node.name === 'string' ? targets[node.name.toLowerCase()] : null;
    if (t) {
      if (!touched) { backup.programs.push(JSON.parse(JSON.stringify(p))); touched = true; }
      node.name = t.name; node.video = t.video; pEdits++;
    }
    for (const v of Object.values(node)) walk(v);
  };
  walk(p.weeks);
  if (!touched) continue;
  pDocs++;
  if (APPLY && BACKUP) {
    await db.collection('programs').updateOne({ _id: p._id }, { $set: { weeks: p.weeks } });
  }
}

console.log(`\nclient days : ${cwEdits} slot(s) across ${cwDocs} day(s)`);
console.log(`programs    : ${pEdits} slot(s) across ${pDocs} template(s)`);

if (BACKUP) {
  fs.writeFileSync(BACKUP, JSON.stringify(backup, null, 2));
  console.log(`\n✓ pre-change backup written to ${BACKUP}`);
}
if (!APPLY)            console.log('\nDRY RUN — nothing written. Re-run with --apply --backup <file>.');
else if (!BACKUP)      console.log('\nREFUSING: --apply needs --backup <file>. This is not undoable.');
else                   console.log('\n✓ applied.');
await mongoose.disconnect();
