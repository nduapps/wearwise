// WearWise — Phase 1: sign-in, install, add items with photo tools and tags, wardrobe grid, item detail.
import { db } from './db.js';
import { cloud } from './cloud.js';
import {
  loadImageFile, removeBackground, applyEdits, compress, detectColours,
  COLOURS, COLOUR_HEX, MAX_SAVE, THUMB
} from './image.js';

export const APP_VERSION = '1.0.1';

// ---------- Reference lists ----------
const CATEGORIES = [
  ['Shirt', 'top'], ['T-shirt', 'top'], ['Polo', 'top'], ['Native top', 'top'], ['Blouse', 'top'],
  ['Trousers', 'bottom'], ['Jeans', 'bottom'], ['Shorts', 'bottom'], ['Native trousers', 'bottom'], ['Skirt', 'bottom'],
  ['Kaftan', 'full'], ['Agbada', 'full'], ['Senator set', 'full'], ['Dress', 'full'], ['Native set', 'full'],
  ['Suit jacket', 'outer'], ['Blazer', 'outer'], ['Jacket', 'outer'], ['Sweater', 'outer'],
  ['Shoes', 'footwear'], ['Sandals', 'footwear'], ['Trainers', 'footwear'], ['Slippers', 'footwear'],
  ['Belt', 'accessory'], ['Tie', 'accessory'], ['Cap', 'accessory'], ['Watch', 'accessory'], ['Bag', 'accessory'], ['Other', 'accessory']
];
const SLOT_OF = Object.fromEntries(CATEGORIES);
const SLOTS = [['top', 'Tops'], ['bottom', 'Bottoms'], ['full', 'Full outfits'], ['outer', 'Outer layers'], ['footwear', 'Footwear'], ['accessory', 'Accessories']];
const FORMALITY = { 1: 'Very casual', 2: 'Casual', 3: 'Smart casual', 4: 'Business', 5: 'Formal / ceremonial' };
const OCCASIONS = ['Work', 'Clinic', 'Lecture', 'Church', 'Wedding / owambe', 'Conference', 'Meeting', 'Casual outing', 'Travel', 'Home', 'Exercise'];
const PATTERNS = ['Plain', 'Stripes', 'Checks', 'Print', 'Embroidered'];
const FABRICS = ['Cotton', 'Linen', 'Wool', 'Polyester', 'Lace', 'Ankara', 'Leather', 'Suede', 'Denim', 'Other'];
const WEATHER = ['Hot', 'Mild', 'Cool', 'Rain-safe'];
const STATUS = { clean: 'Clean', laundry: 'In laundry', tailor: 'At tailor', retired: 'Retired' };

// ---------- State ----------
const state = {
  items: [],
  thumbs: new Map(),     // photoKey -> object URL
  filters: { q: '', slot: 'all', colour: '', formality: '', status: 'active', sort: 'recent' },
  draft: null,
  installEvent: null
};
const $app = document.getElementById('app');
const $view = document.getElementById('view');

// ---------- Helpers ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
const fmtDate = d => d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
const naira = n => '₦' + Number(n).toLocaleString('en-GB', { maximumFractionDigits: 0 });
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent);
const pref = (k, d) => { try { const v = localStorage.getItem('ww_' + k); return v === null ? d : JSON.parse(v); } catch { return d; } };
const setPref = (k, v) => { try { localStorage.setItem('ww_' + k, JSON.stringify(v)); } catch {} };

function toast(msg, ms = 2600) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}

function confirmSheet(title, body, okLabel = 'Yes', danger = false) {
  return new Promise(resolve => {
    const el = document.createElement('div');
    el.className = 'sheet-wrap';
    el.innerHTML = `<div class="sheet" role="dialog" aria-modal="true">
      <h3>${esc(title)}</h3><p>${esc(body)}</p>
      <div class="row gap"><button class="btn ghost" data-a="no">Cancel</button>
      <button class="btn ${danger ? 'danger' : 'primary'}" data-a="yes">${esc(okLabel)}</button></div></div>`;
    el.addEventListener('click', e => {
      const a = e.target.dataset.a;
      if (a || e.target === el) { el.remove(); resolve(a === 'yes'); }
    });
    document.body.appendChild(el);
  });
}

async function thumbUrl(key) {
  if (!key) return '';
  if (state.thumbs.has(key)) return state.thumbs.get(key);
  const rec = await db.getPhoto(key);
  if (!rec) return '';
  const url = URL.createObjectURL(rec.thumb || rec.blob);
  state.thumbs.set(key, url);
  return url;
}
async function photoUrl(key) {
  const rec = key && await db.getPhoto(key);
  return rec ? URL.createObjectURL(rec.blob) : '';
}
function dropThumb(key) {
  if (state.thumbs.has(key)) { URL.revokeObjectURL(state.thumbs.get(key)); state.thumbs.delete(key); }
}

async function loadItems() {
  const all = await db.allItems();
  state.items = all.filter(i => !i.deleted);
}

async function saveItem(item) {
  item.updatedAt = new Date().toISOString();
  await db.putItem(item);
  cloud.pushItem(item);
  await loadItems();
  askPersistentStorage();
}

async function askPersistentStorage() {
  if (pref('persistAsked', false) || !navigator.storage?.persist) return;
  setPref('persistAsked', true);
  try { await navigator.storage.persist(); } catch {}
}

function itemName(item) {
  if (item.name) return item.name;
  if (!item.category) return 'Untagged item';
  const c = item.colours?.[0];
  return c ? `${cap(c)} ${item.category.toLowerCase()}` : item.category;
}

// ---------- Router ----------
const routes = {
  today: renderToday,
  wardrobe: renderWardrobe,
  add: renderAddStart,
  editor: renderEditor,
  item: renderItem,
  edit: renderEditExisting,
  calendar: () => renderComing('Calendar', 'Phase 2 adds wear logging and a month calendar showing what you wore each day.'),
  insights: () => renderComing('Insights', 'Phase 4 adds most and least worn items, idle clothes, gaps and cost per wear.'),
  settings: renderSettings
};

function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }

async function route() {
  const [name, arg] = (location.hash.replace(/^#\/?/, '') || 'today').split('/');
  const fn = routes[name] || renderToday;
  document.querySelectorAll('.tabbar a').forEach(a => a.classList.toggle('on', a.dataset.tab === (name === 'item' || name === 'edit' ? 'wardrobe' : name === 'editor' ? 'add' : name)));
  window.scrollTo(0, 0);
  try { await fn(arg); } catch (e) { console.error(e); $view.innerHTML = `<div class="card"><p>Something went wrong: ${esc(e.message)}</p></div>`; }
}
window.addEventListener('hashchange', route);

// ---------- Today ----------
async function renderToday() {
  const items = state.items;
  const active = items.filter(i => i.status !== 'retired');
  const toTag = items.filter(i => i.needsTagging).length;
  const laundry = items.filter(i => i.status === 'laundry').length;
  const hour = new Date().getHours();
  const greet = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const name = cloud.user?.name ? ', ' + esc(cloud.user.name.split(' ')[0]) : '';
  $view.innerHTML = `
    <section class="hero">
      <p class="muted small">${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}</p>
      <h1>${greet}${name}</h1>
    </section>
    ${installBanner()}
    <div class="stats">
      <a class="stat" href="#/wardrobe"><b>${active.length}</b><span>items</span></a>
      <a class="stat" href="#/wardrobe" data-quick="totag"><b>${toTag}</b><span>to tag</span></a>
      <a class="stat" href="#/wardrobe" data-quick="laundry"><b>${laundry}</b><span>in laundry</span></a>
    </div>
    <div class="card">
      <h2>Build your wardrobe</h2>
      <p class="muted">Photograph each item once. Outfit suggestions start in Phase 3, so the more you add now, the better they will be.</p>
      <div class="row gap wrap">
        <a class="btn primary" href="#/add">Add an item</a>
        <button class="btn ghost" id="bulkBtn">Add several photos</button>
      </div>
    </div>
    <div class="card soft">
      <h2>Coming next</h2>
      <ul class="plain">
        <li>Phase 2: log what you wear and see it on a calendar</li>
        <li>Phase 3: daily outfit suggestions by occasion and weather</li>
        <li>Phase 4: planner and insights</li>
      </ul>
    </div>`;
  $view.querySelectorAll('[data-quick]').forEach(a => a.addEventListener('click', () => {
    const q = a.dataset.quick;
    state.filters = { ...state.filters, slot: q === 'totag' ? 'totag' : 'all', status: q === 'laundry' ? 'laundry' : 'active' };
  }));
  document.getElementById('bulkBtn').onclick = () => pickFiles(true).then(bulkImport);
  bindInstall();
}

function installBanner() {
  if (isStandalone() || pref('installDismissed', false)) return '';
  if (state.installEvent) return `<div class="card banner"><div><b>Install WearWise</b><p class="small">Add it to your home screen so it opens like an app and works offline.</p></div><button class="btn primary sm" id="installBtn">Install</button></div>`;
  if (isIOS()) return `<div class="card banner"><div><b>Install WearWise</b><p class="small">In Safari, tap the Share button, then “Add to Home Screen”.</p></div><button class="btn ghost sm" id="installDismiss">OK</button></div>`;
  return '';
}
function bindInstall() {
  const b = document.getElementById('installBtn');
  if (b) b.onclick = async () => {
    state.installEvent.prompt();
    await state.installEvent.userChoice;
    state.installEvent = null;
    route();
  };
  const d = document.getElementById('installDismiss');
  if (d) d.onclick = () => { setPref('installDismissed', true); route(); };
}

// ---------- Wardrobe ----------
function filteredItems() {
  const f = state.filters;
  let list = state.items.slice();
  if (f.slot === 'totag') list = list.filter(i => i.needsTagging);
  else if (f.slot !== 'all') list = list.filter(i => i.slot === f.slot);
  if (f.status === 'active') list = list.filter(i => i.status !== 'retired');
  else if (f.status) list = list.filter(i => i.status === f.status);
  if (f.colour) list = list.filter(i => (i.colours || []).includes(f.colour));
  if (f.formality) list = list.filter(i => String(i.formality) === f.formality);
  if (f.q) {
    const q = f.q.toLowerCase();
    list = list.filter(i => [itemName(i), i.category, i.brand, ...(i.colours || []), ...(i.occasions || []), i.fabric, i.pattern]
      .filter(Boolean).join(' ').toLowerCase().includes(q));
  }
  const by = {
    recent: (a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''),
    most: (a, b) => (b.timesWorn || 0) - (a.timesWorn || 0),
    least: (a, b) => (a.timesWorn || 0) - (b.timesWorn || 0),
    last: (a, b) => (b.lastWorn || '').localeCompare(a.lastWorn || ''),
    name: (a, b) => itemName(a).localeCompare(itemName(b))
  };
  return list.sort(by[f.sort] || by.recent);
}

async function renderWardrobe() {
  const f = state.filters;
  const opt = (v, l, cur) => `<option value="${esc(v)}" ${String(cur) === String(v) ? 'selected' : ''}>${esc(l)}</option>`;
  const toTagCount = state.items.filter(i => i.needsTagging).length;
  $view.innerHTML = `
    <div class="title-row"><h1>Wardrobe</h1><a class="btn primary sm" href="#/add">+ Add</a></div>
    <input class="search" id="q" type="search" placeholder="Search name, colour, occasion…" value="${esc(f.q)}">
    <div class="chips scroll" id="slotChips">
      ${[['all', 'All'], ...SLOTS, ...(toTagCount ? [['totag', `To tag (${toTagCount})`]] : [])]
        .map(([v, l]) => `<button class="chip ${f.slot === v ? 'on' : ''}" data-v="${v}">${esc(l)}</button>`).join('')}
    </div>
    <div class="filters">
      <select id="fColour">${opt('', 'Any colour', f.colour)}${COLOURS.map(([n]) => opt(n, cap(n), f.colour)).join('')}</select>
      <select id="fForm">${opt('', 'Any formality', f.formality)}${Object.entries(FORMALITY).map(([k, v]) => opt(k, `${k} · ${v}`, f.formality)).join('')}</select>
      <select id="fStatus">${opt('active', 'In use', f.status)}${opt('', 'All incl. retired', f.status)}${Object.entries(STATUS).map(([k, v]) => opt(k, v, f.status)).join('')}</select>
      <select id="fSort">${opt('recent', 'Recently added', f.sort)}${opt('most', 'Most worn', f.sort)}${opt('least', 'Least worn', f.sort)}${opt('last', 'Last worn', f.sort)}${opt('name', 'Name A–Z', f.sort)}</select>
    </div>
    <div id="grid" class="grid"></div>`;
  const rerender = () => renderGrid();
  const q = document.getElementById('q');
  q.oninput = () => { f.q = q.value.trim(); rerender(); };
  document.getElementById('slotChips').onclick = e => {
    const v = e.target.dataset.v; if (!v) return;
    f.slot = v;
    document.querySelectorAll('#slotChips .chip').forEach(c => c.classList.toggle('on', c.dataset.v === v));
    rerender();
  };
  [['fColour', 'colour'], ['fForm', 'formality'], ['fStatus', 'status'], ['fSort', 'sort']].forEach(([id, k]) => {
    document.getElementById(id).onchange = e => { f[k] = e.target.value; rerender(); };
  });
  renderGrid();
}

async function renderGrid() {
  const grid = document.getElementById('grid');
  if (!grid) return;
  const list = filteredItems();
  if (!state.items.length) {
    grid.outerHTML = `<div class="empty" id="grid"><p>Your wardrobe is empty.</p><a class="btn primary" href="#/add">Add your first item</a></div>`;
    return;
  }
  if (!list.length) { grid.innerHTML = `<p class="muted center span">No items match these filters.</p>`; return; }
  grid.innerHTML = list.map(i => `
    <a class="tile ${i.status !== 'clean' ? 'dim' : ''}" href="#/item/${i.id}">
      <div class="ph" data-key="${esc(i.photoKey || '')}"></div>
      <div class="cap">${esc(itemName(i))}</div>
      ${i.needsTagging ? '<span class="badge warn">To tag</span>' : i.status !== 'clean' ? `<span class="badge">${esc(STATUS[i.status] || '')}</span>` : ''}
    </a>`).join('');
  for (const ph of grid.querySelectorAll('.ph')) {
    const url = await thumbUrl(ph.dataset.key);
    if (url) ph.style.backgroundImage = `url("${url}")`; else ph.classList.add('noimg');
  }
}

// ---------- Add: start ----------
function pickFiles(multiple, camera) {
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    if (multiple) input.multiple = true;
    if (camera) input.setAttribute('capture', 'environment');
    input.onchange = () => resolve(Array.from(input.files || []));
    input.click();
  });
}

async function renderAddStart() {
  $view.innerHTML = `
    <h1>Add an item</h1>
    <p class="muted">Lay the item flat or hang it against a plain wall, in good light.</p>
    <div class="bigbtns">
      <button class="big" id="camBtn"><span class="ico">📷</span>Take a photo</button>
      <button class="big" id="galBtn"><span class="ico">🖼️</span>Choose from gallery</button>
      <button class="big alt" id="bulkBtn"><span class="ico">🗂️</span>Add several photos<small>Saved to “To tag” so you can tag them later</small></button>
    </div>`;
  document.getElementById('camBtn').onclick = () => pickFiles(false, true).then(f => f[0] && startDraft(f[0]));
  document.getElementById('galBtn').onclick = () => pickFiles(false).then(f => f[0] && startDraft(f[0]));
  document.getElementById('bulkBtn').onclick = () => pickFiles(true).then(bulkImport);
}

function blankItem() {
  return {
    id: uid(), name: '', category: '', slot: '', formality: 3, occasions: [], colours: [], pattern: 'Plain', fabric: '',
    weather: [], status: 'clean', brand: '', purchaseDate: '', cost: null, timesWorn: 0, lastWorn: null,
    photoKey: '', hasCutout: false, needsTagging: false, deleted: false, createdAt: new Date().toISOString(), updatedAt: ''
  };
}

async function startDraft(file, existing) {
  toast('Opening photo…');
  const source = await loadImageFile(file);
  state.draft = {
    item: existing ? { ...existing } : blankItem(),
    isNew: !existing,
    source, cut: null, useCut: false, rotation: 0, crop: { top: 0, bottom: 0, left: 0, right: 0 },
    photoChanged: true, coloursTouched: !!existing, busy: false
  };
  go('#/editor');
  if (pref('autoBg', true) && pref('bgReady', false)) runBgRemoval();
}

async function bulkImport(files) {
  if (!files.length) return;
  let n = 0;
  toast(`Adding ${files.length} photo${files.length > 1 ? 's' : ''}…`, 60000);
  for (const file of files) {
    try {
      const src = await loadImageFile(file);
      const item = blankItem();
      item.needsTagging = true;
      item.colours = detectColours(src, false);
      item.photoKey = 'p_' + item.id;
      await db.putPhoto({ key: item.photoKey, blob: await compress(src, MAX_SAVE), thumb: await compress(src, THUMB) });
      await saveItem(item);
      n++;
    } catch (e) { console.error(e); }
  }
  toast(`${n} photo${n === 1 ? '' : 's'} added to “To tag”`);
  state.filters = { ...state.filters, slot: 'totag', status: 'active' };
  go('#/wardrobe');
}

// ---------- Editor (new item, or editing an existing one) ----------
function currentCanvas(d) {
  const base = d.useCut && d.cut ? d.cut : d.source;
  return applyEdits(base, d.rotation, d.crop);
}

async function runBgRemoval() {
  const d = state.draft;
  if (!d || !d.source || d.busy) return;
  if (d.cut) { d.useCut = true; d.crop = { top: 0, bottom: 0, left: 0, right: 0 }; refreshPreview(); return; }
  d.busy = true;
  updateBgUi('Removing background…');
  try {
    const firstTime = !pref('bgReady', false);
    d.cut = await removeBackground(d.source, (p) => {
      if (firstTime) updateBgUi(`Downloading background tool… ${Math.round(p * 100)}%`);
    });
    setPref('bgReady', true);
    if (state.draft === d) {
      d.useCut = true;
      d.crop = { top: 0, bottom: 0, left: 0, right: 0 };
    }
  } catch (e) {
    console.error(e);
    toast(navigator.onLine ? 'Background removal failed. The original photo will be used.' : 'You are offline. Background removal needs a one-time download first.', 4000);
  }
  d.busy = false;
  if (state.draft === d && location.hash.startsWith('#/editor')) { refreshPreview(); }
}

function updateBgUi(msg) {
  const el = document.getElementById('bgStatus');
  if (el) { el.textContent = msg; el.hidden = !msg; }
  const btn = document.getElementById('bgBtn');
  if (btn) btn.disabled = !!state.draft?.busy;
}

let previewTimer = null;
function refreshPreview() {
  const d = state.draft;
  const holder = document.getElementById('preview');
  if (!d || !holder) return;
  if (d.source) {
    const c = currentCanvas(d);
    c.className = 'preview-canvas' + (d.useCut && d.cut ? ' checker' : '');
    holder.replaceChildren(c);
    if (!d.coloursTouched) {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        d.item.colours = detectColours(c, d.useCut && !!d.cut);
        renderChipGroup('colours');
      }, 150);
    }
  }
  const bgBtn = document.getElementById('bgBtn');
  if (bgBtn) {
    bgBtn.textContent = d.useCut && d.cut ? 'Use original photo' : 'Remove background';
    bgBtn.disabled = d.busy;
  }
  updateBgUi(d.busy ? document.getElementById('bgStatus')?.textContent : (!pref('bgReady', false) && !(d.useCut && d.cut) ? 'First use downloads about 40 MB once. Wi-Fi recommended.' : ''));
}

function chipGroupHtml(key, options, multi) {
  const d = state.draft, val = d.item[key];
  return options.map(([v, l, sw]) => {
    const on = multi ? (val || []).includes(v) : String(val) === String(v);
    return `<button type="button" class="chip ${on ? 'on' : ''}" data-group="${key}" data-v="${esc(v)}">${sw ? `<i class="sw" style="background:${sw}"></i>` : ''}${esc(l)}</button>`;
  }).join('');
}
const GROUPS = {
  category: () => [CATEGORIES.map(([c]) => [c, c]), false],
  formality: () => [Object.entries(FORMALITY).map(([k, v]) => [k, `${k} ${v}`]), false],
  occasions: () => [OCCASIONS.concat(pref('customOccasions', [])).map(o => [o, o]), true],
  colours: () => [COLOURS.map(([n]) => [n, cap(n), COLOUR_HEX[n]]), true],
  pattern: () => [PATTERNS.map(p => [p, p]), false],
  fabric: () => [FABRICS.map(p => [p, p]), false],
  weather: () => [WEATHER.map(p => [p, p]), true],
  status: () => [Object.entries(STATUS).map(([k, v]) => [k, v]), false]
};
function renderChipGroup(key) {
  const el = document.querySelector(`.chips[data-for="${key}"]`);
  if (!el) return;
  const [opts, multi] = GROUPS[key]();
  el.innerHTML = chipGroupHtml(key, opts, multi);
}

async function renderEditor() {
  const d = state.draft;
  if (!d) { go('#/add'); return; }
  const it = d.item;
  $view.innerHTML = `
    <div class="title-row"><h1>${d.isNew ? 'New item' : 'Edit item'}</h1><button class="btn ghost sm" id="cancelBtn">Cancel</button></div>
    <div class="editor-photo">
      <div id="preview" class="preview"></div>
      <p id="bgStatus" class="small muted center" hidden></p>
      ${d.source ? `
      <div class="row gap wrap center">
        <button class="btn ghost sm" id="bgBtn">Remove background</button>
        <button class="btn ghost sm" id="rotL" aria-label="Rotate left">⟲</button>
        <button class="btn ghost sm" id="rotR" aria-label="Rotate right">⟳</button>
        <button class="btn ghost sm" id="cropBtn">Crop</button>
      </div>
      <div id="cropPanel" class="crop" hidden>
        ${['top', 'bottom', 'left', 'right'].map(s => `<label>${cap(s)}<input type="range" min="0" max="45" value="${Math.round(d.crop[s] * 100)}" data-side="${s}"></label>`).join('')}
        <button class="btn ghost sm" id="cropReset">Reset crop</button>
      </div>` : `
      <div class="row gap wrap center">
        <button class="btn ghost sm" id="editPhoto">Edit photo</button>
        <button class="btn ghost sm" id="replacePhoto">Replace photo</button>
      </div>`}
    </div>

    <form id="form" class="form" autocomplete="off">
      <label class="field">Name <span class="muted small">(optional — filled in for you if blank)</span>
        <input name="name" value="${esc(it.name)}" placeholder="e.g. Navy wool suit jacket"></label>

      <div class="field"><span>Category</span><div class="chips" data-for="category"></div></div>
      <div class="field"><span>Formality</span><div class="chips" data-for="formality"></div></div>
      <div class="field"><span>Occasions <span class="muted small">(choose all that apply)</span></span><div class="chips" data-for="occasions"></div>
        <button type="button" class="link small" id="addOcc">+ Add your own occasion</button></div>
      <div class="field"><span>Colours <span class="muted small">(detected from the photo — tap to correct; first chosen is the main colour)</span></span><div class="chips" data-for="colours"></div></div>
      <div class="field"><span>Pattern</span><div class="chips" data-for="pattern"></div></div>
      <div class="field"><span>Fabric</span><div class="chips" data-for="fabric"></div></div>
      <div class="field"><span>Weather</span><div class="chips" data-for="weather"></div></div>
      <div class="field"><span>Status</span><div class="chips" data-for="status"></div></div>

      <details class="more"><summary>More details (optional)</summary>
        <label class="field">Brand<input name="brand" value="${esc(it.brand)}"></label>
        <label class="field">Date bought<input name="purchaseDate" type="date" value="${esc(it.purchaseDate)}"></label>
        <label class="field">Cost (₦)<input name="cost" type="number" inputmode="numeric" min="0" step="1" value="${it.cost ?? ''}"></label>
      </details>

      <div class="savebar">
        <button type="submit" class="btn primary block" id="saveBtn">Save item</button>
        ${d.isNew ? '<button type="button" class="btn ghost block" id="saveNext">Save and add another</button>' : ''}
      </div>
    </form>`;

  Object.keys(GROUPS).forEach(renderChipGroup);

  // existing photo preview
  if (!d.source) {
    const url = await photoUrl(it.photoKey);
    document.getElementById('preview').innerHTML = url ? `<img class="preview-canvas" src="${url}" alt="">` : '<div class="noimg big-ph"></div>';
    document.getElementById('editPhoto').onclick = async () => {
      const rec = await db.getPhoto(it.photoKey);
      if (!rec) { toast('No photo saved for this item.'); return; }
      d.source = await loadImageFile(rec.blob);
      d.photoChanged = true;
      renderEditor();
    };
    document.getElementById('replacePhoto').onclick = () => pickFiles(false).then(async f => {
      if (!f[0]) return;
      d.source = await loadImageFile(f[0]); d.cut = null; d.useCut = false; d.photoChanged = true; d.coloursTouched = false;
      renderEditor();
      if (pref('autoBg', true) && pref('bgReady', false)) runBgRemoval();
    });
  } else {
    refreshPreview();
    document.getElementById('bgBtn').onclick = () => {
      if (d.useCut && d.cut) { d.useCut = false; refreshPreview(); } else runBgRemoval();
    };
    document.getElementById('rotL').onclick = () => { d.rotation -= 90; refreshPreview(); };
    document.getElementById('rotR').onclick = () => { d.rotation += 90; refreshPreview(); };
    document.getElementById('cropBtn').onclick = () => { const p = document.getElementById('cropPanel'); p.hidden = !p.hidden; };
    document.querySelectorAll('#cropPanel input').forEach(r => r.oninput = () => {
      d.crop[r.dataset.side] = Number(r.value) / 100;
      const opp = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' }[r.dataset.side];
      if (d.crop[r.dataset.side] + d.crop[opp] > 0.85) d.crop[r.dataset.side] = 0.85 - d.crop[opp];
      refreshPreview();
    });
    document.getElementById('cropReset').onclick = () => {
      d.crop = { top: 0, bottom: 0, left: 0, right: 0 };
      document.querySelectorAll('#cropPanel input').forEach(r => r.value = 0);
      refreshPreview();
    };
    if (d.busy) updateBgUi('Removing background…');
  }

  // chips
  document.getElementById('form').addEventListener('click', e => {
    const b = e.target.closest('.chip[data-group]');
    if (!b) return;
    const key = b.dataset.group, v = b.dataset.v;
    const [, multi] = GROUPS[key]();
    if (multi) {
      const arr = it[key] || (it[key] = []);
      const i = arr.indexOf(v);
      if (i >= 0) arr.splice(i, 1); else arr.push(v);
      if (key === 'colours') d.coloursTouched = true;
    } else {
      if (key === 'formality') d.formalityTouched = true;
      it[key] = key === 'formality' ? Number(v) : (String(it[key]) === v && key !== 'status' ? '' : v);
      if (key === 'category') {
        it.slot = SLOT_OF[it.category] || '';
        suggestDefaults(it, d);
      }
    }
    renderChipGroup(key);
    if (key === 'category') { renderChipGroup('formality'); renderChipGroup('occasions'); renderChipGroup('weather'); }
  });

  document.getElementById('addOcc').onclick = () => {
    const name = window.prompt('New occasion name');
    if (!name || !name.trim()) return;
    const list = pref('customOccasions', []);
    if (!list.includes(name.trim()) && !OCCASIONS.includes(name.trim())) { list.push(name.trim()); setPref('customOccasions', list); }
    (it.occasions ||= []).push(name.trim());
    renderChipGroup('occasions');
  };

  document.getElementById('cancelBtn').onclick = async () => {
    if (d.isNew && !(await confirmSheet('Discard this item?', 'The photo and tags will not be saved.', 'Discard', true))) return;
    const back = d.isNew ? '#/add' : `#/item/${it.id}`;
    state.draft = null;
    go(back);
  };

  const form = document.getElementById('form');
  const doSave = async (next) => {
    if (d.busy) { toast('Please wait for background removal to finish.'); return; }
    if (!it.category) { toast('Choose a category first.'); document.querySelector('[data-for="category"]').scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
    const fd = new FormData(form);
    it.name = (fd.get('name') || '').trim();
    it.brand = (fd.get('brand') || '').trim();
    it.purchaseDate = fd.get('purchaseDate') || '';
    const cost = fd.get('cost');
    it.cost = cost === '' || cost === null ? null : Math.max(0, Number(cost));
    it.needsTagging = false;
    document.getElementById('saveBtn').disabled = true;
    try {
      if (d.photoChanged && d.source) {
        const final = currentCanvas(d);
        const key = it.photoKey || 'p_' + it.id;
        await db.putPhoto({ key, blob: await compress(final, MAX_SAVE), thumb: await compress(final, THUMB) });
        dropThumb(key);
        it.photoKey = key;
        it.hasCutout = !!(d.useCut && d.cut);
      }
      await saveItem(it);
      toast(d.isNew ? 'Item saved' : 'Changes saved');
      state.draft = null;
      if (next) pickFiles(false, true).then(f => f[0] ? startDraft(f[0]) : go('#/add'));
      else go(d.isNew ? '#/wardrobe' : `#/item/${it.id}`);
    } catch (e) {
      console.error(e);
      toast('Could not save: ' + e.message, 4000);
      document.getElementById('saveBtn').disabled = false;
    }
  };
  form.onsubmit = e => { e.preventDefault(); doSave(false); };
  const sn = document.getElementById('saveNext');
  if (sn) sn.onclick = () => doSave(true);
}

// Sensible starting tags when a category is chosen (only fills empty fields).
function suggestDefaults(it, d) {
  const formalByCat = { Agbada: 5, 'Suit jacket': 5, Tie: 4, Blazer: 4, Shoes: 4, Shirt: 3, 'Senator set': 4, Kaftan: 4, 'Native set': 4, 'Native top': 4, 'Native trousers': 4, Trousers: 3, Belt: 3, Watch: 3, Dress: 3, Skirt: 3, Blouse: 3, Polo: 2, Jeans: 2, 'T-shirt': 2, Trainers: 2, Sandals: 2, Sweater: 2, Jacket: 2, Cap: 1, Shorts: 1, Slippers: 1 };
  if (!d.formalityTouched && formalByCat[it.category]) it.formality = formalByCat[it.category];
  if (!(it.weather || []).length) {
    if (['Suit jacket', 'Blazer', 'Jacket', 'Sweater'].includes(it.category)) it.weather = ['Mild', 'Cool'];
    else if (['Shorts', 'T-shirt', 'Sandals', 'Slippers'].includes(it.category)) it.weather = ['Hot'];
    else it.weather = ['Hot', 'Mild'];
  }
}

// ---------- Edit existing ----------
async function renderEditExisting(id) {
  const item = await db.getItem(id);
  if (!item || item.deleted) { go('#/wardrobe'); return; }
  if (!state.draft || state.draft.item.id !== id) {
    state.draft = { item: { ...item, occasions: [...(item.occasions || [])], colours: [...(item.colours || [])], weather: [...(item.weather || [])] },
      isNew: false, source: null, cut: null, useCut: false, rotation: 0, crop: { top: 0, bottom: 0, left: 0, right: 0 },
      photoChanged: false, coloursTouched: true, formalityTouched: true, busy: false };
  }
  history.replaceState(null, '', '#/editor');
  renderEditor();
}

// ---------- Item detail ----------
async function renderItem(id) {
  const it = state.items.find(i => i.id === id) || await db.getItem(id);
  if (!it || it.deleted) { go('#/wardrobe'); return; }
  const url = await photoUrl(it.photoKey);
  const tags = (arr) => (arr || []).map(t => `<span class="tag">${esc(t)}</span>`).join('') || '<span class="muted">—</span>';
  const cpw = it.cost && it.timesWorn ? naira(Math.round(it.cost / it.timesWorn)) : '—';
  $view.innerHTML = `
    <div class="title-row"><a class="back" href="#/wardrobe">‹ Wardrobe</a></div>
    <div class="detail-photo ${it.hasCutout ? 'checker' : ''}">${url ? `<img src="${url}" alt="">` : '<div class="noimg big-ph"></div>'}</div>
    <h1 class="mt">${esc(itemName(it))}</h1>
    ${it.needsTagging ? '<p class="badge warn inline">Needs tagging</p>' : ''}
    <div class="statrow">
      <div><b>${it.timesWorn || 0}</b><span>times worn</span></div>
      <div><b>${fmtDate(it.lastWorn)}</b><span>last worn</span></div>
      <div><b>${cpw}</b><span>cost per wear</span></div>
    </div>
    <dl class="facts">
      <dt>Category</dt><dd>${esc(it.category || '—')}</dd>
      <dt>Formality</dt><dd>${it.formality ? `${it.formality} · ${FORMALITY[it.formality]}` : '—'}</dd>
      <dt>Status</dt><dd>${esc(STATUS[it.status] || '—')}</dd>
      <dt>Colours</dt><dd>${(it.colours || []).map(c => `<span class="tag"><i class="sw" style="background:${COLOUR_HEX[c] || '#ccc'}"></i>${esc(cap(c))}</span>`).join('') || '—'}</dd>
      <dt>Occasions</dt><dd>${tags(it.occasions)}</dd>
      <dt>Pattern</dt><dd>${esc(it.pattern || '—')}</dd>
      <dt>Fabric</dt><dd>${esc(it.fabric || '—')}</dd>
      <dt>Weather</dt><dd>${tags(it.weather)}</dd>
      ${it.brand ? `<dt>Brand</dt><dd>${esc(it.brand)}</dd>` : ''}
      ${it.purchaseDate ? `<dt>Bought</dt><dd>${fmtDate(it.purchaseDate)}</dd>` : ''}
      ${it.cost != null ? `<dt>Cost</dt><dd>${naira(it.cost)}</dd>` : ''}
      <dt>Added</dt><dd>${fmtDate(it.createdAt)}</dd>
    </dl>
    <div class="actions">
      <a class="btn primary" href="#/edit/${it.id}">${it.needsTagging ? 'Tag this item' : 'Edit'}</a>
      ${it.status === 'laundry' || it.status === 'tailor'
        ? '<button class="btn ghost" id="cleanBtn">Mark as clean</button>'
        : it.status !== 'retired' ? '<button class="btn ghost" id="laundryBtn">Send to laundry</button>' : ''}
      <button class="btn ghost" id="retireBtn">${it.status === 'retired' ? 'Bring back into use' : 'Retire item'}</button>
      <button class="btn danger-ghost" id="deleteBtn">Delete</button>
    </div>
    <div class="card soft"><h2>Wear history</h2><p class="muted small">Wear logging starts in Phase 2.</p></div>`;

  const setStatus = async (s, msg) => { it.status = s; await saveItem(it); toast(msg); renderItem(id); };
  document.getElementById('cleanBtn')?.addEventListener('click', () => setStatus('clean', 'Marked as clean'));
  document.getElementById('laundryBtn')?.addEventListener('click', () => setStatus('laundry', 'Sent to laundry'));
  document.getElementById('retireBtn').onclick = async () => {
    if (it.status === 'retired') return setStatus('clean', 'Back in use');
    if (await confirmSheet('Retire this item?', 'It leaves your wardrobe and suggestions, but its history is kept. You can bring it back later.', 'Retire')) setStatus('retired', 'Item retired');
  };
  document.getElementById('deleteBtn').onclick = async () => {
    if (!(await confirmSheet('Delete this item?', 'The photo and all its details will be removed for good. To keep its history, retire it instead.', 'Delete', true))) return;
    if (it.photoKey) { await db.deletePhoto(it.photoKey); dropThumb(it.photoKey); }
    const tomb = { id: it.id, deleted: true, updatedAt: new Date().toISOString() };
    await db.putItem(tomb);
    cloud.pushItem(tomb);
    await loadItems();
    toast('Item deleted');
    go('#/wardrobe');
  };
}

// ---------- Placeholder tabs ----------
function renderComing(title, text) {
  $view.innerHTML = `<h1>${esc(title)}</h1><div class="card soft"><p>${esc(text)}</p></div>`;
}

// ---------- Settings ----------
async function renderSettings() {
  let storage = '';
  if (navigator.storage?.estimate) {
    try {
      const { usage } = await navigator.storage.estimate();
      const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
      storage = `${(usage / 1048576).toFixed(1)} MB used · ${persisted ? 'protected from automatic clearing' : 'not yet protected'}`;
    } catch {}
  }
  const u = cloud.user;
  $view.innerHTML = `
    <h1>Settings</h1>
    <div class="card">
      <h2>Account and sync</h2>
      ${!cloud.configured ? '<p class="muted small">Cloud sync is not set up. Everything is saved on this phone only.</p>'
        : u ? `<p>Signed in as <b>${esc(u.name || u.email)}</b><br><span class="muted small">${esc(u.email)}</span></p>
               <p class="muted small">Item details sync to your account. Photos stay on this phone.</p>
               <div class="row gap wrap"><button class="btn ghost sm" id="syncBtn">Sync now</button><button class="btn ghost sm" id="outBtn">Sign out</button></div>`
        : `<p class="muted small">Sign in with Google to keep your item details safe if you change phones.</p>
           <button class="btn primary sm" id="inBtn">Sign in with Google</button>`}
    </div>
    <div class="card">
      <h2>Photos</h2>
      <label class="toggle"><input type="checkbox" id="autoBg" ${pref('autoBg', true) ? 'checked' : ''}> Remove backgrounds automatically</label>
      <p class="muted small">${pref('bgReady', false) ? 'Background tool is downloaded and works offline.' : 'The background tool downloads once (about 40 MB) the first time you use it.'}</p>
      ${!pref('bgReady', false) ? '<button class="btn ghost sm" id="dlBg">Download it now (Wi-Fi)</button>' : ''}
    </div>
    <div class="card">
      <h2>App</h2>
      ${!isStandalone() && state.installEvent ? '<button class="btn primary sm" id="installBtn">Install on home screen</button>' : ''}
      ${!isStandalone() && !state.installEvent && isIOS() ? '<p class="small">To install: tap Share in Safari, then “Add to Home Screen”.</p>' : ''}
      ${isStandalone() ? '<p class="small">Installed on this device.</p>' : ''}
      <p class="small">${state.items.length} items${storage ? ' · ' + storage : ''}</p>
      <p class="small muted">WearWise version ${APP_VERSION} · Phase 1</p>
    </div>`;
  document.getElementById('autoBg').onchange = e => setPref('autoBg', e.target.checked);
  document.getElementById('inBtn')?.addEventListener('click', async () => {
    try { await cloud.signIn(); } catch (e) { toast(e.message, 4000); }
  });
  document.getElementById('outBtn')?.addEventListener('click', async () => {
    if (await confirmSheet('Sign out?', 'Your wardrobe stays on this phone.', 'Sign out')) { setPref('skipSignIn', true); await cloud.signOut(); renderSettings(); }
  });
  document.getElementById('syncBtn')?.addEventListener('click', () => syncNow(true));
  document.getElementById('dlBg')?.addEventListener('click', async e => {
    const btn = e.target; btn.disabled = true; btn.textContent = 'Downloading…';
    try {
      const c = document.createElement('canvas'); c.width = c.height = 64;
      const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 64, 64); ctx.fillStyle = '#123'; ctx.fillRect(16, 16, 32, 32);
      await removeBackground(c, p => { btn.textContent = `Downloading… ${Math.round(p * 100)}%`; });
      setPref('bgReady', true); toast('Background tool ready'); renderSettings();
    } catch (err) { console.error(err); toast('Download failed. Try again on Wi-Fi.', 4000); btn.disabled = false; btn.textContent = 'Download it now (Wi-Fi)'; }
  });
  bindInstall();
}

// ---------- Sync ----------
async function syncNow(manual) {
  if (!cloud.user) return;
  try {
    if (manual) toast('Syncing…');
    const remote = await cloud.pullItems();
    const local = await db.allItems();
    const localMap = new Map(local.map(i => [i.id, i]));
    const remoteMap = new Map(remote.map(i => [i.id, i]));
    for (const r of remote) {
      const l = localMap.get(r.id);
      if (!l || (r.updatedAt || '') > (l.updatedAt || '')) await db.putItem(r);
    }
    for (const l of local) {
      const r = remoteMap.get(l.id);
      if (!r || (l.updatedAt || '') > (r.updatedAt || '')) cloud.pushItem(l);
    }
    await loadItems();
    if (manual) toast('Sync complete');
    route();
  } catch (e) {
    console.warn(e);
    if (manual) toast('Sync failed. Check your connection.', 4000);
  }
}

// ---------- Sign-in gate ----------
function renderSignIn() {
  $app.classList.add('gate');
  $view.innerHTML = `
    <div class="signin">
      <img src="icons/icon-192.png" alt="" width="88" height="88">
      <h1>WearWise</h1>
      <p class="muted">Your wardrobe, outfit ideas and what you wore — in one place.</p>
      <button class="btn primary block" id="gIn">Sign in with Google</button>
      <button class="btn ghost block" id="skip">Continue without signing in</button>
      <p class="small muted">Signing in keeps your item details safe if you change phones. Photos stay on this phone.</p>
    </div>`;
  document.getElementById('gIn').onclick = async () => { try { await cloud.signIn(); } catch (e) { toast(e.message, 4000); } };
  document.getElementById('skip').onclick = () => { setPref('skipSignIn', true); enterApp(); };
}

function enterApp() {
  $app.classList.remove('gate');
  route();
}

// ---------- Start ----------
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  state.installEvent = e;
  const h = location.hash;
  if (!h || h === '#/today' || h === '#/settings') route();
});
window.addEventListener('appinstalled', () => { state.installEvent = null; toast('WearWise installed'); });

if ('serviceWorker' in navigator) {
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloaded || state.draft) return;
    reloaded = true;
    location.reload();
  });
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW', e)));
}

document.getElementById('ver').textContent = 'v' + APP_VERSION;

(async function start() {
  await loadItems();
  if (!cloud.configured) { enterApp(); return; }
  let first = true;
  cloud.onChange(user => {
    if (user) {
      setPref('skipSignIn', false);
      if (first || $app.classList.contains('gate')) enterApp();
      syncNow(false);
    } else if (!pref('skipSignIn', false)) {
      renderSignIn();
    } else if (first) {
      enterApp();
    } else {
      route();
    }
    first = false;
  });
  cloud.init();
  // If Firebase is slow or offline, don't keep the user waiting.
  setTimeout(() => { if (first) { first = false; enterApp(); } }, 4000);
})();
