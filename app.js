// WearWise — Phase 1: wardrobe. Phase 2: wear logging, calendar, wear counts, laundry, reminder. Phase 3: weather, suggestions, builder. Phase 4: planner, trips, insights.
import { db } from './db.js';
import { cloud } from './cloud.js';
import {
  loadImageFile, removeBackground, applyEdits, compress, detectColours,
  COLOURS, COLOUR_HEX, MAX_SAVE, THUMB
} from './image.js';
import { suggest, pickDistinct, mainOf, alternatives, comboKey, OPTION_LIST, SAME_AS } from './suggest.js';

export const APP_VERSION = '4.2.0';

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
// The fixed list up to version 4.1.0. People who used it keep these options.
const OLD_OCCASIONS = ['Work', 'Clinic', 'Lecture', 'Church', 'Wedding / owambe', 'Conference', 'Meeting', 'Casual outing', 'Travel', 'Home', 'Exercise'];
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
  logs: [],
  logDraft: null,
  calMonth: null,
  outfits: [],
  feedback: [],
  sugg: null,
  builder: null,
  plans: [],
  trips: [],
  installEvent: null
};
const $app = document.getElementById('app');
const $view = document.getElementById('view');

// ---------- Helpers ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
const fmtDate = d => d ? (/^\d{4}-\d\d-\d\d$/.test(d) ? parseDay(d) : new Date(d)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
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

// ---------- Outfit options (what the person dresses for) ----------
// Saved as { on: names in order, custom: own names, updatedAt, moved }. Null until the first question is answered or skipped.
const START_OPTIONS = OPTION_LIST.filter(o => o.start).map(o => o.name);
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
const isListed = name => OPTION_LIST.some(o => o.name === name);
const optionsOn = () => pref('options', null)?.on || START_OPTIONS;
const customOptions = () => pref('options', null)?.custom || [];
// Options to offer on a form: the ones switched on, plus any already used on this record so nothing saved is hidden.
const optionsWith = (...used) => [...new Set([...optionsOn(), ...used.flat().filter(Boolean)])];

function saveOptions(on, custom, extra = {}) {
  const rec = { id: 'options', on: [...on], custom: [...custom], updatedAt: new Date().toISOString(), ...extra };
  setPref('options', rec);
  cloud.pushDoc('settings', rec);
  state.sugg = null;
}
// Adds a person's own option, or switches on a matching one that already exists. Returns its proper name.
function addOption(text) {
  const name = text.trim().replace(/\s+/g, ' ').slice(0, 40);
  if (!name) return '';
  const on = optionsOn(), custom = customOptions();
  const known = [...on, ...custom, ...OPTION_LIST.map(o => o.name)].find(n => sameName(n, name));
  const final = known || name;
  saveOptions(on.includes(final) ? on : [...on, final], isListed(final) || custom.includes(final) ? custom : [...custom, final]);
  return final;
}
const hasRecords = () => !!(state.items.length || state.logs.length || state.outfits.length || state.plans.length || state.trips.length);

// People who used an earlier version keep the options they had, in the same order.
function moveOldOptions() {
  const on = [...new Set([...OLD_OCCASIONS, ...pref('customOccasions', [])])];
  saveOptions(on, on.filter(n => !isListed(n)), { moved: true });
}
function checkOldOptions() {
  if (pref('options', null) || pref('newUser', false)) return;
  let used = hasRecords();
  try { used = used || Object.keys(localStorage).some(k => k.startsWith('ww_') && k !== 'ww_bgReady'); } catch {}
  if (used) moveOldOptions(); else setPref('newUser', true);
}

// Newest choice wins between phones. Two phones that both came from an old version keep each other's own options.
async function syncOptions() {
  const remote = (await cloud.pullCol('settings')).find(r => r.id === 'options' && Array.isArray(r.on) && r.on.length);
  const local = pref('options', null);
  if (remote && local?.moved && remote.moved) {
    const add = (a, b) => [...new Set([...(a || []), ...(b || [])])];
    const on = add(remote.on, local.on), custom = add(remote.custom, local.custom);
    if (on.length !== remote.on.length) saveOptions(on, custom, { moved: true }); else setPref('options', remote);
  } else if (remote && (!local || local.moved || (!remote.moved && remote.updatedAt > local.updatedAt))) {
    setPref('options', { ...remote, custom: [...new Set([...(remote.custom || []), ...(local?.moved ? local.custom : [])])] });
  }
  else if (local && (!remote || remote.updatedAt !== local.updatedAt)) cloud.pushDoc('settings', local);
}

let askingOptions = false;
function askOptions() {
  if (askingOptions || pref('options', null) || $app.classList.contains('gate') || !['', '#/today'].includes(location.hash)) return;
  askingOptions = true;
  const chosen = new Set(START_OPTIONS);
  const el = document.createElement('div');
  el.className = 'sheet-wrap';
  el.innerHTML = `<div class="sheet tall" role="dialog" aria-modal="true" aria-labelledby="askTitle">
    <h3 id="askTitle">What do you dress for?</h3>
    <p class="small muted">Tap to switch on what fits you and switch off the rest. You can change this later in Settings and add your own.</p>
    <div class="chips" id="askChips">${OPTION_LIST.map(o => `<button type="button" class="chip ${o.start ? 'on' : ''}" aria-pressed="${!!o.start}" data-opt="${esc(o.name)}">${esc(o.name)}</button>`).join('')}</div>
    <div class="row gap"><button class="btn ghost" data-a="skip">Skip</button><button class="btn primary" data-a="done">Done</button></div></div>`;
  el.addEventListener('click', e => {
    const chip = e.target.closest('[data-opt]');
    if (chip) {
      const n = chip.dataset.opt, on = !chosen.has(n);
      if (on) chosen.add(n); else chosen.delete(n);
      chip.classList.toggle('on', on); chip.setAttribute('aria-pressed', on);
      return;
    }
    const a = e.target.dataset.a;
    if (!a) return;
    if (a === 'done' && !chosen.size) { toast('Choose at least one.'); return; }
    saveOptions(a === 'done' ? OPTION_LIST.map(o => o.name).filter(n => chosen.has(n)) : START_OPTIONS, []);
    askingOptions = false; el.remove(); route();
  });
  document.body.appendChild(el);
}
// Called when it is known whether an account already holds this person's options.
function settleOptions() {
  if (pref('options', null)) return;
  const used = [...state.items, ...state.outfits].flatMap(x => x.occasions || []).concat([...state.logs, ...state.plans].map(x => x.occasion || ''));
  if (used.some(n => OLD_OCCASIONS.includes(n) && !isListed(n))) moveOldOptions(); else askOptions();
}

function renderOptions() {
  const on = optionsOn(), custom = customOptions();
  // Hide a listed option while the older name for the same thing is switched on.
  const off = [...OPTION_LIST.map(o => o.name).filter(n => !on.some(x => SAME_AS[x] === n)), ...custom].filter(n => !on.includes(n));
  const hint = n => OPTION_LIST.find(o => o.name === n)?.hint;
  const label = n => `<label class="toggle grow"><input type="checkbox" data-name="${esc(n)}" ${on.includes(n) ? 'checked' : ''}><span>${esc(n)}${hint(n) ? `<small class="muted">${esc(hint(n))}</small>` : ''}</span></label>`;
  const del = n => custom.includes(n) ? `<button class="ico-btn" data-del="${esc(n)}" aria-label="Remove ${esc(n)}">×</button>` : '';
  $view.innerHTML = `
    <div class="title-row"><a class="back" href="#/settings">‹ Settings</a><a class="btn ghost sm" href="#/today">Today</a></div>
    <h1>What I dress for</h1>
    <p class="muted small">WearWise suggests outfits for the options you switch on. Switching one off keeps everything saved under it.</p>
    <div class="card"><h2>On</h2><div class="optrows">${on.map((n, i) => `<div class="optrow">${label(n)}${del(n)}
      <button class="ico-btn" data-up="${i}" aria-label="Move ${esc(n)} up" ${i ? '' : 'disabled'}>↑</button>
      <button class="ico-btn" data-down="${i}" aria-label="Move ${esc(n)} down" ${i < on.length - 1 ? '' : 'disabled'}>↓</button></div>`).join('')}</div></div>
    ${off.length ? `<div class="card soft"><h2>Off</h2><div class="optrows">${off.map(n => `<div class="optrow">${label(n)}${del(n)}</div>`).join('')}</div></div>` : ''}
    <form class="card" id="optForm" autocomplete="off"><h2>Add your own</h2>
      <div class="row gap"><input class="search nomargin" id="optNew" maxlength="40" placeholder="e.g. Clinic, Lecture, Choir" aria-label="Name of your own option"><button class="btn ghost sm" type="submit">Add</button></div></form>`;
  const redraw = () => { const y = window.scrollY; renderOptions(); window.scrollTo(0, y); };
  $view.querySelectorAll('[data-name]').forEach(c => c.onchange = () => {
    const n = c.dataset.name;
    if (!c.checked && on.length === 1) { c.checked = true; toast('Keep at least one switched on.'); return; }
    saveOptions(c.checked ? [...on, n] : on.filter(x => x !== n), custom);
    redraw();
  });
  const move = (i, j) => { const list = [...on]; [list[i], list[j]] = [list[j], list[i]]; saveOptions(list, custom); redraw(); };
  $view.querySelectorAll('[data-up]').forEach(b => b.onclick = () => move(Number(b.dataset.up), Number(b.dataset.up) - 1));
  $view.querySelectorAll('[data-down]').forEach(b => b.onclick = () => move(Number(b.dataset.down), Number(b.dataset.down) + 1));
  $view.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
    const n = b.dataset.del;
    if (on.length === 1 && on[0] === n) { toast('Keep at least one switched on.'); return; }
    if (!(await confirmSheet(`Remove “${n}”?`, 'It leaves your list. Clothes and outfits saved under it are kept.', 'Remove'))) return;
    saveOptions(on.filter(x => x !== n), custom.filter(x => x !== n)); redraw();
  });
  document.getElementById('optForm').onsubmit = e => {
    e.preventDefault();
    const name = addOption(document.getElementById('optNew').value);
    if (!name) { toast('Type a name first.'); return; }
    toast(`${name} is on`); redraw();
  };
}

async function loadItems() {
  state.sugg = null;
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
  calendar: renderCalendar,
  day: renderDay,
  log: renderLog,
  builder: renderBuilder,
  outfits: renderOutfits,
  insights: renderInsights,
  planner: renderPlanner,
  plan: renderPlan,
  trips: renderTrips,
  trip: renderTrip,
  settings: renderSettings,
  options: renderOptions
};

function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }

async function route() {
  const [name, ...args] = (location.hash.replace(/^#\/?/, '') || 'today').split('/');
  const fn = routes[name] || renderToday;
  document.querySelectorAll('.tabbar a').forEach(a => a.classList.toggle('on', a.dataset.tab === ({ item: 'wardrobe', edit: 'wardrobe', editor: 'add', day: 'calendar', log: 'today', builder: 'today', outfits: 'today', planner: 'calendar', plan: 'calendar', trips: 'calendar', trip: 'calendar', options: '' }[name] || name)));
  window.scrollTo(0, 0);
  try { await fn(...args); } catch (e) { console.error(e); $view.innerHTML = `<div class="card"><p>Something went wrong: ${esc(e.message)}</p></div>`; }
}
window.addEventListener('hashchange', route);

// ---------- Today ----------
async function renderToday() {
  const items = state.items;
  const active = items.filter(i => i.status !== 'retired');
  const toTag = items.filter(i => i.needsTagging).length;
  const laundryItems = items.filter(i => i.status === 'laundry');
  const hour = new Date().getHours();
  const greet = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const name = cloud.user?.name ? ', ' + esc(cloud.user.name.split(' ')[0]) : '';
  const today = todayStr();
  const todays = logsOn(today);
  $view.innerHTML = `
    <section class="hero">
      <p class="muted small">${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}</p>
      <h1>${greet}${name}</h1>
      <p class="small wx" id="wxLine">${wxLineHtml()}</p>
    </section>
    ${installBanner()}
    ${reminderDue() ? `<div class="card banner"><div><b>Log today’s outfit</b><p class="small">You haven’t recorded what you wore today.</p></div><a class="btn primary sm" href="#/log/new/${today}">Log now</a></div>` : ''}
    ${plannedTodayHtml()}
    <div id="suggestBox"></div>
    <div class="card">
      <div class="title-row"><h2>Today’s outfit</h2>${todays.length ? `<a class="small" href="#/day/${today}">View day</a>` : ''}</div>
      ${todays.length ? todays.map(logSummaryHtml).join('') : '<p class="muted">Nothing logged yet today.</p>'}
      <a class="btn ${todays.length ? 'ghost' : 'primary'} block" href="#/log/new/${today}">${todays.length ? 'Log another outfit today' : 'Log what I’m wearing'}</a>
    </div>
    ${laundryItems.length ? `<div class="card">
      <h2>In laundry (${laundryItems.length})</h2>
      <div class="minirow">${laundryItems.slice(0, 8).map(i => `<a class="mini" href="#/item/${i.id}"><div class="ph" data-key="${esc(i.photoKey || '')}"></div></a>`).join('')}</div>
      <div class="row gap wrap"><button class="btn ghost sm" id="allClean">Mark all clean</button><a class="btn ghost sm" href="#/wardrobe" data-quick="laundry">View</a></div>
    </div>` : ''}
    <div class="card soft row gap wrap planlinks">
      <b class="grow">Plan ahead</b><a class="btn ghost sm" href="#/planner">Week planner</a><a class="btn ghost sm" href="#/trips">Trips</a>
    </div>
    <div class="stats">
      <a class="stat" href="#/wardrobe"><b>${active.length}</b><span>items</span></a>
      <a class="stat" href="#/wardrobe" data-quick="totag"><b>${toTag}</b><span>to tag</span></a>
      <a class="stat" href="#/calendar"><b>${daysLoggedThisMonth()}</b><span>days logged this month</span></a>
    </div>
    <div class="card">
      <h2>Build your wardrobe</h2>
      <p class="muted">The more items you tag, the better your outfit ideas become.</p>
      <div class="row gap wrap">
        <a class="btn primary" href="#/add">Add an item</a>
        <button class="btn ghost" id="bulkBtn">Add several photos</button>
      </div>
    </div>
    <div class="card soft">
      <h2>Coming next</h2>
      <ul class="plain">
        <li>Phase 5: backup and restore</li>
      </ul>
    </div>`;
  $view.querySelectorAll('[data-quick]').forEach(a => a.addEventListener('click', () => {
    const q = a.dataset.quick;
    state.filters = { ...state.filters, slot: q === 'totag' ? 'totag' : 'all', status: q === 'laundry' ? 'laundry' : 'active' };
  }));
  document.getElementById('bulkBtn').onclick = () => pickFiles(true).then(bulkImport);
  const ac = document.getElementById('allClean');
  if (ac) ac.onclick = async () => {
    for (const it of laundryItems) { it.status = 'clean'; it.updatedAt = new Date().toISOString(); await db.putItem(it); cloud.pushItem(it); }
    await loadItems(); toast('All marked clean'); renderToday();
  };
  fillThumbs($view);
  bindInstall();
  $view.querySelectorAll('[data-wearplan]').forEach(b => b.onclick = () => wearPlan(b.dataset.wearplan));
  renderSuggestBox();
  refreshWeather().then(changed => {
    if (!changed || !document.getElementById('wxLine')) return;
    document.getElementById('wxLine').innerHTML = wxLineHtml();
    state.sugg = null; renderSuggestBox();
  });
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
  occasions: () => [optionsWith(state.draft?.item.occasions).map(o => [o, o]), true],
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
    const added = addOption(name);
    if (!(it.occasions ||= []).includes(added)) it.occasions.push(added);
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
      <dt>Status</dt><dd>${esc(STATUS[it.status] || '—')}${it.status === 'retired' && it.retiredReason ? ` · ${esc(it.retiredReason)}` : ''}</dd>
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
      ${!it.needsTagging && it.category && it.status !== 'retired' ? `<a class="btn ghost" href="#/builder/${it.id}">Build an outfit around this</a>` : ''}
      ${it.status === 'laundry' || it.status === 'tailor'
        ? '<button class="btn ghost" id="cleanBtn">Mark as clean</button>'
        : it.status !== 'retired' ? '<button class="btn ghost" id="laundryBtn">Send to laundry</button>' : ''}
      <button class="btn ghost" id="retireBtn">${it.status === 'retired' ? 'Bring back into use' : 'Retire item'}</button>
      <button class="btn danger-ghost" id="deleteBtn">Delete</button>
    </div>
    ${wearHistoryHtml(it)}`;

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
               <p class="muted small">Item details and outfit options sync to your account. Photos stay on this phone.</p>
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
      <h2>What I dress for</h2>
      <p class="small">${esc(optionsOn().join(', '))}</p>
      <a class="btn ghost sm" href="#/options">Change outfit options</a>
    </div>
    ${suggestSettingsHtml()}
    ${reminderSettingsHtml()}
    <div class="card">
      <h2>App</h2>
      ${!isStandalone() && state.installEvent ? '<button class="btn primary sm" id="installBtn">Install on home screen</button>' : ''}
      ${!isStandalone() && !state.installEvent && isIOS() ? '<p class="small">To install: tap Share in Safari, then “Add to Home Screen”.</p>' : ''}
      ${isStandalone() ? '<p class="small">Installed on this device.</p>' : ''}
      <p class="small">${state.items.length} items${storage ? ' · ' + storage : ''}</p>
      <p class="small"><a href="get.html">About WearWise and how to install it</a><br><a href="privacy.html">Privacy policy</a><br><a href="mailto:handyapps.mid26@gmail.com?subject=WearWise">Email support</a></p>
      <p class="small muted">WearWise version ${APP_VERSION} · Phase 4</p>
    </div>
    <div class="card">
      <h2>Delete my data</h2>
      <p class="muted small">${u ? 'Permanently deletes your WearWise account, everything synced to it, and everything on this phone, photos included.'
        : 'Permanently deletes your whole wardrobe from this phone, photos included.'}</p>
      <button class="btn danger-ghost sm" id="wipeBtn">${u ? 'Delete my account and data' : 'Delete everything on this phone'}</button>
    </div>`;
  document.getElementById('wipeBtn').onclick = () => deleteEverything();
  document.getElementById('autoBg').onchange = e => setPref('autoBg', e.target.checked);
  bindReminderSettings();
  bindSuggestSettings();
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

// ---------- Delete account and data ----------
function typeDeleteSheet(title, body) {
  return new Promise(resolve => {
    const el = document.createElement('div');
    el.className = 'sheet-wrap';
    el.innerHTML = `<div class="sheet" role="dialog" aria-modal="true">
      <h3>${esc(title)}</h3><p>${esc(body)}</p>
      <label class="field">Type DELETE to confirm<input id="delWord" autocomplete="off" autocapitalize="characters"></label>
      <div class="row gap"><button class="btn ghost" data-a="no">Cancel</button>
      <button class="btn danger" data-a="yes" disabled>Delete</button></div></div>`;
    const yes = el.querySelector('[data-a="yes"]');
    el.querySelector('#delWord').oninput = e => { yes.disabled = e.target.value.trim().toUpperCase() !== 'DELETE'; };
    el.addEventListener('click', e => {
      const a = e.target.dataset.a;
      if (a || e.target === el) { el.remove(); resolve(a === 'yes'); }
    });
    document.body.appendChild(el);
  });
}

async function deleteEverything() {
  const u = cloud.user;
  if (u && !navigator.onLine) { toast('Connect to the internet first, so your account can be deleted too.', 4000); return; }
  const ok = await typeDeleteSheet(u ? 'Delete your account and data?' : 'Delete everything on this phone?',
    u ? `This removes the WearWise account for ${u.email}, everything synced to it, and all items, photos and outfits on this phone. It cannot be undone.`
      : `This removes all items, photos and outfits from this phone. It cannot be undone.${cloud.configured ? ' If you signed in before, sign in again first to delete your account as well.' : ''}`);
  if (!ok) return;
  const btn = document.getElementById('wipeBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Deleting…'; }
  try {
    if (u) await cloud.deleteAccount();
    await db.clearAll();
    const keep = pref('bgReady', false);
    Object.keys(localStorage).filter(k => k.startsWith('ww_')).forEach(k => localStorage.removeItem(k));
    if (keep) setPref('bgReady', true);
    toast('Everything has been deleted');
    setTimeout(() => { history.replaceState(null, '', location.pathname); location.reload(); }, 1500);
  } catch (e) {
    console.error(e);
    const msg = {
      'auth/popup-blocked': 'Your phone blocked the Google window. Sign out, sign in again, then delete straight away.',
      'auth/popup-closed-by-user': 'Nothing was deleted, because the Google window was closed.',
      'auth/cancelled-popup-request': 'Nothing was deleted, because the Google window was closed.',
      'auth/user-mismatch': 'Nothing was deleted. Choose the same Google account you are signed in with.',
      'auth/requires-recent-login': 'Sign out, sign in again, then delete straight away.'
    }[e.code] || 'Deletion did not finish. Check your internet connection and try again.';
    toast(msg, 6000);
    if (btn) { btn.disabled = false; btn.textContent = u ? 'Delete my account and data' : 'Delete everything on this phone'; }
  }
}

// ---------- Sync ----------
async function syncNow(manual) {
  if (!cloud.user || cloud.deleting) return;
  try {
    if (manual) toast('Syncing…');
    await syncOptions();
    await mergeCol('items', await db.allItems(), r => db.putItem(r));
    await mergeCol('wearLogs', await db.allLogs(), r => db.putLog(r));
    await mergeCol('outfits', await db.all('outfits'), r => db.put('outfits', r));
    await mergeCol('feedback', await db.all('feedback'), r => db.put('feedback', r));
    await mergeCol('plans', await db.all('plans'), r => db.put('plans', r));
    await mergeCol('trips', await db.all('trips'), r => db.put('trips', r));
    await loadP4();
    await loadP3();
    await loadItems();
    await loadLogs();
    await recalcWear();
    if (manual) toast('Sync complete');
    route();
    settleOptions();
  } catch (e) {
    console.warn(e);
    if (manual) toast('Sync failed. Check your connection.', 4000);
  }
}

async function mergeCol(col, local, putLocal) {
  const remote = await cloud.pullCol(col);
  const localMap = new Map(local.map(i => [i.id, i]));
  const remoteMap = new Map(remote.map(i => [i.id, i]));
  for (const r of remote) {
    const l = localMap.get(r.id);
    if (!l || (r.updatedAt || '') > (l.updatedAt || '')) await putLocal(r);
  }
  for (const l of local) {
    const r = remoteMap.get(l.id);
    if (!r || (l.updatedAt || '') > (r.updatedAt || '')) cloud.pushDoc(col, l);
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
      <p class="small"><a href="get.html">What WearWise does and how to install it</a><br><a href="privacy.html">Privacy policy</a></p>
    </div>`;
  document.getElementById('gIn').onclick = async () => { try { await cloud.signIn(); } catch (e) { toast(e.message, 4000); } };
  document.getElementById('skip').onclick = () => { setPref('skipSignIn', true); enterApp(); };
}

function enterApp() {
  $app.classList.remove('gate');
  route();
  // Someone signed in may already have options in their account, so that case waits for the sync.
  if (!cloud.user && (!cloud.configured || cloud.ready)) settleOptions();
}

// =====================================================================
// Phase 2: wear logging, calendar, wear counts, laundry, reminder
// =====================================================================
function pad2(n) { return String(n).padStart(2, '0'); }
function dateStr(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function todayStr() { return dateStr(new Date()); }
function parseDay(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
function addDays(s, n) { const d = parseDay(s); d.setDate(d.getDate() + n); return dateStr(d); }
function dayLabel(s, long) {
  if (s === todayStr()) return 'Today';
  if (s === addDays(todayStr(), -1)) return 'Yesterday';
  const d = parseDay(s);
  return d.toLocaleDateString('en-GB', long
    ? { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }
    : { weekday: 'short', day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
}

async function loadLogs() {
  state.sugg = null;
  const all = await db.allLogs();
  state.logs = all.filter(l => !l.deleted)
    .sort((a, b) => (b.date + (b.createdAt || '')).localeCompare(a.date + (a.createdAt || '')));
}
function logsOn(date) { return state.logs.filter(l => l.date === date).reverse(); }
function daysLoggedThisMonth() {
  const prefix = todayStr().slice(0, 7);
  return new Set(state.logs.filter(l => l.date.startsWith(prefix)).map(l => l.date)).size;
}

// Wear counts are always worked out from the logs, so editing or deleting a log keeps them right.
async function recalcWear() {
  const stats = {};
  for (const log of state.logs) {
    for (const id of log.itemIds || []) {
      const s = stats[id] || (stats[id] = { n: 0, last: null });
      s.n++;
      if (!s.last || log.date > s.last) s.last = log.date;
    }
  }
  let changed = false;
  for (const it of state.items) {
    const n = stats[it.id]?.n || 0, last = stats[it.id]?.last || null;
    if ((it.timesWorn || 0) !== n || (it.lastWorn || null) !== last) {
      it.timesWorn = n; it.lastWorn = last; it.updatedAt = new Date().toISOString();
      await db.putItem(it); cloud.pushItem(it); changed = true;
    }
  }
  if (changed) await loadItems();
}

async function saveLog(log) {
  log.updatedAt = new Date().toISOString();
  await db.putLog(log);
  cloud.pushDoc('wearLogs', log);
  await loadLogs();
  await recalcWear();
}

async function deleteLog(log) {
  if (log.lookPhotoKey) { await db.deletePhoto(log.lookPhotoKey); dropThumb(log.lookPhotoKey); }
  const tomb = { id: log.id, deleted: true, updatedAt: new Date().toISOString() };
  await db.putLog(tomb);
  cloud.pushDoc('wearLogs', tomb);
  await loadLogs();
  await recalcWear();
}

async function fillThumbs(root) {
  for (const ph of root.querySelectorAll('.ph[data-key]')) {
    if (ph.dataset.filled) continue;
    ph.dataset.filled = '1';
    const url = await thumbUrl(ph.dataset.key);
    if (url) ph.style.backgroundImage = `url("${url}")`; else ph.classList.add('noimg');
  }
}

const itemById = id => state.items.find(i => i.id === id);

function logSummaryHtml(log) {
  const its = (log.itemIds || []).map(itemById).filter(Boolean);
  return `<a class="logsum" href="#/log/${log.id}">
    <div class="minirow">${log.lookPhotoKey ? `<div class="mini look"><div class="ph" data-key="${esc(log.lookPhotoKey)}"></div></div>` : ''}
      ${its.slice(0, 6).map(i => `<div class="mini"><div class="ph" data-key="${esc(i.photoKey || '')}"></div></div>`).join('')}
      ${its.length > 6 ? `<div class="mini more">+${its.length - 6}</div>` : ''}</div>
    <div class="small"><b>${esc(log.occasion || 'No occasion')}</b>${log.place ? ' · ' + esc(log.place) : ''} · ${its.length} item${its.length === 1 ? '' : 's'}</div>
  </a>`;
}

function wearHistoryHtml(it) {
  const hist = state.logs.filter(l => (l.itemIds || []).includes(it.id));
  return `<div class="card soft"><h2>Wear history</h2>
    ${hist.length ? `<div class="hist">${hist.slice(0, 30).map(l => `<a href="#/day/${l.date}"><span>${esc(dayLabel(l.date))}</span><span class="muted">${esc(l.occasion || '')}${l.place ? ' · ' + esc(l.place) : ''}</span></a>`).join('')}</div>
      ${hist.length > 30 ? `<p class="small muted">Showing the latest 30 of ${hist.length}.</p>` : ''}`
      : '<p class="muted small">Not worn yet. Log an outfit from the Today screen.</p>'}
  </div>`;
}

// ---------- Log an outfit ----------
function newLog(date) {
  return { id: uid(), date: date || todayStr(), occasion: '', itemIds: [], outfitId: null, place: '', note: '',
    lookPhotoKey: '', deleted: false, createdAt: new Date().toISOString(), updatedAt: '' };
}

async function renderLog(arg, arg2) {
  let d = state.logDraft;
  if (!d || d.routeKey !== location.hash) {
    if (arg === 'new' || !arg) {
      let date = arg2 && /^\d{4}-\d\d-\d\d$/.test(arg2) ? arg2 : todayStr();
      if (date > todayStr()) date = todayStr();
      d = { log: newLog(date), isNew: true };
    } else {
      const found = await db.getLog(arg);
      if (!found || found.deleted) { go('#/calendar'); return; }
      d = { log: { ...found, itemIds: [...(found.itemIds || [])] }, isNew: false };
    }
    Object.assign(d, { routeKey: location.hash, slot: 'all', q: '', lookCanvas: null, removeLook: false });
    state.logDraft = d;
  }
  const log = d.log;
  const occasions = optionsWith(log.occasion);
  const recent = [];
  const seen = new Set();
  for (const l of state.logs) {
    if (l.id === log.id) continue;
    const sig = [...l.itemIds].sort().join(',');
    if (!sig || seen.has(sig)) continue;
    seen.add(sig); recent.push(l);
    if (recent.length >= 6) break;
  }
  $view.innerHTML = `
    <div class="title-row"><h1>${d.isNew ? 'Log an outfit' : 'Edit outfit'}</h1><button class="btn ghost sm" id="lgCancel">Cancel</button></div>
    <form id="lgForm" class="form" autocomplete="off">
      <label class="field">Date<input type="date" name="date" value="${esc(log.date)}" max="${todayStr()}"></label>
      <div class="field"><span>Occasion</span><div class="chips" id="occChips">
        ${occasions.map(o => `<button type="button" class="chip ${log.occasion === o ? 'on' : ''}" data-occ="${esc(o)}">${esc(o)}</button>`).join('')}
      </div></div>
      <div class="field"><span>What you wore <span class="muted small" id="selCount"></span></span>
        <div id="selected" class="minirow sel"></div>
      </div>
      ${recent.length || state.outfits.length ? `<div class="field"><span>Same as before <span class="muted small">(tap to copy)</span></span>
        <div class="chips scroll" id="copyRow">${state.outfits.slice(0, 8).map(o => `<button type="button" class="chip" data-outfit="${o.id}">★ ${esc(o.name)}</button>`).join('')}${recent.map(l => `<button type="button" class="chip" data-copy="${l.id}">${esc(dayLabel(l.date))}${l.occasion ? ' · ' + esc(l.occasion) : ''}</button>`).join('')}</div></div>` : ''}
      <div class="field"><span>Tap items to add or remove</span>
        <input class="search" id="pickQ" type="search" placeholder="Search your wardrobe…" value="${esc(d.q)}">
        <div class="chips scroll" id="pickSlots">${[['all', 'All'], ...SLOTS].map(([v, l]) => `<button type="button" class="chip ${d.slot === v ? 'on' : ''}" data-slot="${v}">${esc(l)}</button>`).join('')}</div>
        <div id="picker" class="pickgrid"></div>
      </div>
      <details class="more" ${log.place || log.note || log.lookPhotoKey ? 'open' : ''}><summary>Place, note and full-look photo (optional)</summary>
        <label class="field">Place or event<input name="place" value="${esc(log.place)}" placeholder="e.g. FMC Keffi, St Mark’s harvest"></label>
        <label class="field">Note<input name="note" value="${esc(log.note)}" placeholder="e.g. Received compliments"></label>
        <div class="field"><span>Full-look photo</span><div id="lookBox"></div></div>
      </details>
      <div class="savebar">
        <button type="submit" class="btn primary block" id="lgSave">${d.isNew ? 'Save outfit' : 'Save changes'}</button>
        ${!d.isNew ? '<button type="button" class="btn danger-ghost block" id="lgDelete">Delete this log</button>' : ''}
      </div>
    </form>`;

  renderSelected(); renderPicker(); renderLookBox();

  document.getElementById('occChips').onclick = e => {
    const b = e.target.closest('[data-occ]'); if (!b) return;
    log.occasion = log.occasion === b.dataset.occ ? '' : b.dataset.occ;
    document.querySelectorAll('#occChips .chip').forEach(c => c.classList.toggle('on', c.dataset.occ === log.occasion));
  };
  document.getElementById('copyRow')?.addEventListener('click', e => {
    const ob = e.target.closest('[data-outfit]');
    if (ob) {
      const o = state.outfits.find(x => x.id === ob.dataset.outfit);
      if (!o) return;
      log.itemIds = o.itemIds.filter(id => itemById(id)); log.outfitId = o.id;
      if (!log.occasion && o.occasions?.[0]) { log.occasion = o.occasions[0]; document.querySelectorAll('#occChips .chip').forEach(c => c.classList.toggle('on', c.dataset.occ === log.occasion)); }
      renderSelected(); renderPicker(); toast('Saved outfit copied'); return;
    }
    const b = e.target.closest('[data-copy]'); if (!b) return;
    const src = state.logs.find(l => l.id === b.dataset.copy);
    if (!src) return;
    log.itemIds = src.itemIds.filter(id => itemById(id));
    if (!log.occasion) {
      log.occasion = src.occasion;
      document.querySelectorAll('#occChips .chip').forEach(c => c.classList.toggle('on', c.dataset.occ === log.occasion));
    }
    renderSelected(); renderPicker();
    toast('Outfit copied — adjust if needed');
  });
  document.getElementById('pickQ').oninput = e => { d.q = e.target.value.trim(); renderPicker(); };
  document.getElementById('pickSlots').onclick = e => {
    const b = e.target.closest('[data-slot]'); if (!b) return;
    d.slot = b.dataset.slot;
    document.querySelectorAll('#pickSlots .chip').forEach(c => c.classList.toggle('on', c.dataset.slot === d.slot));
    renderPicker();
  };
  document.getElementById('lgCancel').onclick = () => { state.logDraft = null; history.length > 1 ? history.back() : go('#/today'); };
  document.getElementById('lgDelete')?.addEventListener('click', async () => {
    if (!(await confirmSheet('Delete this log?', 'Wear counts for these items will be updated.', 'Delete', true))) return;
    await deleteLog(log); state.logDraft = null; toast('Log deleted'); go(`#/day/${log.date}`);
  });

  document.getElementById('lgForm').onsubmit = async e => {
    e.preventDefault();
    if (!log.itemIds.length) { toast('Tap at least one item you wore.'); document.getElementById('picker').scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
    const fd = new FormData(e.target);
    const date = fd.get('date') || todayStr();
    if (date > todayStr()) { toast('You can only log today or earlier. Planning ahead comes in Phase 4.'); return; }
    log.date = date;
    log.place = (fd.get('place') || '').trim();
    log.note = (fd.get('note') || '').trim();
    document.getElementById('lgSave').disabled = true;
    try {
      if (d.lookCanvas) {
        const key = log.lookPhotoKey || 'l_' + log.id;
        await db.putPhoto({ key, blob: await compress(d.lookCanvas, MAX_SAVE), thumb: await compress(d.lookCanvas, THUMB) });
        dropThumb(key); log.lookPhotoKey = key;
      } else if (d.removeLook && log.lookPhotoKey) {
        await db.deletePhoto(log.lookPhotoKey); dropThumb(log.lookPhotoKey); log.lookPhotoKey = '';
      }
      await saveLog(log);
      const wasNew = d.isNew;
      state.logDraft = null;
      toast(wasNew ? 'Outfit logged' : 'Changes saved');
      if (wasNew && pref('askLaundry', true)) await laundrySheet(log.itemIds);
      go(log.date === todayStr() ? '#/today' : `#/day/${log.date}`);
    } catch (err) {
      console.error(err); toast('Could not save: ' + err.message, 4000);
      document.getElementById('lgSave').disabled = false;
    }
  };
}

function renderSelected() {
  const d = state.logDraft, box = document.getElementById('selected');
  if (!d || !box) return;
  const its = d.log.itemIds.map(itemById).filter(Boolean);
  document.getElementById('selCount').textContent = its.length ? `(${its.length} chosen)` : '';
  box.innerHTML = its.length
    ? its.map(i => `<button type="button" class="mini rm" data-rm="${i.id}" aria-label="Remove ${esc(itemName(i))}"><div class="ph" data-key="${esc(i.photoKey || '')}"></div><span class="x">×</span></button>`).join('')
    : '<p class="muted small">Nothing chosen yet.</p>';
  box.onclick = e => {
    const b = e.target.closest('[data-rm]'); if (!b) return;
    d.log.itemIds = d.log.itemIds.filter(id => id !== b.dataset.rm);
    renderSelected(); renderPicker();
  };
  fillThumbs(box);
}

function renderPicker() {
  const d = state.logDraft, grid = document.getElementById('picker');
  if (!d || !grid) return;
  let list = state.items.filter(i => i.status !== 'retired' || d.log.itemIds.includes(i.id));
  if (d.slot !== 'all') list = list.filter(i => i.slot === d.slot);
  if (d.q) {
    const q = d.q.toLowerCase();
    list = list.filter(i => [itemName(i), i.category, ...(i.colours || []), ...(i.occasions || [])].filter(Boolean).join(' ').toLowerCase().includes(q));
  }
  list.sort((a, b) => (b.lastWorn || '').localeCompare(a.lastWorn || '') || itemName(a).localeCompare(itemName(b)));
  if (!state.items.length) { grid.innerHTML = '<p class="muted small">Add items to your wardrobe first.</p>'; return; }
  grid.innerHTML = list.length ? list.map(i => {
    const on = d.log.itemIds.includes(i.id);
    return `<button type="button" class="pick ${on ? 'on' : ''}" data-pick="${i.id}">
      <div class="ph" data-key="${esc(i.photoKey || '')}"></div>
      <span class="pname">${esc(itemName(i))}</span>
      ${i.status === 'laundry' ? '<span class="badge">In laundry</span>' : ''}
      <span class="tick">✓</span></button>`;
  }).join('') : '<p class="muted small">No items match.</p>';
  grid.onclick = e => {
    const b = e.target.closest('[data-pick]'); if (!b) return;
    const id = b.dataset.pick, arr = d.log.itemIds, i = arr.indexOf(id);
    if (i >= 0) arr.splice(i, 1); else arr.push(id);
    b.classList.toggle('on', i < 0);
    renderSelected();
  };
  fillThumbs(grid);
}

async function renderLookBox() {
  const d = state.logDraft, box = document.getElementById('lookBox');
  if (!d || !box) return;
  let preview = '';
  if (d.lookCanvas) preview = `<img class="lookimg" src="${d.lookCanvas.toDataURL('image/jpeg', 0.8)}" alt="">`;
  else if (d.log.lookPhotoKey && !d.removeLook) { const u = await photoUrl(d.log.lookPhotoKey); if (u) preview = `<img class="lookimg" src="${u}" alt="">`; }
  box.innerHTML = `${preview}<div class="row gap wrap">
    <button type="button" class="btn ghost sm" id="lookCam">${preview ? 'Retake' : 'Take photo'}</button>
    <button type="button" class="btn ghost sm" id="lookGal">From gallery</button>
    ${preview ? '<button type="button" class="btn danger-ghost sm" id="lookRm">Remove</button>' : ''}</div>`;
  const load = async files => { if (!files[0]) return; d.lookCanvas = await loadImageFile(files[0]); d.removeLook = false; renderLookBox(); };
  document.getElementById('lookCam').onclick = () => pickFiles(false, true).then(load);
  document.getElementById('lookGal').onclick = () => pickFiles(false).then(load);
  const rm = document.getElementById('lookRm');
  if (rm) rm.onclick = () => { d.lookCanvas = null; d.removeLook = true; renderLookBox(); };
}

function laundrySheet(ids) {
  const its = ids.map(itemById).filter(i => i && i.status === 'clean' && !['accessory'].includes(i.slot));
  if (!its.length) return Promise.resolve();
  return new Promise(resolve => {
    const el = document.createElement('div');
    el.className = 'sheet-wrap';
    el.innerHTML = `<div class="sheet" role="dialog" aria-modal="true">
      <h3>Send anything to the laundry?</h3>
      <p class="small muted">Items in the laundry won’t be suggested until you mark them clean.</p>
      <div class="lrows">${its.map(i => `<label class="lrow"><input type="checkbox" value="${i.id}"><div class="mini"><div class="ph" data-key="${esc(i.photoKey || '')}"></div></div><span>${esc(itemName(i))}</span></label>`).join('')}</div>
      <div class="row gap"><button class="btn ghost" data-a="no">Not now</button><button class="btn primary" data-a="yes">Send to laundry</button></div></div>`;
    document.body.appendChild(el);
    fillThumbs(el);
    el.addEventListener('click', async e => {
      const a = e.target.dataset.a;
      if (!a && e.target !== el) return;
      if (a === 'yes') {
        const chosen = [...el.querySelectorAll('input:checked')].map(c => c.value);
        for (const id of chosen) {
          const it = itemById(id);
          if (it) { it.status = 'laundry'; it.updatedAt = new Date().toISOString(); await db.putItem(it); cloud.pushItem(it); }
        }
        await loadItems();
        if (chosen.length) toast(`${chosen.length} item${chosen.length === 1 ? '' : 's'} sent to laundry`);
      }
      el.remove(); resolve();
    });
  });
}

// ---------- Calendar ----------
async function renderCalendar() {
  if (!state.calMonth) { const n = new Date(); state.calMonth = new Date(n.getFullYear(), n.getMonth(), 1); }
  const m = state.calMonth, y = m.getFullYear(), mo = m.getMonth();
  const prefix = `${y}-${pad2(mo + 1)}`;
  const monthLogs = state.logs.filter(l => l.date.startsWith(prefix));
  const byDay = {};
  for (const l of monthLogs.slice().reverse()) (byDay[l.date] ||= []).push(l);
  const first = (new Date(y, mo, 1).getDay() + 6) % 7;      // Monday first
  const days = new Date(y, mo + 1, 0).getDate();
  const today = todayStr();
  let cells = '';
  for (let i = 0; i < first; i++) cells += '<div class="cday blank"></div>';
  for (let dnum = 1; dnum <= days; dnum++) {
    const ds = `${prefix}-${pad2(dnum)}`;
    const ls = byDay[ds] || [];
    let key = '';
    const pl = !ls.length && ds >= today ? plansOn(ds).filter(p => !p.done) : [];
    if (ls.length) { const l = ls[0]; key = l.lookPhotoKey || itemById(l.itemIds[0])?.photoKey || ''; }
    else if (pl.length) key = itemById(pl[0].itemIds.find(id => ['top', 'full'].includes(itemById(id)?.slot)) || pl[0].itemIds[0])?.photoKey || '';
    cells += `<a class="cday ${ds === today ? 'today' : ''} ${ls.length ? 'has' : ''} ${pl.length ? 'planned has' : ''} ${ds > today && !pl.length ? 'future' : ''}" href="#/day/${ds}">
      ${ls.length || pl.length ? `<div class="ph" data-key="${esc(key)}"></div>` : ''}<span class="dn">${dnum}</span>${ls.length > 1 ? `<span class="cnt">${ls.length}</span>` : ''}</a>`;
  }
  // month summary
  const counts = {};
  for (const l of monthLogs) for (const id of l.itemIds) counts[id] = (counts[id] || 0) + 1;
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id, n]) => [itemById(id), n]).filter(([i]) => i);
  const daysLogged = Object.keys(byDay).length;
  const elapsed = prefix === today.slice(0, 7) ? Number(today.slice(8)) : prefix < today.slice(0, 7) ? days : 0;
  $view.innerHTML = `
    <div class="title-row"><h1>Calendar</h1><div class="row gap"><a class="btn ghost sm" href="#/planner">Planner</a><a class="btn primary sm" href="#/log/new/${today}">+ Log</a></div></div>
    <div class="calnav">
      <button class="btn ghost sm" id="calPrev" aria-label="Previous month">‹</button>
      <b>${m.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })}</b>
      <button class="btn ghost sm" id="calNext" aria-label="Next month">›</button>
    </div>
    <div class="calgrid">
      ${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(w => `<div class="wd">${w}</div>`).join('')}
      ${cells}
    </div>
    ${prefix !== today.slice(0, 7) ? '<div class="center row"><button class="link" id="calToday">Back to this month</button></div>' : ''}
    <div class="card">
      <h2>This month</h2>
      <p>${daysLogged} day${daysLogged === 1 ? '' : 's'} logged${elapsed ? ` of ${elapsed}` : ''} · ${monthLogs.length} outfit${monthLogs.length === 1 ? '' : 's'}</p>
      ${top.length ? `<p class="small muted">Most worn</p><div class="hist">${top.map(([i, n]) => `<a href="#/item/${i.id}"><span>${esc(itemName(i))}</span><span class="muted">${n}×</span></a>`).join('')}</div>` : ''}
    </div>`;
  document.getElementById('calPrev').onclick = () => { state.calMonth = new Date(y, mo - 1, 1); renderCalendar(); };
  document.getElementById('calNext').onclick = () => { state.calMonth = new Date(y, mo + 1, 1); renderCalendar(); };
  document.getElementById('calToday')?.addEventListener('click', () => { state.calMonth = null; renderCalendar(); });
  fillThumbs($view);
}

// ---------- One day ----------
async function renderDay(date) {
  if (!date || !/^\d{4}-\d\d-\d\d$/.test(date)) date = todayStr();
  const ls = logsOn(date);
  const canLog = date <= todayStr();
  $view.innerHTML = `
    <div class="title-row"><a class="back" href="#/calendar">‹ Calendar</a></div>
    <div class="calnav">
      <a class="btn ghost sm" href="#/day/${addDays(date, -1)}" aria-label="Previous day">‹</a>
      <b>${esc(dayLabel(date, true))}</b>
      ${date < todayStr() ? `<a class="btn ghost sm" href="#/day/${addDays(date, 1)}" aria-label="Next day">›</a>` : '<span class="navgap"></span>'}
    </div>
    ${ls.length ? ls.map(l => {
      const its = l.itemIds.map(id => itemById(id) || { id, missing: true });
      return `<div class="card daylog">
        <div class="title-row"><h2>${esc(l.occasion || 'Outfit')}</h2><a class="btn ghost sm" href="#/log/${l.id}">Edit</a></div>
        ${l.place ? `<p class="small muted">${esc(l.place)}</p>` : ''}
        ${l.lookPhotoKey ? `<div class="lookwrap"><div class="ph look-lg" data-key="${esc(l.lookPhotoKey)}"></div></div>` : ''}
        <div class="grid">${its.map(i => i.missing
          ? '<div class="tile"><div class="ph noimg"></div><div class="cap muted">Deleted item</div></div>'
          : `<a class="tile" href="#/item/${i.id}"><div class="ph" data-key="${esc(i.photoKey || '')}"></div><div class="cap">${esc(itemName(i))}</div></a>`).join('')}</div>
        ${l.note ? `<p class="small mt">${esc(l.note)}</p>` : ''}
      </div>`;
    }).join('') : canLog ? `<div class="card soft"><p class="muted">Nothing logged for this day.</p></div>` : ''}
    ${date >= todayStr() ? `<div class="card ${plansOn(date).length ? '' : 'soft'}"><h2>Planned</h2>${plansOn(date).map(planSummaryHtml).join('') || '<p class="muted small">No outfit planned for this day.</p>'}
      <a class="btn ghost block" href="#/plan/new/${date}">${plansOn(date).length ? 'Plan another outfit' : 'Plan an outfit for this day'}</a></div>` : ''}
    ${canLog ? `<a class="btn ${ls.length ? 'ghost' : 'primary'} block" href="#/log/new/${date}">${ls.length ? 'Add another outfit for this day' : 'Log an outfit for this day'}</a>` : ''}`;
  fillThumbs($view);
}

// ---------- Reminder ----------
function reminderDue() {
  if (!pref('reminderOn', true) || !state.items.length) return false;
  const now = new Date();
  const hhmm = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
  return hhmm >= pref('reminderTime', '21:00') && !logsOn(todayStr()).length;
}

function appUrl() { return location.origin + location.pathname.replace(/index\.html$/, ''); }

function googleCalendarLink(time) {
  const [hh, mm] = time.split(':').map(Number);
  const d = new Date(); d.setHours(hh, mm, 0, 0);
  const e = new Date(d.getTime() + 5 * 60000);
  const f = x => `${x.getFullYear()}${pad2(x.getMonth() + 1)}${pad2(x.getDate())}T${pad2(x.getHours())}${pad2(x.getMinutes())}00`;
  const p = new URLSearchParams({
    action: 'TEMPLATE', text: 'Log today’s outfit in WearWise', dates: `${f(d)}/${f(e)}`,
    ctz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Africa/Lagos',
    details: `Open WearWise: ${appUrl()}#/log/new`, recur: 'RRULE:FREQ=DAILY'
  });
  return 'https://calendar.google.com/calendar/render?' + p.toString();
}

function downloadIcs(time) {
  const [hh, mm] = time.split(':');
  const t = todayStr().replace(/-/g, '');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Ndu Apps//WearWise//EN', 'BEGIN:VEVENT',
    'UID:wearwise-daily-reminder@nduapps.com', `DTSTAMP:${stamp}`, `DTSTART:${t}T${hh}${mm}00`, 'DURATION:PT5M',
    'RRULE:FREQ=DAILY', 'SUMMARY:Log today’s outfit in WearWise', `URL:${appUrl()}#/log/new`,
    `DESCRIPTION:Open WearWise: ${appUrl()}#/log/new`,
    'BEGIN:VALARM', 'TRIGGER:PT0M', 'ACTION:DISPLAY', 'DESCRIPTION:Log today’s outfit', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([ics], { type: 'text/calendar' }));
  a.download = 'WearWise reminder.ics';
  document.body.appendChild(a); a.click(); a.remove();
}

function reminderSettingsHtml() {
  const t = pref('reminderTime', '21:00');
  return `<div class="card">
    <h2>Daily reminder</h2>
    <label class="field">Reminder time<input type="time" id="remTime" value="${esc(t)}"></label>
    <label class="toggle"><input type="checkbox" id="remOn" ${pref('reminderOn', true) ? 'checked' : ''}> Remind me on the Today screen</label>
    <p class="small muted">For an alert on your phone at that time, add a repeating reminder to your calendar:</p>
    <div class="row gap wrap"><a class="btn ghost sm" id="gcal" target="_blank" rel="noopener" href="${esc(googleCalendarLink(t))}">Add to Google Calendar</a>
      <button class="btn ghost sm" id="icsBtn">Download calendar file</button></div>
    <hr class="sep">
    <label class="toggle"><input type="checkbox" id="askLaundry" ${pref('askLaundry', true) ? 'checked' : ''}> Ask about laundry after logging an outfit</label>
  </div>`;
}

function bindReminderSettings() {
  const time = document.getElementById('remTime');
  if (!time) return;
  time.onchange = () => {
    if (!time.value) return;
    setPref('reminderTime', time.value);
    document.getElementById('gcal').href = googleCalendarLink(time.value);
    toast('Reminder time saved');
  };
  document.getElementById('remOn').onchange = e => setPref('reminderOn', e.target.checked);
  document.getElementById('askLaundry').onchange = e => setPref('askLaundry', e.target.checked);
  document.getElementById('icsBtn').onclick = () => downloadIcs(time.value || '21:00');
}

// =====================================================================
// Phase 3: weather, outfit suggestions, swap, like/dislike, outfit builder
// =====================================================================
const DEFAULT_LOC = { lat: 9.0765, lon: 7.3986, name: 'Abuja' };
// Option shown first on each kind of day: the first of these that is switched on, otherwise the top of the person's list.
const FIRST_CHOICE = {
  week: ['Work', 'Uniform or scrubs', 'School or campus', 'Everyday'],
  saturday: ['Casual outing', 'Everyday', 'Going out'],
  sunday: ['Church', 'Everyday', 'Casual outing']
};
function usualOption(day) {
  const on = optionsOn();
  return FIRST_CHOICE[day === 0 ? 'sunday' : day === 6 ? 'saturday' : 'week'].find(n => on.includes(n)) || on[0];
}

async function loadP3() {
  state.outfits = (await db.all('outfits')).filter(o => !o.deleted)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  state.feedback = (await db.all('feedback')).filter(f => !f.deleted);
}

// ---------- Weather (Open-Meteo, free, no key) ----------
function weatherFor(date) {
  const c = pref('weatherCache', null);
  return c?.days?.find(d => d.date === date) || null;
}
async function refreshWeather(force) {
  const loc = pref('weatherLoc', DEFAULT_LOC);
  const c = pref('weatherCache', null);
  const same = c && c.lat === loc.lat && c.lon === loc.lon;
  if (same && !force && Date.now() - c.fetched < 3 * 3600e3) return false;
  if (!navigator.onLine) return false;
  try {
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}` +
      '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code&timezone=auto&forecast_days=4';
    const r = await fetch(u);
    if (!r.ok) return false;
    const j = await r.json();
    const d = j.daily;
    const days = d.time.map((t, i) => ({ date: t, tmax: Math.round(d.temperature_2m_max[i]), tmin: Math.round(d.temperature_2m_min[i]),
      rain: d.precipitation_probability_max?.[i] ?? 0, code: d.weather_code?.[i] ?? 0 }));
    setPref('weatherCache', { lat: loc.lat, lon: loc.lon, name: loc.name, fetched: Date.now(), days });
    return true;
  } catch (e) { console.warn('weather', e); return false; }
}
function wxIcon(code) {
  if (code === 0) return '☀️';
  if (code <= 3) return '⛅';
  if (code <= 48) return '🌫️';
  if (code <= 67) return '🌧️';
  if (code <= 82) return '🌦️';
  if (code >= 95) return '⛈️';
  return '☁️';
}
function wxLineHtml() {
  const w = weatherFor(todayStr());
  const loc = pref('weatherLoc', DEFAULT_LOC);
  if (!w) return `<span class="muted">Weather not available${navigator.onLine ? '' : ' offline'} · suggestions ignore weather</span>`;
  return `${wxIcon(w.code)} ${w.tmax}°C max, ${w.tmin}°C min · ${w.rain}% chance of rain · ${esc(loc.name)}`;
}

// ---------- Suggestion context ----------
function todayOccasion() {
  const t = pref('todayOcc', null);
  if (t && t.date === todayStr() && optionsOn().includes(t.occ)) return t.occ;
  return usualOption(new Date().getDay());
}
function suggCtx(occasion, extra = {}) {
  return { items: state.items, occasion, weather: weatherFor(todayStr()), locked: [], logs: state.logs,
    feedback: state.feedback, today: todayStr(), repeatDays: Number(pref('repeatDays', 14)), ...extra };
}

function computeCards(occasion) {
  const res = suggest(suggCtx(occasion));
  const cards = pickDistinct(res.outfits, 3);
  state.sugg = { occasion, all: res.outfits, cards, shown: new Set(cards.map(mainOf)), shortage: res.shortage, swapSeen: cards.map(() => ({})) };
}

async function renderSuggestBox() {
  const box = document.getElementById('suggestBox');
  if (!box) return;
  const occ = todayOccasion();
  const occasions = optionsWith();
  if (!state.sugg || state.sugg.occasion !== occ || state.sugg.stale) computeCards(occ);
  const s = state.sugg;
  const usable = state.items.filter(i => i.category && !i.needsTagging && i.status !== 'retired').length;
  box.innerHTML = `
    <div class="card">
      <div class="title-row"><h2>Outfit ideas</h2><a class="small" href="#/builder">Build my own</a></div>
      <div class="chips scroll" id="sOcc">${occasions.map(o => `<button class="chip ${o === occ ? 'on' : ''}" data-occ="${esc(o)}">${esc(o)}</button>`).join('')}<a class="chip edit" href="#/options">Change</a></div>
      ${usable < 3 ? `<p class="muted mt">Tag at least a top, a bottom and a pair of shoes to get suggestions.</p>`
        : s.cards.length ? s.cards.map((c, i) => cardHtml(c, i)).join('')
        : `<p class="muted mt">No complete outfit for ${esc(occ)} right now${s.shortage ? `: ${esc(s.shortage)}` : ''}.</p>`}
      ${s.cards.length && s.shortage ? `<p class="small muted">Note: ${esc(s.shortage)}.</p>` : ''}
      ${s.cards.length ? '<button class="btn ghost block" id="sMore">More ideas</button>' : ''}
    </div>`;
  // Keep the chosen option in view when the row is longer than the screen.
  const row = document.getElementById('sOcc'), chosen = row.querySelector('.on');
  if (chosen) row.scrollLeft = chosen.offsetLeft - row.offsetLeft - (row.clientWidth - chosen.offsetWidth) / 2;
  document.getElementById('sOcc').onclick = e => {
    const b = e.target.closest('[data-occ]'); if (!b) return;
    setPref('todayOcc', { date: todayStr(), occ: b.dataset.occ });
    renderSuggestBox();
  };
  document.getElementById('sMore')?.addEventListener('click', () => {
    const next = pickDistinct(s.all, 3, s.shown);
    if (!next.length) { s.shown = new Set(); toast('Starting again from the best ideas'); }
    s.cards = next.length ? next : pickDistinct(s.all, 3);
    s.cards.forEach(c => s.shown.add(mainOf(c)));
    s.swapSeen = s.cards.map(() => ({}));
    renderSuggestBox();
  });
  box.querySelectorAll('.scard').forEach(el => el.addEventListener('click', e => onCardClick(e, Number(el.dataset.i))));
  fillThumbs(box);
}

function cardHtml(c, i) {
  return `<div class="scard" data-i="${i}">
    <div class="srow">${c.items.map(it => `<button type="button" class="sitem" data-slot="${it.slot}" data-id="${it.id}" title="${esc(itemName(it))}">
      <div class="ph" data-key="${esc(it.photoKey || '')}"></div><span>${esc(it.category)}</span></button>`).join('')}</div>
    <p class="swaphint small" hidden>Tap an item to swap it for the next best choice.</p>
    <div class="smeta"><span class="score" title="Match score out of 100">${c.score}</span><span class="small muted">${esc(c.reasons.slice(0, 3).join(' · ') || 'A balanced combination')}</span></div>
    <div class="sbtns">
      <button class="btn primary sm" data-act="wear">Wear this</button>
      <button class="btn ghost sm" data-act="swap">Swap</button>
      <button class="btn ghost sm" data-act="save" aria-label="Save outfit">♡ Save</button>
      <button class="btn ghost sm" data-act="no" aria-label="Not for me">✕</button>
    </div></div>`;
}

async function onCardClick(e, i) {
  const s = state.sugg, c = s.cards[i];
  if (!c) return;
  const cardEl = e.currentTarget;
  const act = e.target.closest('[data-act]')?.dataset.act;
  const itemBtn = e.target.closest('.sitem');
  if (itemBtn && cardEl.classList.contains('swapping')) {
    const slot = itemBtn.dataset.slot;
    const seen = s.swapSeen[i][slot] || (s.swapSeen[i][slot] = new Set([itemBtn.dataset.id]));
    let alts = alternatives(c, slot, suggCtx(s.occasion)).filter(a => !seen.has(a.items.find(x => x.slot === slot)?.id));
    if (!alts.length) { seen.clear(); seen.add(itemBtn.dataset.id); alts = alternatives(c, slot, suggCtx(s.occasion)); }
    if (!alts.length) { toast('No other clean item suits this slot'); return; }
    const next = alts[0];
    seen.add(next.items.find(x => x.slot === slot).id);
    s.cards[i] = next;
    await renderSuggestBox();
    const again = document.querySelector(`.scard[data-i="${i}"]`);
    again?.classList.add('swapping'); if (again) again.querySelector('.swaphint').hidden = false;
    return;
  }
  if (itemBtn) { go(`#/item/${itemBtn.dataset.id}`); return; }
  if (act === 'swap') {
    const on = cardEl.classList.toggle('swapping');
    cardEl.querySelector('.swaphint').hidden = !on;
  } else if (act === 'no') {
    await addFeedback('dislike', c);
    const replacement = pickDistinct(s.all.filter(x => x.key !== c.key), 1, new Set([...s.shown, ...s.cards.map(mainOf)]))[0];
    if (replacement) { s.cards[i] = replacement; s.shown.add(mainOf(replacement)); s.swapSeen[i] = {}; }
    else s.cards.splice(i, 1);
    toast('Got it — you won’t see that one again');
    renderSuggestBox();
  } else if (act === 'save') {
    const name = window.prompt('Name this outfit', `${s.occasion} outfit`);
    if (name === null) return;
    await saveOutfit({ name: name.trim() || `${s.occasion} outfit`, itemIds: c.items.map(x => x.id), occasions: [s.occasion] });
    await addFeedback('like', c);
    toast('Outfit saved');
  } else if (act === 'wear') {
    await wearOutfit(c.items.map(x => x.id), s.occasion);
  }
}

async function wearOutfit(itemIds, occasion) {
  const log = newLog(todayStr());
  log.itemIds = [...itemIds];
  log.occasion = occasion || '';
  const match = state.outfits.find(o => comboKey(o.itemIds) === comboKey(itemIds));
  if (match) log.outfitId = match.id;
  await saveLog(log);
  state.sugg = null;
  toast('Logged as today’s outfit');
  if (pref('askLaundry', true)) await laundrySheet(log.itemIds);
  go('#/today');
}

async function addFeedback(kind, c) {
  const f = { id: uid(), kind, key: comboKey(c.items.map(x => x.id)), occasion: state.sugg?.occasion || '', date: todayStr(),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await db.put('feedback', f);
  cloud.pushDoc('feedback', f);
  state.feedback.push(f);
}

async function saveOutfit({ id, name, itemIds, occasions }) {
  const items = itemIds.map(itemById).filter(Boolean);
  const fs = items.filter(i => i.slot !== 'accessory').map(i => Number(i.formality) || 3);
  const existing = id ? state.outfits.find(o => o.id === id) : null;
  const o = { ...(existing || { id: uid(), rating: 0, saved: true, deleted: false, createdAt: new Date().toISOString() }),
    name, itemIds: [...itemIds], occasions: occasions || [], formality: fs.length ? Math.round(fs.reduce((a, b) => a + b, 0) / fs.length) : 3,
    updatedAt: new Date().toISOString() };
  await db.put('outfits', o);
  cloud.pushDoc('outfits', o);
  await loadP3();
  return o;
}

// ---------- Outfit builder ----------
const BUILD_SLOTS = [['top', 'Top'], ['bottom', 'Bottom'], ['full', 'Full outfit'], ['outer', 'Outer layer'], ['footwear', 'Footwear'], ['accessory', 'Accessories']];

async function renderBuilder(arg) {
  let b = state.builder;
  if (!b || (arg && arg !== b.fromArg)) {
    b = state.builder = { fromArg: arg, occasion: todayOccasion(), picks: { top: [], bottom: [], full: [], outer: [], footwear: [], accessory: [] }, locks: new Set(), editingId: null, name: '' };
    if (arg && arg.startsWith('o_')) {
      const o = state.outfits.find(x => x.id === arg.slice(2));
      if (o) { b.editingId = o.id; b.name = o.name; b.occasion = o.occasions?.[0] || b.occasion; o.itemIds.map(itemById).filter(Boolean).forEach(i => b.picks[i.slot].push(i.id)); }
    } else if (arg) {
      const it = itemById(arg);
      if (it) { b.picks[it.slot] = [it.id]; b.locks.add(it.id); }
    }
  }
  const occasions = optionsWith(b.occasion);
  const ids = Object.values(b.picks).flat();
  $view.innerHTML = `
    <div class="title-row"><h1>${b.editingId ? 'Edit outfit' : 'Build an outfit'}</h1><a class="btn ghost sm" href="#/outfits">Saved</a></div>
    <p class="muted small">Choose items yourself, lock the ones you want to keep 🔒, then let WearWise fill the rest.</p>
    <div class="field"><span class="lbl">Occasion</span><div class="chips scroll" id="bOcc">${occasions.map(o => `<button class="chip ${o === b.occasion ? 'on' : ''}" data-occ="${esc(o)}">${esc(o)}</button>`).join('')}</div></div>
    <div class="slots">${BUILD_SLOTS.map(([slot, label]) => {
      const list = b.picks[slot].map(itemById).filter(Boolean);
      return `<div class="slotrow">
        <div class="slotlbl">${label}</div>
        <div class="slotitems">${list.length ? list.map(i => `<div class="slotitem ${b.locks.has(i.id) ? 'locked' : ''}">
            <div class="mini"><div class="ph" data-key="${esc(i.photoKey || '')}"></div></div>
            <span class="small">${esc(itemName(i))}</span>
            <button class="ico-btn" data-lock="${i.id}" aria-label="Lock">${b.locks.has(i.id) ? '🔒' : '🔓'}</button>
            <button class="ico-btn" data-clear="${i.id}" aria-label="Remove">×</button></div>`).join('') : '<span class="muted small">Empty</span>'}</div>
        <button class="btn ghost sm" data-choose="${slot}">${slot === 'accessory' ? 'Add' : list.length ? 'Change' : 'Choose'}</button>
      </div>`;
    }).join('')}</div>
    <button class="btn primary block" id="bFill">Fill the rest for me</button>
    <div class="row gap mt">
      <button class="btn ghost block" id="bSave" ${ids.length ? '' : 'disabled'}>${b.editingId ? 'Save changes' : 'Save outfit'}</button>
      <button class="btn ghost block" id="bWear" ${ids.length ? '' : 'disabled'}>Wear today</button>
    </div>
    <button class="link small mt" id="bReset">Start again</button>`;
  fillThumbs($view);

  document.getElementById('bOcc').onclick = e => { const c = e.target.closest('[data-occ]'); if (!c) return; b.occasion = c.dataset.occ; renderBuilder(); };
  $view.querySelectorAll('[data-lock]').forEach(x => x.onclick = () => { const id = x.dataset.lock; b.locks.has(id) ? b.locks.delete(id) : b.locks.add(id); renderBuilder(); });
  $view.querySelectorAll('[data-clear]').forEach(x => x.onclick = () => { const id = x.dataset.clear; for (const k in b.picks) b.picks[k] = b.picks[k].filter(v => v !== id); b.locks.delete(id); renderBuilder(); });
  $view.querySelectorAll('[data-choose]').forEach(x => x.onclick = () => chooseForSlot(x.dataset.choose));
  document.getElementById('bReset').onclick = () => { state.builder = null; renderBuilder(); };
  document.getElementById('bFill').onclick = () => {
    const locked = [...b.locks].filter(id => itemById(id));
    // a locked full outfit replaces top/bottom and vice versa
    const res = suggest(suggCtx(b.occasion, { locked }));
    const best = res.outfits[0];
    if (!best) { toast(res.shortage ? `Can’t complete it: ${res.shortage}` : 'No matching outfit found', 4000); return; }
    for (const k in b.picks) b.picks[k] = b.picks[k].filter(id => b.locks.has(id));
    for (const it of best.items) if (!b.picks[it.slot].includes(it.id)) {
      if (it.slot === 'accessory') b.picks.accessory.push(it.id); else b.picks[it.slot] = [it.id];
    }
    if (b.picks.full.length) { b.picks.top = b.picks.top.filter(id => b.locks.has(id)); b.picks.bottom = b.picks.bottom.filter(id => b.locks.has(id)); }
    toast(`Filled · match ${best.score}`);
    renderBuilder();
  };
  document.getElementById('bSave').onclick = async () => {
    const name = window.prompt('Name this outfit', b.name || `${b.occasion} outfit`);
    if (name === null) return;
    const o = await saveOutfit({ id: b.editingId, name: name.trim() || `${b.occasion} outfit`, itemIds: Object.values(b.picks).flat(), occasions: [b.occasion] });
    b.editingId = o.id; b.name = o.name;
    toast('Outfit saved');
    renderBuilder();
  };
  document.getElementById('bWear').onclick = async () => {
    const all = Object.values(b.picks).flat();
    state.builder = null;
    await wearOutfit(all, b.occasion);
  };
}

function chooseForSlot(slot) {
  const b = state.builder;
  const list = state.items.filter(i => i.slot === slot && i.status !== 'retired' && !i.needsTagging)
    .sort((x, y) => (x.status === 'clean' ? 0 : 1) - (y.status === 'clean' ? 0 : 1) || itemName(x).localeCompare(itemName(y)));
  const el = document.createElement('div');
  el.className = 'sheet-wrap';
  el.innerHTML = `<div class="sheet tall" role="dialog" aria-modal="true">
    <div class="title-row"><h3>Choose ${esc(BUILD_SLOTS.find(s => s[0] === slot)[1].toLowerCase())}</h3><button class="btn ghost sm" data-close>Close</button></div>
    ${list.length ? `<div class="pickgrid">${list.map(i => `<button type="button" class="pick ${b.picks[slot].includes(i.id) ? 'on' : ''}" data-pick="${i.id}">
      <div class="ph" data-key="${esc(i.photoKey || '')}"></div><span class="pname">${esc(itemName(i))}</span>
      ${i.status !== 'clean' ? `<span class="badge">${esc(STATUS[i.status])}</span>` : ''}<span class="tick">✓</span></button>`).join('')}</div>`
      : '<p class="muted">No tagged items in this slot yet.</p>'}</div>`;
  document.body.appendChild(el);
  fillThumbs(el);
  el.addEventListener('click', e => {
    if (e.target === el || e.target.closest('[data-close]')) { el.remove(); if (slot === 'accessory') renderBuilder(); return; }
    const p = e.target.closest('[data-pick]'); if (!p) return;
    const id = p.dataset.pick;
    if (slot === 'accessory') {
      const arr = b.picks.accessory; const k = arr.indexOf(id);
      if (k >= 0) { arr.splice(k, 1); b.locks.delete(id); } else { arr.push(id); b.locks.add(id); }
      p.classList.toggle('on', k < 0);
      return;
    }
    b.picks[slot].forEach(old => b.locks.delete(old));
    b.picks[slot] = [id]; b.locks.add(id);
    if (slot === 'full') { b.picks.top.forEach(x => b.locks.delete(x)); b.picks.bottom.forEach(x => b.locks.delete(x)); b.picks.top = []; b.picks.bottom = []; }
    if (slot === 'top' || slot === 'bottom') { b.picks.full.forEach(x => b.locks.delete(x)); b.picks.full = []; }
    el.remove(); renderBuilder();
  });
}

// ---------- Saved outfits ----------
async function renderOutfits() {
  const list = state.outfits;
  $view.innerHTML = `
    <div class="title-row"><h1>Saved outfits</h1><a class="btn primary sm" href="#/builder">+ Build</a></div>
    ${list.length ? list.map(o => {
      const its = o.itemIds.map(itemById).filter(Boolean);
      const worn = state.logs.filter(l => l.outfitId === o.id || comboKey(l.itemIds) === comboKey(o.itemIds)).length;
      const unavailable = its.filter(i => i.status !== 'clean');
      return `<div class="card">
        <div class="title-row"><h2>${esc(o.name)}</h2><span class="small muted">${esc((o.occasions || []).join(', '))}</span></div>
        <div class="minirow">${its.map(i => `<a class="mini" href="#/item/${i.id}"><div class="ph" data-key="${esc(i.photoKey || '')}"></div></a>`).join('')}</div>
        <p class="small muted">Worn ${worn} time${worn === 1 ? '' : 's'}${unavailable.length ? ` · ${unavailable.length} item${unavailable.length > 1 ? 's' : ''} not clean` : ''}${its.length < o.itemIds.length ? ' · some items deleted' : ''}</p>
        <div class="row gap wrap">
          <button class="btn primary sm" data-wear="${o.id}">Wear today</button>
          <a class="btn ghost sm" href="#/builder/o_${o.id}">Edit</a>
          <button class="btn danger-ghost sm" data-del="${o.id}">Delete</button>
        </div></div>`;
    }).join('') : '<div class="card soft"><p class="muted">No saved outfits yet. Tap ♡ Save on a suggestion, or build your own.</p></div>'}`;
  fillThumbs($view);
  $view.querySelectorAll('[data-wear]').forEach(b => b.onclick = () => {
    const o = state.outfits.find(x => x.id === b.dataset.wear);
    wearOutfit(o.itemIds.filter(id => itemById(id)), o.occasions?.[0] || todayOccasion());
  });
  $view.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
    if (!(await confirmSheet('Delete this outfit?', 'The items stay in your wardrobe.', 'Delete', true))) return;
    const tomb = { id: b.dataset.del, deleted: true, updatedAt: new Date().toISOString() };
    await db.put('outfits', tomb); cloud.pushDoc('outfits', tomb); await loadP3();
    toast('Outfit deleted'); renderOutfits();
  });
}

// ---------- Settings: weather and suggestions ----------
function suggestSettingsHtml() {
  const loc = pref('weatherLoc', DEFAULT_LOC);
  const rd = Number(pref('repeatDays', 14));
  return `<div class="card">
    <h2>Weather and suggestions</h2>
    <p class="small">Weather location: <b>${esc(loc.name)}</b></p>
    <div class="row gap wrap"><button class="btn ghost sm" id="wxGps">Use my location</button></div>
    <div class="row gap mt"><input class="search nomargin" id="wxQ" type="search" placeholder="Or type a town, e.g. Keffi"><button class="btn ghost sm" id="wxFind">Find</button></div>
    <div id="wxResults" class="hist"></div>
    <label class="field mt">Avoid repeating items worn in the last
      <select id="repeatDays">${[7, 14, 21, 30].map(n => `<option value="${n}" ${n === rd ? 'selected' : ''}>${n} days</option>`).join('')}</select></label>
    <button class="link small" id="fbReset">Clear my likes and dislikes (${state.feedback.length})</button>
  </div>`;
}
function bindSuggestSettings() {
  const setLoc = async loc => {
    setPref('weatherLoc', loc); state.sugg = null;
    toast(`Weather location set to ${loc.name}`);
    await refreshWeather(true); renderSettings();
  };
  document.getElementById('wxGps')?.addEventListener('click', () => {
    if (!navigator.geolocation) { toast('Location is not available on this device.'); return; }
    navigator.geolocation.getCurrentPosition(
      p => setLoc({ lat: Math.round(p.coords.latitude * 1000) / 1000, lon: Math.round(p.coords.longitude * 1000) / 1000, name: 'My location' }),
      () => toast('Location permission was not given. Type your town instead.', 4000), { timeout: 15000 });
  });
  document.getElementById('wxFind')?.addEventListener('click', async () => {
    const q = document.getElementById('wxQ').value.trim();
    const out = document.getElementById('wxResults');
    if (!q) return;
    if (!navigator.onLine) { toast('You are offline.'); return; }
    out.innerHTML = '<p class="small muted">Searching…</p>';
    try {
      const r = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=6&language=en&format=json`);
      const j = await r.json();
      const res = j.results || [];
      out.innerHTML = res.length ? res.map((x, i) => `<a href="#" data-i="${i}"><span>${esc(x.name)}</span><span class="muted">${esc([x.admin1, x.country].filter(Boolean).join(', '))}</span></a>`).join('') : '<p class="small muted">No places found.</p>';
      out.onclick = e => {
        const a = e.target.closest('[data-i]'); if (!a) return;
        e.preventDefault();
        const x = res[Number(a.dataset.i)];
        setLoc({ lat: x.latitude, lon: x.longitude, name: x.name });
      };
    } catch { out.innerHTML = '<p class="small muted">Search failed. Try again.</p>'; }
  });
  document.getElementById('repeatDays')?.addEventListener('change', e => { setPref('repeatDays', Number(e.target.value)); state.sugg = null; toast('Saved'); });
  document.getElementById('fbReset')?.addEventListener('click', async () => {
    if (!(await confirmSheet('Clear likes and dislikes?', 'Outfits you marked “Not for me” may be suggested again.', 'Clear'))) return;
    for (const f of state.feedback) { const t = { id: f.id, deleted: true, updatedAt: new Date().toISOString() }; await db.put('feedback', t); cloud.pushDoc('feedback', t); }
    await loadP3(); state.sugg = null; toast('Cleared'); renderSettings();
  });
}

// =====================================================================
// Phase 4: week planner, trips and packing list, insights
// =====================================================================
async function loadP4() {
  state.plans = (await db.all('plans')).filter(p => !p.deleted).sort((a, b) => a.date.localeCompare(b.date) || (a.createdAt || '').localeCompare(b.createdAt || ''));
  state.trips = (await db.all('trips')).filter(t => !t.deleted).sort((a, b) => a.start.localeCompare(b.start));
}
const plansOn = date => state.plans.filter(p => p.date === date);

async function putRecord(store, obj) {
  obj.updatedAt = new Date().toISOString();
  await db.put(store, obj);
  cloud.pushDoc(store, obj);
}
async function removeRecord(store, id) {
  await putRecord(store, { id, deleted: true });
}

function newPlan(date, extra = {}) {
  return { id: uid(), date, occasion: '', itemIds: [], outfitId: null, tripId: null, done: false, logId: null,
    deleted: false, createdAt: new Date().toISOString(), updatedAt: '', ...extra };
}

function planSuggestions(date, occasion, excludeMains = new Set()) {
  const ctx = { ...suggCtx(occasion), weather: weatherFor(date), today: date };
  const res = suggest(ctx);
  return { list: pickDistinct(res.outfits, 12, excludeMains), all: res.outfits, shortage: res.shortage };
}

// ---------- Week planner ----------
async function renderPlanner() {
  const today = todayStr();
  const days = Array.from({ length: 7 }, (_, i) => addDays(today, i));
  const upcomingTrips = state.trips.filter(t => t.end >= today);
  $view.innerHTML = `
    <div class="title-row"><h1>Planner</h1><a class="btn ghost sm" href="#/trips">Trips</a></div>
    <p class="muted small">Plan outfits for the coming week. On the day, tap “Wear as planned” on the Today screen.</p>
    ${days.map(ds => {
      const ps = plansOn(ds);
      const w = weatherFor(ds);
      const trip = state.trips.find(t => ds >= t.start && ds <= t.end);
      return `<div class="card planday">
        <div class="title-row"><div><b>${esc(dayLabel(ds))}</b>${trip ? ` <span class="tag">✈ ${esc(trip.name)}</span>` : ''}
          ${w ? `<div class="small muted">${wxIcon(w.code)} ${w.tmax}°C · ${w.rain}% rain</div>` : ''}</div>
          <a class="btn ${ps.length ? 'ghost' : 'primary'} sm" href="#/plan/new/${ds}">${ps.length ? '+ Add' : 'Plan'}</a></div>
        ${ps.map(p => planSummaryHtml(p)).join('')}
      </div>`;
    }).join('')}
    ${upcomingTrips.length ? `<div class="card soft"><h2>Upcoming trips</h2><div class="hist">${upcomingTrips.map(t => `<a href="#/trip/${t.id}"><span>${esc(t.name)}</span><span class="muted">${fmtDate(t.start)} – ${fmtDate(t.end)}</span></a>`).join('')}</div></div>` : ''}`;
  fillThumbs($view);
}

function planSummaryHtml(p) {
  const its = p.itemIds.map(itemById).filter(Boolean);
  const notClean = its.filter(i => i.status !== 'clean').length;
  return `<a class="logsum ${p.done ? 'done' : ''}" href="#/plan/${p.id}">
    <div class="minirow">${its.slice(0, 6).map(i => `<div class="mini"><div class="ph" data-key="${esc(i.photoKey || '')}"></div></div>`).join('')}${its.length > 6 ? `<div class="mini more">+${its.length - 6}</div>` : ''}</div>
    <div class="small"><b>${esc(p.occasion || 'No occasion')}</b> · ${its.length} item${its.length === 1 ? '' : 's'}${p.done ? ' · ✓ worn' : ''}${notClean && !p.done ? ` · <span class="warn-text">${notClean} not clean</span>` : ''}</div>
  </a>`;
}

// ---------- Plan editor (reuses the log item picker) ----------
async function renderPlan(arg, arg2) {
  let d = state.logDraft;
  if (!d || d.routeKey !== location.hash || d.kind !== 'plan') {
    let plan;
    if (arg === 'new' || !arg) {
      let date = arg2 && /^\d{4}-\d\d-\d\d$/.test(arg2) ? arg2 : todayStr();
      if (date < todayStr()) date = todayStr();
      plan = newPlan(date);
      plan.occasion = defaultOccasionFor(date);
    } else {
      const found = await db.get('plans', arg);
      if (!found || found.deleted) { go('#/planner'); return; }
      plan = { ...found, itemIds: [...found.itemIds] };
    }
    d = state.logDraft = { kind: 'plan', log: plan, isNew: !arg || arg === 'new', routeKey: location.hash, slot: 'all', q: '', sIdx: -1, sList: null };
  }
  const plan = d.log;
  const occasions = optionsWith(plan.occasion);
  const w = weatherFor(plan.date);
  $view.innerHTML = `
    <div class="title-row"><h1>${d.isNew ? 'Plan an outfit' : 'Edit plan'}</h1><button class="btn ghost sm" id="plCancel">Cancel</button></div>
    <form id="plForm" class="form" autocomplete="off">
      <label class="field">Date<input type="date" name="date" value="${esc(plan.date)}" min="${todayStr()}"></label>
      ${w ? `<p class="small muted">${wxIcon(w.code)} Forecast ${w.tmax}°C max · ${w.rain}% chance of rain</p>` : ''}
      <div class="field"><span>Occasion</span><div class="chips" id="occChips">
        ${occasions.map(o => `<button type="button" class="chip ${plan.occasion === o ? 'on' : ''}" data-occ="${esc(o)}">${esc(o)}</button>`).join('')}
      </div></div>
      <button type="button" class="btn primary block" id="plSuggest">✨ Suggest an outfit</button>
      ${state.outfits.length ? `<div class="field mt"><span>Saved outfits</span><div class="chips scroll" id="plSaved">${state.outfits.map(o => `<button type="button" class="chip" data-outfit="${o.id}">★ ${esc(o.name)}</button>`).join('')}</div></div>` : ''}
      <div class="field mt"><span>Planned items <span class="muted small" id="selCount"></span></span><div id="selected" class="minirow sel"></div></div>
      <div class="field"><span>Tap items to add or remove</span>
        <input class="search" id="pickQ" type="search" placeholder="Search your wardrobe…" value="${esc(d.q)}">
        <div class="chips scroll" id="pickSlots">${[['all', 'All'], ...SLOTS].map(([v, l]) => `<button type="button" class="chip ${d.slot === v ? 'on' : ''}" data-slot="${v}">${esc(l)}</button>`).join('')}</div>
        <div id="picker" class="pickgrid"></div>
      </div>
      <div class="savebar">
        <button type="submit" class="btn primary block" id="plSave">${d.isNew ? 'Save plan' : 'Save changes'}</button>
        ${!d.isNew ? '<button type="button" class="btn danger-ghost block" id="plDelete">Delete plan</button>' : ''}
      </div>
    </form>`;
  renderSelected(); renderPicker();
  document.getElementById('occChips').onclick = e => {
    const b = e.target.closest('[data-occ]'); if (!b) return;
    plan.occasion = plan.occasion === b.dataset.occ ? '' : b.dataset.occ; d.sList = null;
    document.querySelectorAll('#occChips .chip').forEach(c => c.classList.toggle('on', c.dataset.occ === plan.occasion));
  };
  document.querySelector('#plForm [name=date]').onchange = e => { if (e.target.value) { plan.date = e.target.value; d.sList = null; } };
  document.getElementById('plSuggest').onclick = () => {
    if (!plan.occasion) { toast('Choose an occasion first.'); return; }
    if (!d.sList) { const r = planSuggestions(plan.date, plan.occasion); d.sList = r.list; d.sIdx = -1; d.shortage = r.shortage; }
    if (!d.sList.length) { toast(d.shortage ? `No outfit found: ${d.shortage}` : 'No outfit found for this occasion', 4000); return; }
    d.sIdx = (d.sIdx + 1) % d.sList.length;
    plan.itemIds = d.sList[d.sIdx].items.map(i => i.id);
    renderSelected(); renderPicker();
    toast(`Idea ${d.sIdx + 1} of ${d.sList.length} · match ${d.sList[d.sIdx].score} — tap again for another`);
  };
  document.getElementById('plSaved')?.addEventListener('click', e => {
    const b = e.target.closest('[data-outfit]'); if (!b) return;
    const o = state.outfits.find(x => x.id === b.dataset.outfit);
    plan.itemIds = o.itemIds.filter(id => itemById(id)); plan.outfitId = o.id;
    if (!plan.occasion && o.occasions?.[0]) plan.occasion = o.occasions[0];
    renderSelected(); renderPicker(); toast('Saved outfit added');
  });
  document.getElementById('pickQ').oninput = e => { d.q = e.target.value.trim(); renderPicker(); };
  document.getElementById('pickSlots').onclick = e => {
    const b = e.target.closest('[data-slot]'); if (!b) return;
    d.slot = b.dataset.slot;
    document.querySelectorAll('#pickSlots .chip').forEach(c => c.classList.toggle('on', c.dataset.slot === d.slot));
    renderPicker();
  };
  document.getElementById('plCancel').onclick = () => { state.logDraft = null; history.length > 1 ? history.back() : go('#/planner'); };
  document.getElementById('plDelete')?.addEventListener('click', async () => {
    if (!(await confirmSheet('Delete this plan?', 'Your items are not affected.', 'Delete', true))) return;
    await removeRecord('plans', plan.id); await loadP4(); state.logDraft = null; toast('Plan deleted');
    go(plan.tripId ? `#/trip/${plan.tripId}` : '#/planner');
  });
  document.getElementById('plForm').onsubmit = async e => {
    e.preventDefault();
    if (!plan.itemIds.length) { toast('Choose items or tap Suggest.'); return; }
    if (plan.date < todayStr()) { toast('Choose today or a later date.'); return; }
    await putRecord('plans', plan); await loadP4();
    state.logDraft = null; toast('Plan saved');
    go(plan.tripId ? `#/trip/${plan.tripId}` : '#/planner');
  };
}

function defaultOccasionFor(date) {
  const trip = state.trips.find(t => date >= t.start && date <= t.end);
  if (trip) return 'Travel';
  return usualOption(parseDay(date).getDay());
}

// Today: planned outfit card
function plannedTodayHtml() {
  const ps = plansOn(todayStr()).filter(p => !p.done);
  if (!ps.length) return '';
  return `<div class="card planned">
    <h2>Planned for today</h2>
    ${ps.map(p => `${planSummaryHtml(p)}<button class="btn primary block" data-wearplan="${p.id}">Wear as planned</button>`).join('')}
  </div>`;
}
async function wearPlan(id) {
  const p = state.plans.find(x => x.id === id);
  if (!p) return;
  const log = newLog(todayStr());
  log.itemIds = p.itemIds.filter(i => itemById(i)); log.occasion = p.occasion; log.outfitId = p.outfitId || null;
  await saveLog(log);
  p.done = true; p.logId = log.id;
  await putRecord('plans', p); await loadP4();
  toast('Logged as today’s outfit');
  if (pref('askLaundry', true)) await laundrySheet(log.itemIds);
  route();
}

// ---------- Trips ----------
async function renderTrips() {
  const today = todayStr();
  const upcoming = state.trips.filter(t => t.end >= today), past = state.trips.filter(t => t.end < today).reverse();
  const row = t => `<a href="#/trip/${t.id}"><span>${esc(t.name)}</span><span class="muted">${fmtDate(t.start)} – ${fmtDate(t.end)}</span></a>`;
  $view.innerHTML = `
    <div class="title-row"><a class="back" href="#/planner">‹ Planner</a></div>
    <h1>Trips</h1>
    <form class="card form" id="tripForm" autocomplete="off">
      <h2>New trip</h2>
      <label class="field">Trip name<input name="name" required placeholder="e.g. Lagos conference"></label>
      <div class="two"><label class="field">First day<input type="date" name="start" required min="${today}" value="${today}"></label>
      <label class="field">Last day<input type="date" name="end" required min="${today}" value="${addDays(today, 2)}"></label></div>
      <label class="field">Destination <span class="muted small">(optional, for the forecast)</span><input name="dest" placeholder="e.g. Lagos"></label>
      <button class="btn primary block" type="submit">Create trip</button>
    </form>
    ${upcoming.length ? `<div class="card"><h2>Upcoming</h2><div class="hist">${upcoming.map(row).join('')}</div></div>` : ''}
    ${past.length ? `<div class="card soft"><h2>Past trips</h2><div class="hist">${past.map(row).join('')}</div></div>` : ''}`;
  document.getElementById('tripForm').onsubmit = async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const start = fd.get('start'), end = fd.get('end');
    if (end < start) { toast('The last day must be on or after the first day.'); return; }
    const nights = Math.round((parseDay(end) - parseDay(start)) / 86400000) + 1;
    if (nights > 31) { toast('Trips can be up to 31 days.'); return; }
    const t = { id: uid(), name: (fd.get('name') || '').trim() || 'Trip', start, end, dest: (fd.get('dest') || '').trim(),
      dayOcc: {}, extras: defaultExtras(nights), packed: {}, deleted: false, createdAt: new Date().toISOString() };
    await putRecord('trips', t); await loadP4();
    go(`#/trip/${t.id}`);
  };
}

function defaultExtras(nights) {
  return [`Underwear × ${nights}`, `Socks × ${nights}`, 'Sleepwear', 'Toiletries', 'Phone charger', 'Medication'].map(label => ({ id: uid(), label }));
}

async function renderTrip(id) {
  const t = state.trips.find(x => x.id === id);
  if (!t) { go('#/trips'); return; }
  const days = [];
  for (let ds = t.start; ds <= t.end; ds = addDays(ds, 1)) days.push(ds);
  const occasions = optionsWith(days.map(ds => t.dayOcc[ds] || 'Travel'));
  const tripPlans = state.plans.filter(p => p.tripId === t.id);
  // packing list: every item planned for the trip, once, plus extras
  const itemIds = [...new Set(tripPlans.flatMap(p => p.itemIds))].filter(i => itemById(i));
  const packItems = itemIds.map(itemById).sort((a, b) => SLOTS.findIndex(s => s[0] === a.slot) - SLOTS.findIndex(s => s[0] === b.slot));
  const packedCount = packItems.filter(i => t.packed[i.id]).length + t.extras.filter(x => t.packed[x.id]).length;
  const totalPack = packItems.length + t.extras.length;
  $view.innerHTML = `
    <div class="title-row"><a class="back" href="#/trips">‹ Trips</a><button class="btn danger-ghost sm" id="tDel">Delete trip</button></div>
    <h1>${esc(t.name)}</h1>
    <p class="muted small">${fmtDate(t.start)} – ${fmtDate(t.end)} · ${days.length} day${days.length > 1 ? 's' : ''}${t.dest ? ' · ' + esc(t.dest) : ''}</p>
    <button class="btn primary block" id="tAuto">✨ Plan all days for me</button>
    <p class="small muted center">Fills days that have no plan yet, using each day’s occasion and a different main item each day.</p>
    ${days.map(ds => {
      const ps = tripPlans.filter(p => p.date === ds);
      const occ = t.dayOcc[ds] || 'Travel';
      return `<div class="card planday">
        <div class="title-row"><b>${esc(dayLabel(ds))}</b><select class="occsel" data-day="${ds}">${occasions.map(o => `<option ${o === occ ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select></div>
        ${ps.map(planSummaryHtml).join('') || '<p class="small muted">No outfit planned.</p>'}
        <a class="btn ghost sm" href="#/plan/new/${ds}" data-tripday="${ds}">${ps.length ? '+ Add outfit' : 'Plan this day'}</a>
      </div>`;
    }).join('')}
    <div class="card">
      <div class="title-row"><h2>Packing list</h2><span class="small muted">${packedCount} of ${totalPack} packed</span></div>
      ${packItems.length ? `<p class="small muted">Clothes from your plans</p>
        <div class="lrows">${packItems.map(i => `<label class="lrow"><input type="checkbox" data-pack="${i.id}" ${t.packed[i.id] ? 'checked' : ''}><div class="mini"><div class="ph" data-key="${esc(i.photoKey || '')}"></div></div><span>${esc(itemName(i))}${i.status !== 'clean' ? ` <span class="warn-text small">(${esc(STATUS[i.status])})</span>` : ''}</span></label>`).join('')}</div>`
        : '<p class="small muted">Plan the days above and the clothes appear here.</p>'}
      <p class="small muted mt">Other things</p>
      <div class="lrows">${t.extras.map(x => `<label class="lrow"><input type="checkbox" data-pack="${x.id}" ${t.packed[x.id] ? 'checked' : ''}><span>${esc(x.label)}</span><button type="button" class="ico-btn" data-rmx="${x.id}" aria-label="Remove">×</button></label>`).join('')}</div>
      <div class="row gap mt"><input class="search nomargin" id="xNew" placeholder="Add something, e.g. umbrella"><button class="btn ghost sm" id="xAdd">Add</button></div>
      <button class="btn ghost block mt" id="tShare">Share packing list</button>
    </div>`;
  fillThumbs($view);
  const save = async () => { await putRecord('trips', t); await loadP4(); };
  $view.querySelectorAll('.occsel').forEach(s => s.onchange = async () => { t.dayOcc[s.dataset.day] = s.value; await save(); });
  $view.querySelectorAll('[data-tripday]').forEach(a => a.onclick = e => {
    e.preventDefault();
    const ds = a.dataset.tripday;
    const plan = newPlan(ds, { tripId: t.id, occasion: t.dayOcc[ds] || 'Travel' });
    state.logDraft = { kind: 'plan', log: plan, isNew: true, routeKey: `#/plan/new/${ds}`, slot: 'all', q: '', sIdx: -1, sList: null };
    location.hash = `#/plan/new/${ds}`;
  });
  $view.querySelectorAll('[data-pack]').forEach(c => c.onchange = async () => { t.packed[c.dataset.pack] = c.checked; await save(); renderTrip(id); });
  $view.querySelectorAll('[data-rmx]').forEach(b => b.onclick = async e => { e.preventDefault(); t.extras = t.extras.filter(x => x.id !== b.dataset.rmx); await save(); renderTrip(id); });
  document.getElementById('xAdd').onclick = async () => {
    const v = document.getElementById('xNew').value.trim(); if (!v) return;
    t.extras.push({ id: uid(), label: v }); await save(); renderTrip(id);
  };
  document.getElementById('tAuto').onclick = async () => {
    const usedMains = new Set(tripPlans.map(p => p.itemIds).flat());
    let made = 0, missed = 0;
    for (const ds of days) {
      if (tripPlans.some(p => p.date === ds)) continue;
      const occ = t.dayOcc[ds] || 'Travel';
      const r = planSuggestions(ds, occ, usedMains);
      const pick = r.list[0] || pickDistinct(r.all, 1)[0];
      if (!pick) { missed++; continue; }
      usedMains.add(mainOf(pick));
      await putRecord('plans', newPlan(ds, { tripId: t.id, occasion: occ, itemIds: pick.items.map(i => i.id) }));
      made++;
    }
    await loadP4();
    toast(made ? `Planned ${made} day${made > 1 ? 's' : ''}${missed ? ` · ${missed} could not be filled` : ''}` : missed ? 'No suitable outfits found. Check your tags and laundry.' : 'Every day already has a plan.', 4000);
    renderTrip(id);
  };
  document.getElementById('tShare').onclick = async () => {
    const lines = [`Packing list: ${t.name} (${fmtDate(t.start)} – ${fmtDate(t.end)})`, '',
      ...packItems.map(i => `${t.packed[i.id] ? '☑' : '☐'} ${itemName(i)}`), ...t.extras.map(x => `${t.packed[x.id] ? '☑' : '☐'} ${x.label}`)];
    const text = lines.join('\n');
    try {
      if (navigator.share) await navigator.share({ title: `Packing list: ${t.name}`, text });
      else { await navigator.clipboard.writeText(text); toast('Packing list copied'); }
    } catch (e) { if (e.name !== 'AbortError') { try { await navigator.clipboard.writeText(text); toast('Packing list copied'); } catch { toast('Could not share'); } } }
  };
  document.getElementById('tDel').onclick = async () => {
    if (!(await confirmSheet('Delete this trip?', 'Its planned outfits and packing list are removed. Your items are not affected.', 'Delete', true))) return;
    for (const p of tripPlans) await removeRecord('plans', p.id);
    await removeRecord('trips', t.id); await loadP4();
    toast('Trip deleted'); go('#/trips');
  };
}

// ---------- Insights ----------
function bars(rows, opts = {}) {
  const max = Math.max(1, ...rows.map(r => r.n));
  return `<div class="bars">${rows.map(r => `<div class="bar">
    <span class="bl">${r.sw ? `<i class="sw" style="background:${r.sw}"></i>` : ''}${esc(r.label)}</span>
    <span class="bt"><span class="bf" style="width:${Math.max(3, Math.round(100 * r.n / max))}%"></span></span>
    <span class="bn">${opts.money ? naira(r.n) : r.n}</span></div>`).join('')}</div>`;
}

async function renderInsights() {
  const months = Number(pref('insightMonths', 3));
  const idleDays = Number(pref('idleDays', 90));
  const today = todayStr();
  const from = (() => { const d = parseDay(today); d.setMonth(d.getMonth() - months); return dateStr(d); })();
  const inUse = state.items.filter(i => i.status !== 'retired' && i.category);
  const periodLogs = state.logs.filter(l => l.date >= from);
  const wornCount = {};
  for (const l of periodLogs) for (const id of l.itemIds) wornCount[id] = (wornCount[id] || 0) + 1;
  const daysLogged = new Set(periodLogs.map(l => l.date)).size;
  const value = inUse.reduce((s, i) => s + (Number(i.cost) || 0), 0);

  const bySlot = SLOTS.map(([s, l]) => ({ label: l, n: inUse.filter(i => i.slot === s).length })).filter(r => r.n);
  const byForm = Object.entries(FORMALITY).map(([k, v]) => ({ label: `${k} ${v}`, n: inUse.filter(i => String(i.formality) === k).length }));
  const colourCounts = {};
  for (const i of inUse) { const c = (i.colours || [])[0]; if (c) colourCounts[c] = (colourCounts[c] || 0) + 1; }
  const byColour = Object.entries(colourCounts).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([c, n]) => ({ label: cap(c), n, sw: COLOUR_HEX[c] }));

  const most = inUse.filter(i => wornCount[i.id]).sort((a, b) => wornCount[b.id] - wornCount[a.id]).slice(0, 10);
  const least = inUse.slice().sort((a, b) => (wornCount[a.id] || 0) - (wornCount[b.id] || 0) || (a.lastWorn || '').localeCompare(b.lastWorn || '')).slice(0, 10);
  const idleCut = addDays(today, -idleDays);
  const idle = inUse.filter(i => (i.createdAt || '').slice(0, 10) <= idleCut && (!i.lastWorn || i.lastWorn < idleCut) && !(i.idleSnooze && i.idleSnooze > today));
  const withCost = inUse.filter(i => Number(i.cost) > 0);
  const cpw = withCost.map(i => ({ i, v: (i.timesWorn || 0) ? Math.round(i.cost / i.timesWorn) : Number(i.cost) })).sort((a, b) => b.v - a.v);

  const monthPrefix = today.slice(0, 7);
  const occCounts = {};
  for (const l of state.logs.filter(l => l.date.startsWith(monthPrefix))) if (l.occasion) occCounts[l.occasion] = (occCounts[l.occasion] || 0) + 1;
  const byOcc = Object.entries(occCounts).sort((a, b) => b[1] - a[1]).map(([label, n]) => ({ label, n }));

  const gaps = findGaps();
  const itemLink = (i, right) => `<a href="#/item/${i.id}"><span class="hl"><span class="mini xs"><span class="ph" data-key="${esc(i.photoKey || '')}"></span></span>${esc(itemName(i))}</span><span class="muted">${right}</span></a>`;

  $view.innerHTML = `
    <div class="title-row"><h1>Insights</h1>
      <select id="inMonths" class="sel-sm">${[3, 6, 12].map(n => `<option value="${n}" ${n === months ? 'selected' : ''}>Last ${n} months</option>`).join('')}</select></div>
    <div class="stats">
      <div class="stat"><b>${inUse.length}</b><span>items in use</span></div>
      <div class="stat"><b>${periodLogs.length}</b><span>outfits logged</span></div>
      <div class="stat"><b>${daysLogged}</b><span>days logged</span></div>
    </div>
    ${value ? `<p class="small muted center">Wardrobe value (items with a cost entered): <b>${naira(value)}</b></p>` : ''}

    ${gaps.length ? `<div class="card banner-soft"><h2>Gaps to fill</h2><ul class="plain">${gaps.map(g => `<li>${esc(g)}</li>`).join('')}</ul></div>` : ''}

    <div class="card"><h2>Idle items <span class="small muted">(not worn in ${idleDays} days)</span></h2>
      ${idle.length ? `<div class="idle">${idle.map(i => `<div class="idlerow" data-id="${i.id}">
          <a class="mini" href="#/item/${i.id}"><div class="ph" data-key="${esc(i.photoKey || '')}"></div></a>
          <div class="idlemeta"><b class="small">${esc(itemName(i))}</b><span class="small muted">${i.lastWorn ? 'Last worn ' + fmtDate(i.lastWorn) : 'Never worn'}</span>
            <div class="row gap wrap"><button class="btn ghost xs" data-idle="keep">Keep</button><button class="btn ghost xs" data-idle="give">Give away</button><button class="btn ghost xs" data-idle="sell">Sell</button></div></div>
        </div>`).join('')}</div>` : '<p class="small muted">No idle items. Everything is getting worn.</p>'}
      <label class="field mt small">Count an item as idle after
        <select id="idleDays">${[30, 60, 90, 180].map(n => `<option value="${n}" ${n === idleDays ? 'selected' : ''}>${n} days</option>`).join('')}</select></label>
    </div>

    <div class="card"><h2>Most worn</h2>${most.length ? `<div class="hist">${most.map(i => itemLink(i, `${wornCount[i.id]}×`)).join('')}</div>` : '<p class="small muted">Log some outfits to see this.</p>'}</div>
    <div class="card"><h2>Least worn</h2>${least.length ? `<div class="hist">${least.map(i => itemLink(i, `${wornCount[i.id] || 0}×`)).join('')}</div>` : '<p class="small muted">No items yet.</p>'}</div>

    <div class="card"><h2>Cost per wear</h2>
      ${cpw.length ? `<p class="small muted">Highest first — wear these more to get your money’s worth.</p><div class="hist">${cpw.slice(0, 10).map(({ i, v }) => itemLink(i, `${naira(v)} · ${i.timesWorn || 0}×`)).join('')}</div>`
        : '<p class="small muted">Add a cost to items (Edit › More details) to see this.</p>'}</div>

    ${byOcc.length ? `<div class="card"><h2>Occasions this month</h2>${bars(byOcc)}</div>` : ''}
    <div class="card"><h2>Wardrobe mix</h2>
      <p class="small muted">By type</p>${bars(bySlot)}
      <p class="small muted mt">By formality</p>${bars(byForm)}
      ${byColour.length ? `<p class="small muted mt">By main colour</p>${bars(byColour)}` : ''}
    </div>`;
  fillThumbs($view);
  document.getElementById('inMonths').onchange = e => { setPref('insightMonths', Number(e.target.value)); renderInsights(); };
  document.getElementById('idleDays').onchange = e => { setPref('idleDays', Number(e.target.value)); renderInsights(); };
  $view.querySelectorAll('[data-idle]').forEach(b => b.onclick = async () => {
    const it = itemById(b.closest('.idlerow').dataset.id); if (!it) return;
    const act = b.dataset.idle;
    if (act === 'keep') { it.idleSnooze = addDays(today, idleDays); toast(`Kept · won’t be listed again for ${idleDays} days`); }
    else {
      if (!(await confirmSheet(act === 'give' ? 'Give this item away?' : 'Sell this item?', 'It will be retired: removed from your wardrobe and suggestions, but its history is kept.', 'Yes'))) return;
      it.status = 'retired'; it.retiredReason = act === 'give' ? 'Given away' : 'Sold'; it.retiredOn = today;
      toast(act === 'give' ? 'Marked as given away' : 'Marked as sold');
    }
    await saveItem(it); renderInsights();
  });
}

function findGaps() {
  const clean = state.items.filter(i => i.status === 'clean' && i.category && !i.needsTagging);
  const count = fn => clean.filter(fn).length;
  const gaps = [];
  const formalTops = count(i => (i.slot === 'top' || i.slot === 'full') && i.formality >= 4);
  const formalBottoms = count(i => i.slot === 'bottom' && i.formality >= 4);
  const formalFull = count(i => i.slot === 'full' && i.formality >= 4);
  const formalShoes = count(i => i.slot === 'footwear' && i.formality >= 4);
  const belts = count(i => i.category === 'Belt');
  const casualShoes = count(i => i.slot === 'footwear' && i.formality <= 2);
  const casualTops = count(i => (i.slot === 'top' || i.slot === 'full') && i.formality <= 2);
  if (!state.items.length) return [];
  if (formalTops < 2) gaps.push(`Only ${formalTops} clean formal top${formalTops === 1 ? '' : 's'} or native outfit${formalTops === 1 ? '' : 's'} (formality 4–5).`);
  if (formalBottoms < 2 && formalFull < 2) gaps.push(`Only ${formalBottoms} clean pair${formalBottoms === 1 ? '' : 's'} of formal trousers.`);
  if (formalShoes < 2) gaps.push(`Only ${formalShoes} clean pair${formalShoes === 1 ? '' : 's'} of formal shoes. Black and brown cover most outfits.`);
  if (formalBottoms && belts < 2) gaps.push(`Only ${belts} belt${belts === 1 ? '' : 's'}. A black and a brown belt match most shoes.`);
  if (casualShoes < 1) gaps.push('No clean casual footwear (trainers, sandals) for informal outings.');
  if (casualTops < 2) gaps.push(`Only ${casualTops} clean casual top${casualTops === 1 ? '' : 's'} for weekends and outings.`);
  return gaps;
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
  await loadLogs();
  await loadP3();
  await loadP4();
  checkOldOptions();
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
      settleOptions();
    }
    first = false;
  });
  cloud.init();
  // If Firebase is slow or offline, don't keep the user waiting.
  setTimeout(() => { if (first) { first = false; enterApp(); } }, 4000);
})();
