// WearWise outfit suggestion engine (rule-based, runs on the phone, no paid AI).

// Outfit options anyone can switch on or off. `start` marks the ones that are on for a new user.
export const OPTION_LIST = [
  { name: 'Everyday', start: true }, { name: 'Work', start: true }, { name: 'Going out', start: true },
  { name: 'Formal event', start: true }, { name: 'Exercise', start: true }, { name: 'At home', start: true },
  { name: 'School or campus' }, { name: 'Worship', hint: 'Church, mosque, temple and others' }, { name: 'Wedding or party' },
  { name: 'Traditional or cultural' }, { name: 'Date' }, { name: 'Travel' }, { name: 'Interview or meeting' },
  { name: 'Outdoors' }, { name: 'Uniform or scrubs' }
];
// Names used up to version 4.1.0 that mean the same as a new option. Clothes tagged with either name suit both.
export const SAME_AS = { 'Home': 'At home', 'Church': 'Worship', 'Wedding / owambe': 'Wedding or party', 'Meeting': 'Interview or meeting', 'Casual outing': 'Going out' };
export const sameOccasion = (a, b) => (SAME_AS[a] || a) === (SAME_AS[b] || b);

const TRADITIONAL = new Set(['Native top', 'Native trousers', 'Native set', 'Kaftan', 'Agbada', 'Senator set']);
// These need particular clothes, so WearWise does not guess from formality alone.
const NEEDS_TAG = {
  'Traditional or cultural': 'tag the clothes you wear for it with “Traditional or cultural” first',
  'Uniform or scrubs': 'tag your uniform or scrubs with “Uniform or scrubs” first'
};

export const OCCASION_RANGE = {
  'Everyday': [1, 3], 'Going out': [2, 4], 'Formal event': [4, 5], 'At home': [1, 2], 'School or campus': [1, 3], 'Worship': [3, 5],
  'Wedding or party': [3, 5], 'Traditional or cultural': [2, 5], 'Date': [2, 4], 'Interview or meeting': [3, 5], 'Outdoors': [1, 2],
  'Uniform or scrubs': [1, 5],
  'Wedding / owambe': [4, 5], 'Conference': [3, 5], 'Meeting': [3, 5], 'Work': [3, 5],
  'Clinic': [3, 4], 'Lecture': [3, 4], 'Church': [3, 5], 'Casual outing': [1, 3],
  'Travel': [1, 3], 'Home': [1, 2], 'Exercise': [1, 2]
};
export const rangeFor = occ => OCCASION_RANGE[occ] || [2, 4];

const NEUTRALS = new Set(['black', 'white', 'grey', 'charcoal', 'navy', 'beige', 'brown', 'tan', 'cream']);
const BROWNS = new Set(['brown', 'tan', 'beige', 'wine', 'maroon']);
const BLACKS = new Set(['black', 'charcoal']);
const ORDER = ['outer', 'full', 'top', 'bottom', 'footwear', 'accessory'];

export function weatherClass(w) {
  if (!w) return null;
  return { hot: w.tmax >= 30, cool: w.tmax < 22, mild: w.tmax >= 22 && w.tmax < 30, rain: (w.rain || 0) >= 60 };
}

const dayDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
export const comboKey = ids => [...ids].sort().join('|');

/**
 * ctx = { items, occasion, weather, locked: [ids], logs, feedback, today, repeatDays, exclude: Set(comboKeys) }
 * returns { outfits: [{ items, score, parts, reasons, key }], shortage: string|null, pool }
 */
export function suggest(ctx) {
  const { occasion, today } = ctx;
  const [lo, hi] = rangeFor(occasion);
  const wc = weatherClass(ctx.weather);
  const locked = (ctx.locked || []).map(id => ctx.items.find(i => i.id === id)).filter(Boolean);
  const lockedSlots = new Set(locked.map(i => i.slot));

  // ---- Step 1: filter ----
  const usable = ctx.items.filter(i => i.category && !i.needsTagging && i.status === 'clean' && i.slot);
  const tagged = i => (i.occasions || []).some(o => sameOccasion(o, occasion));
  const fits = i => {
    const f = Number(i.formality) || 3;
    if (NEEDS_TAG[occasion] && ['top', 'bottom', 'full'].includes(i.slot) && !tagged(i)) {
      if (occasion !== 'Traditional or cultural') return false;
      if (i.slot !== 'bottom' && !TRADITIONAL.has(i.category)) return false;
    }
    if (f < lo - (i.slot === 'footwear' || i.slot === 'accessory' ? 1 : 0) || f > hi + (i.slot === 'accessory' ? 1 : 0)) return false;
    // An item that lists its occasions is only used for those occasions (shoes and accessories are more flexible).
    if ((i.occasions || []).length && !tagged(i) && !['footwear', 'accessory'].includes(i.slot)) return false;
    if (wc?.hot && (i.fabric === 'Wool' || (i.slot === 'outer' && !['Suit jacket', 'Blazer'].includes(i.category)))) return false;
    return true;
  };
  const pool = {};
  for (const s of ORDER) pool[s] = [];
  for (const i of usable) if (fits(i)) pool[i.slot].push(i);
  for (const i of locked) { pool[i.slot] = pool[i.slot].filter(x => x.id !== i.id); pool[i.slot].unshift(i); }

  const pick = slot => lockedSlots.has(slot) ? locked.filter(i => i.slot === slot) : pool[slot];

  // ---- Step 2: build ----
  const bases = [];
  const lockFull = locked.find(i => i.slot === 'full');
  const lockTop = locked.find(i => i.slot === 'top'), lockBottom = locked.find(i => i.slot === 'bottom');
  if (!lockTop && !lockBottom) for (const f of (lockFull ? [lockFull] : pool.full)) bases.push([f]);
  if (!lockFull) {
    const tops = lockTop ? [lockTop] : pool.top, bottoms = lockBottom ? [lockBottom] : pool.bottom;
    for (const t of tops) for (const b of bottoms) bases.push([t, b]);
  }
  const shoes = pick('footwear');
  let shortage = null;
  if (!bases.length) shortage = pool.full.length || pool.top.length ? (pool.bottom.length ? null : 'no clean bottoms (trousers, jeans…) suit this occasion') : 'no clean tops or full outfits suit this occasion';
  if (!bases.length && NEEDS_TAG[occasion]) shortage = NEEDS_TAG[occasion];
  if (!shortage && !shoes.length) shortage = 'no clean footwear suits this occasion';
  if (shortage && !bases.length) return { outfits: [], shortage, pool };

  const wantOuter = lockedSlots.has('outer') || (pool.outer.length && (wc?.cool || (lo >= 4 && !wc?.hot)));
  const formalAcc = lo >= 3;

  const candidates = [];
  const exclude = ctx.exclude || new Set();
  const disliked = new Set((ctx.feedback || []).filter(f => f.kind === 'dislike').map(f => f.key));
  for (const base of bases.slice(0, 400)) {
    for (const sh of (shoes.length ? shoes : [null]).slice(0, 25)) {
      const items = [...base];
      if (sh) items.push(sh);
      if (wantOuter) { const o = bestBy(pick('outer'), x => partialScore([...items, x], ctx, lo, hi, wc)); if (o) items.push(o); }
      // accessories: locked ones always; belt with trousers for formal; tie with a shirt at formality 4+
      const accLocked = locked.filter(i => i.slot === 'accessory');
      items.push(...accLocked);
      if (formalAcc && base.some(i => i.slot === 'bottom') && !accLocked.some(a => a.category === 'Belt')) {
        const belt = bestBy(pool.accessory.filter(a => a.category === 'Belt'), x => beltShoeMatch(x, sh));
        if (belt) items.push(belt);
      }
      if (lo >= 4 && base.some(i => i.category === 'Shirt') && !accLocked.some(a => a.category === 'Tie')) {
        const tie = bestBy(pool.accessory.filter(a => a.category === 'Tie'), x => partialScore([...items, x], ctx, lo, hi, wc));
        if (tie) items.push(tie);
      }
      const key = comboKey(items.map(i => i.id));
      if (disliked.has(key) || exclude.has(key)) continue;
      const scored = scoreOutfit(items, ctx, lo, hi, wc);
      candidates.push({ items: sortItems(items), key, ...scored });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return { outfits: candidates, shortage: shoes.length ? null : 'no clean footwear suits this occasion', pool };
}

// Top N with a different main item (full outfit or top) on each card.
export function pickDistinct(cands, n, skipMains = new Set()) {
  const out = [], used = new Set(skipMains);
  for (const c of cands) {
    const main = mainOf(c);
    if (used.has(main)) continue;
    used.add(main); out.push(c);
    if (out.length >= n) break;
  }
  return out;
}
export const mainOf = c => (c.items.find(i => i.slot === 'full') || c.items.find(i => i.slot === 'top') || c.items[0]).id;

function sortItems(items) { return items.slice().sort((a, b) => ORDER.indexOf(a.slot) - ORDER.indexOf(b.slot)); }
function bestBy(list, fn) { let best = null, bs = -Infinity; for (const x of list) { const s = fn(x); if (s > bs) { bs = s; best = x; } } return best; }
const mainColour = i => (i.colours || [])[0] || '';

function beltShoeMatch(belt, shoe) {
  if (!shoe) return 0;
  const b = mainColour(belt), s = mainColour(shoe);
  if ((BROWNS.has(b) && BROWNS.has(s)) || (BLACKS.has(b) && BLACKS.has(s))) return 2;
  return b === s ? 2 : 0;
}

function partialScore(items, ctx, lo, hi, wc) { return scoreOutfit(items, ctx, lo, hi, wc).score; }

export function scoreOutfit(items, ctx, lo, hi, wc) {
  const reasons = [];
  // Formality match (25)
  const fs = items.filter(i => i.slot !== 'accessory').map(i => Number(i.formality) || 3);
  const spread = Math.max(...fs) - Math.min(...fs);
  const outOfRange = fs.filter(f => f < lo || f > hi).length;
  let formality = spread <= 1 ? 25 : spread === 2 ? 12 : 0;
  formality = Math.max(0, formality - outOfRange * 6);
  if (formality >= 25) reasons.push('Formality matches');

  // Colour harmony (25)
  const mains = items.map(mainColour).filter(Boolean);
  const nonNeutral = new Set(mains.filter(c => !NEUTRALS.has(c)));
  let colour = nonNeutral.size <= 1 ? 25 : nonNeutral.size === 2 ? 18 : nonNeutral.size === 3 ? 6 : 0;
  const patterns = new Set(items.filter(i => i.slot !== 'accessory' && i.pattern && i.pattern !== 'Plain').map(i => i.pattern));
  if (patterns.size > 1) colour -= 10;
  const shoe = items.find(i => i.slot === 'footwear'), belt = items.find(i => i.category === 'Belt');
  if (lo >= 4 && shoe && belt && !beltShoeMatch(belt, shoe)) colour -= 8;
  colour = Math.max(0, colour);
  if (colour >= 25) reasons.push(nonNeutral.size ? `Colours work together` : 'Classic neutral colours');

  // Freshness (20)
  const days = ctx.repeatDays || 14;
  const recent = items.filter(i => i.lastWorn && dayDiff(i.lastWorn, ctx.today) < days);
  const fresh = Math.round(20 * (1 - recent.length / items.length));
  if (!recent.length) reasons.push(`None worn in ${days} days`);

  // Same-audience repeat (10)
  const baseIds = items.filter(i => ['full', 'top', 'bottom'].includes(i.slot)).map(i => i.id);
  const repeated = (ctx.logs || []).some(l => sameOccasion(l.occasion, ctx.occasion) && dayDiff(l.date, ctx.today) <= 60 &&
    baseIds.every(id => l.itemIds.includes(id)));
  const audience = repeated ? 0 : 10;
  if (repeated) reasons.push(`Worn for ${ctx.occasion} recently`);

  // Weather fit (10)
  let weather = 10;
  if (wc) {
    const want = wc.hot ? 'Hot' : wc.cool ? 'Cool' : 'Mild';
    const tagged = items.filter(i => (i.weather || []).length);
    const ok = tagged.filter(i => i.weather.includes(want)).length;
    weather = tagged.length ? Math.round(10 * ok / tagged.length) : 10;
    if (wc.rain && shoe && !(shoe.weather || []).includes('Rain-safe')) weather = Math.max(0, weather - 4);
    if (weather >= 9) reasons.push(wc.hot ? 'Good for the heat' : wc.cool ? 'Good for cooler weather' : 'Suits today’s weather');
  }

  // My taste (10)
  let taste = 5;
  const ids = new Set(items.map(i => i.id));
  for (const f of ctx.feedback || []) {
    const fIds = f.key.split('|');
    const overlap = fIds.filter(id => ids.has(id)).length;
    if (f.kind === 'like' && overlap >= 2) taste += 2;
    if (f.kind === 'dislike' && overlap >= Math.min(3, fIds.length)) taste -= 2;
  }
  taste = Math.max(0, Math.min(10, taste));
  if (taste >= 8) reasons.push('Like outfits you’ve liked');

  const score = formality + colour + fresh + audience + weather + taste;
  return { score, parts: { formality, colour, fresh, audience, weather, taste }, reasons };
}

// Alternatives for one slot of an outfit, best first.
export function alternatives(outfit, slot, ctx, id) {
  const [lo, hi] = rangeFor(ctx.occasion);
  const wc = weatherClass(ctx.weather);
  const current = id ? outfit.items.find(i => i.id === id) : outfit.items.find(i => i.slot === slot);
  const rest = outfit.items.filter(i => i !== current);
  const res = suggest({ ...ctx, locked: [] });
  const options = (res.pool[slot] || []).filter(i => !outfit.items.some(x => x.id === i.id) && !(slot === 'accessory' && current && i.category !== current.category));
  return options.map(o => {
    const items = sortItems([...rest, o]);
    return { items, key: comboKey(items.map(i => i.id)), ...scoreOutfit(items, ctx, lo, hi, wc) };
  }).sort((a, b) => b.score - a.score);
}
