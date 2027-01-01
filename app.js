// WearWise — Phase 1: wardrobe. Phase 2: wear logging, calendar, wear counts, laundry, reminder. Phase 3: weather, suggestions, builder. Phase 4: planner, trips, insights.
import { db, SPACE, whenSaveFails, copyWardrobe } from './db.js';
import { cloud } from './cloud.js';
import {
  loadImageFile, removeBackground, trimTransparent, smoothCreases, applyEdits, compress, detectColours,
  COLOURS, COLOUR_HEX, MAX_SAVE, THUMB
} from './image.js';
import { suggest, pickDistinct, mainOf, alternatives, matesOf, comboKey, OPTION_LIST, SAME_AS, sameOccasion } from './suggest.js';
import { buyCheck, seenBefore } from './buy.js';
import { PREMIUM } from './plan.js';
import { TRADITIONAL, SLOT_OF, USUAL_FORMALITY, USUAL_WEATHER, clothesFor, clothesLabel, fabricsFor } from './clothes.js';
import { guessCountry, defaultsFor, isCountry, isCurrency, weekStart, countryName, countryList, currencyList, formatMoney, symbolOf } from './region.js';
import { makeBackup, openBackup, restoreBackup } from './backup.js';
import { prepareBackground } from './background.js';

export const APP_VERSION = '4.8.0';

// ---------- Reference lists ----------
const SLOTS = [['top', 'Tops'], ['bottom', 'Bottoms'], ['full', 'Full outfits'], ['outer', 'Outer layers'], ['footwear', 'Footwear'], ['accessory', 'Accessories']];
const FORMALITY = { 1: 'Very casual', 2: 'Casual', 3: 'Smart casual', 4: 'Business', 5: 'Formal / ceremonial' };
// The fixed list up to version 4.1.0. People who used it keep these options.
const OLD_OCCASIONS = ['Work', 'Clinic', 'Lecture', 'Church', 'Wedding / owambe', 'Conference', 'Meeting', 'Casual outing', 'Travel', 'Home', 'Exercise'];
const PATTERNS = ['Plain', 'Stripes', 'Checks', 'Print', 'Embroidered'];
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
  wishes: [],
  skipPlan: false,       // true once the person moves past today's planned outfit
  moreToday: false,
  open: {},              // which folded sections are open, so a redraw keeps them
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
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent);
const pref = (k, d) => { try { const v = localStorage.getItem('ww_' + k); return v === null ? d : JSON.parse(v); } catch { return d; } };
const setPref = (k, v) => { try { localStorage.setItem('ww_' + k, JSON.stringify(v)); } catch (e) { if (k !== 'weatherCache') notSaved(e); } };

// ---------- Country, currency and temperature ----------
// Saved as { id, country, currency, unit, updatedAt }. `guess` marks one worked out from the phone, `moved` one carried over from before 4.5.0.
const OLD_REGION = { id: 'region', country: 'NG', currency: 'NGN', unit: 'C', updatedAt: '' };
const region = () => pref('region', null) || OLD_REGION;
const money = n => formatMoney(n, region().currency);
const catName = c => clothesLabel(c, region().country);
const temp = w => region().unit === 'F' ? `${w.tmaxF ?? Math.round(w.tmax * 9 / 5 + 32)}°F` : `${w.tmax}°C`;
const validRegion = r => !!r && isCountry(r.country) && isCurrency(r.currency) && ['C', 'F'].includes(r.unit);
function saveRegion(change) {
  const { country, currency, unit } = { ...region(), ...change };
  const rec = { id: 'region', country, currency, unit, updatedAt: new Date().toISOString() };
  setPref('region', rec);
  cloud.pushDoc('settings', rec);
}
// First opening of 4.5.0. Anyone who already used WearWise keeps Naira, Celsius and their town.
function checkRegion() {
  if (validRegion(pref('region', null))) return;
  let used = hasRecords();
  try { used = used || Object.keys(localStorage).some(k => k.startsWith('ww_') && !['ww_bgReady', 'ww_region', ...PHONE_PREFS.filter(x => SPACE || PEOPLE_PREFS.includes(x)).map(x => 'ww_' + x)].includes(k)); } catch {}
  if (used) {
    setPref('region', { ...OLD_REGION, moved: true });
    if (!pref('weatherLoc', null)) setPref('weatherLoc', OLD_TOWN);
  } else setPref('region', { id: 'region', ...defaultsFor(guessCountry() || 'GB'), updatedAt: '', guess: true });
}
async function syncRegion(settings) {
  const remote = settings.find(r => r.id === 'region' && validRegion(r)), local = pref('region', null);
  if (remote && (!local || local.guess || remote.updatedAt > local.updatedAt)) setPref('region', remote);
  else if (local && !local.guess && (!remote || local.updatedAt > remote.updatedAt)) cloud.pushDoc('settings', local);
}

// Every change that could not be saved is announced, each time, and the screen goes back to what is really saved.
function notSaved(e) {
  console.error(e);
  if (document.getElementById('notSaved')) return;
  document.getElementById('toast').classList.remove('show');
  const full = /quota|space|full/i.test(`${e?.name} ${e?.message}`);
  const el = document.createElement('div');
  el.className = 'sheet-wrap'; el.id = 'notSaved';
  el.innerHTML = `<div class="sheet" role="alertdialog" aria-modal="true"><h3>Your last change was not saved</h3>
    <p>${full ? 'This phone has no space left. Delete some files, videos or apps you no longer need, then try again.' : 'The phone could not save it. Close WearWise fully, open it again and try once more.'}</p>
    <p class="small muted">What you saved before is still here.</p>
    <button class="btn primary block" data-a="ok">OK</button></div>`;
  el.querySelector('[data-a=ok]').onclick = async () => {
    el.remove();
    try { await loadItems(); await loadLogs(); await loadP3(); await loadP4(); await refreshScreen(); } catch (x) { console.warn(x); }
  };
  document.body.appendChild(el);
}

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
// Small menu for less common actions. items: [label, action, danger]
function menuSheet(title, note, items) {
  document.getElementById('toast').classList.remove('show');
  const el = document.createElement('div');
  el.className = 'sheet-wrap';
  el.innerHTML = `<div class="sheet menu" role="dialog" aria-modal="true"><h3>${esc(title)}</h3>${note ? `<p class="small muted">${esc(note)}</p>` : ''}
    ${items.map(([label, , danger], i) => `<button class="menuitem ${danger ? 'red' : ''}" data-i="${i}">${esc(label)}</button>`).join('')}
    <button class="btn ghost block" data-close>Close</button></div>`;
  el.addEventListener('click', e => {
    const b = e.target.closest('[data-i]');
    if (b || e.target === el || e.target.closest('[data-close]')) el.remove();
    if (b) items[Number(b.dataset.i)][1]();
  });
  document.body.appendChild(el);
}
// A section that opens when tapped. Stays open when the screen is redrawn.
const fold = (key, title, sub, body) => `<details class="card fold" data-fold="${key}" ${state.open[key] ? 'open' : ''}>
  <summary><span><b>${esc(title)}</b>${sub ? `<small class="muted">${esc(sub)}</small>` : ''}</span></summary><div class="foldbody">${body}</div></details>`;
$view.addEventListener('toggle', e => { const k = e.target.dataset?.fold; if (k) state.open[k] = e.target.open; }, true);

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
  try { used = used || Object.keys(localStorage).some(k => k.startsWith('ww_') && !['ww_bgReady', 'ww_region', ...PHONE_PREFS.filter(x => SPACE || PEOPLE_PREFS.includes(x)).map(x => 'ww_' + x)].includes(k)); } catch {}
  if (used) moveOldOptions(); else setPref('newUser', true);
}

// Newest choice wins between phones. Two phones that both came from an old version keep each other's own options.
async function syncOptions() {
  const settings = await cloud.pullCol('settings');
  await syncRegion(settings);
  const remote = settings.find(r => r.id === 'options' && Array.isArray(r.on) && r.on.length);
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
  return c ? `${cap(c)} ${catName(item.category).toLowerCase()}` : catName(item.category);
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
  builder: openInChooser,
  outfits: renderOutfits,
  insights: renderInsights,
  planner: renderPlanner,
  plan: renderPlan,
  trips: renderTrips,
  trip: renderTrip,
  settings: renderSettings,
  options: renderOptions,
  buy: renderBuy,
  check: renderCheck,
  wish: renderWish
};

function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }

async function route() {
  const [name, ...args] = (location.hash.replace(/^#\/?/, '') || 'today').split('/');
  const fn = routes[name] || renderToday;
  document.querySelectorAll('.tabbar a').forEach(a => a.classList.toggle('on', a.dataset.tab === ({ item: 'wardrobe', edit: 'wardrobe', editor: 'add', day: 'calendar', log: 'today', builder: 'today', outfits: 'today', planner: 'calendar', plan: 'calendar', trips: 'calendar', trip: 'calendar', insights: 'wardrobe', buy: 'add', check: 'add', wish: 'add', options: '' }[name] || name)));
  window.scrollTo(0, 0);
  state.picking = null;
  try { await fn(...args); } catch (e) { console.error(e); $view.innerHTML = `<div class="card"><p>Something went wrong: ${esc(e.message)}</p></div>`; }
}
window.addEventListener('hashchange', route);
// Redraws after news from the cloud, but never while the person is filling something in.
async function refreshScreen() {
  if (document.querySelector('.sheet-wrap') || state.picking || /^#\/(editor|edit|log|plan|trip|check|wish|buy|options)/.test(location.hash) || $app.classList.contains('gate')) return;
  const y = window.scrollY;
  await route();
  window.scrollTo(0, y);
}
if (new URLSearchParams(location.search).get('app') === 'android') setPref('androidApp', true);

// ---------- Today ----------
async function renderToday() {
  const toTag = state.items.filter(i => i.needsTagging && i.status !== 'retired').length;
  const laundry = state.items.filter(i => i.status === 'laundry').length;
  const today = todayStr();
  const todays = logsOn(today), noPlace = todays.filter(l => !l.place).pop();
  const who = cloud.user?.name || pref('signedIn', '') || '';
  const name = who && !who.includes('@') ? ', ' + esc(cap(who.split(' ')[0])) : '';
  $view.innerHTML = `
    <section class="hero">
      <p class="muted small">${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}<span id="wxLine">${wxLineHtml()}</span></p>
      <h1>What to wear today${name}</h1>
    </section>
    ${installBanner()}
    ${reminderDue() ? '<div class="card banner"><b>What did you wear today?</b><a class="btn primary sm" href="#/log/new">Add it</a></div>' : ''}
    ${todays.length ? `<div class="card"><div class="title-row"><h2>You’re wearing</h2><a class="small" href="#/day/${today}">View day</a></div>${todays.map(logSummaryHtml).join('')}
      ${noPlace ? '<button class="link small" id="addPlace">Add where you are going</button>' : ''}
      ${state.moreToday ? '' : '<button class="btn ghost block" id="moreToday">Dress for something else</button>'}</div>` : ''}
    ${!todays.length || state.moreToday ? '<div id="suggestBox"></div>' : ''}
    ${toTag || laundry ? `<div class="card rows">
      ${toTag ? `<a href="#/wardrobe" data-quick="totag"><span>${toTag} photo${toTag === 1 ? '' : 's'} to tag</span><span class="muted">›</span></a>` : ''}
      ${laundry ? `<a href="#/wardrobe" data-quick="laundry"><span>${laundry} item${laundry === 1 ? '' : 's'} in the laundry</span><span class="muted">›</span></a>` : ''}
    </div>` : ''}`;
  $view.querySelectorAll('[data-quick]').forEach(a => a.addEventListener('click', () => {
    const tag = a.dataset.quick === 'totag';
    state.filters = { ...state.filters, q: '', colour: '', formality: '', slot: tag ? 'totag' : 'all', status: tag ? 'active' : 'laundry' };
  }));
  document.getElementById('addPlace')?.addEventListener('click', () => placeSheet(noPlace));
  document.getElementById('moreToday')?.addEventListener('click', () => { state.moreToday = true; renderToday(); });
  fillThumbs($view);
  bindInstall();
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
    list = list.filter(i => [itemName(i), i.category, i.category && catName(i.category), i.brand, ...(i.colours || []), ...(i.occasions || []), i.fabric, i.pattern]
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
    <div class="title-row"><h1>Wardrobe</h1><span class="headlinks">${state.items.length ? '<button class="link small" id="selBtn">Select</button>' : ''}<a class="small" href="#/insights">Insights ›</a></span></div>
    <div class="searchrow"><input class="search" id="q" type="search" placeholder="Search your wardrobe…" value="${esc(f.q)}"><button class="btn ghost" id="fBtn"></button></div>
    <div class="chips scroll" id="slotChips">
      ${[['all', 'All'], ...(toTagCount ? [['totag', `To tag (${toTagCount})`]] : []), ...SLOTS]
        .map(([v, l]) => `<button class="chip ${f.slot === v ? 'on' : ''}" data-v="${v}">${esc(l)}</button>`).join('')}
    </div>
    <div id="fNote"></div>
    <div id="grid" class="grid"></div>
    <div id="selBar"></div>`;
  bindSelecting();
  const rerender = () => renderGrid();
  const q = document.getElementById('q');
  q.oninput = () => { f.q = q.value.trim(); rerender(); };
  document.getElementById('slotChips').onclick = e => {
    const v = e.target.dataset.v; if (!v) return;
    f.slot = v;
    document.querySelectorAll('#slotChips .chip').forEach(c => c.classList.toggle('on', c.dataset.v === v));
    rerender();
  };
  // One Filter button. The note underneath always says which filters are on.
  const note = () => {
    const on = [f.colour && cap(f.colour), f.formality && FORMALITY[f.formality], f.status !== 'active' && (STATUS[f.status] || 'Including retired')].filter(Boolean);
    document.getElementById('fBtn').textContent = on.length ? `Filter (${on.length})` : 'Filter';
    const dirty = f.status === 'laundry' && state.items.some(i => i.status === 'laundry');
    document.getElementById('fNote').innerHTML = on.length ? `<div class="filternote"><span class="small">Showing: ${esc(on.join(', '))}</span><button class="btn ghost xs" id="fClear">Clear</button>${dirty ? '<button class="btn primary xs" id="allClean">Mark all clean</button>' : ''}</div>` : '';
    document.getElementById('fClear')?.addEventListener('click', () => { Object.assign(f, { colour: '', formality: '', status: 'active' }); note(); rerender(); });
    document.getElementById('allClean')?.addEventListener('click', async () => {
      for (const it of state.items.filter(i => i.status === 'laundry')) { it.status = 'clean'; it.updatedAt = new Date().toISOString(); await db.putItem(it); cloud.pushItem(it); }
      await loadItems(); toast('All marked clean'); f.status = 'active'; note(); rerender();
    });
  };
  document.getElementById('fBtn').onclick = () => {
    const el = document.createElement('div');
    el.className = 'sheet-wrap';
    el.innerHTML = `<div class="sheet form" role="dialog" aria-modal="true"><h3>Filter and sort</h3>
      <label class="field">Colour<select id="fColour">${opt('', 'Any colour', f.colour)}${COLOURS.map(([n]) => opt(n, cap(n), f.colour)).join('')}</select></label>
      <label class="field">How formal<select id="fForm">${opt('', 'Any', f.formality)}${Object.entries(FORMALITY).map(([k, v]) => opt(k, v, f.formality)).join('')}</select></label>
      <label class="field">Show<select id="fStatus">${opt('active', 'Clothes in use', f.status)}${opt('', 'Everything, including retired', f.status)}${Object.entries(STATUS).map(([k, v]) => opt(k, v, f.status)).join('')}</select></label>
      <label class="field">Order<select id="fSort">${opt('recent', 'Recently added', f.sort)}${opt('most', 'Most worn', f.sort)}${opt('least', 'Least worn', f.sort)}${opt('last', 'Last worn', f.sort)}${opt('name', 'Name A–Z', f.sort)}</select></label>
      <button class="btn primary block" data-close>Show clothes</button></div>`;
    el.addEventListener('click', e => { if (e.target === el || e.target.closest('[data-close]')) el.remove(); });
    document.body.appendChild(el);
    [['fColour', 'colour'], ['fForm', 'formality'], ['fStatus', 'status'], ['fSort', 'sort']].forEach(([id, k]) => {
      document.getElementById(id).onchange = e => { f[k] = e.target.value; note(); rerender(); };
    });
  };
  note();
  renderGrid();
}

// Choosing several clothes at once, with the Select button or by holding a finger on one.
function bindSelecting() {
  const btn = document.getElementById('selBtn'), bar = document.getElementById('selBar');
  let held = false;
  const show = () => {
    const sel = state.picking;
    btn && (btn.textContent = sel ? 'Cancel' : 'Select');
    document.querySelectorAll('#grid .tile').forEach(t => { const on = !!sel?.has(t.dataset.id); t.classList.toggle('on', on); if (sel) t.setAttribute('aria-pressed', on); else t.removeAttribute('aria-pressed'); });
    document.getElementById('grid')?.classList.toggle('picking', !!sel);
    if (!sel) { bar.innerHTML = ''; return; }
    const chosen = state.items.filter(i => sel.has(i.id)), n = chosen.length;
    const isSet = n > 1 && !!chosen[0].setId && chosen.every(i => i.setId === chosen[0].setId) && matesOf(chosen[0], state.items).length === n - 1;
    bar.innerHTML = `<div class="savebar selbar"><span class="small" aria-live="polite">${n ? `${n} selected` : 'Tap the clothes you want'}</span>
      <div class="two"><button class="btn ghost" id="selSet" ${n > 1 ? '' : 'disabled'}>${isSet ? 'Separate the set' : 'Make a set'}</button><button class="btn danger" id="selDel" ${n ? '' : 'disabled'}>Delete</button></div></div>`;
    document.getElementById('selDel').onclick = async () => {
      if (!(await confirmSheet(n === 1 ? 'Delete this item?' : `Delete these ${n} items?`, `The photo${n === 1 ? '' : 's'} and all details will be removed for good. To keep the history of an item, open it and retire it instead.`, 'Delete', true))) return;
      await deleteItems(chosen);
      state.picking = null; toast(n === 1 ? 'Item deleted' : `${n} items deleted`); renderWardrobe();
    };
    document.getElementById('selSet').onclick = async () => {
      if (!isSet && chosen.some(i => !i.category || i.needsTagging || i.status === 'retired')) { toast('Only clothes in use that have a category can be in a set.', 4000); return; }
      const setId = isSet ? '' : uid();
      for (const i of chosen) { i.setId = setId; await saveItem(i); }
      state.picking = null; toast(isSet ? 'No longer a set' : 'Saved. They will always be worn together.'); await renderWardrobe();
      if (!isSet) document.querySelector(`.setbox [data-id="${chosen[0].id}"]`)?.scrollIntoView({ block: 'center' });
    };
  };
  const flip = id => { const s = state.picking; if (s.has(id)) s.delete(id); else s.add(id); show(); };
  btn?.addEventListener('click', () => { state.picking = state.picking ? null : new Set(); show(); });
  const grid = document.getElementById('grid');
  grid.addEventListener('pointerdown', () => { held = false; });
  grid.addEventListener('contextmenu', e => {
    const t = e.target.closest('.tile'); if (!t) return;
    e.preventDefault(); held = true;
    if (!state.picking) { state.picking = new Set([t.dataset.id]); show(); }
  });
  grid.addEventListener('click', e => {
    const t = e.target.closest('.tile'); if (!t || !(state.picking || held)) return;
    e.preventDefault();
    if (held) held = false; else flip(t.dataset.id);
  });
  state.showPicking = show;
}
async function deleteItems(list) {
  for (const it of list) {
    if (it.photoKey) { await db.deletePhoto(it.photoKey); dropThumb(it.photoKey); }
    const tomb = { id: it.id, deleted: true, updatedAt: new Date().toISOString() };
    await db.putItem(tomb);
    cloud.pushItem(tomb);
  }
  await loadItems();
}

async function renderGrid() {
  const grid = document.getElementById('grid');
  if (!grid) return;
  const list = filteredItems();
  if (!state.items.length) {
    grid.outerHTML = `<div class="empty" id="grid"><p>Your wardrobe is empty.</p><a class="btn primary" href="#/add">Add your first item</a></div>`;
    return;
  }
  if (!list.length) { grid.innerHTML = '<p class="muted center span">Nothing to show here.</p>'; return; }
  const tile = i => `
    <a class="tile ${i.status !== 'clean' ? 'dim' : ''} ${state.picking?.has(i.id) ? 'on' : ''}" href="#/item/${i.id}" data-id="${i.id}">
      <div class="ph" data-key="${esc(i.photoKey || '')}"></div>
      <div class="cap">${esc(itemName(i))}</div>
      ${i.needsTagging ? '<span class="badge warn">To tag</span>' : i.status !== 'clean' ? `<span class="badge">${esc(STATUS[i.status] || '')}</span>` : ''}
      ${matesOf(i, state.items).length && together(i).length < 2 ? '<span class="badge right">Set</span>' : ''}
      <span class="tick">✓</span>
    </a>`;
  // Pieces of a set are shown side by side in one frame, where the first of them would be.
  const together = i => i.setId ? list.filter(x => x.setId === i.setId) : [i];
  grid.innerHTML = list.map(i => {
    const set = together(i);
    return set.length < 2 ? tile(i) : set[0] === i ? `<div class="setbox span"><b>Worn together</b><div class="grid">${set.map(tile).join('')}</div></div>` : '';
  }).join('');
  if (state.picking) state.showPicking();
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
    <h1>Add clothes</h1>
    <p class="muted">Lay the item flat or hang it against a plain wall, in good light.</p>
    <div class="bigbtns">
      <button class="big" id="camBtn"><span class="ico">📷</span>Take a photo</button>
      <button class="big" id="galBtn"><span class="ico">🖼️</span>Choose photos<small>Pick one, or several to tag later</small></button>
    </div>
    <a class="card fold linkrow mt" href="#/buy"><span><b>Should I buy this?</b><small class="muted">${state.wishes.length ? `Check something in a shop · Wishlist (${state.wishes.length})` : 'Check something in a shop before you pay'}</small></span></a>`;
  document.getElementById('camBtn').onclick = () => pickFiles(false, true).then(f => f[0] && startDraft(f[0]));
  document.getElementById('galBtn').onclick = () => pickFiles(true).then(f => f.length > 1 ? bulkImport(f) : f[0] && startDraft(f[0]));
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
  state.allCats = false; state.open.moreTags = false;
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

// Says what went wrong, and what to do about it.
const bgProblem = e => !navigator.onLine && e.code === 'download' ? 'You are offline. The background tool has to download once first.'
  : e.code === 'download' ? 'The background tool did not finish downloading. Tap again and it will carry on from where it stopped.'
  : e.code === 'nothing' ? 'WearWise could not find the item in this photo. Try a plainer background or better light.'
  : e.code === 'old' ? 'This browser is too old to remove backgrounds. Update it and try again.'
  : `This phone could not remove the background. Close other apps and try again. (${String(e.message).slice(0, 80)})`;
async function runBgRemoval() {
  const d = state.draft;
  if (!d || !d.source || d.busy) return;
  if (d.cut) { d.useCut = true; d.crop = { top: 0, bottom: 0, left: 0, right: 0 }; refreshPreview(); return; }
  d.busy = true;
  updateBgUi('Removing background…');
  try {
    const source = d.source, done = await removeBackground(source, (p) => {
      if (state.draft === d) updateBgUi(p < 1 ? `Downloading background tool… ${Math.round(p * 100)}%` : 'Removing background…');
    });
    setPref('bgReady', true);
    if (d.source !== source) { d.busy = false; return runBgRemoval(); } // the photo was changed meanwhile
    d.full = done.full; d.cut = done.cut;
    if (state.draft === d) {
      d.useCut = true;
      d.crop = { top: 0, bottom: 0, left: 0, right: 0 };
    }
  } catch (e) {
    console.warn(e);
    toast(bgProblem(e), 6000);
  }
  d.busy = false;
  if (state.draft === d && document.getElementById('bgStatus')) refreshPreview();
}

// Correcting a cut-out by hand: rub out what was left behind, bring back what was lost.
function touchUp(d) {
  const none = { top: 0, bottom: 0, left: 0, right: 0 }, turn = ((d.rotation % 360) + 360) % 360;
  const plain = applyEdits(d.source, turn, none), W = plain.width, H = plain.height;
  let mask = applyEdits(d.full, turn, none), creases = !!d.creases, photo = creases ? smoothCreases(plain, mask) : plain, mode = 'out', before = [], stroke = null, pinch = null, zoom = { s: 1, x: 0, y: 0 }, queued = false;
  const fingers = new Map();
  const el = document.createElement('div');
  el.className = 'touch';
  el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', 'Touch up');
  el.innerHTML = `<div class="title-row"><h2>Touch up</h2><button class="btn ghost sm" data-a="undo" disabled>Undo</button></div>
    <p class="small muted" id="tuHint"></p>
    <div class="tustage"><canvas width="${W}" height="${H}"></canvas></div>
    <div class="two"><button class="btn" data-mode="out">Rub out</button><button class="btn" data-mode="in">Bring back</button></div>
    <label class="field">Brush size<input type="range" id="tuSize" min="8" max="70" value="26"></label>
    <button class="btn ghost" data-a="creases"></button>
    <div class="two"><button class="btn ghost" data-a="cancel">Cancel</button><button class="btn primary" data-a="done">Done</button></div>`;
  const stage = el.querySelector('.tustage'), view = el.querySelector('canvas'), v = view.getContext('2d'), size = el.querySelector('#tuSize');
  const copy = c => { const o = document.createElement('canvas'); o.width = W; o.height = H; o.getContext('2d').drawImage(c, 0, 0); return o; };
  // What stays is shown in full, what goes is shown faintly so it can be found again.
  const draw = () => {
    queued = false;
    v.globalCompositeOperation = 'source-over'; v.globalAlpha = 1; v.clearRect(0, 0, W, H); v.drawImage(photo, 0, 0);
    v.globalCompositeOperation = 'destination-in'; v.drawImage(mask, 0, 0);
    v.globalCompositeOperation = 'destination-over'; v.globalAlpha = 0.22; v.drawImage(photo, 0, 0);
  };
  const redraw = () => { if (!queued) { queued = true; requestAnimationFrame(draw); } };
  const place = () => {
    const k = Math.min(stage.clientWidth / W, stage.clientHeight / H), w = W * k, h = H * k;
    view.style.width = w + 'px'; view.style.height = h + 'px';
    const mx = Math.max(0, (w * zoom.s - stage.clientWidth) / 2), my = Math.max(0, (h * zoom.s - stage.clientHeight) / 2);
    zoom.x = Math.min(mx, Math.max(-mx, zoom.x)); zoom.y = Math.min(my, Math.max(-my, zoom.y));
    view.style.transform = `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})`;
  };
  const setMode = m => {
    mode = m;
    el.querySelectorAll('[data-mode]').forEach(b => { b.classList.toggle('primary', b.dataset.mode === m); b.classList.toggle('ghost', b.dataset.mode !== m); b.setAttribute('aria-pressed', b.dataset.mode === m); });
    el.querySelector('#tuHint').textContent = `${m === 'out' ? 'Rub over anything that should not be there.' : 'Rub over the faint parts you want back.'} Use two fingers to zoom in.`;
  };
  const creaseBtn = el.querySelector('[data-a=creases]');
  const nameCreases = () => { creaseBtn.textContent = creases ? '✓ Creases smoothed. Tap to undo' : 'Smooth creases in the cloth'; creaseBtn.setAttribute('aria-pressed', creases); };
  nameCreases();
  const undoBtn = el.querySelector('[data-a=undo]');
  const undo = () => { if (before.length) mask = before.pop(); undoBtn.disabled = !before.length; redraw(); };
  const point = e => { const r = view.getBoundingClientRect(); return { x: (e.clientX - r.left) * W / r.width, y: (e.clientY - r.top) * H / r.height, w: Number(size.value) * W / r.width }; };
  const paint = (a, b) => {
    const c = mask.getContext('2d');
    c.globalCompositeOperation = mode === 'out' ? 'destination-out' : 'source-over';
    c.strokeStyle = '#fff'; c.lineCap = 'round'; c.lineWidth = b.w;
    c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x + 0.01, b.y); c.stroke();
    c.globalCompositeOperation = 'source-over';
    redraw();
  };
  const spread = () => { const [a, b] = [...fingers.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
  stage.onpointerdown = e => {
    e.preventDefault(); stage.setPointerCapture(e.pointerId);
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (fingers.size === 1) {
      before.push(copy(mask)); if (before.length > 8) before.shift();
      undoBtn.disabled = false; stroke = point(e); paint(stroke, stroke);
    } else if (fingers.size === 2) {
      if (stroke) { stroke = null; undo(); } // the first finger was the start of a zoom, not a rub
      pinch = { ...spread(), z: { ...zoom } };
    }
  };
  stage.onpointermove = e => {
    if (!fingers.has(e.pointerId)) return;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && fingers.size === 2) {
      const n = spread(), r = stage.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const s = Math.min(6, Math.max(1, pinch.z.s * n.d / pinch.d)), k = s / pinch.z.s;
      zoom = { s, x: n.x - cx - (pinch.x - cx - pinch.z.x) * k, y: n.y - cy - (pinch.y - cy - pinch.z.y) * k };
      place();
    } else if (stroke) { const p = point(e); paint(stroke, p); stroke = p; }
  };
  stage.onpointerup = stage.onpointercancel = e => { fingers.delete(e.pointerId); stroke = null; if (!fingers.size) pinch = null; };
  const close = () => { el.remove(); document.body.classList.remove('noscroll'); window.removeEventListener('resize', place); window.removeEventListener('hashchange', close); };
  el.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.mode) setMode(b.dataset.mode);
    else if (b.dataset.a === 'undo') undo();
    else if (b.dataset.a === 'creases') { creases = !creases; photo = creases ? smoothCreases(plain, mask) : plain; nameCreases(); redraw(); }
    else if (b.dataset.a === 'cancel') close();
    else if (b.dataset.a === 'done') {
      d.creases = creases;
      const out = copy(photo), c = out.getContext('2d');
      c.globalCompositeOperation = 'destination-in'; c.drawImage(mask, 0, 0);
      d.full = applyEdits(out, (360 - turn) % 360, none); d.cut = trimTransparent(d.full);
      d.crop = { ...none }; document.querySelectorAll('#cropPanel input').forEach(r => { r.value = 0; });
      close(); refreshPreview();
    }
  });
  document.body.appendChild(el); document.body.classList.add('noscroll');
  window.addEventListener('resize', place); window.addEventListener('hashchange', close);
  setMode('out'); place(); draw();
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
    bgBtn.hidden = !!d.fromCut;
    const tu = document.getElementById('tuBtn');
    if (tu) tu.hidden = !(d.useCut && d.cut && d.full);
  }
  updateBgUi(d.busy ? document.getElementById('bgStatus')?.textContent : (!pref('bgReady', false) && !(d.useCut && d.cut) ? 'First use downloads about 8 MB once.' : ''));
}

function chipGroupHtml(key, options, multi) {
  const d = state.draft, val = d.item[key];
  return options.map(([v, l, sw]) => {
    const on = multi ? (val || []).includes(v) : String(val) === String(v);
    return `<button type="button" class="chip ${on ? 'on' : ''}" data-group="${key}" data-v="${esc(v)}">${sw ? `<i class="sw" style="background:${sw}"></i>` : ''}${esc(l)}</button>`;
  }).join('');
}
const GROUPS = {
  category: () => [clothesFor(region().country, [...state.items.map(i => i.category), state.draft?.item.category], state.worldCats).map(c => [c, catName(c)]), false],
  formality: () => [Object.entries(FORMALITY).map(([k, v]) => [k, `${k} ${v}`]), false],
  occasions: () => [optionsWith(state.draft?.item.occasions).map(o => [o, o]), true],
  colours: () => [COLOURS.map(([n]) => [n, cap(n), COLOUR_HEX[n]]), true],
  pattern: () => [PATTERNS.map(p => [p, p]), false],
  fabric: () => [fabricsFor(region().country, state.draft?.item.fabric).map(p => [p, p]), false],
  weather: () => [WEATHER.map(p => [p, p]), true],
  status: () => [Object.entries(STATUS).map(([k, v]) => [k, v]), false]
};
function renderChipGroup(key) {
  const el = document.querySelector(`.chips[data-for="${key}"]`);
  if (!el) return;
  const [opts, multi] = GROUPS[key]();
  el.innerHTML = key !== 'category' ? chipGroupHtml(key, opts, multi)
    : SLOTS.map(([slot, label]) => `<small class="chiphead">${label}</small>${chipGroupHtml(key, opts.filter(([c]) => SLOT_OF[c] === slot), multi)}`).join('')
      + (state.worldCats ? '' : '<button type="button" class="link small" data-world>Show traditional clothes from every country</button>');
  renderQuickTags();
}

// The short part of the form: five likely categories, and what WearWise filled in.
const USUAL_CATS = ['Shirt', 'T-shirt', 'Trousers', 'Dress', 'Shoes'];
function renderQuickTags() {
  const it = state.draft?.item, quick = document.getElementById('catQuick'), auto = document.getElementById('autoTags');
  if (!it || !quick) return;
  const uses = {};
  for (const i of state.items) if (i.category) uses[i.category] = (uses[i.category] || 0) + 1;
  const mine = Object.keys(uses).filter(c => uses[c] > 1).sort((a, b) => uses[b] - uses[a]).slice(0, 3);
  const list = [...new Set([...mine, ...USUAL_CATS])].slice(0, 5);
  if (it.category && !list.includes(it.category)) list.unshift(it.category);
  quick.hidden = !!state.allCats;
  quick.innerHTML = list.map(c => `<button type="button" class="chip ${it.category === c ? 'on' : ''}" data-group="category" data-v="${esc(c)}">${esc(catName(c))}</button>`).join('') + '<button type="button" class="chip edit" data-more>More…</button>';
  document.querySelector('.chips[data-for="category"]').hidden = !state.allCats;
  const chip = (key, text, sw) => `<button type="button" class="chip" data-goto="${key}">${sw ? `<i class="sw" style="background:${sw}"></i>` : ''}${esc(text)}</button>`;
  auto.innerHTML = chip('colours', (it.colours || []).map(cap).join(', ') || 'Add a colour', COLOUR_HEX[(it.colours || [])[0]])
    + chip('formality', FORMALITY[it.formality] || 'How formal') + chip('weather', (it.weather || []).join(', ') || 'Any weather')
    + ((it.occasions || []).length ? chip('occasions', 'Only for ' + it.occasions.join(', ')) : '');
  if (document.getElementById('buyResult')) { clearTimeout(renderBuyResult._t); renderBuyResult._t = setTimeout(renderBuyResult, 30); }
}

// The tag buttons shared by the item form and "Should I buy this?".
function bindTagForm(d) {
  const it = d.item;
  document.getElementById('catQuick').addEventListener('click', e => {
    if (e.target.closest('[data-more]')) { state.allCats = !state.allCats; renderQuickTags(); }
  });
  document.querySelector('.chips[data-for="category"]').addEventListener('click', e => {
    if (e.target.closest('[data-world]')) { state.worldCats = true; renderChipGroup('category'); }
  });
  document.getElementById('autoTags').onclick = e => {
    const b = e.target.closest('[data-goto]'); if (!b) return;
    document.getElementById('moreTags').open = true;
    document.querySelector(`.chips[data-for="${b.dataset.goto}"]`).closest('.field').scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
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
        state.allCats = false; state.open.moreTags = false;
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
}

async function renderEditor() {
  const d = state.draft;
  if (!d) { go('#/add'); return; }
  const it = d.item;
  $view.innerHTML = `
    <div class="title-row"><h1>${d.isNew ? 'Add item' : 'Edit item'}</h1><button class="btn ghost sm" id="cancelBtn">Cancel</button></div>
    <div class="editor-photo">
      <div id="preview" class="preview"></div>
      <p id="bgStatus" class="small muted center" hidden></p>
      ${d.source ? `
      <div class="row gap wrap center">
        <button class="btn ghost sm" id="bgBtn">Remove background</button>
        <button class="btn ghost sm" id="tuBtn" hidden>Touch up</button>
        <button class="btn ghost sm" id="cropBtn">Turn or crop</button>
      </div>
      <div id="cropPanel" class="crop" hidden>
        <div class="row gap center turn"><button class="btn ghost sm" id="rotL">⟲ Turn left</button><button class="btn ghost sm" id="rotR">⟳ Turn right</button></div>
        ${['top', 'bottom', 'left', 'right'].map(s => `<label>Crop ${s}<input type="range" min="0" max="45" value="${Math.round(d.crop[s] * 100)}" data-side="${s}"></label>`).join('')}
        <button class="btn ghost sm" id="cropReset">Undo crop</button>
      </div>` : '<div class="row center"><button class="btn ghost sm" id="changePhoto">Change photo</button></div>'}
    </div>

    <form id="form" class="form" autocomplete="off">
      <div class="card"><b>What is it?</b><div class="chips mt8" id="catQuick"></div><div class="chips mt8" data-for="category" ${state.allCats ? '' : 'hidden'}></div></div>
      <div class="card"><b>Filled in for you</b><div class="chips mt8" id="autoTags"></div><p class="small muted mt8">Tap any of these to change it.</p></div>

      <details class="more" id="moreTags" data-fold="moreTags" ${state.open.moreTags ? 'open' : ''}><summary>More details</summary>
        <div class="field"><span>Colours <span class="muted small">(the first one chosen is the main colour)</span></span><div class="chips" data-for="colours"></div></div>
        <div class="field"><span>How formal</span><div class="chips" data-for="formality"></div></div>
        <div class="field"><span>Weather</span><div class="chips" data-for="weather"></div></div>
        <div class="field"><span>Wear it only for <span class="muted small">(leave empty for anything that suits)</span></span><div class="chips" data-for="occasions"></div>
          <button type="button" class="link small" id="addOcc">+ Add your own</button></div>
        <div class="field"><span>Pattern</span><div class="chips" data-for="pattern"></div></div>
        <div class="field"><span>Fabric</span><div class="chips" data-for="fabric"></div></div>
        <div class="field"><span>Status</span><div class="chips" data-for="status"></div></div>
        <label class="field">Name <span class="muted small">(filled in if blank)</span><input name="name" value="${esc(it.name)}" placeholder="e.g. Navy wool jacket"></label>
        <label class="field">Brand<input name="brand" value="${esc(it.brand)}"></label>
        <label class="field">Date bought<input name="purchaseDate" type="date" value="${esc(it.purchaseDate)}"></label>
        <label class="field">Cost (${esc(symbolOf(region().currency))})<input name="cost" type="number" inputmode="decimal" min="0" step="any" value="${it.cost ?? ''}"></label>
      </details>

      <div class="savebar">
        <button type="submit" class="btn primary block" id="saveBtn">Save</button>
        ${d.isNew ? '<button type="button" class="link small" id="saveNext">Save and add another</button>' : ''}
      </div>
    </form>`;

  bindTagForm(d);
  Object.keys(GROUPS).forEach(renderChipGroup);

  // existing photo preview
  if (!d.source) {
    const url = await photoUrl(it.photoKey);
    document.getElementById('preview').innerHTML = url ? `<img class="preview-canvas" src="${url}" alt="">` : '<div class="noimg big-ph"></div>';
    const editPhoto = async () => {
      const rec = await db.getPhoto(it.photoKey);
      if (!rec) { toast('No photo saved for this item.'); return; }
      d.source = await loadImageFile(rec.blob);
      if (it.hasCutout) Object.assign(d, { full: d.source, cut: d.source, useCut: true, fromCut: true }); // the background is gone already
      d.photoChanged = true;
      renderEditor();
    };
    const newPhoto = () => pickFiles(false).then(async f => {
      if (!f[0]) return;
      d.source = await loadImageFile(f[0]); d.cut = null; d.useCut = false; d.fromCut = false; d.creases = false; d.photoChanged = true; d.coloursTouched = false;
      renderEditor();
      if (pref('autoBg', true) && pref('bgReady', false)) runBgRemoval();
    });
    document.getElementById('changePhoto').onclick = () => url ? menuSheet('Photo', '', [['Edit this photo', editPhoto], ['Use a new photo', newPhoto]]) : newPhoto();
  } else {
    refreshPreview();
    document.getElementById('bgBtn').onclick = () => {
      if (d.useCut && d.cut) { d.useCut = false; refreshPreview(); } else runBgRemoval();
    };
    document.getElementById('tuBtn').onclick = () => touchUp(d);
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

  document.getElementById('cancelBtn').onclick = async () => {
    if (d.isNew && !(await confirmSheet('Discard this item?', 'The photo and tags will not be saved.', 'Discard', true))) return;
    const back = d.isNew ? '#/add' : `#/item/${it.id}`;
    state.draft = null;
    go(back);
  };

  const form = document.getElementById('form');
  const doSave = async (next) => {
    if (d.busy) { toast('Please wait for background removal to finish.'); return; }
    if (!it.category) { toast('Tap what it is first.'); document.getElementById('catQuick').parentElement.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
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
      if (d.wishId) await removeWish(d.wishId);
      toast(d.isNew ? 'Item saved' : 'Changes saved');
      state.draft = null;
      // A new traditional top or trousers usually has a partner. Ask once, if one is there without a set.
      if (d.isNew && !next && TRADITIONAL.has(it.category) && ['top', 'bottom'].includes(it.slot)
        && state.items.some(i => TRADITIONAL.has(i.category) && i.slot === (it.slot === 'top' ? 'bottom' : 'top') && !i.setId && i.status !== 'retired' && !i.needsTagging)) {
        setTimeout(() => { if (!document.querySelector('.sheet-wrap')) setSheet(itemById(it.id), refreshScreen, true); }, 400);
      }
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

// ---------- Should I buy this? and wishlist ----------
const isAndroidApp = () => pref('androidApp', false);
const limited = () => PREMIUM.on && !isAndroidApp();
const checksUsed = () => { const c = pref('buyChecks', {}); return c.m === todayStr().slice(0, 7) ? c.n : 0; };
const limitNote = text => menuSheet('Free plan limit', text, [['Compare Free and Premium', () => { state.open.sPlan = true; go('#/settings'); }]]);

// The wishlist is one record on the phone, so older versions of the app are not disturbed by it.
async function putWishLocal(w) {
  const all = ((await db.getMeta('wishlist')) || []).filter(x => x.id !== w.id);
  await db.setMeta('wishlist', [...all, w]);
  if (w.deleted) { await db.deletePhoto('w_' + w.id); dropThumb('w_' + w.id); }
}
async function putWish(w) {
  w.updatedAt = new Date().toISOString();
  await putWishLocal(w); cloud.pushDoc('wishlist', w); await loadP3();
}
const removeWish = id => putWish({ id, deleted: true });

const checkCache = new WeakMap(); // forgotten by itself when the wardrobe changes
function checkItem(it) {
  if (!checkCache.has(state.items)) checkCache.set(state.items, new Map());
  const c = checkCache.get(state.items), occ = optionsOn();
  const key = JSON.stringify([it.id, it.category, it.formality, it.colours, it.occasions, it.pattern, it.fabric, occ]);
  if (!c.has(key)) c.set(key, buyCheck(it, state.items, occ, todayStr()));
  return c.get(key);
}

function renderBuy() {
  $view.innerHTML = `
    <a class="back" href="#/add">‹ Add clothes</a>
    <h1>Should I buy this?</h1>
    <p class="muted">Use a photo of something you are thinking of buying. WearWise checks it against your own clothes.</p>
    <div class="two mt">
      <button class="big" id="byCam"><span class="ico">📷</span>Take a photo</button>
      <button class="big" id="byGal"><span class="ico">🖼️</span>Choose from gallery</button>
    </div>
    ${limited() ? `<p class="small muted center">${Math.max(0, PREMIUM.freeChecks - checksUsed())} of ${PREMIUM.freeChecks} free checks left this month</p>` : ''}
    ${state.wishes.length ? '<div class="card mt"><h2>Wishlist</h2><div id="wishRows"></div></div>' : ''}`;
  const start = cam => {
    if (limited() && checksUsed() >= PREMIUM.freeChecks) { limitNote(`You have used your ${PREMIUM.freeChecks} checks for this month. Premium has no limit.`); return; }
    pickFiles(false, cam).then(async f => {
      if (!f[0]) return;
      toast('Opening photo…');
      const source = await loadImageFile(f[0]);
      state.allCats = false; state.open.moreTags = false;
      state.draft = { item: blankItem(), isNew: true, source, cut: null, useCut: false, rotation: 0, crop: { top: 0, bottom: 0, left: 0, right: 0 },
        photoChanged: true, coloursTouched: false, busy: false, check: true };
      go('#/check');
    });
  };
  document.getElementById('byCam').onclick = () => start(true);
  document.getElementById('byGal').onclick = () => start(false);
  renderWishRows();
}

async function renderWishRows() {
  const box = document.getElementById('wishRows');
  if (!box) return;
  const draw = rows => {
    box.innerHTML = rows.map(({ w, r }, i) => `<a class="wishrow" href="#/wish/${w.id}"><div class="ph" data-key="${esc(w.photoKey || '')}"></div>
      <span><b>${esc(itemName(w))}</b><small class="muted">${r ? (r.count ? `Makes ${r.count} outfit${r.count === 1 ? '' : 's'}` : 'No outfits yet') : 'Checking…'}${w.cost ? ' · ' + money(w.cost) : ''}</small></span>
      ${r && i === 0 && rows.length > 1 && r.count && !limited() ? '<span class="tag">Best next buy</span>' : '<span class="muted">›</span>'}</a>`).join('');
    fillThumbs(box);
  };
  draw(state.wishes.map(w => ({ w })));
  const rows = [];
  for (const w of state.wishes) {
    await new Promise(r => setTimeout(r)); // keeps the screen responsive
    if (!box.isConnected) return;
    rows.push({ w, r: checkItem(w) });
  }
  // Premium: the one that adds most to the wardrobe comes first.
  const value = r => r.count / (1 + r.similar.length);
  if (!limited()) rows.sort((a, b) => value(b.r) - value(a.r));
  draw(rows);
}

async function renderWish(id) {
  const w = state.wishes.find(x => x.id === id);
  if (!w) { go('#/buy'); return; }
  if (state.draft?.wishId !== id || !state.draft.check) {
    state.allCats = false; state.open.moreTags = false;
    state.draft = { item: { ...w, colours: [...(w.colours || [])], weather: [...(w.weather || [])], occasions: [...(w.occasions || [])] }, isNew: true, source: null, cut: null, useCut: false,
      rotation: 0, crop: { top: 0, bottom: 0, left: 0, right: 0 }, photoChanged: false, coloursTouched: true, formalityTouched: true, busy: false, check: true, counted: true, wishId: id };
  }
  return renderCheck();
}

async function renderCheck() {
  const d = state.draft;
  if (!d?.check) { go('#/buy'); return; }
  const it = d.item;
  $view.innerHTML = `
    <div class="title-row"><a class="back" href="#/buy">‹ Should I buy this?</a>${d.wishId ? '<button class="ico-btn" id="ckMenu" aria-label="More choices">⋯</button>' : ''}</div>
    <div id="preview" class="preview ckphoto"></div>
    <form id="form" class="form" autocomplete="off">
      <div class="card"><b>What is it?</b><div class="chips mt8" id="catQuick"></div><div class="chips mt8" data-for="category" hidden></div></div>
      <div id="buyResult"></div>
      <div class="card" id="ckTags" hidden><b>Filled in for you</b><div class="chips mt8" id="autoTags"></div><p class="small muted mt8">Tap any of these to change it.</p></div>
      <details class="more" id="moreTags" data-fold="moreTags" hidden><summary>More details</summary>
        <div class="field"><span>Colours <span class="muted small">(the first one chosen is the main colour)</span></span><div class="chips" data-for="colours"></div></div>
        <div class="field"><span>How formal</span><div class="chips" data-for="formality"></div></div>
        <div class="field"><span>Weather</span><div class="chips" data-for="weather"></div></div>
        <div class="field"><span>Wear it only for <span class="muted small">(leave empty for anything that suits)</span></span><div class="chips" data-for="occasions"></div>
          <button type="button" class="link small" id="addOcc">+ Add your own</button></div>
        <label class="field">Name <span class="muted small">(filled in if blank)</span><input name="name" value="${esc(it.name)}" placeholder="e.g. Navy wool jacket"></label>
        <label class="field">Price (${esc(symbolOf(region().currency))})<input name="cost" type="number" inputmode="decimal" min="0" step="any" value="${it.cost ?? ''}"></label>
      </details>
      <div class="savebar" id="ckBar" hidden>
        <button type="submit" class="btn primary block" id="ckWish">${d.wishId ? 'Save changes' : 'Add to wishlist'}</button>
        <button type="button" class="link small" id="ckBought">I bought it</button>
      </div>
    </form>`;
  document.getElementById('toast').classList.remove('show');
  bindTagForm(d);
  Object.keys(GROUPS).forEach(renderChipGroup);
  if (d.source) refreshPreview();
  else {
    const url = await photoUrl(it.photoKey);
    const box = document.getElementById('preview');
    if (box) box.innerHTML = url ? `<img class="preview-canvas" src="${url}" alt="">` : '';
  }
  const read = () => {
    const fd = new FormData(document.getElementById('form')), cost = fd.get('cost');
    it.name = (fd.get('name') || '').trim();
    it.cost = cost ? Math.max(0, Number(cost)) : null;
  };
  document.getElementById('form').onsubmit = async e => {
    e.preventDefault(); read();
    if (!d.wishId && limited() && state.wishes.length >= PREMIUM.freeWishes) { limitNote(`The free wishlist holds ${PREMIUM.freeWishes} items. Premium has no limit.`); return; }
    const btn = document.getElementById('ckWish'); btn.disabled = true;
    try {
      const w = { ...it };
      if (d.source) {
        w.photoKey = 'w_' + it.id;
        const c = currentCanvas(d);
        await db.putPhoto({ key: w.photoKey, blob: await compress(c, MAX_SAVE), thumb: await compress(c, THUMB) });
        dropThumb(w.photoKey);
      }
      await putWish(w);
      askPersistentStorage();
      toast(d.wishId ? 'Changes saved' : 'Added to your wishlist');
      state.draft = null; go('#/buy');
    } catch (err) { console.error(err); toast('Could not save: ' + err.message, 4000); btn.disabled = false; }
  };
  // Bought: carry everything over to the normal form, so it only needs saving.
  document.getElementById('ckBought').onclick = async () => {
    read();
    if (!d.source && it.photoKey) {
      const rec = await db.getPhoto(it.photoKey);
      if (rec) d.source = await loadImageFile(rec.blob);
    }
    Object.assign(it, { photoKey: '', status: 'clean', purchaseDate: todayStr(), createdAt: new Date().toISOString() });
    d.check = false; d.photoChanged = !!d.source;
    go('#/editor');
  };
  const m = document.getElementById('ckMenu');
  if (m) m.onclick = () => menuSheet(itemName(it), '', [['Remove from wishlist', async () => {
    await removeWish(d.wishId); state.draft = null; toast('Removed'); go('#/buy');
  }, true]]);
}

function renderBuyResult() {
  const d = state.draft, box = document.getElementById('buyResult');
  if (!box || !d?.check) return;
  const it = d.item, ready = !!it.category;
  ['ckTags', 'moreTags', 'ckBar'].forEach(id => { document.getElementById(id).hidden = !ready; });
  if (!ready) { box.innerHTML = ''; return; }
  if (!d.counted) { d.counted = true; setPref('buyChecks', { m: todayStr().slice(0, 7), n: checksUsed() + 1 }); }
  const r = checkItem(it);
  const row = list => `<div class="minirow">${list.slice(0, 5).map(i => `<div class="mini"><div class="ph" data-key="${esc(i.photoKey || '')}"></div></div>`).join('')}</div>`;
  box.innerHTML = `<div class="card verdict ${r.verdict === 'Good buy' ? 'good' : ''}"><h2>${esc(r.verdict)}</h2>
    <p>${esc(r.note)}${r.occasions.length ? ` Best for ${esc(r.occasions.join(', '))}.` : ''}</p>
    ${r.similar.length ? `<p class="small muted mt8">You already own ${r.similar.length} like it</p>${row(r.similar)}` : ''}
    ${r.best.length ? `<p class="small muted mt8">Try it with</p>${row(r.best)}` : ''}</div>`;
  fillThumbs(box);
}

// ---------- They have seen this ----------
const pastPlaces = () => [...new Map([...state.logs, ...state.plans].filter(l => l.place).map(l => [l.place.trim().toLowerCase(), l.place.trim()])).values()].slice(0, 30);
const placeInput = (value, extra = '') => `<input name="place" value="${esc(value || '')}" list="placeList" placeholder="e.g. Office, a friend’s wedding" ${extra}><datalist id="placeList">${pastPlaces().map(p => `<option value="${esc(p)}"></option>`).join('')}</datalist>`;
function seenHtml(q) {
  const s = seenBefore({ date: todayStr(), ...q }, state.logs, sameOccasion);
  return s ? `<p class="seen"><b>They have seen this.</b> You wore it ${esc(s.where)} on ${esc(dayLabel(s.date))}.</p>` : '';
}
// Keeps the warning up to date on the screens for choosing and planning an outfit.
function updateSeen() {
  const d = state.logDraft, box = document.getElementById('seenBox');
  if (!d || !box) return;
  const f = box.closest('form');
  const html = d.outfit ? '' : seenHtml({ items: d.log.itemIds.map(itemById).filter(Boolean), occasion: d.log.occasion, skipId: d.log.id,
    place: f.elements.place?.value, date: f.elements.date?.value || d.log.date });
  // Shown beside the place when one is typed, otherwise under the outfit.
  const near = f.elements.place?.value.trim() && document.getElementById('seenPlace');
  box.innerHTML = near ? '' : html;
  if (document.getElementById('seenPlace')) document.getElementById('seenPlace').innerHTML = near ? html : '';
}
function placeSheet(log) {
  const el = document.createElement('div');
  el.className = 'sheet-wrap';
  el.innerHTML = `<form class="sheet form" role="dialog" aria-modal="true"><h3>Where are you going?</h3>
    <p class="small muted">WearWise will tell you if you wore the same outfit there before.</p>
    <label class="field">Place or event${placeInput('')}</label><div id="plSeen"></div>
    <button class="btn primary block">Save</button><button type="button" class="btn ghost block" data-close>Close</button></form>`;
  const form = el.querySelector('form'), input = form.elements.place;
  input.oninput = () => { el.querySelector('#plSeen').innerHTML = input.value.trim() ? seenHtml({ items: log.itemIds.map(itemById).filter(Boolean), place: input.value, date: log.date, skipId: log.id }) : ''; };
  el.addEventListener('click', e => { if (e.target === el || e.target.closest('[data-close]')) el.remove(); });
  form.onsubmit = async e => {
    e.preventDefault();
    const place = input.value.trim(); el.remove();
    if (!place) return;
    await saveLog({ ...log, place }); toast('Place saved'); renderToday();
  };
  document.body.appendChild(el);
}

// Sensible starting tags when a category is chosen (only fills empty fields).
function suggestDefaults(it, d) {
  if (!d.formalityTouched && USUAL_FORMALITY[it.category]) it.formality = USUAL_FORMALITY[it.category];
  if (!(it.weather || []).length) it.weather = [...(USUAL_WEATHER[it.category] || ['Hot', 'Mild'])];
}

// ---------- Edit existing ----------
async function renderEditExisting(id) {
  const item = await db.getItem(id);
  if (!item || item.deleted) { go('#/wardrobe'); return; }
  if (!state.draft || state.draft.item.id !== id) {
    state.allCats = false; state.open.moreTags = false;
    state.draft = { item: { ...item, occasions: [...(item.occasions || [])], colours: [...(item.colours || [])], weather: [...(item.weather || [])] },
      isNew: false, source: null, cut: null, useCut: false, rotation: 0, crop: { top: 0, bottom: 0, left: 0, right: 0 },
      photoChanged: false, coloursTouched: true, formalityTouched: true, busy: false };
  }
  history.replaceState(null, '', '#/editor');
  renderEditor();
}

// ---------- Sets: pieces that are always worn together ----------
const canBeSet = it => it.category && !it.needsTagging && it.status !== 'retired' && ['top', 'bottom', 'full'].includes(it.slot);
function setHtml(it) {
  const mates = matesOf(it, state.items);
  if (mates.length) return `<div class="card"><div class="title-row"><b>Always worn with</b><button class="link small" id="setBtn">Change</button></div>
    <div class="minirow nomargin">${mates.map(m => `<a class="mini" href="#/item/${m.id}" aria-label="${esc(itemName(m))}"><div class="ph" data-key="${esc(m.photoKey || '')}"></div></a>`).join('')}</div></div>`;
  return canBeSet(it) ? '<p class="center"><button class="link small" id="setBtn">Is it part of a matching set?</button></p>' : '';
}
// Likely partners first: the other half, then the same colour, then the newest.
function setChoices(it) {
  const half = { top: 'bottom', bottom: 'top' }[it.slot], colour = (it.colours || [])[0];
  const rank = i => (i.setId && i.setId === it.setId ? 8 : 0) + (i.slot === half ? 4 : 0) + (TRADITIONAL.has(i.category) === TRADITIONAL.has(it.category) ? 2 : 0) + (colour && (i.colours || [])[0] === colour ? 1 : 0);
  return state.items.filter(i => i.id !== it.id && i.category && !i.needsTagging && i.status !== 'retired' && (i.slot !== it.slot || !['top', 'bottom', 'outer', 'footwear'].includes(i.slot)))
    .sort((a, b) => rank(b) - rank(a) || (b.createdAt || '').localeCompare(a.createdAt || ''));
}
function setSheet(it, after, isNew) {
  const list = setChoices(it), chosen = new Set(matesOf(it, state.items).map(m => m.id));
  if (!list.length) { toast('Add the other piece first, then come back here.', 4000); return; }
  const el = document.createElement('div');
  el.className = 'sheet-wrap';
  el.innerHTML = `<div class="sheet tall set" role="dialog" aria-modal="true"><h3>${isNew ? 'Is it worn with one of these?' : 'What is it always worn with?'}</h3>
    <p class="small muted">Tap the matching piece. WearWise will then always suggest them together, never mixed with other clothes.</p>
    <div class="pickgrid">${list.map(i => `<button type="button" class="pick ${chosen.has(i.id) ? 'on' : ''}" aria-pressed="${chosen.has(i.id)}" data-set="${i.id}"><div class="ph" data-key="${esc(i.photoKey || '')}"></div><span class="pname">${esc(itemName(i))}</span><span class="tick">✓</span></button>`).join('')}</div>
    <div class="row gap"><button class="btn ghost" data-a="no">${isNew ? 'No' : 'Cancel'}</button><button class="btn primary" data-a="yes">Save</button></div></div>`;
  el.addEventListener('click', async e => {
    const b = e.target.closest('[data-set]');
    if (b) {
      const id = b.dataset.set, on = !chosen.has(id);
      if (on) chosen.add(id); else chosen.delete(id);
      b.classList.toggle('on', on); b.setAttribute('aria-pressed', on);
      return;
    }
    const a = e.target.dataset.a;
    if (!a && e.target !== el) return;
    el.remove();
    if (a !== 'yes') return;
    const setId = chosen.size ? it.setId || uid() : '';
    for (const i of [...state.items]) {
      const want = i.id === it.id || chosen.has(i.id) ? setId : it.setId && i.setId === it.setId ? '' : i.setId || '';
      if ((i.setId || '') !== want) { i.setId = want; await saveItem(i); }
    }
    toast(chosen.size ? 'Saved. They will always be worn together.' : 'No longer a set');
    after?.();
  });
  document.body.appendChild(el);
  fillThumbs(el);
}

// ---------- Item detail ----------
async function renderItem(id) {
  const it = state.items.find(i => i.id === id) || await db.getItem(id);
  if (!it || it.deleted) { go('#/wardrobe'); return; }
  const url = await photoUrl(it.photoKey);
  const tags = (arr) => (arr || []).map(t => `<span class="tag">${esc(t)}</span>`).join('') || '<span class="muted">—</span>';
  const cpw = it.cost && it.timesWorn ? money(it.cost / it.timesWorn) : '—';
  $view.innerHTML = `
    <div class="title-row"><a class="back" href="#/wardrobe">‹ Wardrobe</a><button class="ico-btn" id="itMenu" aria-label="More choices">⋯</button></div>
    <div class="detail-photo ${it.hasCutout ? 'checker' : ''}">${url ? `<img src="${url}" alt="">` : '<div class="noimg big-ph"></div>'}</div>
    <h1 class="mt">${esc(itemName(it))}</h1>
    ${it.needsTagging ? '<p class="badge warn inline">Needs tagging</p>' : ''}
    <div class="statrow">
      <div><b>${it.timesWorn || 0}</b><span>times worn</span></div>
      <div><b>${fmtDate(it.lastWorn)}</b><span>last worn</span></div>
      <div><b>${cpw}</b><span>cost per wear</span></div>
    </div>
    <div class="two">
      <a class="btn primary" href="#/edit/${it.id}">${it.needsTagging ? 'Tag this item' : 'Edit'}</a>
      ${it.status === 'clean' ? '<button class="btn ghost" id="laundryBtn">Send to laundry</button>'
        : it.status === 'retired' ? '<button class="btn ghost" id="retireBtn">Use it again</button>' : '<button class="btn ghost" id="cleanBtn">Mark as clean</button>'}
    </div>
    ${setHtml(it)}
    ${fold('itemFacts', 'Details', '', `<dl class="facts">
        <dt>Category</dt><dd>${esc(it.category ? catName(it.category) : '—')}</dd>
        <dt>Formality</dt><dd>${it.formality ? `${it.formality} · ${FORMALITY[it.formality]}` : '—'}</dd>
        <dt>Status</dt><dd>${esc(STATUS[it.status] || '—')}${it.status === 'retired' && it.retiredReason ? ` · ${esc(it.retiredReason)}` : ''}</dd>
        <dt>Colours</dt><dd>${(it.colours || []).map(c => `<span class="tag"><i class="sw" style="background:${COLOUR_HEX[c] || '#ccc'}"></i>${esc(cap(c))}</span>`).join('') || '—'}</dd>
        <dt>Occasions</dt><dd>${tags(it.occasions)}</dd>
        <dt>Pattern</dt><dd>${esc(it.pattern || '—')}</dd>
        <dt>Fabric</dt><dd>${esc(it.fabric || '—')}</dd>
        <dt>Weather</dt><dd>${tags(it.weather)}</dd>
        ${it.brand ? `<dt>Brand</dt><dd>${esc(it.brand)}</dd>` : ''}
        ${it.purchaseDate ? `<dt>Bought</dt><dd>${fmtDate(it.purchaseDate)}</dd>` : ''}
        ${it.cost != null ? `<dt>Cost</dt><dd>${money(it.cost)}</dd>` : ''}
        <dt>Added</dt><dd>${fmtDate(it.createdAt)}</dd>
      </dl>`)}
    ${wearHistoryHtml(it)}
    <button class="btn danger-ghost block" id="itDelete">Delete this item</button>`;

  const setStatus = async (s, msg) => { it.status = s; await saveItem(it); toast(msg); renderItem(id); };
  document.getElementById('cleanBtn')?.addEventListener('click', () => setStatus('clean', 'Marked as clean'));
  document.getElementById('laundryBtn')?.addEventListener('click', () => setStatus('laundry', 'Sent to laundry'));
  document.getElementById('retireBtn')?.addEventListener('click', () => setStatus('clean', 'Back in use'));
  const retire = async () => {
    if (await confirmSheet('Retire this item?', 'It leaves your wardrobe and suggestions, but its history is kept. You can bring it back later.', 'Retire')) setStatus('retired', 'Item retired');
  };
  const remove = async () => {
    if (!(await confirmSheet('Delete this item?', 'The photo and all its details will be removed for good. To keep its history, retire it instead.', 'Delete', true))) return;
    await deleteItems([it]);
    toast('Item deleted');
    go('#/wardrobe');
  };
  document.getElementById('itDelete').onclick = remove;
  document.getElementById('setBtn')?.addEventListener('click', () => setSheet(it, () => renderItem(id)));
  fillThumbs($view);
  document.getElementById('itMenu').onclick = () => menuSheet(itemName(it), '', [
    ...(!it.needsTagging && it.category && it.status !== 'retired' ? [['Choose an outfit with this', () => go(`#/log/around/${it.id}`)]] : []),
    ...(it.status !== 'retired' ? [['Retire: stop using it, keep its history', retire]] : [['Use it again', () => setStatus('clean', 'Back in use')]])
  ]);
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
  const connecting = !u && !cloud.ready && !!pref('signedIn', '');
  $view.innerHTML = `
    <h1>Settings</h1>
    <a class="card fold linkrow" href="#/options"><span><b>What I dress for</b><small class="muted">${esc(optionsOn().join(', '))}</small></span></a>
    ${fold('sAcc', 'Account and sync', !cloud.configured ? 'This phone only' : u ? u.email : connecting ? 'Connecting…' : 'Not signed in', `${!cloud.configured ? '<p class="muted small">Cloud sync is not set up. Everything is saved on this phone only.</p>'
        : u ? `<p>Signed in as <b>${esc(u.name || u.email)}</b><br><span class="muted small">${esc(u.email)}</span></p>
               <p class="muted small">Item details and outfit options sync to your account. Photos stay on this phone, so make a backup too.</p>
               <div class="row gap wrap"><button class="btn ghost sm" id="syncBtn">Sync now</button><button class="btn ghost sm" id="outBtn">Sign out</button></div>`
        : connecting ? '<p class="muted small">Connecting to your account…</p>'
        : `<p class="muted small">Sign in with Google to keep your item details safe if you change phones.</p>
           <button class="btn primary sm" id="inBtn">Sign in with Google</button>`}`)}
    ${fold('sBak', 'Backup and restore', pref('lastBackup', '') ? `Last backup ${fmtDate(pref('lastBackup', ''))}` : 'No backup yet', backupHtml())}
    ${fold('sWx', 'Country, weather and suggestions', [countryName(region().country), symbolOf(region().currency), pref('weatherLoc', null)?.name || 'no town yet'].join(' · '), suggestSettingsHtml())}
    ${fold('sRem', 'Reminder and laundry', pref('reminderOn', true) ? `Reminder at ${pref('reminderTime', '21:00')}` : 'Reminder off', reminderSettingsHtml())}
    ${fold('sPho', 'Photos', pref('autoBg', true) ? 'Backgrounds removed automatically' : 'Backgrounds kept', `<label class="toggle"><input type="checkbox" id="autoBg" ${pref('autoBg', true) ? 'checked' : ''}> Remove backgrounds automatically</label>
      <p class="muted small">${pref('bgReady', false) ? 'Background tool is downloaded and works offline.' : 'The background tool downloads once (about 8 MB) the first time you use it.'}</p>
      ${!pref('bgReady', false) ? '<button class="btn ghost sm" id="dlBg">Download it now</button>' : ''}`)}
    ${isAndroidApp() ? '' : fold('sPlan', 'Free and Premium', PREMIUM.on ? 'You are on the free plan' : 'Everything is free for now', `
      <table class="plans"><thead><tr><th></th><th>Free</th><th>Premium</th></tr></thead><tbody>
        <tr><td>Clothes, outfit ideas, calendar and trips</td><td>No limit</td><td>No limit</td></tr>
        <tr><td>They have seen this</td><td>Yes</td><td>Yes</td></tr>
        <tr><td>Should I buy this?</td><td>${PREMIUM.freeChecks} a month</td><td>No limit</td></tr>
        <tr><td>Wishlist</td><td>${PREMIUM.freeWishes} items</td><td>No limit</td></tr>
        <tr><td>Best next buy</td><td>No</td><td>Yes</td></tr></tbody></table>
      <p class="small muted">${PREMIUM.on ? 'Premium is coming soon.' : 'Premium is not on sale yet, so you can use everything without limits.'}</p>`)}
    ${fold('sApp', 'About WearWise', `Version ${APP_VERSION}`, `${!isStandalone() && state.installEvent ? '<button class="btn primary sm" id="installBtn">Install on home screen</button>' : ''}
      ${!isStandalone() && !state.installEvent && isIOS() ? '<p class="small">To install: tap Share in Safari, then “Add to Home Screen”.</p>' : ''}
      ${isStandalone() ? '<p class="small">Installed on this device.</p>' : ''}
      <p class="small">${state.items.length} items${storage ? ' · ' + storage : ''}</p>
      <p class="small"><a href="get.html">About WearWise and how to install it</a><br><a href="privacy.html">Privacy policy</a><br><a href="mailto:handyapps.mid26@gmail.com?subject=WearWise">Email support</a></p>
      `)}
    ${fold('sDel', 'Delete my data', '', `<p class="muted small">${u ? 'Permanently deletes your WearWise account, everything synced to it, and everything on this phone, photos included.'
        : 'Permanently deletes your whole wardrobe from this phone, photos included.'}</p>
      <button class="btn danger-ghost sm" id="wipeBtn">${u ? 'Delete my account and data' : 'Delete everything on this phone'}</button>`)}`;
  document.getElementById('wipeBtn').onclick = () => deleteEverything();
  document.getElementById('autoBg').onchange = e => setPref('autoBg', e.target.checked);
  bindReminderSettings();
  bindSuggestSettings();
  bindBackup();
  document.getElementById('inBtn')?.addEventListener('click', async () => {
    try { await cloud.signIn(); } catch (e) { toast(e.message, 4000); }
  });
  document.getElementById('outBtn')?.addEventListener('click', async () => {
    if (await confirmSheet('Sign out?', shared() ? 'Your wardrobe stays on this phone, out of sight, and comes back when you sign in again.' : 'Your wardrobe stays on this phone.', 'Sign out')) { setPref('skipSignIn', true); await cloud.signOut(); if (!shared()) renderSettings(); }
  });
  document.getElementById('syncBtn')?.addEventListener('click', () => syncNow(true));
  document.getElementById('dlBg')?.addEventListener('click', async e => {
    const btn = e.target; btn.disabled = true; btn.textContent = 'Downloading…';
    try {
      await prepareBackground(p => { btn.textContent = `Downloading… ${Math.round(p * 100)}%`; });
      setPref('bgReady', true); toast('Background tool ready'); renderSettings();
    } catch (err) { console.warn(err); toast(bgProblem(err), 6000); btn.disabled = false; btn.textContent = 'Download it now'; }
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
  if (!cloud.user && !cloud.ready && pref('signedIn', '')) { toast('Still connecting to your account. Try again in a moment.', 4000); return; }
  const u = cloud.user;
  if (u && !navigator.onLine) { toast('Connect to the internet first, so your account can be deleted too.', 4000); return; }
  const others = shared() ? ' Other people’s wardrobes on this phone are not touched.' : '';
  const ok = await typeDeleteSheet(u ? 'Delete your account and data?' : 'Delete everything on this phone?',
    u ? `This removes the WearWise account for ${u.email}, everything synced to it, and all items, photos and outfits on this phone. It cannot be undone.${others}`
      : `This removes all items, photos and outfits from this phone. It cannot be undone.${others}${cloud.configured ? ' If you signed in before, sign in again first to delete your account as well.' : ''}`);
  if (!ok) return;
  const btn = document.getElementById('wipeBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Deleting…'; }
  try {
    if (u) await cloud.deleteAccount();
    await db.clearAll();
    const many = shared(), keep = many ? PEOPLE_PREFS.concat('bgReady') : ['bgReady'];
    Object.keys(localStorage).filter(k => k.startsWith('ww_') && !keep.includes(k.slice(3))).forEach(k => localStorage.removeItem(k));
    if (many) setPref('people', Object.fromEntries(Object.entries(people()).filter(([, s]) => s !== SPACE)));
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

// ---------- Several people on one phone ----------
// `people` says which wardrobe on this phone belongs to which account. These choices belong to the phone; all others belong to the open wardrobe.
const PEOPLE_PREFS = ['space', 'spaces', 'people'];
const PHONE_PREFS = [...PEOPLE_PREFS, 'signedIn', 'skipSignIn', 'bgReady', 'installDismissed', 'persistAsked', 'androidApp'];
const people = () => pref('people', {});
const spaces = () => pref('spaces', ['']);
const ownerOf = space => Object.keys(people()).find(u => people()[u] === space);
const shared = () => spaces().length > 1;

// Opens another wardrobe on this phone. The choices made in this one are put aside with it.
function openWardrobe(space) {
  const mine = Object.keys(localStorage).filter(k => k.startsWith('ww_') && !PHONE_PREFS.includes(k.slice(3)));
  const aside = JSON.stringify(Object.fromEntries(mine.map(k => [k, localStorage.getItem(k)])));
  let next = {};
  try { next = JSON.parse(localStorage.getItem('wws_' + space) || '{}'); } catch {}
  localStorage.setItem('wws_' + SPACE, aside);
  localStorage.setItem('ww_spaces', JSON.stringify([...new Set([...spaces(), SPACE, space])]));
  localStorage.setItem('ww_space', JSON.stringify(space));
  mine.forEach(k => localStorage.removeItem(k));
  Object.entries(next).forEach(([k, v]) => localStorage.setItem(k, v));
  localStorage.removeItem('wws_' + space);
  history.replaceState(null, '', location.pathname + location.search);
  location.reload();
}
const claim = (uid, space) => localStorage.setItem('ww_people', JSON.stringify({ ...people(), [uid]: space }));

function askWhose(user) {
  const n = state.items.length, other = !!ownerOf(SPACE), what = n ? `${n} item${n === 1 ? '' : 's'} of clothing` : 'a saved wardrobe';
  return new Promise(resolve => {
    document.querySelectorAll('.sheet-wrap, .touch').forEach(x => x.remove());
    const el = document.createElement('div');
    el.className = 'sheet-wrap'; el.id = 'whose';
    const mine = `<button class="btn ${other ? 'ghost' : 'primary'} block" data-a="mine">${other ? 'Copy these clothes into my account' : 'Yes, add them to my account'}</button>`;
    const empty = `<button class="btn ${other ? 'primary' : 'ghost'} block" data-a="empty">${other ? 'Start my own empty wardrobe' : 'No, start my own empty wardrobe'}</button>`;
    el.innerHTML = `<div class="sheet whose" role="dialog" aria-modal="true"><h3>${other ? 'Someone else uses WearWise on this phone' : 'Are the clothes on this phone yours?'}</h3>
      <p>You signed in as <b>${esc(user.email || user.name)}</b>. This phone holds ${what}${other ? ' from another account' : ''}.</p>
      ${other ? empty + mine : mine + empty}
      <button class="btn ghost block" data-a="cancel">Cancel and sign out</button>
      <p class="small muted">The clothes and photos already here stay safe on this phone, whichever you choose.</p></div>`;
    el.addEventListener('click', e => { const a = e.target.dataset.a; if (a) { el.remove(); resolve(a); } });
    document.body.appendChild(el);
  });
}

// Runs before anything is sent or fetched. True when the open wardrobe belongs to this account.
async function rightWardrobe(user, before) {
  const mine = people()[user.uid];
  if (mine === SPACE) return true;
  if (mine !== undefined) { openWardrobe(mine); return false; }
  const used = hasRecords() || state.wishes.length || (await db.allItems()).length;
  const owner = ownerOf(SPACE);
  // Nobody's yet: an empty wardrobe, or the account that was already using it before version 4.8.0.
  if (!owner && (!used || (before && before === (user.name || user.email)))) { claim(user.uid, SPACE); return true; }
  const answer = used ? await askWhose(user) : 'empty';
  if (cloud.user?.uid !== user.uid) return false; // signed out or changed account meanwhile
  if (people()[user.uid] !== undefined) return rightWardrobe(user, ''); // answered in another window
  if (answer === 'cancel') { setPref('skipSignIn', true); await cloud.signOut(); return false; }
  if (answer === 'mine' && !owner) { claim(user.uid, SPACE); return true; }
  const space = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  if (answer === 'mine') {
    toast('Copying…', 60000);
    await copyWardrobe(space);
    const own = Object.fromEntries(Object.keys(localStorage).filter(k => k.startsWith('ww_') && !PHONE_PREFS.includes(k.slice(3))).map(k => [k, localStorage.getItem(k)]));
    localStorage.setItem('wws_' + space, JSON.stringify(own));
  }
  claim(user.uid, space);
  openWardrobe(space);
  return false;
}
// After signing out on a shared phone, the next person must not land in this wardrobe.
function leaveWardrobe() {
  if (!shared() || !ownerOf(SPACE)) return false;
  const free = spaces().find(s => !ownerOf(s));
  openWardrobe(free !== undefined ? free : Math.random().toString(36).slice(2, 10) + Date.now().toString(36));
  return true;
}
// Another window of WearWise on this phone moved to a different wardrobe.
window.addEventListener('storage', e => { if (e.key === 'ww_space' && e.newValue !== JSON.stringify(SPACE)) location.reload(); });

// ---------- Sync ----------
async function syncNow(manual) {
  if (!cloud.user || cloud.deleting || cloud.hold) return;
  try {
    if (manual) toast('Syncing…');
    const mine = () => JSON.stringify([pref('options', null), pref('region', null)]);
    const before = mine();
    await syncOptions();
    let news = 0;
    news += await mergeCol('items', await db.allItems(), r => db.putItem(r));
    news += await mergeCol('wearLogs', await db.allLogs(), r => db.putLog(r));
    news += await mergeCol('outfits', await db.all('outfits'), r => db.put('outfits', r));
    news += await mergeCol('feedback', await db.all('feedback'), r => db.put('feedback', r));
    news += await mergeCol('plans', await db.all('plans'), r => db.put('plans', r));
    news += await mergeCol('wishlist', (await db.getMeta('wishlist')) || [], putWishLocal);
    news += await mergeCol('trips', await db.all('trips'), r => db.put('trips', r));
    if (news || before !== mine()) {
      await loadP4();
      await loadP3();
      await loadItems();
      await loadLogs();
      await recalcWear();
      if (!manual) await refreshScreen();
    }
    if (manual) { toast('Sync complete'); route(); }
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
  let changed = 0;
  for (const r of remote) {
    const l = localMap.get(r.id);
    if (!l || (r.updatedAt || '') > (l.updatedAt || '')) { await putLocal(r); changed++; }
  }
  for (const l of local) {
    const r = remoteMap.get(l.id);
    if (!r || (l.updatedAt || '') > (r.updatedAt || '')) cloud.pushDoc(col, l);
  }
  return changed;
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
      ${shared() ? '<p class="small">More than one person uses this phone. Sign in to see your own wardrobe.</p>' : ''}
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
  if (!hist.length) return '';
  return `<div class="card soft"><h2>Wear history</h2>
    ${hist.length ? `<div class="hist">${hist.slice(0, 30).map(l => `<a href="#/day/${l.date}"><span>${esc(dayLabel(l.date))}</span><span class="muted">${esc(l.occasion || '')}${l.place ? ' · ' + esc(l.place) : ''}</span></a>`).join('')}</div>
      ${hist.length > 30 ? `<p class="small muted">Showing the latest 30 of ${hist.length}.</p>` : ''}`
      : '<p class="muted small">Not worn yet.</p>'}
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
    if (arg === 'outfit') {
      const o = state.outfits.find(x => x.id === arg2);
      if (!o) { go('#/outfits'); return; }
      d = { log: { ...newLog(), itemIds: o.itemIds.filter(id => itemById(id)), occasion: o.occasions?.[0] || '', outfitId: o.id }, isNew: true, outfit: o };
    } else if (arg === 'around') {
      d = { log: { ...newLog(), itemIds: itemById(arg2) ? [arg2, ...matesOf(itemById(arg2), state.items).filter(m => m.status === 'clean').map(m => m.id)] : [], occasion: todayOccasion() }, isNew: true };
    } else if (arg === 'new' || !arg) {
      let date = arg2 && /^\d{4}-\d\d-\d\d$/.test(arg2) ? arg2 : todayStr();
      if (date > todayStr()) date = todayStr();
      d = { log: newLog(date), isNew: true };
      if (date === todayStr()) d.log.occasion = state.sugg?.occasion || todayOccasion();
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
  const forToday = log.date === todayStr(), chips = [...state.outfits.slice(0, 8).map(o => `<button type="button" class="chip" data-outfit="${o.id}">♥ ${esc(o.name)}</button>`),
    ...recent.map(l => `<button type="button" class="chip" data-copy="${l.id}">${esc(dayLabel(l.date))}${l.occasion ? ' · ' + esc(l.occasion) : ''}</button>`)];
  $view.innerHTML = `
    <div class="title-row"><h1>${d.outfit ? 'Edit saved outfit' : d.isNew ? 'Choose an outfit' : 'Edit outfit'}</h1><button class="btn ghost sm" id="lgCancel">Cancel</button></div>
    <form id="lgForm" class="form" autocomplete="off">
      ${d.isNew && !forToday ? `<p class="muted">For ${esc(dayLabel(log.date, true))}</p>` : ''}
      ${d.outfit ? `<label class="field">Name<input name="oname" value="${esc(d.outfit.name)}" maxlength="60"></label>` : ''}
      <div class="chips scroll" id="occChips" aria-label="What it is for">
        ${occasions.map(o => `<button type="button" class="chip ${log.occasion === o ? 'on' : ''}" data-occ="${esc(o)}">${esc(o)}</button>`).join('')}
      </div>
      <div class="card"><b>Outfit <span class="muted small" id="selCount"></span></b>
        <div id="selected" class="minirow sel"></div><div id="seenBox"></div>
        ${d.isNew && forToday ? '<button type="button" class="btn ghost block" id="lgFill">Fill the rest for me</button>' : ''}
      </div>
      ${chips.length && !d.outfit ? `<details class="more"><summary>Use a saved or past outfit</summary><div class="chips" id="copyRow">${chips.join('')}</div>
        ${state.outfits.length ? '<p><a class="small" href="#/outfits">See all saved outfits</a></p>' : ''}</details>` : ''}
      ${d.outfit ? '' : `<details class="more" ${log.place || log.note || log.lookPhotoKey ? 'open' : ''}><summary>Date, place, note and photo</summary>
        <label class="field">Date<input type="date" name="date" value="${esc(log.date)}" max="${todayStr()}"></label>
        <label class="field">Place or event${placeInput(log.place)}</label><div id="seenPlace"></div>
        <label class="field">Note<input name="note" value="${esc(log.note)}" placeholder="e.g. Received compliments"></label>
        <div class="field"><span>Full-look photo</span><div id="lookBox"></div></div>
      </details>`}
      <input class="search" id="pickQ" type="search" placeholder="Search your wardrobe…" value="${esc(d.q)}">
      <div class="chips scroll" id="pickSlots">${[['all', 'All'], ...SLOTS].map(([v, l]) => `<button type="button" class="chip ${d.slot === v ? 'on' : ''}" data-slot="${v}">${esc(l)}</button>`).join('')}</div>
      <div id="picker" class="pickgrid"></div>
      <div class="savebar">
        <button type="submit" class="btn primary block" id="lgSave">${d.outfit || !d.isNew ? 'Save changes' : forToday ? 'Wear this' : 'Save'}</button>
        ${d.isNew && !d.outfit ? '<button type="button" class="link small" id="lgKeep">Save for another day</button>' : ''}
      </div>
      ${!d.isNew ? '<button type="button" class="btn danger-ghost block" id="lgDelete">Delete from calendar</button>' : ''}
    </form>`;

  renderSelected(); renderPicker(); renderLookBox();

  document.getElementById('lgFill')?.addEventListener('click', () => {
    const occ = log.occasion || todayOccasion();
    const res = suggest(suggCtx(occ, { locked: log.itemIds }));
    if (!res.outfits.length) { toast(res.shortage ? `Can’t complete it: ${res.shortage}` : 'No matching outfit found', 4000); return; }
    log.itemIds = [...new Set([...log.itemIds, ...res.outfits[0].items.map(i => i.id)])];
    renderSelected(); renderPicker();
  });
  document.getElementById('lgKeep')?.addEventListener('click', async () => {
    if (!log.itemIds.length) { toast('Tap at least one item first.'); return; }
    const name = window.prompt('Name this outfit', `${log.occasion || 'My'} outfit`);
    if (name === null) return;
    await saveOutfit({ name: name.trim() || 'My outfit', itemIds: log.itemIds, occasions: log.occasion ? [log.occasion] : [] });
    state.logDraft = null; toast('Outfit saved'); go('#/outfits');
  });
  document.getElementById('occChips').onclick = e => {
    const b = e.target.closest('[data-occ]'); if (!b) return;
    log.occasion = log.occasion === b.dataset.occ ? '' : b.dataset.occ;
    document.querySelectorAll('#occChips .chip').forEach(c => c.classList.toggle('on', c.dataset.occ === log.occasion));
    updateSeen();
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
    updateSeen();
    }
    renderSelected(); renderPicker();
    toast('Outfit copied. Change it if you need to.');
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
    if (!(await confirmSheet('Delete this outfit from the calendar?', 'Wear counts for these items will be updated.', 'Delete', true))) return;
    await deleteLog(log); state.logDraft = null; toast('Deleted'); go(`#/day/${log.date}`);
  });

  document.getElementById('lgForm').onsubmit = async e => {
    e.preventDefault();
    if (!log.itemIds.length) { toast('Tap at least one item.'); document.getElementById('picker').scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
    const fd = new FormData(e.target);
    if (d.outfit) {
      await saveOutfit({ id: d.outfit.id, name: (fd.get('oname') || '').trim() || d.outfit.name, itemIds: log.itemIds, occasions: log.occasion ? [log.occasion] : [] });
      state.logDraft = null; toast('Changes saved'); go('#/outfits'); return;
    }
    const date = fd.get('date') || todayStr();
    if (date > todayStr()) { toast('To plan ahead, open Calendar and tap the day.'); return; }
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
      state.logDraft = null; state.moreToday = false;
      toast(wasNew ? 'Outfit saved' : 'Changes saved');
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
  updateSeen();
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
  box.closest('form').oninput = e => { if (['place', 'date'].includes(e.target.name)) updateSeen(); };
  fillThumbs(box);
}

function renderPicker() {
  const d = state.logDraft, grid = document.getElementById('picker');
  if (!d || !grid) return;
  let list = state.items.filter(i => i.status !== 'retired' || d.log.itemIds.includes(i.id));
  if (d.slot !== 'all') list = list.filter(i => i.slot === d.slot);
  if (d.q) {
    const q = d.q.toLowerCase();
    list = list.filter(i => [itemName(i), i.category, i.category && catName(i.category), ...(i.colours || []), ...(i.occasions || [])].filter(Boolean).join(' ').toLowerCase().includes(q));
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
    const mates = i < 0 ? matesOf(itemById(id), state.items).filter(m => !arr.includes(m.id)) : [];
    if (mates.length) {
      arr.push(...mates.map(m => m.id));
      mates.forEach(m => grid.querySelector(`[data-pick="${m.id}"]`)?.classList.add('on'));
      toast(`Added the rest of the set: ${mates.map(itemName).join(', ')}`);
    }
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
// Month, Week and Trips are three views of one Calendar screen.
const calTabs = on => `<h1>Calendar</h1><div class="seg">${[['calendar', 'Month'], ['planner', 'Week'], ['trips', 'Trips']].map(([h, l]) => `<a href="#/${h}" class="${h === on ? 'on' : ''}" ${h === on ? 'aria-current="page"' : ''}>${l}</a>`).join('')}</div>`;

async function renderCalendar() {
  if (!state.calMonth) { const n = new Date(); state.calMonth = new Date(n.getFullYear(), n.getMonth(), 1); }
  const m = state.calMonth, y = m.getFullYear(), mo = m.getMonth();
  const prefix = `${y}-${pad2(mo + 1)}`;
  const monthLogs = state.logs.filter(l => l.date.startsWith(prefix));
  const byDay = {}, from = weekStart(region().country);
  for (const l of monthLogs.slice().reverse()) (byDay[l.date] ||= []).push(l);
  const first = (new Date(y, mo, 1).getDay() - from + 7) % 7;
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
    ${calTabs('calendar')}
    <div class="calnav">
      <button class="btn ghost sm" id="calPrev" aria-label="Previous month">‹</button>
      <b>${m.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })}</b>
      <button class="btn ghost sm" id="calNext" aria-label="Next month">›</button>
    </div>
    <div class="calgrid">
      ${Array.from({ length: 7 }, (_, i) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][(i + from) % 7]).map(w => `<div class="wd">${w}</div>`).join('')}
      ${cells}
    </div>
    <p class="small muted center">Tap a day to see it, or to add or plan an outfit.</p>
    ${prefix !== today.slice(0, 7) ? '<div class="center row"><button class="link" id="calToday">Back to this month</button></div>' : ''}
    <div class="card">
      <h2>This month</h2>
      <p>${daysLogged} day${daysLogged === 1 ? '' : 's'} recorded${elapsed ? ` of ${elapsed}` : ''} · ${monthLogs.length} outfit${monthLogs.length === 1 ? '' : 's'}</p>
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
    }).join('') : canLog ? `<div class="card soft"><p class="muted">Nothing saved for this day.</p></div>` : ''}
    ${plansOn(date).length && date >= todayStr() ? `<div class="card"><h2>Planned</h2>${plansOn(date).map(planSummaryHtml).join('')}</div>` : ''}
    ${date > todayStr() ? `<a class="btn ${plansOn(date).length ? 'ghost' : 'primary'} block" href="#/plan/new/${date}">${plansOn(date).length ? 'Plan another outfit' : 'Plan an outfit'}</a>` : ''}
    ${canLog ? `<a class="btn ${ls.length ? 'ghost' : 'primary'} block" href="#/log/new/${date}">${ls.length ? 'Add another outfit' : 'Add what you wore'}</a>` : ''}`;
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
    action: 'TEMPLATE', text: 'Save today’s outfit in WearWise', dates: `${f(d)}/${f(e)}`,
    ctz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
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
    'RRULE:FREQ=DAILY', 'SUMMARY:Save today’s outfit in WearWise', `URL:${appUrl()}#/log/new`,
    `DESCRIPTION:Open WearWise: ${appUrl()}#/log/new`,
    'BEGIN:VALARM', 'TRIGGER:PT0M', 'ACTION:DISPLAY', 'DESCRIPTION:Save today’s outfit', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([ics], { type: 'text/calendar' }));
  a.download = 'WearWise reminder.ics';
  document.body.appendChild(a); a.click(); a.remove();
}

function reminderSettingsHtml() {
  const t = pref('reminderTime', '21:00');
  return `    <label class="field">Reminder time<input type="time" id="remTime" value="${esc(t)}"></label>
    <label class="toggle"><input type="checkbox" id="remOn" ${pref('reminderOn', true) ? 'checked' : ''}> Remind me when I open WearWise</label>
    <p class="small muted">For an alert on your phone at that time, add a repeating reminder to your calendar:</p>
    <div class="row gap wrap"><a class="btn ghost sm" id="gcal" target="_blank" rel="noopener" href="${esc(googleCalendarLink(t))}">Add to Google Calendar</a>
      <button class="btn ghost sm" id="icsBtn">Download calendar file</button></div>
    <hr class="sep">
    <label class="toggle"><input type="checkbox" id="askLaundry" ${pref('askLaundry', true) ? 'checked' : ''}> Ask about laundry after I choose an outfit</label>`;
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
const OLD_TOWN = { lat: 9.0765, lon: 7.3986, name: 'Abuja' }; // where everyone started before 4.5.0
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
  state.wishes = ((await db.getMeta('wishlist')) || []).filter(w => !w.deleted).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

// ---------- Weather (Open-Meteo, free, no key) ----------
function weatherFor(date) {
  const c = pref('weatherCache', null);
  return c?.days?.find(d => d.date === date) || null;
}
async function refreshWeather(force) {
  const loc = pref('weatherLoc', null);
  if (!loc) return false;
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
    const days = d.time.map((t, i) => ({ date: t, tmax: Math.round(d.temperature_2m_max[i]), tmaxF: Math.round(d.temperature_2m_max[i] * 9 / 5 + 32), tmin: Math.round(d.temperature_2m_min[i]),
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
  const w = weatherFor(todayStr()), loc = pref('weatherLoc', null);
  if (!loc) return ' · <button type="button" class="link small" id="addTown">Add your town for the weather</button>';
  return w ? ` · ${wxIcon(w.code)} ${temp(w)}${w.rain >= 40 ? ` · ${w.rain}% rain` : ''} · ${esc(loc.name)}` : '';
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

// Builds the list of ideas for Today. Ideas with a different main item come first, then other combinations.
function computeCards(occasion) {
  const plans = state.skipPlan ? [] : plansOn(todayStr()).filter(p => !p.done)
    .map(p => ({ plan: p, occasion: p.occasion, items: p.itemIds.map(itemById).filter(Boolean) })).filter(c => c.items.length);
  const occ = plans[0]?.occasion || occasion;
  const res = suggest(suggCtx(occ));
  let left = res.outfits.slice(0, 1500);
  const ideas = [];
  while (left.length && ideas.length < 40) {
    const batch = pickDistinct(left, 40 - ideas.length), keys = new Set(batch.map(c => c.key));
    ideas.push(...batch);
    left = left.filter(c => !keys.has(c.key));
  }
  state.sugg = { occasion: occ, ideas: [...plans, ...ideas], i: 0, shortage: res.shortage, seen: {} };
}

async function renderSuggestBox() {
  const box = document.getElementById('suggestBox');
  if (!box) return;
  if (!state.sugg) computeCards(todayOccasion());
  const s = state.sugg, c = s.ideas[s.i], occ = c?.occasion || s.occasion;
  const chips = `<div class="chips scroll" id="sOcc">${optionsWith(occ).map(o => `<button class="chip ${o === occ ? 'on' : ''}" data-occ="${esc(o)}">${esc(o)}</button>`).join('')}<a class="chip edit" href="#/options">Change</a></div>`;
  const usable = state.items.filter(i => i.category && !i.needsTagging && i.status !== 'retired').length;
  const own = '<p class="center"><a class="ownlink" href="#/log/new">Choose my own outfit</a></p>';
  if (!c) {
    box.innerHTML = `${chips}<div class="card empty">${usable < 3
      ? `<p>Add at least a top, a bottom and a pair of shoes, and WearWise will suggest what to wear.</p><a class="btn primary" href="#/add">Add clothes</a>${state.items.length ? '' : '<p class="mt8"><button class="link small" id="restoreHere">I have a WearWise backup</button></p>'}`
      : `<p>No complete outfit for ${esc(occ)} right now${s.shortage ? `: ${esc(s.shortage)}` : ''}.</p>`}</div>${usable ? own : ''}`;
  } else {
    const saved = state.outfits.some(o => comboKey(o.itemIds) === comboKey(c.items.map(x => x.id)));
    box.innerHTML = `${chips}
      <div class="card idea">
        <div class="title-row"><h2>${c.plan ? 'Planned for today' : matchWord(c.score)}</h2><div class="row">
          <button class="ico-btn heart" id="iSave" aria-label="${saved ? 'Saved outfit' : 'Save this outfit'}" aria-pressed="${saved}">${saved ? '♥' : '♡'}</button>
          <button class="ico-btn" id="iMenu" aria-label="More choices">⋯</button></div></div>
        <div class="ideagrid ${c.items.length % 2 ? 'odd' : ''}">${c.items.map(it => `<button type="button" data-swap="${it.id}" aria-label="Swap ${esc(itemName(it))}"><div class="ph" data-key="${esc(it.photoKey || '')}"></div><span>${esc(itemName(it))}</span></button>`).join('')}</div>
        <p class="small muted center">Tap an item to swap it</p>
        ${seenHtml({ items: c.items, occasion: occ, place: c.plan?.place })}
        <button class="btn primary block" id="iWear">Wear this</button>
        ${s.ideas.length > 1 ? '<button class="btn ghost block" id="iNext">Next idea</button>' : ''}
        ${s.shortage && !c.plan ? `<p class="small muted">Note: ${esc(s.shortage)}.</p>` : ''}
      </div>${own}`;
    document.getElementById('iWear').onclick = e => { e.target.disabled = true; wearOutfit(c.items.map(x => x.id), occ, c.plan); };
    document.getElementById('iNext')?.addEventListener('click', () => nextIdea());
    document.getElementById('iSave').onclick = async () => {
      if (saved) { toast('Already saved. Find it under Choose my own outfit.'); return; }
      await saveOutfit({ name: `${occ || 'My'} outfit`, itemIds: c.items.map(x => x.id), occasions: occ ? [occ] : [] });
      await addFeedback('like', c);
      toast('Saved. Find it under Choose my own outfit.'); renderSuggestBox();
    };
    document.getElementById('iMenu').onclick = () => menuSheet('This outfit', c.plan ? 'You planned this one.' : c.reasons.slice(0, 4).join(' · '), [
      ['Change it myself', () => openChooser(c.items.map(x => x.id), occ)],
      ...(c.plan ? [['Edit the plan', () => go(`#/plan/${c.plan.id}`)]] : [['Not for me, don’t show it again', async () => {
        await addFeedback('dislike', c);
        s.ideas.splice(s.i, 1); s.seen = {};
        if (s.i >= s.ideas.length) s.i = 0;
        toast('Got it. You won’t see that one again.'); renderSuggestBox();
      }]])
    ]);
    box.querySelectorAll('[data-swap]').forEach(b => b.onclick = () => swapItem(b.dataset.swap));
  }
  // Keep the chosen option in view when the row is longer than the screen.
  const row = document.getElementById('sOcc'), chosen = row.querySelector('.on');
  if (chosen) row.scrollLeft = chosen.offsetLeft - row.offsetLeft - (row.clientWidth - chosen.offsetWidth) / 2;
  row.onclick = e => {
    const b = e.target.closest('[data-occ]'); if (!b) return;
    setPref('todayOcc', { date: todayStr(), occ: b.dataset.occ });
    state.skipPlan = true; state.sugg = null; renderSuggestBox();
  };
  fillThumbs(box);
}
const matchWord = n => n >= 85 ? 'Great match' : n >= 65 ? 'Good match' : 'Fair match';

function nextIdea() {
  if (!state.sugg) { renderSuggestBox(); return; } // the wardrobe has just changed
  const s = state.sugg;
  s.i++; s.seen = {};
  if (s.i >= s.ideas.length) { s.i = 0; toast('That was the last idea. Starting again.'); }
  renderSuggestBox();
}

// Replace one item of the idea on screen with the next best choice for the same place.
function swapItem(id) {
  if (!state.sugg) { renderSuggestBox(); return; }
  const s = state.sugg, c = s.ideas[s.i], old = c.items.find(x => x.id === id);
  const place = old.slot === 'accessory' ? old.category : old.slot;
  const seen = s.seen[place] || (s.seen[place] = new Set());
  seen.add(id);
  const all = alternatives(c, old.slot, suggCtx(c.occasion || s.occasion), id);
  const newOne = a => a.swap;
  let alts = all.filter(a => !seen.has(newOne(a)));
  if (!alts.length) { seen.clear(); seen.add(id); alts = all; }
  if (!alts.length) { toast('No other clean item fits here.'); return; }
  seen.add(newOne(alts[0]));
  s.ideas[s.i] = { ...alts[0], ...(c.plan ? { plan: c.plan, occasion: c.occasion } : {}) };
  renderSuggestBox();
}



async function wearOutfit(itemIds, occasion, plan) {
  const log = newLog(todayStr());
  log.itemIds = [...itemIds];
  log.occasion = occasion || '';
  const match = state.outfits.find(o => comboKey(o.itemIds) === comboKey(itemIds));
  if (match) log.outfitId = match.id;
  if (plan?.place) log.place = plan.place;
  await saveLog(log);
  if (plan) { plan.done = true; plan.logId = log.id; await putRecord('plans', plan); await loadP4(); }
  state.sugg = null; state.moreToday = false;
  toast('Saved as today’s outfit');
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

// Old links to the outfit builder open the one screen for choosing an outfit.
function openInChooser(arg) {
  location.replace(!arg ? '#/log/new' : arg.startsWith('o_') ? `#/log/outfit/${arg.slice(2)}` : `#/log/around/${arg}`);
}
function openChooser(itemIds, occasion) {
  const log = newLog(todayStr());
  log.itemIds = [...itemIds]; log.occasion = occasion || '';
  state.logDraft = { log, isNew: true, routeKey: '#/log/new', slot: 'all', q: '', lookCanvas: null, removeLook: false };
  go('#/log/new');
}

// ---------- Saved outfits ----------
async function renderOutfits() {
  const list = state.outfits;
  $view.innerHTML = `
    <div class="title-row"><h1>Saved outfits</h1><a class="small" href="#/log/new">Choose a new one</a></div>
    ${list.length ? list.map(o => {
      const its = o.itemIds.map(itemById).filter(Boolean);
      const worn = state.logs.filter(l => l.outfitId === o.id || comboKey(l.itemIds) === comboKey(o.itemIds)).length;
      const unavailable = its.filter(i => i.status !== 'clean');
      return `<div class="card">
        <div class="title-row"><h2>${esc(o.name)}</h2><span class="small muted">${esc((o.occasions || []).join(', '))}</span></div>
        <div class="minirow">${its.map(i => `<a class="mini" href="#/item/${i.id}"><div class="ph" data-key="${esc(i.photoKey || '')}"></div></a>`).join('')}</div>
        <p class="small muted">Worn ${worn} time${worn === 1 ? '' : 's'}${unavailable.length ? ` · ${unavailable.length} item${unavailable.length > 1 ? 's' : ''} not clean` : ''}${its.length < o.itemIds.length ? ' · some items deleted' : ''}</p>
        <div class="row gap wrap">
          <button class="btn primary sm" data-wear="${o.id}">Wear this</button>
          <a class="btn ghost sm" href="#/log/outfit/${o.id}">Edit</a>
          <button class="btn danger-ghost sm" data-del="${o.id}">Delete</button>
        </div></div>`;
    }).join('') : '<div class="card soft"><p class="muted">No saved outfits yet. Tap ♡ on an outfit idea to keep it here.</p></div>'}`;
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
const optionHtml = (list, on) => list.map(([v, l]) => `<option value="${esc(v)}" ${v === on ? 'selected' : ''}>${esc(l)}</option>`).join('');
function suggestSettingsHtml() {
  const loc = pref('weatherLoc', null), r = region();
  const rd = Number(pref('repeatDays', 14));
  return `    <label class="field">Country<select id="rgCountry">${optionHtml(countryList(), r.country)}</select></label>
    <label class="field mt">Currency<select id="rgCurrency">${optionHtml(currencyList(), r.currency)}</select></label>
    <label class="field mt">Temperature<select id="rgUnit">${optionHtml([['C', 'Celsius (°C)'], ['F', 'Fahrenheit (°F)']], r.unit)}</select></label>
    <div class="title-row mt"><p class="small nomargin">Town for the weather: <b>${loc ? esc(loc.name) : 'not chosen'}</b></p><button class="btn ghost sm" id="wxChange">${loc ? 'Change' : 'Choose'}</button></div>
    <hr class="sep">
    <label class="field">Avoid repeating items worn in the last
      <select id="repeatDays">${[7, 14, 21, 30].map(n => `<option value="${n}" ${n === rd ? 'selected' : ''}>${n} days</option>`).join('')}</select></label>
    <button class="link small" id="fbReset">Clear my likes and dislikes (${state.feedback.length})</button>`;
}
// Choosing a town, from Today or from Settings.
function townSheet() {
  const el = document.createElement('div');
  el.className = 'sheet-wrap';
  el.innerHTML = `<div class="sheet form" role="dialog" aria-modal="true"><h3>Where are you?</h3>
    <p class="small muted">WearWise uses your town only for the weather.</p>
    <button class="btn ghost block" id="wxGps">Use my location</button>
    <form class="row gap mt8" id="wxForm"><input class="search nomargin" id="wxQ" type="search" placeholder="Or type a town" aria-label="Town"><button class="btn primary sm" id="wxFind">Find</button></form>
    <div id="wxResults" class="hist"></div>
    <button type="button" class="btn ghost block mt8" data-close>Close</button></div>`;
  const $ = id => el.querySelector('#' + id);
  el.addEventListener('click', e => { if (e.target === el || e.target.closest('[data-close]')) el.remove(); });
  const setLoc = async loc => {
    el.remove(); setPref('weatherLoc', loc); state.sugg = null;
    toast(`Weather set to ${loc.name}`);
    await refreshWeather(true); await refreshScreen();
  };
  $('wxGps').onclick = () => {
    if (!navigator.geolocation) { toast('Location is not available on this device.'); return; }
    navigator.geolocation.getCurrentPosition(
      p => setLoc({ lat: Math.round(p.coords.latitude * 1000) / 1000, lon: Math.round(p.coords.longitude * 1000) / 1000, name: 'My location' }),
      () => toast('Location permission was not given. Type your town instead.', 4000), { timeout: 15000 });
  };
  $('wxForm').onsubmit = async e => {
    e.preventDefault();
    const q = $('wxQ').value.trim(), out = $('wxResults');
    if (!q) return;
    if (!navigator.onLine) { toast('You are offline.'); return; }
    out.innerHTML = '<p class="small muted">Searching…</p>';
    try {
      const r = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=6&language=en&format=json`);
      const res = (await r.json()).results || [];
      out.innerHTML = res.length ? res.map((x, i) => `<a href="#" data-i="${i}"><span>${esc(x.name)}</span><span class="muted">${esc([x.admin1, x.country].filter(Boolean).join(', '))}</span></a>`).join('') : '<p class="small muted">No places found.</p>';
      out.onclick = ev => {
        const a = ev.target.closest('[data-i]'); if (!a) return;
        ev.preventDefault();
        const x = res[Number(a.dataset.i)];
        setLoc({ lat: x.latitude, lon: x.longitude, name: x.name });
      };
    } catch { out.innerHTML = '<p class="small muted">Search failed. Try again.</p>'; }
  };
  document.body.appendChild(el);
}
document.addEventListener('click', e => {
  if (e.target.closest('#addTown')) townSheet();
  else if (e.target.closest('#restoreHere')) chooseBackup();
});

// ---------- Backup and restore ----------
const BACKUP_PREFS = ['repeatDays', 'reminderOn', 'reminderTime', 'askLaundry', 'autoBg', 'idleDays', 'insightMonths', 'weatherLoc', 'options', 'region'];
function backupHtml() {
  return `<p class="small">One file with everything in your wardrobe, photos included. Keep it somewhere other than this phone, such as Google Drive or your email.</p>
    <div class="row gap wrap"><button class="btn primary sm" id="bkMake">Make a backup</button><button class="btn ghost sm" id="bkRestore">Restore a backup</button></div>`;
}
function bindBackup() {
  document.getElementById('bkRestore').onclick = chooseBackup;
  document.getElementById('bkMake').onclick = async e => {
    if (!hasRecords() && !state.wishes.length) { toast('Nothing to back up yet. Add some clothes first.', 4000); return; }
    const btn = e.target; btn.disabled = true; btn.textContent = 'Preparing…';
    try {
      const prefs = Object.fromEntries(BACKUP_PREFS.map(k => [k, pref(k, null)]).filter(([, v]) => v !== null));
      const b = await makeBackup(APP_VERSION, prefs);
      saveBackupSheet(b);
    } catch (err) { console.error(err); toast('The backup could not be made. Close other apps and try again.', 5000); }
    btn.disabled = false; btn.textContent = 'Make a backup';
  };
}
// The file is saved from its own tap, because phones only allow saving or sharing straight after a tap.
function saveBackupSheet({ blob, items, photos }) {
  const name = `WearWise backup ${todayStr()}.wearwise`;
  const file = new File([blob], name, { type: 'application/octet-stream' });
  const share = isIOS() && navigator.canShare?.({ files: [file] });
  const el = document.createElement('div');
  el.className = 'sheet-wrap';
  el.innerHTML = `<div class="sheet" role="dialog" aria-modal="true"><h3>Your backup is ready</h3>
    <p>${items} item${items === 1 ? '' : 's'} and ${photos} photo${photos === 1 ? '' : 's'}, ${(blob.size / 1048576).toFixed(1)} MB.</p>
    <p class="small muted">${share ? 'Tap Save the file, then choose Save to Files or another place.' : 'It goes to your Downloads. Then copy it to Google Drive or email it to yourself.'}</p>
    <div class="row gap"><button class="btn ghost" data-a="no">Cancel</button><button class="btn primary" data-a="save">Save the file</button></div></div>`;
  el.addEventListener('click', async e => {
    const a = e.target.dataset.a;
    if (a !== 'save') { if (a || e.target === el) el.remove(); return; }
    if (share) {
      try { await navigator.share({ files: [file] }); } catch (err) { if (err.name !== 'AbortError') toast('The file could not be saved. Try again.', 4000); return; }
    } else {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(file); link.download = name;
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    }
    el.remove(); setPref('lastBackup', todayStr()); toast('Backup saved');
    if (location.hash === '#/settings') renderSettings();
  });
  document.body.appendChild(el);
}
function chooseBackup() {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.id = 'bkFile'; inp.hidden = true;
  inp.onchange = async () => {
    const file = inp.files[0]; inp.remove();
    if (!file) return;
    try {
      const b = await openBackup(file);
      const n = b.data.items.length;
      if (!(await confirmSheet('Restore this backup?', `It was made on ${fmtDate(b.createdAt)} and holds ${n} item${n === 1 ? '' : 's'} and ${b.photos.length} photo${b.photos.length === 1 ? '' : 's'}. ${hasRecords() ? 'It is added to what is on this phone. Newer changes here are kept, and anything you deleted since the backup comes back.' : 'Everything in it will be put on this phone.'}`, 'Restore'))) return;
      const empty = !hasRecords();
      const changed = await restoreBackup(b, (i, all) => toast(`Restoring photo ${i} of ${all}…`, 60000));
      restorePrefs(b.prefs || {}, empty);
      [...state.thumbs.keys()].forEach(dropThumb);
      await loadP4(); await loadP3(); await loadItems(); await loadLogs(); await recalcWear();
      toast(changed ? 'Backup restored' : 'Everything in this backup is already here', 4000);
      refreshWeather(true).then(ok => ok && refreshScreen());
      syncNow(false);
      route();
    } catch (err) {
      console.warn(err);
      toast(err.plain ? err.message : err.name === 'QuotaExceededError' ? 'There is not enough space on this phone. Free some space and try again.' : 'The backup could not be restored. Try again.', 6000);
    }
  };
  document.body.appendChild(inp); inp.click();
}
// Choices from the backup fill in what this phone does not have yet. On an empty phone they all apply.
function restorePrefs(p, empty) {
  const names = a => Array.isArray(a) && a.every(x => typeof x === 'string' && x.length < 100);
  const valid = {
    options: v => names(v?.on) && v.on.length && names(v.custom || []), region: validRegion, reminderTime: v => /^\d\d:\d\d$/.test(v),
    weatherLoc: v => Number.isFinite(v?.lat) && Number.isFinite(v?.lon) && typeof v.name === 'string'
  };
  for (const k of BACKUP_PREFS) {
    const v = p[k], now = pref(k, null);
    if (v == null || !(valid[k] || (x => ['number', 'boolean'].includes(typeof x)))(v)) continue;
    if (empty || now === null || (k === 'region' && now.guess)) setPref(k, k === 'options' ? { ...v, custom: v.custom || [] } : v);
  }
}

function bindSuggestSettings() {
  const redraw = msg => { state.sugg = null; toast(msg); renderSettings(); };
  document.getElementById('rgCountry').onchange = e => { saveRegion(defaultsFor(e.target.value)); redraw(`Set to ${countryName(e.target.value)}`); };
  document.getElementById('rgCurrency').onchange = e => { saveRegion({ currency: e.target.value }); redraw('Currency changed. Prices you saved keep the same number.'); };
  document.getElementById('rgUnit').onchange = e => { saveRegion({ unit: e.target.value }); redraw('Saved'); };
  document.getElementById('wxChange').onclick = townSheet;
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
  state.sugg = null;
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

function planSuggestions(date, occasion, excludeMains = new Set(), place = '') {
  const ctx = { ...suggCtx(occasion), weather: weatherFor(date), today: date };
  const res = suggest(ctx);
  // Leave out what people at that place have already seen, unless nothing else is left.
  const fresh = place ? res.outfits.filter(o => !seenBefore({ items: o.items, place, date }, state.logs, sameOccasion)) : [];
  if (fresh.length) res.outfits = fresh;
  return { list: pickDistinct(res.outfits, 12, excludeMains), all: res.outfits, shortage: res.shortage };
}

// ---------- Week planner ----------
async function renderPlanner() {
  const today = todayStr();
  const days = Array.from({ length: 7 }, (_, i) => addDays(today, i));
  $view.innerHTML = `
    ${calTabs('planner')}
    <p class="muted small">On the day, your planned outfit appears first on Today.</p>
    ${days.map(ds => {
      const ps = plansOn(ds);
      const w = weatherFor(ds);
      const trip = state.trips.find(t => ds >= t.start && ds <= t.end);
      return `<div class="card planday">
        <div class="title-row"><div><b>${esc(dayLabel(ds))}</b>${trip ? ` <span class="tag">✈ ${esc(trip.name)}</span>` : ''}
          ${w ? `<div class="small muted">${wxIcon(w.code)} ${temp(w)} · ${w.rain}% rain</div>` : ''}</div>
          <a class="btn ghost sm" href="#/plan/new/${ds}">${ps.length ? '+' : 'Plan'}</a></div>
        ${ps.map(p => planSummaryHtml(p)).join('')}
      </div>`;
    }).join('')}`;
  fillThumbs($view);
}

function planSummaryHtml(p) {
  const its = p.itemIds.map(itemById).filter(Boolean);
  const notClean = its.filter(i => i.status !== 'clean').length;
  return `<a class="logsum ${p.done ? 'done' : ''}" href="#/plan/${p.id}">
    <div class="minirow">${its.slice(0, 6).map(i => `<div class="mini"><div class="ph" data-key="${esc(i.photoKey || '')}"></div></div>`).join('')}${its.length > 6 ? `<div class="mini more">+${its.length - 6}</div>` : ''}</div>
    <div class="small"><b>${esc(p.occasion || 'No occasion')}</b>${p.place ? ' · ' + esc(p.place) : ''} · ${its.length} item${its.length === 1 ? '' : 's'}${p.done ? ' · ✓ worn' : ''}${notClean && !p.done ? ` · <span class="warn-text">${notClean} not clean</span>` : ''}</div>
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
      ${w ? `<p class="small muted">${wxIcon(w.code)} Forecast ${temp(w)} max · ${w.rain}% chance of rain</p>` : ''}
      <div class="field"><div class="chips scroll" id="occChips">
        ${occasions.map(o => `<button type="button" class="chip ${plan.occasion === o ? 'on' : ''}" data-occ="${esc(o)}">${esc(o)}</button>`).join('')}
      </div></div>
      <label class="field">Place or event${placeInput(plan.place)}</label>
      <button type="button" class="btn ghost block" id="plSuggest">Suggest an outfit</button>
      ${state.outfits.length ? `<div class="field mt"><span>Saved outfits</span><div class="chips scroll" id="plSaved">${state.outfits.map(o => `<button type="button" class="chip" data-outfit="${o.id}">★ ${esc(o.name)}</button>`).join('')}</div></div>` : ''}
      <div class="field mt"><span>Planned items <span class="muted small" id="selCount"></span></span><div id="selected" class="minirow sel"></div><div id="seenBox"></div></div>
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
    updateSeen();
  };
  document.querySelector('#plForm [name=place]').onchange = e => { plan.place = e.target.value.trim(); d.sList = null; };
  document.querySelector('#plForm [name=date]').onchange = e => { if (e.target.value) { plan.date = e.target.value; d.sList = null; } };
  document.getElementById('plSuggest').onclick = () => {
    if (!plan.occasion) { toast('Choose an occasion first.'); return; }
    if (!d.sList) { const r = planSuggestions(plan.date, plan.occasion, undefined, plan.place); d.sList = r.list; d.sIdx = -1; d.shortage = r.shortage; }
    if (!d.sList.length) { toast(d.shortage ? `No outfit found: ${d.shortage}` : 'No outfit found for this occasion', 4000); return; }
    d.sIdx = (d.sIdx + 1) % d.sList.length;
    plan.itemIds = d.sList[d.sIdx].items.map(i => i.id);
    renderSelected(); renderPicker();
    toast(`Idea ${d.sIdx + 1} of ${d.sList.length}. Tap again for another.`);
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
    plan.place = e.target.elements.place.value.trim();
    await putRecord('plans', plan); await loadP4();
    if (plan.date === todayStr()) state.skipPlan = false;
    state.logDraft = null; toast('Plan saved');
    go(plan.tripId ? `#/trip/${plan.tripId}` : '#/planner');
  };
}

function defaultOccasionFor(date) {
  const trip = state.trips.find(t => date >= t.start && date <= t.end);
  if (trip) return 'Travel';
  return usualOption(parseDay(date).getDay());
}


// ---------- Trips ----------
async function renderTrips() {
  const today = todayStr();
  const upcoming = state.trips.filter(t => t.end >= today), past = state.trips.filter(t => t.end < today).reverse();
  const row = t => `<a href="#/trip/${t.id}"><span>${esc(t.name)}</span><span class="muted">${fmtDate(t.start)} – ${fmtDate(t.end)}</span></a>`;
  $view.innerHTML = `
    ${calTabs('trips')}
    ${upcoming.length ? `<div class="card"><h2>Upcoming</h2><div class="hist">${upcoming.map(row).join('')}</div></div>` : ''}
    <details class="card fold" ${upcoming.length ? '' : 'open'}><summary><b>New trip</b></summary>
    <form class="form foldbody" id="tripForm" autocomplete="off">
      <label class="field">Trip name<input name="name" required placeholder="e.g. Weekend away"></label>
      <div class="two"><label class="field">First day<input type="date" name="start" required min="${today}" value="${today}"></label>
      <label class="field">Last day<input type="date" name="end" required min="${today}" value="${addDays(today, 2)}"></label></div>
      <label class="field">Destination <span class="muted small">(optional, for the forecast)</span><input name="dest" placeholder="e.g. Paris"></label>
      <button class="btn primary block" type="submit">Create trip</button>
    </form></details>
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
    <span class="bn">${opts.money ? money(r.n) : r.n}</span></div>`).join('')}</div>`;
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

  const most = inUse.filter(i => wornCount[i.id]).sort((a, b) => wornCount[b.id] - wornCount[a.id]).slice(0, 5);
  const least = inUse.slice().sort((a, b) => (wornCount[a.id] || 0) - (wornCount[b.id] || 0) || (a.lastWorn || '').localeCompare(b.lastWorn || '')).slice(0, 5);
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
    <a class="back" href="#/wardrobe">‹ Wardrobe</a>
    <div class="title-row"><h1>Insights</h1>
      <select id="inMonths" class="sel-sm">${[3, 6, 12].map(n => `<option value="${n}" ${n === months ? 'selected' : ''}>Last ${n} months</option>`).join('')}</select></div>
    <div class="stats">
      <div class="stat"><b>${inUse.length}</b><span>items in use</span></div>
      <div class="stat"><b>${periodLogs.length}</b><span>outfits worn</span></div>
      <div class="stat"><b>${daysLogged}</b><span>days recorded</span></div>
    </div>

    ${gaps.length ? `<div class="card banner-soft"><h2>Gaps to fill</h2><ul class="plain">${gaps.map(g => `<li>${esc(g)}</li>`).join('')}</ul></div>` : ''}

    ${fold('inIdle', 'Not worn lately', idle.length ? `${idle.length} item${idle.length === 1 ? '' : 's'} not worn in ${idleDays} days` : 'Nothing to show', `
      ${idle.length ? `<div class="idle">${idle.map(i => `<div class="idlerow" data-id="${i.id}">
          <a class="mini" href="#/item/${i.id}"><div class="ph" data-key="${esc(i.photoKey || '')}"></div></a>
          <div class="idlemeta"><b class="small">${esc(itemName(i))}</b><span class="small muted">${i.lastWorn ? 'Last worn ' + fmtDate(i.lastWorn) : 'Never worn'}</span>
            <div class="row gap wrap"><button class="btn ghost xs" data-idle="keep">Keep</button><button class="btn ghost xs" data-idle="give">Give away</button><button class="btn ghost xs" data-idle="sell">Sell</button></div></div>
        </div>`).join('')}</div>` : '<p class="small muted">No idle items. Everything is getting worn.</p>'}
      <label class="field mt small">Count an item as idle after
        <select id="idleDays">${[30, 60, 90, 180].map(n => `<option value="${n}" ${n === idleDays ? 'selected' : ''}>${n} days</option>`).join('')}</select></label>`)}
    ${periodLogs.length ? fold('inWorn', 'Most and least worn', most[0] ? `Most worn: ${itemName(most[0])}` : '', `
      <p class="small muted">Most worn</p><div class="hist">${most.map(i => itemLink(i, `${wornCount[i.id]}×`)).join('')}</div>
      <p class="small muted mt">Least worn</p><div class="hist">${least.map(i => itemLink(i, `${wornCount[i.id] || 0}×`)).join('')}</div>`) : ''}
    ${cpw.length ? fold('inCost', 'Cost per wear', `Clothes with a cost: ${money(value)} in total`, `
      <p class="small muted">Highest first. Wear these more to get your money’s worth.</p><div class="hist">${cpw.slice(0, 10).map(({ i, v }) => itemLink(i, `${money(v)} · ${i.timesWorn || 0}×`)).join('')}</div>`) : ''}
    ${byOcc.length ? fold('inOcc', 'What you dressed for this month', byOcc[0].label + ' most often', bars(byOcc)) : ''}
    ${inUse.length ? fold('inMix', 'Wardrobe mix', 'By type, formality and colour', `
      <p class="small muted">By type</p>${bars(bySlot)}
      <p class="small muted mt">By formality</p>${bars(byForm)}
      ${byColour.length ? `<p class="small muted mt">By main colour</p>${bars(byColour)}` : ''}`) : ''}`;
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
  if (formalTops < 2) gaps.push(`Only ${formalTops} clean formal top${formalTops === 1 ? '' : 's'} or ${region().country === 'NG' ? 'native' : 'traditional'} outfit${formalTops === 1 ? '' : 's'} (formality 4–5).`);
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

(async function start() {
  whenSaveFails(notSaved);
  await loadItems();
  await loadLogs();
  await loadP3();
  await loadP4();
  checkRegion();
  checkOldOptions();
  if (!cloud.configured) { enterApp(); return; }
  // Show the wardrobe on this phone straight away. Google sign-in and sync catch up in the background.
  const signedIn = pref('signedIn', null); // name of the signed-in person, '' after signing out, null if not known yet
  if (pref('skipSignIn', false) || signedIn || (signedIn === null && state.items.length)) enterApp(); else renderSignIn();
  let checking = '';
  cloud.onChange(async user => {
    if (user) {
      if (cloud.hold) {
        try {
          if (checking === user.uid) return;
          checking = user.uid;
          if (!(await rightWardrobe(user, signedIn))) { checking = ''; return; }
        } catch (e) { // no space for a second wardrobe, for example: nothing is mixed, and the person is signed out again
          checking = ''; notSaved(e); setPref('skipSignIn', true); await cloud.signOut(); return;
        }
        checking = ''; cloud.hold = false;
      }
      const news = pref('signedIn', null) !== (user.name || user.email);
      setPref('skipSignIn', false);
      setPref('signedIn', user.name || user.email);
      if ($app.classList.contains('gate')) enterApp();
      else if (news || location.hash === '#/settings') refreshScreen();
      syncNow(false);
      return;
    }
    if (!cloud._fb && !$app.classList.contains('gate')) { refreshScreen(); return; } // no connection to Google: carry on with what is on the phone
    if (cloud._fb) {
      const left = !!pref('signedIn', '');
      setPref('signedIn', '');
      if (left && !cloud.deleting && leaveWardrobe()) return;
    }
    if (!pref('skipSignIn', false)) renderSignIn();
    else { refreshScreen(); settleOptions(); }
  });
  cloud.init();
})();
