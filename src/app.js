// DoomSlate — collaborative notepad. Each sheet is a Yjs CRDT doc identified by the URL hash (#<id>);
// edits sync through a RAM-only relay and persist locally in IndexedDB. Share the link → co-edit live.
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { IndexeddbPersistence } from 'y-indexeddb';

const RELAY = (typeof window !== 'undefined' && window.DOOMSLATE_RELAY) || 'ws://127.0.0.1:1234';
const LS_SHEETS = 'doomslate.sheets';
const LS_THEME = 'doomslate.theme';
const LS_ME = 'doomslate.me';
const $ = (id) => document.getElementById(id);

// ---------- small utils ----------
const uid = () => (Date.now().toString(36) + Math.random().toString(36).slice(2, 9)).replace(/[^a-z0-9]/g, '');
const escapeHtml = (s) => (s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COLORS = ['#3d5a4c', '#994c44', '#2f6f83', '#7a5aa6', '#a8642a', '#4b7a3a', '#a03d6a', '#43618e'];

function relTime(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60); if (m < 60) return m + (m === 1 ? ' min ago' : ' mins ago');
  const h = Math.round(m / 60); if (h < 24) return h + (h === 1 ? ' hour ago' : ' hours ago');
  const d = Math.round(h / 24); if (d < 7) return d + (d === 1 ? ' day ago' : ' days ago');
  const date = new Date(ts), now = new Date();
  return date.toLocaleDateString(undefined, date.getFullYear() === now.getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}
const countWords = (t) => { const m = (t || '').trim().match(/\S+/g); return m ? m.length : 0; };
const firstLine = (t) => (t || '').split('\n').map((l) => l.trim()).find((l) => l.length) || '';

// ---------- local sheet index (just metadata; contents live in the CRDT/IndexedDB) ----------
function loadSheets() {
  try { const a = JSON.parse(localStorage.getItem(LS_SHEETS)); return Array.isArray(a) ? a : []; } catch { return []; }
}
function saveSheets(a) { try { localStorage.setItem(LS_SHEETS, JSON.stringify(a)); } catch {} }
function touchSheet(id, title) {
  const a = loadSheets();
  const i = a.findIndex((s) => s.id === id);
  const rec = { id, title: title ?? (i >= 0 ? a[i].title : ''), updated: Date.now() };
  if (i >= 0) a[i] = rec; else a.push(rec);
  saveSheets(a); renderList();
}
function forgetSheet(id) { saveSheets(loadSheets().filter((s) => s.id !== id)); }

function me() {
  try { const m = JSON.parse(localStorage.getItem(LS_ME)); if (m && m.color) return m; } catch {}
  const m = { name: 'Guest ' + Math.random().toString(36).slice(2, 5), color: COLORS[Math.floor(Math.random() * COLORS.length)] };
  try { localStorage.setItem(LS_ME, JSON.stringify(m)); } catch {}
  return m;
}
const ME = me();

// ---------- the open sheet ----------
let cur = null; // { id, ydoc, idb, provider, ytitle, ybody, applyingTitle, applyingBody }

function teardown() {
  if (!cur) return;
  try { cur.provider.awareness.setLocalState(null); } catch {}
  try { cur.provider.destroy(); } catch {}
  try { cur.idb.destroy(); } catch {}
  try { cur.ydoc.destroy(); } catch {}
  cur = null;
}

function openSheet(id) {
  if (cur && cur.id === id) return;
  teardown();

  const ydoc = new Y.Doc();
  const ytitle = ydoc.getText('title');
  const ybody = ydoc.getText('body');
  const idb = new IndexeddbPersistence('doomslate-' + id, ydoc);
  const provider = new WebsocketProvider(RELAY, id, ydoc, { connect: true });
  provider.awareness.setLocalState({ user: ME });

  cur = { id, ydoc, idb, provider, ytitle, ybody, applyingTitle: false, applyingBody: false };

  bindText(ytitle, $('title'), 'Title');
  bindText(ybody, $('body'), 'Body');

  const onLocalChange = () => { touchSheet(id, ytitle.toString().trim()); updateCounts(); };
  ytitle.observe(onLocalChange);
  ybody.observe(onLocalChange);

  provider.on('status', (e) => setStatus(e.status === 'connected' ? (provider.synced ? 'live' : 'connecting') : 'offline'));
  provider.on('sync', (synced) => setStatus(synced ? 'live' : (provider.wsconnected ? 'connecting' : 'offline')));
  provider.awareness.on('change', renderPresence);

  idb.whenSynced.then(() => { // local copy loaded
    syncEl($('title'), ytitle.toString()); syncEl($('body'), ybody.toString()); updateCounts();
    touchSheet(id, ytitle.toString().trim());
  });

  $('app').dataset.empty = 'false';
  setStatus(provider.wsconnected ? (provider.synced ? 'live' : 'connecting') : 'connecting');
  renderPresence(); renderList(); updateCounts();
  closeNav();
}

function goHome() { teardown(); $('app').dataset.empty = 'true'; setStatus('offline'); renderList(); }

// ---------- textarea <-> Y.Text binding (diff-based, caret-preserving) ----------
function bindText(ytext, el, _label) {
  const flag = el === $('title') ? 'applyingTitle' : 'applyingBody';
  el.addEventListener('input', () => {
    if (cur && cur[flag]) return;
    const oldStr = ytext.toString();
    const newStr = el.value;
    if (oldStr === newStr) return;
    // common prefix / suffix
    let p = 0; const minLen = Math.min(oldStr.length, newStr.length);
    while (p < minLen && oldStr[p] === newStr[p]) p++;
    let s = 0;
    while (s < minLen - p && oldStr[oldStr.length - 1 - s] === newStr[newStr.length - 1 - s]) s++;
    const delLen = oldStr.length - p - s;
    const insStr = newStr.slice(p, newStr.length - s);
    cur.ydoc.transact(() => {
      if (delLen > 0) ytext.delete(p, delLen);
      if (insStr) ytext.insert(p, insStr);
    }, 'local');
  });
  ytext.observe(() => {
    if (!cur) return;
    cur[flag] = true;
    syncEl(el, ytext.toString());
    cur[flag] = false;
  });
}

// Set el.value to next, preserving the caret/selection across a remote change.
function syncEl(el, next) {
  if (el.value === next) return;
  if (document.activeElement !== el) { el.value = next; return; }
  const old = el.value;
  let cp = 0; const minLen = Math.min(old.length, next.length);
  while (cp < minLen && old[cp] === next[cp]) cp++;
  let cs = 0;
  while (cs < minLen - cp && old[old.length - 1 - cs] === next[next.length - 1 - cs]) cs++;
  const oldChangeEnd = old.length - cs;
  const newChangeEnd = next.length - cs;
  const delta = next.length - old.length;
  const map = (pos) => pos <= cp ? pos : (pos >= oldChangeEnd ? pos + delta : Math.min(pos, newChangeEnd));
  const a = map(el.selectionStart), b = map(el.selectionEnd);
  el.value = next;
  try { el.setSelectionRange(a, b); } catch {}
}

// ---------- status / presence ----------
function setStatus(kind) {
  const pill = $('statusPill'); if (!pill) return;
  pill.classList.remove('live', 'connecting', 'offline');
  pill.classList.add(kind);
  $('statusText').textContent = kind === 'live' ? 'Live' : kind === 'connecting' ? 'Connecting…' : 'Offline';
  pill.title = kind === 'live' ? 'Connected — edits sync to everyone with the link'
    : kind === 'connecting' ? 'Reaching the sync relay…'
    : 'Not connected — your edits are saved on this device and will sync when the relay is reachable';
}

function renderPresence() {
  const box = $('presence'); if (!box || !cur) { if (box) box.innerHTML = ''; return; }
  const states = Array.from(cur.provider.awareness.getStates().values());
  const users = states.map((s) => s.user).filter(Boolean);
  const shown = users.slice(0, 5);
  box.innerHTML = shown.map((u) => {
    const initial = escapeHtml((u.name || '?').trim().charAt(0).toUpperCase() || '?');
    return `<span class="av" style="background:${escapeHtml(u.color || '#888')}" title="${escapeHtml(u.name || 'Someone')}">${initial}</span>`;
  }).join('') + (users.length > shown.length ? `<span class="more">+${users.length - shown.length}</span>` : (users.length > 1 ? `<span class="more">${users.length} here</span>` : ''));
}

function updateCounts() {
  const body = cur ? cur.ybody.toString() : '';
  const title = cur ? cur.ytitle.toString() : '';
  const w = countWords((title ? title + ' ' : '') + body);
  $('words').textContent = w + (w === 1 ? ' word' : ' words');
  $('chars').textContent = body.length + (body.length === 1 ? ' character' : ' characters');
}

// ---------- sidebar list ----------
function renderList() {
  const q = $('search').value.trim().toLowerCase();
  let sheets = loadSheets().sort((a, b) => b.updated - a.updated);
  const total = sheets.length;
  $('count').textContent = total + (total === 1 ? ' sheet' : ' sheets');
  if (q) sheets = sheets.filter((s) => (s.title || '').toLowerCase().includes(q));
  const head = `<div class="list-head">${q ? sheets.length + ' found' : (total ? total + ' sheets' : 'No sheets yet')}</div>`;
  if (!sheets.length) {
    $('list').innerHTML = head + `<div style="padding:10px;color:var(--faint);font-size:13px">${q ? 'Nothing matches.' : 'Press “New sheet” to begin.'}</div>`;
    return;
  }
  const active = cur ? cur.id : null;
  $('list').innerHTML = head + sheets.map((s) => {
    const title = (s.title || '').trim();
    return `<div class="note${s.id === active ? ' active' : ''}" role="option" data-id="${escapeHtml(s.id)}" tabindex="0">
      <div class="t ${title ? '' : 'untitled'}">${title ? escapeHtml(title) : 'Untitled'}</div>
      <div class="d">${relTime(s.updated)}</div>
      <button class="del" data-del="${escapeHtml(s.id)}" title="Remove from this device" aria-label="Remove from this device"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13"/></svg></button>
    </div>`;
  }).join('');
}

// ---------- actions ----------
function newSheet() { location.hash = uid(); } // hashchange opens it
function openById(id) { if (location.hash.slice(1) === id) openSheet(id); else location.hash = id; }

let pendingDelete = null;
function removeSheet(id) {
  const sheets = loadSheets(); const rec = sheets.find((s) => s.id === id);
  forgetSheet(id);
  try { indexedDB.deleteDatabase('doomslate-' + id); } catch {}
  if (cur && cur.id === id) { teardown(); location.hash = ''; goHome(); }
  renderList();
  if (pendingDelete) clearTimeout(pendingDelete.t);
  pendingDelete = { rec, t: setTimeout(() => { pendingDelete = null; hideToast(); }, 5000) };
  showToast(`“${(rec && rec.title || 'Untitled').slice(0, 24)}” removed from this device`, true);
}
function undoRemove() {
  if (!pendingDelete || !pendingDelete.rec) return;
  clearTimeout(pendingDelete.t);
  const a = loadSheets(); a.push(pendingDelete.rec); saveSheets(a);
  pendingDelete = null; renderList(); hideToast();
}

function share() {
  const url = location.href;
  navigator.clipboard?.writeText(url).then(() => flash('Link copied — anyone with it can edit'), () => flash('Copy failed — ' + url));
}
function copyText() {
  if (!cur) return;
  const t = (cur.ytitle.toString() ? cur.ytitle.toString() + '\n\n' : '') + cur.ybody.toString();
  navigator.clipboard?.writeText(t).then(() => flash('Copied'), () => flash('Copy failed'));
}
function download() {
  if (!cur) return;
  const name = ((cur.ytitle.toString() || firstLine(cur.ybody.toString()) || 'sheet').trim().replace(/[^\w\- ]+/g, '').slice(0, 40) || 'sheet');
  const text = (cur.ytitle.toString() ? cur.ytitle.toString() + '\n\n' : '') + cur.ybody.toString();
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a'); a.href = url; a.download = name + '.txt';
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------- toast ----------
let toastT = null;
function showToast(msg, withUndo) { $('toastMsg').textContent = msg; $('undoBtn').style.display = withUndo ? '' : 'none'; $('toast').classList.add('show'); }
function hideToast() { $('toast').classList.remove('show'); }
function flash(msg) { showToast(msg, false); clearTimeout(toastT); toastT = setTimeout(hideToast, 1800); }

// ---------- theme ----------
const ICON_MOON = '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>';
const ICON_SUN = '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>';
function applyTheme(t) { document.documentElement.dataset.theme = t; $('themeIcon').innerHTML = t === 'dark' ? ICON_SUN : ICON_MOON; }
function toggleTheme() { const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; applyTheme(t); try { localStorage.setItem(LS_THEME, t); } catch {} }

// ---------- nav ----------
const openNav = () => { $('app').dataset.nav = 'open'; };
const closeNav = () => { $('app').dataset.nav = 'closed'; };

// ---------- routing ----------
function route() {
  const id = location.hash.replace(/^#/, '').trim();
  if (id) openSheet(id); else goHome();
}

// ---------- wire up ----------
function init() {
  let theme = 'light';
  try { theme = localStorage.getItem(LS_THEME) || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'); } catch {}
  applyTheme(theme);

  $('newBtn').addEventListener('click', newSheet);
  $('emptyNewBtn').addEventListener('click', newSheet);
  $('themeBtn').addEventListener('click', toggleTheme);
  $('menuBtn').addEventListener('click', openNav);
  $('scrim').addEventListener('click', closeNav);
  $('shareBtn').addEventListener('click', share);
  $('copyBtn').addEventListener('click', copyText);
  $('downloadBtn').addEventListener('click', download);
  $('deleteBtn').addEventListener('click', () => { if (cur) removeSheet(cur.id); });
  $('undoBtn').addEventListener('click', undoRemove);
  $('search').addEventListener('input', renderList);

  $('list').addEventListener('click', (e) => {
    const del = e.target.closest('[data-del]');
    if (del) { e.stopPropagation(); removeSheet(del.getAttribute('data-del')); return; }
    const item = e.target.closest('.note'); if (item) openById(item.getAttribute('data-id'));
  });
  $('list').addEventListener('keydown', (e) => {
    const item = e.target.closest('.note');
    if (item && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openById(item.getAttribute('data-id')); }
  });

  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'n') { e.preventDefault(); newSheet(); }
    if (e.key === 'Escape') closeNav();
  });
  window.addEventListener('hashchange', route);

  renderList();
  route();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
