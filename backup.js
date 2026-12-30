// Backup and restore: one file with every record and photo. Made and read on the phone, never uploaded.
// Layout: MAGIC, ten digits giving the size of the list, the list (JSON), then the photos one after another.
import { db } from './db.js';

const MAGIC = 'WEARWISE-BACKUP-1\n';
const LISTS = ['items', 'logs', 'outfits', 'feedback', 'plans', 'trips'];
const IMAGE = /^image\/(webp|jpeg|png)$/;
const ID = /^[\w.:|-]{1,2000}$/;
const DAY = /^\d{4}-\d\d-\d\d$/;
const live = list => (list || []).filter(r => r && !r.deleted);
const photoKeys = d => [...new Set([...d.items.map(i => i.photoKey), ...d.logs.map(l => l.lookPhotoKey), ...d.wishlist.map(w => w.photoKey)].filter(Boolean))];

async function readAll() {
  const d = {};
  for (const s of LISTS) d[s] = await db.all(s);
  d.wishlist = (await db.getMeta('wishlist')) || [];
  return d;
}

export async function makeBackup(version, prefs) {
  const all = await readAll(), data = {}, photos = [], parts = [];
  for (const k of Object.keys(all)) data[k] = live(all[k]);
  for (const key of photoKeys(data)) {
    const rec = await db.getPhoto(key);
    if (!rec?.blob) continue;
    const thumb = rec.thumb || rec.blob;
    photos.push({ key, size: rec.blob.size, type: rec.blob.type, tsize: thumb.size, ttype: thumb.type });
    parts.push(rec.blob, thumb);
  }
  const list = new Blob([JSON.stringify({ app: 'WearWise', version, createdAt: new Date().toISOString(), data, prefs, photos })]);
  return { blob: new Blob([MAGIC, String(list.size).padStart(10, '0'), list, ...parts], { type: 'application/octet-stream' }), items: data.items.length, photos: photos.length };
}

// Only lets through records shaped the way WearWise writes them, in case the file was damaged or altered.
function clean(kind, r) {
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !ID.test(r.id)) return null;
  for (const [k, v] of Object.entries(r)) {
    if (/(Id|Key)$/.test(k) && v && !(typeof v === 'string' && ID.test(v))) return null;
    if (/Ids$/.test(k) && !(Array.isArray(v) && v.every(x => typeof x === 'string' && ID.test(x)))) return null;
  }
  for (const k of ['timesWorn', 'cost', 'formality']) if (r[k] != null && r[k] !== '') r[k] = Number(r[k]) || 0;
  for (const k of ['colours', 'occasions', 'weather']) if (r[k] != null && !Array.isArray(r[k])) return null;
  const days = { logs: ['date'], plans: ['date'], trips: ['start', 'end'] }[kind] || [];
  return days.every(k => DAY.test(r[k])) ? r : null;
}

const problem = msg => Object.assign(new Error(msg), { plain: true });
/** Checks the file and returns its list. Nothing on the phone is changed. */
export async function openBackup(file) {
  const start = MAGIC.length + 10;
  const head = await file.slice(0, start).text();
  if (!head.startsWith(MAGIC)) throw problem('This is not a WearWise backup file.');
  const size = Number(head.slice(MAGIC.length));
  const damaged = 'This backup file is damaged or incomplete. Try another copy of it.';
  let b;
  try { b = JSON.parse(await file.slice(start, start + size).text()); } catch { throw problem(damaged); }
  if (b?.app !== 'WearWise' || !b.data || !Array.isArray(b.photos)) throw problem(damaged);
  let at = start + size;
  for (const x of b.photos) {
    if (!ID.test(x.key) || !(x.size > 0) || !(x.tsize > 0) || !IMAGE.test(x.type) || !IMAGE.test(x.ttype)) throw problem(damaged);
    x.at = at; at += x.size + x.tsize;
  }
  if (at !== file.size) throw problem(damaged);
  for (const k of [...LISTS, 'wishlist']) b.data[k] = (Array.isArray(b.data[k]) ? b.data[k] : []).map(r => clean(k, r)).filter(Boolean);
  b.file = file;
  return b;
}

/** Adds the backup to this phone. Newer changes on the phone win; anything deleted since the backup comes back. */
export async function restoreBackup(b, progress = () => {}) {
  const here = await readAll(), now = new Date().toISOString(), changed = {};
  const final = {};
  for (const k of Object.keys(here)) {
    const mine = new Map(here[k].map(r => [r.id, r]));
    changed[k] = [];
    for (const r of b.data[k]) {
      const m = mine.get(r.id);
      if (m && !m.deleted && (m.updatedAt || '') >= (r.updatedAt || '')) continue;
      const rec = m?.deleted ? { ...r, updatedAt: now } : r;
      changed[k].push(rec); mine.set(r.id, rec);
    }
    final[k] = live([...mine.values()]);
  }
  // Photos first, so no item ever points at a photo that is not there yet.
  const wanted = new Set(photoKeys(final));
  let n = 0;
  for (const x of b.photos) {
    progress(++n, b.photos.length);
    if (!wanted.has(x.key) || await db.getPhoto(x.key)) continue;
    const bytes = await b.file.slice(x.at, x.at + x.size + x.tsize).arrayBuffer();
    await db.putPhoto({ key: x.key, blob: new Blob([bytes.slice(0, x.size)], { type: x.type }), thumb: new Blob([bytes.slice(x.size)], { type: x.ttype }) });
  }
  await db.putLists(Object.fromEntries(LISTS.map(k => [k, changed[k]])), final.wishlist.length || here.wishlist.length
    ? [...final.wishlist, ...here.wishlist.filter(w => w.deleted && !final.wishlist.some(f => f.id === w.id))] : null);
  return Object.values(changed).reduce((t, l) => t + l.length, 0);
}
