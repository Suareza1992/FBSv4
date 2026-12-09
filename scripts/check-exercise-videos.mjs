// Check every exercise's videoUrl and report which ones a client cannot watch.
//
//   node scripts/check-exercise-videos.mjs                 # report only
//   node scripts/check-exercise-videos.mjs --json out.json # also dump results
//
// Three ways a video can be "not attached" in practice:
//   MISSING  - videoUrl is empty, or isn't a URL at all
//   BAD_ID   - it's a URL but no YouTube video id can be read from it
//   DEAD     - the id is there but YouTube won't serve it (removed/private)
// Only DEAD needs the network. Uses YouTube's public oEmbed endpoint, which
// needs no API key and returns 401/404 for private or deleted videos.
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import fs from 'fs';
dotenv.config({ quiet: true });

const jIdx = process.argv.indexOf('--json');
const JSON_OUT = jIdx !== -1 ? process.argv[jIdx + 1] : null;

const videoId = (raw) => {
  const s = String(raw || '').trim();
  if (!s) return null;
  let u; try { u = new URL(s); } catch { return null; }
  const h = u.hostname.replace(/^www\./, '');
  if (h === 'youtu.be')       return u.pathname.slice(1).split('/')[0] || null;
  if (h.endsWith('youtube.com')) {
    if (u.searchParams.get('v')) return u.searchParams.get('v');
    const m = u.pathname.match(/\/(shorts|embed|v|live)\/([^/?#]+)/);
    if (m) return m[2];
  }
  return null;
};

await mongoose.connect(process.env.MONGO_URI);
const all = await mongoose.connection.collection('exercises')
  .find({}).project({ name: 1, videoUrl: 1, category: 1 }).toArray();
await mongoose.disconnect();

const rows = all.map(e => ({ name: e.name, url: e.videoUrl, id: videoId(e.videoUrl),
                             tags: (e.category || []).filter(t => t && t !== 'General') }));
const missing = rows.filter(r => !String(r.url || '').trim());
const badId   = rows.filter(r => String(r.url || '').trim() && !r.id);
const checkable = rows.filter(r => r.id);

console.log(`library total : ${rows.length}`);
console.log(`MISSING url   : ${missing.length}`);
console.log(`BAD_ID        : ${badId.length}`);
console.log(`to check live : ${checkable.length}\n`);

const dead = [];
let done = 0, netErr = 0;
const LIMIT = 6;                                  // be polite
const queue = [...checkable];
const worker = async () => {
  while (queue.length) {
    const r = queue.shift();
    const api = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${r.id}`)}&format=json`;
    try {
      const res = await fetch(api, { redirect: 'follow' });
      if (res.status === 200) { /* alive */ }
      else dead.push({ ...r, status: res.status });
    } catch { netErr++; }
    if (++done % 50 === 0) process.stdout.write(`  checked ${done}/${checkable.length}\n`);
    await new Promise(r2 => setTimeout(r2, 60));
  }
};
await Promise.all(Array.from({ length: LIMIT }, worker));

console.log(`\nchecked ${done}, network errors ${netErr}`);
console.log(`DEAD (YouTube will not serve): ${dead.length}\n`);

const show = (label, list, extra = () => '') => {
  if (!list.length) return;
  console.log(`── ${label} (${list.length}) ─────────────────────────────`);
  list.sort((a,b)=>a.name.localeCompare(b.name,'es'))
      .forEach(r => console.log(`  ${r.name.padEnd(46)} ${extra(r)}`));
  console.log('');
};
show('MISSING videoUrl', missing);
show('BAD_ID — value is not a usable YouTube link', badId, r => JSON.stringify(String(r.url).slice(0,60)));
show('DEAD — removed or private on YouTube', dead, r => `HTTP ${r.status}  ${r.url}`);

const doomed = [...missing, ...badId, ...dead];
console.log(`TOTAL unwatchable: ${doomed.length} of ${rows.length}`);
if (JSON_OUT) { fs.writeFileSync(JSON_OUT, JSON.stringify({ missing, badId, dead }, null, 2));
  console.log(`✓ wrote ${JSON_OUT}`); }
