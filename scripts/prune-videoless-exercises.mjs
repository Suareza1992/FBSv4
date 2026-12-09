// Remove every exercise from the library that has no video attached.
//
//   node scripts/prune-videoless-exercises.mjs            # DRY RUN — writes nothing
//   node scripts/prune-videoless-exercises.mjs --apply    # deletes
//   node scripts/prune-videoless-exercises.mjs --backup out.json   # dump first
//
// Angel's rule, 2026-12-07: "no video attached = removed from the exercise
// library", regardless of whether a client already has it assigned.
//
// WHAT THIS DOES NOT TOUCH: a client's already-assigned days. ClientWorkout
// stores the exercise name and videoUrl BY VALUE on the slot, so deleting the
// library row does not blank anyone's calendar — the day still shows the
// movement. The real consequence is narrower and worth knowing:
//
//   - the client can no longer SWAP that slot. The swap route looks the original
//     up in the library and returns 422 "El ejercicio original no está en la
//     biblioteca, así que no sé qué músculos trabaja" when it is gone.
//   - a trainer can no longer add it to a new program.
//
// That is the trade, and it is the same trade for an exercise that has no video:
// a client who cannot see how to do a movement cannot do it safely either.
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import fs from 'fs';
dotenv.config({ quiet: true });

const APPLY  = process.argv.includes('--apply');
const bIdx   = process.argv.indexOf('--backup');
const BACKUP = bIdx !== -1 ? process.argv[bIdx + 1] : null;

const hasVideo = (v) => typeof v === 'string' && v.trim().length > 0;

await mongoose.connect(process.env.MONGO_URI);
const db = mongoose.connection;
const E  = db.collection('exercises');

const all   = await E.find({}).toArray();

// Default definition of "no video" is a blank videoUrl. But a link can be
// present and still unwatchable -- deleted, private, or not a YouTube link at
// all -- and the app plays these in an IFRAME, so an unplayable link shows the
// client an error box, not a video. Run scripts/check-exercise-videos.mjs
// first and pass its JSON here to use the real, network-checked list.
const fIdx = process.argv.indexOf('--from');
const FROM = fIdx !== -1 ? process.argv[fIdx + 1] : null;
let doomed;
if (FROM) {
  const rep = JSON.parse(fs.readFileSync(FROM, 'utf8'));
  const names = new Set([...rep.missing, ...rep.badId, ...rep.dead].map(r => String(r.name).toLowerCase()));
  doomed = all.filter(e => names.has(String(e.name).toLowerCase()));
  console.log(`source: ${FROM} (network-checked)`);
} else {
  doomed = all.filter(e => !hasVideo(e.videoUrl));
  console.log('source: blank videoUrl only (pass --from <report.json> for the network-checked list)');
}
const keep   = all.length - doomed.length;

console.log(`library total            : ${all.length}`);
console.log(`WITH video    (kept)     : ${keep}`);
console.log(`WITHOUT video (to delete): ${doomed.length}`);

// ── blast radius ──────────────────────────────────────────────────────────
const lower = new Set(doomed.map(e => String(e.name).toLowerCase()));
const assigned = new Map();     // name -> Set(clientId)
const days     = new Map();     // name -> Set(date)
let cwScanned = 0;
for await (const w of db.collection('clientworkouts')
                        .find({}).project({ clientId:1, date:1, exercises:1 })) {
  cwScanned++;
  for (const ex of (w.exercises || [])) {
    const n = String(ex?.name || '');
    if (!lower.has(n.toLowerCase())) continue;
    if (!assigned.has(n)) { assigned.set(n, new Set()); days.set(n, new Set()); }
    assigned.get(n).add(String(w.clientId));
    days.get(n).add(w.date);
  }
}

// Program.weeks[].days is a Map of Mixed, so walk the raw tree.
const inPrograms = new Map();
let pScanned = 0;
const walk = (node, hit) => {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) return node.forEach(n => walk(n, hit));
  if (typeof node.name === 'string' && lower.has(node.name.toLowerCase())) hit.add(node.name);
  for (const v of Object.values(node)) walk(v, hit);
};
for await (const p of db.collection('programs').find({}).project({ name:1, weeks:1 })) {
  pScanned++;
  const hit = new Set();
  walk(p.weeks, hit);
  for (const n of hit) {
    if (!inPrograms.has(n)) inPrograms.set(n, new Set());
    inPrograms.get(n).add(p.name);
  }
}

const clients = new Set();
for (const s of assigned.values()) for (const c of s) clients.add(c);

console.log(`\nscanned ${cwScanned} client-workout day(s), ${pScanned} program(s)`);
console.log(`of the ${doomed.length} video-less exercises:`);
console.log(`  assigned on someone's day   : ${assigned.size}`);
console.log(`  used inside a program       : ${inPrograms.size}`);
console.log(`  distinct clients affected   : ${clients.size}`);

if (assigned.size) {
  console.log('\n── video-less AND assigned to a client ───────────────────────');
  [...assigned.entries()].sort((a,b) => b[1].size - a[1].size)
    .forEach(([n,s]) => console.log(`  ${n.padEnd(46)} ${String(s.size).padStart(2)} client(s), ${days.get(n).size} day(s)`));
}
if (inPrograms.size) {
  console.log('\n── video-less AND inside a program template ──────────────────');
  [...inPrograms.entries()].sort((a,b) => b[1].size - a[1].size)
    .forEach(([n,s]) => console.log(`  ${n.padEnd(46)} ${[...s].join(' | ')}`));
}

console.log('\n── every exercise that would be deleted ──────────────────────');
doomed.map(e => e.name).sort((a,b) => a.localeCompare(b, 'es'))
      .forEach(n => console.log(`  ${n}`));

if (BACKUP) {
  fs.writeFileSync(BACKUP, JSON.stringify(doomed, null, 2));
  console.log(`\n✓ backup of all ${doomed.length} documents written to ${BACKUP}`);
}

if (!APPLY) {
  console.log('\nDRY RUN — nothing deleted. Re-run with --apply to delete.');
} else {
  if (!BACKUP) { console.log('\nREFUSING: run with --backup <file> as well. This is not undoable.'); }
  else {
    const r = await E.deleteMany({ _id: { $in: doomed.map(d => d._id) } });
    console.log(`\n✓ deleted ${r.deletedCount} exercise(s).`);
  }
}
await mongoose.disconnect();
