// "Should I buy this?" — compares something in a shop with the clothes already owned. Runs on the phone.
import { suggest } from './suggest.js';

const FAMILY = { black: 'dark', charcoal: 'dark', navy: 'dark blue', white: 'light', cream: 'light', tan: 'tan', beige: 'tan', wine: 'red', maroon: 'red' };
const family = c => FAMILY[c] || c;
const inUse = items => items.filter(i => i.category && i.slot && !i.needsTagging && i.status !== 'retired');

/** x is the item being considered. Returns { verdict, note, count, best, occasions, similar }. */
export function buyCheck(x, items, occasions, today) {
  x = { ...x, status: 'clean', lastWorn: null, needsTagging: false };
  const owned = inUse(items).filter(i => i.id !== x.id);
  const main = i => family((i.colours || [])[0] || '');
  const similar = owned.filter(i => i.category === x.category && main(i) === main(x) && Math.abs((Number(i.formality) || 3) - (Number(x.formality) || 3)) <= 1);
  // Clothes in the laundry still count, and what was worn lately does not matter here.
  const all = [...owned.map(i => ({ ...i, status: 'clean', lastWorn: null })), x];
  const ctx = { weather: null, logs: [], feedback: [], today, repeatDays: 14 };
  const keys = new Set(), suits = [];
  let best = null;
  for (const occasion of occasions) {
    if (!suggest({ ...ctx, items: [x], occasion }).pool[x.slot]?.length) continue; // not right for this occasion
    let here = 0;
    for (const o of suggest({ ...ctx, items: all, occasion, locked: [x.id] }).outfits) {
      if (o.parts.formality < 19 || o.parts.colour < 18) continue;
      // Shoes, belt or jacket aside, the same clothes count once.
      keys.add(o.items.filter(i => i.id === x.id || !['accessory', 'outer'].includes(i.slot)).map(i => i.id).sort().join('|'));
      here++;
      if (!best || o.score > best.score) best = o;
    }
    if (here) suits.push([occasion, here]);
  }
  const count = keys.size, plural = `${count} outfit${count === 1 ? '' : 's'}`;
  const has = slot => owned.some(i => i.slot === slot);
  let verdict, note = count ? `Makes ${plural} with your clothes.` : 'It makes no good outfit with your clothes yet.';
  if (owned.length < 5) { verdict = 'Add more clothes first'; note += ' With more of your wardrobe added, this answer will be more reliable.'; }
  else if (similar.length >= 2) verdict = 'You may not need it';
  else if (!count) {
    verdict = 'Hard to match';
    if (x.slot === 'top' && !has('bottom')) note += ' You would also need trousers, a skirt or shorts.';
    else if (x.slot === 'bottom' && !has('top')) note += ' You would also need a top.';
  }
  else if (similar.length || count < 5) verdict = 'Think twice';
  else verdict = 'Good buy';
  return { verdict, note, count, similar, best: best ? best.items.filter(i => i.id !== x.id) : [], occasions: suits.sort((a, b) => b[1] - a[1]).slice(0, 3).map(o => o[0]) };
}

/** Latest earlier day the same main clothes were worn to the same place, or for the same occasion in the last 60 days. */
const REPEAT_OK = new Set(['Everyday', 'Exercise', 'At home', 'Home', 'Uniform or scrubs']);
const norm = t => (t || '').trim().toLowerCase().replace(/\s+/g, ' ');
export function seenBefore({ items, place, occasion, date, skipId }, logs, same) {
  let base = items.filter(i => ['full', 'top', 'bottom'].includes(i.slot)).map(i => i.id);
  if (!items.some(i => i.slot === 'full' || i.slot === 'top')) return null;
  const earlier = logs.filter(l => l.id !== skipId && l.date < date && base.every(id => (l.itemIds || []).includes(id))).sort((a, b) => b.date.localeCompare(a.date));
  if (norm(place)) {
    const l = earlier.find(e => norm(e.place) === norm(place));
    return l ? { date: l.date, where: `to ${l.place}` } : null;
  }
  if (!occasion || REPEAT_OK.has(occasion)) return null;
  const l = earlier.find(e => same(e.occasion || '', occasion) && (Date.parse(date) - Date.parse(e.date)) / 86400000 <= 60);
  return l ? { date: l.date, where: `for ${l.occasion}` } : null;
}
