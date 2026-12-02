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

// ---------- ephemeral attachments (RAM-only, auto-expire) ----------
const FILE_TTL_DEFAULT = 5 * 60 * 1000;      // files vanish for everyone 5 min after upload
const MAX_FILE_BYTES = 800 * 1024;           // per file; kept well under the relay's 1 MiB/message cap
const MAX_FILES_TOTAL = 900 * 1024;          // combined live size, so a late joiner's full sync fits one message
const OK_EXT = { txt: 'text/plain', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
const fileTtl = () => { const v = Number(typeof window !== 'undefined' && window.DOOMSLATE_FILE_TTL_MS); return Number.isFinite(v) && v > 0 ? v : FILE_TTL_DEFAULT; };
const extOf = (name) => { const m = /\.([a-z0-9]+)$/i.exec(name || ''); return m ? m[1].toLowerCase() : ''; };
const sanitizeName = (name) => ((name || 'file').replace(/[\\/\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'file');
const fmtSize = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const fmtClock = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const FILE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
const DL_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg>';
const X_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';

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
  try { cur.filesProvider.awareness.setLocalState(null); } catch {}
  try { cur.filesProvider.destroy(); } catch {}      // leaving the room; relay forgets it when empty
  try { cur.filesDoc.destroy(); } catch {}            // files were never on disk — only RAM + relay
  try { cur.ydoc.destroy(); } catch {}
  cur = null;
  cursorMeta.clear();
  const cb = $('cursors'); if (cb) cb.innerHTML = '';
  const tray = $('attachTray'); if (tray) { tray.innerHTML = ''; tray.dataset.has = 'false'; }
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

  // Attachments ride on a SEPARATE doc with no IndexedDB persistence — so shared files live only in RAM and
  // on the relay (which forgets the room when empty), never on anyone's disk. Expiry purges them after 5 min.
  // It connects AFTER the main doc syncs so the live-cursor channel owns the socket during the busy open moment.
  const filesDoc = new Y.Doc();
  const filesProvider = new WebsocketProvider(RELAY, id + '::files', filesDoc, { connect: false });
  filesProvider.awareness.setLocalState(null); // no presence needed on the files channel
  const yfiles = filesDoc.getMap('files');

  cur = { id, ydoc, idb, provider, ytitle, ybody, filesDoc, filesProvider, yfiles, filesConnected: false, applyingTitle: false, applyingBody: false };

  yfiles.observe(renderAttachments);
  const connectFiles = () => { if (!cur || cur.filesConnected) return; cur.filesConnected = true; try { cur.filesProvider.connect(); } catch {} };
  provider.on('sync', connectFiles);        // main doc caught up → now bring the files channel online
  setTimeout(connectFiles, 1200);           // fallback, in case we were already synced/offline

  bindText(ytitle, $('title'), 'Title');
  bindText(ybody, $('body'), 'Body');

  const onLocalChange = () => { touchSheet(id, ytitle.toString().trim()); updateCounts(); scheduleCursors(); };
  ytitle.observe(onLocalChange);
  ybody.observe(onLocalChange);

  provider.on('status', (e) => setStatus(e.status === 'connected' ? (provider.synced ? 'live' : 'connecting') : 'offline'));
  provider.on('sync', (synced) => setStatus(synced ? 'live' : (provider.wsconnected ? 'connecting' : 'offline')));
  provider.awareness.on('change', () => { renderPresence(); scheduleCursors(); });

  idb.whenSynced.then(() => { // local copy loaded
    syncEl($('title'), ytitle.toString()); syncEl($('body'), ybody.toString()); updateCounts();
    touchSheet(id, ytitle.toString().trim());
  });

  $('app').dataset.empty = 'false';
  setStatus(provider.wsconnected ? (provider.synced ? 'live' : 'connecting') : 'connecting');
  renderPresence(); renderList(); updateCounts(); renderAttachments();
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

// ---------- live cursors ----------
// A hidden "mirror" div reproduces the textarea's typography/box so we can measure the pixel position of any
// character index (the standard textarea-caret-position technique). Each person's caret is carried in awareness
// as a Yjs RELATIVE position, so it stays anchored to the right spot even as the text changes under it.
const cursorMeta = new Map(); // clientId -> { index, t } (t = last time it moved, for idle fade)
let mirror = null, mirrorSpan = null, mLineH = 20;
const MIRROR_PROPS = ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant', 'letterSpacing', 'wordSpacing', 'lineHeight', 'textAlign', 'textIndent', 'textTransform', 'tabSize', 'direction'];

function syncMirror(ta) {
  if (!mirror) {
    mirror = document.createElement('div');
    mirror.setAttribute('aria-hidden', 'true');
    Object.assign(mirror.style, { position: 'absolute', top: '0', left: '-9999px', visibility: 'hidden', whiteSpace: 'pre-wrap', wordWrap: 'break-word', overflowWrap: 'break-word', overflow: 'hidden' });
    mirrorSpan = document.createElement('span');
    document.body.appendChild(mirror);
  }
  const cs = getComputedStyle(ta);
  for (const p of MIRROR_PROPS) mirror.style[p] = cs[p];
  mirror.style.boxSizing = 'border-box';
  mirror.style.borderWidth = '0';
  mirror.style.width = ta.clientWidth + 'px'; // clientWidth excludes the scrollbar, so wrapping matches
  mirror.style.height = 'auto';
  mLineH = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) * 1.4);
}
function caretCoords(ta, index) {
  const val = ta.value;
  mirror.textContent = val.slice(0, index);
  mirrorSpan.textContent = val.slice(index) || '.';
  mirror.appendChild(mirrorSpan);
  const top = mirrorSpan.offsetTop, left = mirrorSpan.offsetLeft;
  return { top, left, height: mLineH };
}

function setLocalCursor() {
  if (!cur) return;
  const ta = $('body');
  if (document.activeElement !== ta) return;
  const head = ta.selectionDirection === 'backward' ? ta.selectionStart : ta.selectionEnd;
  try {
    const rel = Y.createRelativePositionFromTypeIndex(cur.ybody, Math.min(head, cur.ybody.length));
    cur.provider.awareness.setLocalStateField('cursor', Y.relativePositionToJSON(rel));
  } catch {}
}
function clearLocalCursor() { if (cur) { try { cur.provider.awareness.setLocalStateField('cursor', null); } catch {} } }

let rafPending = false, idleTimer = null;
function scheduleCursors() { if (rafPending) return; rafPending = true; requestAnimationFrame(() => { rafPending = false; renderCursors(); }); }
function renderCursors() {
  const box = $('cursors'); if (!box) return;
  if (!cur) { box.innerHTML = ''; return; }
  const ta = $('body');
  const states = cur.provider.awareness.getStates();
  const selfId = cur.provider.awareness.clientID;
  syncMirror(ta);
  const now = Date.now();
  const seen = new Set();
  let html = '', anyActive = false;
  states.forEach((state, clientId) => {
    if (clientId === selfId || !state || !state.cursor || !state.user) return;
    let abs = null;
    try { abs = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(state.cursor), cur.ydoc); } catch {}
    if (!abs) return;
    const idx = Math.max(0, Math.min(abs.index, ta.value.length));
    const c = caretCoords(ta, idx);
    const top = c.top - ta.scrollTop, left = c.left - ta.scrollLeft;
    if (top < -c.height || top > ta.clientHeight + c.height) return; // off-screen
    seen.add(clientId);
    const prev = cursorMeta.get(clientId);
    const t = (prev && prev.index === idx) ? prev.t : now;
    cursorMeta.set(clientId, { index: idx, t });
    const idle = now - t > 2500; if (!idle) anyActive = true;
    const below = top < 15;
    const color = state.user.color || '#888';
    const name = escapeHtml(String(state.user.name || 'Someone').slice(0, 24));
    html += `<div class="rc${idle ? ' idle' : ''}${below ? ' below' : ''}" style="top:${top}px;left:${left}px;height:${c.height}px;background:${escapeHtml(color)}"><span class="flag" style="background:${escapeHtml(color)}">${name}</span></div>`;
  });
  box.innerHTML = html;
  for (const id of Array.from(cursorMeta.keys())) if (!seen.has(id)) cursorMeta.delete(id);
  clearTimeout(idleTimer);
  if (anyActive) idleTimer = setTimeout(renderCursors, 2700); // let flags fade after movement stops
}

// ---------- ephemeral attachments ----------
// Share a .txt/.doc/.docx by dropping it into the files doc; everyone on the sheet sees a chip they can
// download. A 1s tick sweeps anything past its 5-min life, so each file vanishes for all peers and is never
// written to disk anywhere (no IndexedDB on the files doc; relay is RAM-only; blob URLs are revoked at once).
function pickFile() { const inp = $('attachInput'); if (!inp) return; inp.value = ''; inp.click(); }

async function onFilePicked(file) {
  if (!cur || !file) return;
  const ext = extOf(file.name);
  if (!OK_EXT[ext]) { flash('Only .txt, .doc or .docx files can be attached'); return; }
  if (file.size > MAX_FILE_BYTES) { flash('That file is too big (max ' + fmtSize(MAX_FILE_BYTES) + ')'); return; }
  let total = 0; cur.yfiles.forEach((v) => { total += (v && v.size) || 0; });
  if (total + file.size > MAX_FILES_TOTAL) { flash('Too many attachments open right now — they clear within 5 min'); return; }
  let bytes;
  try { bytes = new Uint8Array(await file.arrayBuffer()); } catch { flash('Could not read that file'); return; }
  if (!cur) return; // sheet changed while reading
  if (bytes.byteLength > MAX_FILE_BYTES) { flash('That file is too big'); return; }
  const entry = { name: sanitizeName(file.name), ext, type: OK_EXT[ext], size: bytes.byteLength, by: ME.name, color: ME.color, uploadedAt: Date.now(), bytes };
  try { cur.yfiles.set(uid(), entry); } catch { flash('Could not share that file'); return; }
  flash('Shared “' + entry.name + '” — it vanishes for everyone in 5 min');
}

function downloadAttachment(fid) {
  if (!cur) return;
  const e = cur.yfiles.get(fid);
  if (!e || !e.bytes) return;
  const type = OK_EXT[e.ext] || 'application/octet-stream'; // trust our allowlist, not the uploader's label
  const url = URL.createObjectURL(new Blob([e.bytes], { type }));
  const a = document.createElement('a'); a.href = url; a.download = sanitizeName(e.name);
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function removeAttachment(fid) { if (cur) { try { cur.yfiles.delete(fid); } catch {} } }

function sweepAttachments() {
  if (!cur) return false;
  const ttl = fileTtl(), now = Date.now(), dead = [];
  cur.yfiles.forEach((v, k) => { if (!v || typeof v.uploadedAt !== 'number' || now - v.uploadedAt >= ttl) dead.push(k); });
  if (dead.length) cur.filesDoc.transact(() => dead.forEach((k) => cur.yfiles.delete(k)));
  return dead.length > 0;
}

function tickAttachments() {
  if (!cur) return;
  if (sweepAttachments()) return; // a removal fires observe() → renderAttachments(), so skip the in-place pass
  const ttl = fileTtl(), now = Date.now();
  document.querySelectorAll('#attachTray .cd').forEach((el) => {
    const t = Number(el.dataset.at); if (Number.isFinite(t)) el.textContent = fmtClock(t + ttl - now);
  });
}

function renderAttachments() {
  const tray = $('attachTray'); if (!tray) return;
  if (!cur) { tray.innerHTML = ''; tray.dataset.has = 'false'; return; }
  const ttl = fileTtl(), now = Date.now(), items = [];
  cur.yfiles.forEach((v, k) => { if (v && typeof v.uploadedAt === 'number') items.push([k, v]); });
  items.sort((a, b) => a[1].uploadedAt - b[1].uploadedAt);
  if (!items.length) { tray.innerHTML = ''; tray.dataset.has = 'false'; return; }
  tray.dataset.has = 'true';
  tray.innerHTML = items.map(([k, v]) => {
    const name = escapeHtml(v.name || 'file');
    const by = escapeHtml(String(v.by || 'Someone').slice(0, 24));
    const color = escapeHtml(v.color || '#888');
    return `<div class="chip" data-fid="${escapeHtml(k)}">`
      + `<span class="fic" style="color:${color}">${FILE_SVG}</span>`
      + `<span class="finfo"><span class="fname" title="${name}">${name}</span>`
      + `<span class="fmeta">${fmtSize(v.size || 0)} · from ${by} · <span class="cd" data-at="${v.uploadedAt}">${fmtClock(v.uploadedAt + ttl - now)}</span> left</span></span>`
      + `<button class="fdl" data-dl="${escapeHtml(k)}" title="Download" aria-label="Download ${name}">${DL_SVG}</button>`
      + `<button class="frm" data-rm="${escapeHtml(k)}" title="Remove now" aria-label="Remove ${name}">${X_SVG}</button>`
      + `</div>`;
  }).join('');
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

  // ephemeral attachments: pick a file, and handle download / remove clicks in the tray
  $('attachBtn').addEventListener('click', pickFile);
  $('attachInput').addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; if (f) onFilePicked(f); e.target.value = ''; });
  $('attachTray').addEventListener('click', (e) => {
    const dl = e.target.closest('[data-dl]'); if (dl) { downloadAttachment(dl.getAttribute('data-dl')); return; }
    const rm = e.target.closest('[data-rm]'); if (rm) removeAttachment(rm.getAttribute('data-rm'));
  });
  setInterval(tickAttachments, 1000); // countdown + expiry sweep

  // live cursors: broadcast my caret, re-render others' on scroll/resize
  const bodyEl = $('body');
  document.addEventListener('selectionchange', () => { if (document.activeElement === bodyEl) setLocalCursor(); });
  bodyEl.addEventListener('focus', setLocalCursor);
  bodyEl.addEventListener('blur', clearLocalCursor);
  bodyEl.addEventListener('scroll', scheduleCursors);
  window.addEventListener('resize', scheduleCursors);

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
