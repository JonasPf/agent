'use strict';

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const api = async (path, opts) => {
  let r;
  // A request that never reached the agent is said in the interface's words,
  // not the browser's ("Failed to fetch", "Load failed"), and marked so a
  // screen can say so (webui.html, "States").
  try { r = await fetch(path, opts); }
  catch (e) { throw unanswered('the agent cannot be reached', 'offline'); }
  if (r.status === 204) return null;
  const body = await r.text();
  let json = null; try { json = body ? JSON.parse(body) : null; } catch (e) {}
  // A proxy in front of an agent that is down or restarting answers for it,
  // in a page of its own: that is the agent not answering, not a message.
  if (!r.ok && !json && r.status >= 502 && r.status <= 504) throw unanswered('the agent is not answering', 'down');
  if (!r.ok) throw new Error((json && json.error) || body || r.status);
  return json;
};
const unanswered = (msg, how) => Object.assign(new Error(msg), { unanswered: how });
const post = (p, b) => api(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b || {}) });
const put = (p, b) => api(p, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
const patch = (p, b) => api(p, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
const del = p => api(p, { method: 'DELETE' });

// sessionFileURL is where one of a session's files opens: the Files screen's
// rows, and a file the conversation names.
const sessionFileURL = (id, p) => '/sessions/' + id + '/files/' + p.split('/').map(encodeURIComponent).join('/');

// The server refuses a file over this, so the interface refuses it first: on a
// phone, sending it all only to be told so costs minutes of data.
const MAX_UPLOAD = 250 << 20;

// uploadFile puts one file into a session's working directory, reporting how
// much of it has gone. It is the one request made by XMLHttpRequest, because
// fetch cannot say how far along a body it is sending has got. A refusal that
// trying again cannot change is marked final.
function uploadFile(sessionId, f, onProgress) {
  return new Promise((resolve, reject) => {
    if (f.size > MAX_UPLOAD) {
      const e = new Error('over 250 MB, which is refused'); e.final = true;
      return reject(e);
    }
    const x = new XMLHttpRequest();
    x.open('POST', '/sessions/' + sessionId + '/files');
    x.upload.onprogress = e => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    x.onload = () => {
      let json = null; try { json = JSON.parse(x.responseText); } catch (e) {}
      if (x.status >= 200 && x.status < 300) return resolve(json);
      // A proxy in front of the agent answers in HTML of its own, which is no
      // use in a line of text; its status says as much.
      reject(new Error((json && json.error) ||
        (x.status === 413 ? 'too large for the server' : 'the server answered ' + x.status)));
    };
    x.onerror = () => reject(new Error('the connection dropped'));
    const fd = new FormData();
    fd.append('file', f);
    x.send(fd);
  });
}

// Wherever one session names another, the identifier is the only route between
// them. Rendered as text it is 21 characters to copy by hand, so every occurrence
// becomes a link. Built from split parts, so nothing but text and anchors is ever
// inserted — the id came from the transcript, not from a template.
function sessionLinks(text) {
  const frag = document.createDocumentFragment();
  for (const p of splitSessionIds(text)) {
    if (!p.id) { frag.append(document.createTextNode(p.text)); continue; }
    // A comparison's identifier, in what an older version recorded of one,
    // names no conversation and, since comparing went (ADR-083), no screen.
    if (p.kind === 'comparison') { frag.append(document.createTextNode(p.text)); continue; }
    const a = el('a', 'sid', p.text);
    a.href = '#session/' + p.id;
    a.title = 'open session ' + p.id;
    frag.append(a);
  }
  return frag;
}
const fmtMoney = v => '$' + (v || 0).toFixed(4);
const fmtBytes = n => !n ? '0 B' : n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' kB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(2) + ' GB';
const ago = t => {
  const d = (Date.now() - new Date(t)) / 1000;
  if (d < 60) return Math.max(0, Math.round(d)) + 's ago';
  if (d < 3600) return Math.round(d / 60) + 'm ago';
  if (d < 86400) return Math.round(d / 3600) + 'h ago';
  return Math.round(d / 86400) + 'd ago';
};
const until = t => {
  const d = (new Date(t) - Date.now()) / 1000;
  if (d < 0) return 'due';
  if (d < 60) return 'in ' + Math.round(d) + 's';
  if (d < 3600) return 'in ' + Math.round(d / 60) + 'm';
  if (d < 86400) return 'in ' + Math.round(d / 3600) + 'h';
  return 'in ' + Math.round(d / 86400) + 'd';
};

// working holds, per session, when this page learned the agent started on it,
// in this browser's clock.
const state = { view: null, session: null, entries: [], streaming: '', fileFolds: {}, sessions: [], models: [], modelSort: 'intelligence', status: null, collapsed: {}, workOpen: {}, promptOpen: {}, statusOpen: false, sort: 'recent', working: {}, progress: {}, push: { device: '', error: '', test: null } };

// ---------- routing ----------

function route() {
  const h = location.hash.slice(1) || 'sessions';
  const [name, arg, arg2] = h.split('/');
  // Where this screen was reached from, so a screen that finishes — an editor
  // that saved — can go back to it rather than push a second copy of it.
  state.from = state.here || '';
  state.here = '#' + h;
  dropAppListener();
  state.view = name;
  state.arg = arg;
  state.arg2 = arg2;
  const move = moveOn(state.trail || [], state.here, state.sideways);
  state.trail = move.trail;
  state.sideways = false;
  drawer(false);
  closeMenu();
  closeDialog();
  let drawn;
  slide(move.dir, () => { drawn = render(); });
  renderSidebar();
  return drawn;
}

// sideways sends the page to a screen chosen from the rail or the drawer,
// which sit beside every screen rather than above or below one: the move does
// not slide.
function sideways(hash) {
  state.sideways = true;
  location.hash = hash;
}

// ---------- sliding ----------

// Screens slide (webui.html, "Shell"). Going deeper brings the new screen in
// from the right over the one it came from, which drifts a little to the left
// beneath it; going back carries the screen away to the right and uncovers the
// one beneath. Which way a move goes is read from the screens passed through
// on this page: one already passed is back, by the header's button or the
// browser's; anything else is deeper, unless it came from the rail or the
// drawer, or is the screen already on show, which do not move.
const TRAIL = 100;
function moveOn(trail, to, side) {
  if (!trail.length) return { dir: null, trail: [to] };
  if (trail[trail.length - 1] === to) return { dir: null, trail };
  const at = trail.lastIndexOf(to);
  if (at >= 0) return { dir: 'back', trail: trail.slice(0, at + 1) };
  return { dir: side ? null : 'forward', trail: trail.concat(to).slice(-TRAIL) };
}

// slide draws the next screen, and moves it in while the one it replaces moves
// out. The header stays and takes the new title; what is below it — the view
// and the foot under it — is moved, as it was drawn, onto a layer of its own
// for the length of the movement, then dropped. A request for less motion, or
// a browser that cannot animate, gets the new screen drawn in place.
let leaving = null;
function slide(dir, draw) {
  if (leaving) { leaving.remove(); leaving = null; }
  const main = $('main'), foot = $('foot');
  if (!dir || !main.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return draw();
  const layer = el('div', 'leaving');
  layer.setAttribute('aria-hidden', 'true');
  layer.inert = true;
  layer.style.top = main.offsetTop + 'px';
  const copy = el('main');
  const view = el('div', $('view').className);
  view.append(...Array.from($('view').childNodes || $('view').children));
  copy.append(view);
  const below = el('div', 'foot');
  below.append(...Array.from(foot.childNodes || foot.children));
  layer.append(copy, below);
  // Ids stay with the screen being drawn: a lookup must never find the copy.
  if (layer.querySelectorAll) for (const n of layer.querySelectorAll('[id]')) n.removeAttribute('id');
  const scrolled = main.scrollTop;
  // Whichever screen is on top comes later in the pane.
  if (dir === 'back') $('pane').append(layer); else main.before(layer);
  copy.scrollTop = scrolled;
  draw();
  const { duration, easing } = motion();
  const from = dir === 'back' ? 'translateX(-22%)' : 'translateX(100%)';
  for (const n of [main, foot]) n.animate([{ transform: from }, { transform: 'none' }], { duration, easing });
  const away = dir === 'back' ? 'translateX(100%)' : 'translateX(-22%)';
  leaving = layer;
  const done = () => { if (leaving === layer) leaving = null; layer.remove(); };
  layer.animate([{ transform: 'none' }, { transform: away }], { duration, easing }).finished.then(done, done);
}

// motion is the slow movement of the stylesheet's tokens, so a screen slides
// at the speed and on the curve everything else moves at.
function motion() {
  try {
    const css = getComputedStyle(document.documentElement);
    return { duration: parseFloat(css.getPropertyValue('--dur-slow')) * 1000 || 280,
      easing: css.getPropertyValue('--ease').trim() || 'ease-out' };
  } catch (e) {
    return { duration: 280, easing: 'ease-out' };
  }
}
window.addEventListener('hashchange', route);

// ---------- shell ----------

// The rail is a column of the grid on a laptop and an overlay on a phone. Only
// the phone can open and close it, and one class on the body says which it is.
// drawer opens or closes the conversation list over the screen on a phone.
// Open, it holds the focus and the screen behind it is out of reach; shut by
// the operator rather than by going somewhere, it gives the focus back to the
// button that opened it (webui.html, "Keyboard and screen reader").
function drawer(open, back) {
  document.body.className = open ? 'drawer' : '';
  $('pane').inert = !!open;
  if (open) $('side-close').focus();
  else if (back) $('menu').focus();
}

$('menu').onclick = () => drawer(true);
$('side-close').onclick = () => drawer(false, true);
$('scrim').onclick = () => drawer(false, true);
$('side-new').onclick = () => location.hash = '#new';
$('side-search').onclick = () => location.hash = '#search';
$('back').onclick = () => history.length > 1 ? history.back() : (location.hash = '#sessions');

// The rail leads to the list and to the panels used every day. Personas are
// chosen when a conversation starts and written rarely, so they are reached
// from More rather than from the rail.
const PANELS = [['sessions', 'Conversations'], ['jobs', 'Jobs'], ['tools', 'Plugins'], ['skills', 'Skills'], ['panels', 'More']];

let folded = null;
function closeMenu() {
  if (!folded) return;
  folded.remove();
  folded = null;
}

function toggleMenu(wrap, actions) {
  if (folded) return closeMenu();
  folded = el('div', 'menu');
  for (const a of actions) {
    const b = el('button', a.danger ? 'danger' : '', a.label);
    b.onclick = () => { closeMenu(); return a.fn(); };
    folded.append(b);
  }
  wrap.append(folded);
}
document.addEventListener('click', closeMenu);

// ---------- websocket ----------

let ws;
let reconnecting = null;
function connect() {
  clearTimeout(reconnecting);
  reconnecting = null;
  const sock = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  ws = sock;
  sock.onmessage = ev => handle(JSON.parse(ev.data));
  // Whatever moved while there was no socket was not heard — on this device or
  // any other — so the page reads it afresh each time one opens.
  sock.onopen = () => { linked(true); catchUp(); };
  // A socket already replaced, by a page shown again, does not reconnect too.
  sock.onclose = () => {
    if (ws !== sock) return;
    if (!reconnecting) reconnecting = setTimeout(retry, 2000);
    linked(false);
  };
}

// The socket is the page's line to the agent (webui.html, "States"). A phone
// woken from a pocket takes a moment to open it again, which is not worth a
// word; down for longer than this, a line across the top of every screen says
// so, and goes when it opens. A device that says it went offline is told so at
// once.
const LINK_GRACE = 4000;
let linkTimer = null;
function linked(up, now) {
  clearTimeout(linkTimer);
  linkTimer = null;
  const line = $('conn');
  if (up) { line.hidden = true; return; }
  const say = () => {
    line.textContent = navigator.onLine === false ? 'This device is offline. The page reconnects once it is back.'
      : 'Not connected to the agent. Reconnecting…';
    line.hidden = false;
  };
  if (now) say(); else linkTimer = setTimeout(say, LINK_GRACE);
}

// retry opens a dropped socket again once the agent is known to answer. A socket
// cannot say why it was refused, so a lapsed password would otherwise be retried
// every two seconds for as long as the page is open.
async function retry() {
  reconnecting = null;
  if (await checkIn() === 'ok') connect();
  else if (!reconnecting) reconnecting = setTimeout(retry, 2000);
}

// checkIn is the one request a page coming back makes before any other. The
// agent sits behind a password the proxy asks for, and a browser forgets it;
// every request is then refused with a request for the password, and a phone
// asked for it by several requests at once can crash rather than ask. Refused,
// the page reloads, so the password is asked for once, by the page itself, the
// way it was at first. A check already under way is shared, not repeated.
let checking = null;
function checkIn() {
  if (!checking) checking = (async () => {
    let status;
    try { status = (await fetch('/status')).status; } catch (e) { return 'down'; }
    if (status === 401) { location.reload(); return 'signed-out'; }
    return status < 500 ? 'ok' : 'down';
  })().finally(() => { checking = null; });
  return checking;
}

// catchUp redraws the rail and the conversation on screen from the agent, for
// when the socket may have missed something: a phone back from the background,
// a laptop woken up. The unread line stays where it was.
//
// What the page already holds is not fetched again. A transcript only grows at
// its end, and entry n is at index n, so a page holding every entry up to its
// last asks for what follows and draws only that. One holding anything else —
// a gap where the socket dropped an entry — reads the whole.
async function catchUp() {
  renderSidebar();
  // A screen that could not reach the agent can now; and on the list screen
  // the list is the pane's, not the rail's.
  if (state.failed || (state.view || 'sessions') === 'sessions') { render(); return; }
  if (state.view !== 'session' || !state.session) return;
  const id = state.session.id;
  const held = state.entries || [];
  const whole = !held.length || held[held.length - 1].seq !== held.length - 1;
  const path = '/sessions/' + id + '/transcript' + (whole ? '' : '?from=' + held.length);
  let res, entries;
  try {
    [res, entries] = await Promise.all([api('/sessions/' + id), api(path)]);
  } catch (e) { return; }
  if (state.view !== 'session' || !state.session || state.session.id !== id) return;
  state.session = res.session;
  if (res.session.working_seconds == null) delete state.working[id];
  else if (state.working[id] == null) state.working[id] = Date.now() - res.session.working_seconds * 1000;
  if (whole) {
    state.entries = withArrivals(entries || [], state.entries);
    renderTranscript();
  } else {
    // The socket may have delivered some of these while they were on their way.
    const top = state.entries.length ? state.entries[state.entries.length - 1].seq : -1;
    const fresh = (entries || []).filter(e => e.seq > top);
    for (const e of fresh) { state.entries.push(e); appendEntry(e); }
    if (!fresh.length) refreshTail();
  }
  const last = state.entries[state.entries.length - 1];
  if (last && !document.hidden) readThrough(id, last.seq);
}
function handle(e) {
  if (e.kind === 'entry' || e.kind === 'transient') {
    if (e.kind === 'entry') announce(e.entry, e.session_id);
    // A result ends the call whose progress was being said.
    if (e.kind === 'entry' && e.entry && e.entry.role === 'tool' && state.progress[e.session_id]) {
      delete state.progress[e.session_id];
      if (state.view === 'session' && e.session_id === state.arg) renderStatus();
    }
    if (state.view === 'session' && e.session_id === state.arg) {
      // Heard twice — a socket delivering it again, a catch-up that already
      // fetched it — an entry is still held, and drawn, once.
      if (e.kind === 'entry' && held(e.entry)) return;
      if (e.kind === 'entry') state.entries.push(e.entry);
      if (e.kind === 'entry' && !document.hidden) readThrough(e.session_id, e.entry.seq);
      state.streaming = '';
      if (e.kind === 'entry') appendEntry(e.entry);
      else refreshTail();
    }
  } else if (e.kind === 'delta') {
    if (state.view === 'session' && e.session_id === state.arg) {
      state.streaming += e.text;
      onNextFrame('stream', renderStreaming);
    }
  } else if (e.kind === 'turn_start') {
    state.streaming = '';
  } else if (e.kind === 'progress') {
    // How far a running tool has got: the latest only, and only while it runs.
    state.progress[e.session_id] = e.text;
    if (state.view === 'session' && e.session_id === state.arg) renderStatus();
  } else if (e.kind === 'working' || e.kind === 'idle') {
    // A wait already counting — started when the message was sent — keeps its
    // start; the server's word only confirms it.
    if (e.kind === 'idle') { delete state.working[e.session_id]; delete state.progress[e.session_id]; }
    else if (state.working[e.session_id] == null) state.working[e.session_id] = Date.now();
    // The transcript carries the thinking row, so it follows the change, and a
    // turn that has ended goes to its answer: that is what was waited for.
    if (state.view === 'session' && e.session_id === state.arg) {
      refreshTail();
      // A turn's cost is counted as it ends, after the answer that moved
      // the list, so the conversation is read once more then.
      if (e.kind === 'idle') { scrollDown(); loadStatus().catch(() => {}); }
    }
  } else if (e.kind === 'plugins') {
    // A sign-in came back, in another tab: the Plugins screen shows it.
    if (state.view === 'tools') render();
  } else if (e.kind === 'skills' || e.kind === 'personas') {
    // Written from another window, or by a second browser. The screen that
    // lists them follows; every other screen reads them when it next opens.
    if (state.view === e.kind) render();
  } else if (e.kind === 'sessions' || e.kind === 'jobs' || e.kind === 'status') {
    if (['sessions', 'jobs', 'panels'].includes(state.view)) render();
    // The rail is on screen whatever the view is, so it follows every change to
    // the list rather than only the one the session list happens to be showing.
    if (e.kind !== 'jobs') renderSidebar();
    if (e.kind === 'status') { loadStatus(); readStatus(); }
  }
}

// held says whether the conversation on screen already holds an entry. Entries
// arrive in order, so one at or before the last held is one already heard.
function held(entry) {
  const last = state.entries[state.entries.length - 1];
  return !!last && entry.seq <= last.seq;
}

// withArrivals is a transcript just fetched with whatever the socket delivered
// while it was on its way: the entries written after the transcript was read,
// which it cannot hold, kept in order and each once.
function withArrivals(fetched, arrived) {
  const top = fetched.length ? fetched[fetched.length - 1].seq : -1;
  const later = [];
  for (const e of (arrived || []).slice().sort((a, b) => a.seq - b.seq)) {
    const prev = later.length ? later[later.length - 1].seq : top;
    if (e.seq > prev) later.push(e);
  }
  return fetched.concat(later);
}

// readThrough tells the agent the operator has been shown a conversation up to
// seq. A read that cleared a count redraws the rail without waiting to hear
// back over the socket; one that cleared nothing changed nothing it shows.
async function readThrough(id, seq) {
  let res;
  try { res = await post('/sessions/' + id + '/read', { through: seq }); } catch (e) { return; }
  if (res && res.cleared) renderSidebar();
}

// onVisible brings the page up to date when it is looked at again, and reads
// what the conversation on screen showed while nobody could see it. A socket
// that died in the background reconnects now rather than after its wait; one
// that still looks open may have heard nothing, so the page is read afresh
// either way.
async function onVisible() {
  if (document.hidden) return;
  if (await checkIn() === 'signed-out') return;
  if (!ws || (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING)) connect();
  catchUp();
}

// announce shows a system notification for a message the operator is not
// looking at. It is best-effort by design: without permission the unread count
// in the session list is the whole signal, and nothing opens inside the app.
// A device the agent pushes to is told that way, so the page stays quiet and
// the message arrives once.
function announce(entry, sessionID) {
  if (state.push.device) return;
  if (!shouldNotify(entry, sessionID, { view: state.view, arg: state.arg, visible: !document.hidden })) return;
  if (!canShowSystemNotification({ hasNotification: 'Notification' in window, permission: 'Notification' in window ? Notification.permission : '' })) return;
  const known = (state.sessions || []).find(x => x.id === sessionID);
  const n = messageNotification(entry, sessionID, known && known.title);
  try {
    const sys = new Notification(n.title, { body: n.body, tag: n.tag });
    sys.onclick = () => { window.focus(); location.hash = '#session/' + n.sessionID; sys.close(); };
  } catch (err) {}
}

// toast is in-app feedback for what the operator just did: an upload that
// failed, a reload that worked. Nothing the agent does arrives this way.
function toast(n) {
  if (!n) return;
  const t = el('div', 'toast');
  t.append(el('b', null, n.title || ''), el('span', null, n.body || ''));
  t.onclick = () => { t.remove(); if (n.session_id) location.hash = '#session/' + n.session_id; };
  document.body.append(t);
  setTimeout(() => t.remove(), 8000);
}

// setHeader names the screen and says how to leave it: the conversation list
// offers the drawer, and every screen below it the way back instead, never
// both. A view's own actions sit behind one button at every width.
function setHeader(title, showBack, actions) {
  $('title').textContent = title;
  $('back').hidden = !showBack;
  $('menu').hidden = !!showBack;
  const wrap = $('more-wrap');
  const list = actions || [];
  wrap.hidden = !list.length;
  $('more').onclick = e => {
    e.stopPropagation();
    toggleMenu(wrap, list);
  };
}

// ---------- rail ----------

// The rail carries the way to everything: a screen to open, a conversation to
// switch to, and what the gateway costs. It is redrawn on every route change
// and whenever the agent says a session or the status moved.
//
// The list is drawn once (webui.html, "Shell"). On the list screen the pane
// holds it, so the rail beside it, and the drawer over it on a phone, hold
// only the way elsewhere; beside any other screen the rail lists the
// conversations to switch to.
let sideDrawing = 0;
async function renderSidebar() {
  const mine = ++sideDrawing;
  const here = state.view || 'sessions';
  const nav = $('side-nav');
  nav.innerHTML = '';
  for (const [hash, label] of PANELS) {
    const b = el('button', here === hash ? 'on' : '', label);
    if (here === hash) b.setAttribute('aria-current', 'page');
    b.onclick = () => sideways('#' + hash);
    nav.append(b);
  }
  renderSideFoot();
  const list = $('side-list');
  list.hidden = here === 'sessions';
  if (list.hidden) { list.innerHTML = ''; return; }
  let sessions = state.sessions;
  try { sessions = await api('/sessions'); } catch (e) {}
  // Two redraws can be in flight; the older answer arriving last must not win.
  if (mine !== sideDrawing) return;
  state.sessions = sessions;
  // The list carries the conversation on screen too, as it now stands: its
  // title once the first answer has given it one, its cost and context as
  // each turn moves them. The header and status line take them from here
  // rather than asking again.
  const open = state.view === 'session' && state.session && state.session.id === state.arg &&
    (sessions || []).find(x => x.id === state.session.id);
  if (open) showSession(open);
  list.innerHTML = '';
  const ordered = sortSessions(sessions || [], 'recent');
  if (!ordered.length) { list.append(el('div', 's', 'No conversations yet.')); return; }
  for (const s of ordered) list.append(sideItem(s));
}

// A rail row answers one question — which conversation is this — so it carries
// the title, when it last moved, and what is waiting in it. Everything else
// about a session lives on its row in the list view.
function sideItem(s) {
  const on = state.view === 'session' && state.arg === s.id;
  const b = el('button', 'side-item' + (on ? ' on' : ''));
  const m = el('div', 'm');
  m.append(el('div', 'n', s.title || 'Untitled'));
  const bits = [ago(s.last_active_at)];
  if (s.job_count) bits.push(s.job_count + ' job' + (s.job_count > 1 ? 's' : ''));
  m.append(el('div', 's', bits.join(' · ')));
  b.append(m);
  if (s.unread) b.append(el('span', 'badge', String(s.unread)));
  b.onclick = () => sideways('#session/' + s.id);
  return b;
}

function renderSideFoot() {
  const f = $('side-foot');
  f.innerHTML = '';
  const line = (label, val) => {
    const l = el('div', 'l');
    l.append(document.createTextNode(label));
    l.append(el('b', null, val));
    f.append(l);
  };
  const st = state.status;
  const k = st && st.key;
  if (k) line('credit ', k.remaining != null ? fmtMoney(k.remaining) + ' left' : fmtMoney(k.usage) + ' used');
  const sb = st && st.sandbox;
  if (sb) line('sandbox ', sb.mechanism && sb.mechanism !== 'none' ? sb.mechanism : 'not enforced');
  if (!k && !sb) line('gateway ', st ? 'reachable' : 'unreachable');
}

// ---------- views ----------

// A transcript is read in a column; a list of jobs or files is read across the
// room a laptop actually has. The Plugins screen and More are read in a column
// too: one is mostly explanation, one tool under another, and the other is
// rows of settings, each read from its label across to its value.
const ROOMY = ['sessions', 'jobs', 'skills', 'personas', 'files', 'search', 'toolpanel', 'app'];

// A screen is drawn from requests that answer in their own time, so two screens
// asked for in quick succession can answer in the wrong order. Each draw keeps
// the number it started as, and a draw that is no longer the newest stops where
// it stands rather than painting over the screen that replaced it.
let drawing = 0;
const stale = gen => gen !== drawing;

function render() {
  const gen = ++drawing;
  $('foot').innerHTML = '';
  closeMenu();
  state.failed = false;
  const v = $('view');
  v.className = 'wide' + (ROOMY.includes(state.view || 'sessions') ? ' roomy' : '');
  v.innerHTML = '';
  busy(true);
  // A screen whose answers were refused says so in its own place, rather
  // than leaving the pane empty under the header of the screen before it.
  return Promise.resolve(draw(v))
    .catch(err => { if (!stale(gen)) unreachable(v, err); })
    .finally(() => { if (!stale(gen)) busy(false); });
}

// busy marks the screen as waiting on the agent (webui.html, "States"): for a
// screen reader, and for the eye by a line under the header, which the
// stylesheet shows only once the wait is long enough to notice. Only the
// newest draw clears it.
function busy(on) {
  $('view').setAttribute('aria-busy', String(on));
  $('busy').hidden = !on;
}

// blank is what a screen shows in place of what it would hold (webui.html,
// "States"): what would be here and how it gets here, in a heading and a line,
// and the one or two things to do about it, the first of them the one to do.
function blank(title, body, actions) {
  const b = el('div', 'blank');
  b.append(el('h2', null, title));
  if (body) b.append(el('p', null, body));
  if (actions && actions.length) {
    const acts = el('div', 'acts');
    actions.forEach((a, i) => {
      const btn = el('button', 'btn' + (i ? '' : ' primary'), a.label);
      btn.type = 'button';
      btn.onclick = a.fn;
      acts.append(btn);
    });
    b.append(acts);
  }
  return b;
}

// failure says which way a request went unanswered — the agent out of reach,
// something in front of it answering for it, or the agent refusing — and
// offers to try again. What the agent said is shown; what a browser or a
// proxy said is not, being no help.
function failure(err, again, refused) {
  const act = [{ label: 'Try again', fn: again }];
  const how = err && err.unanswered;
  if (how === 'offline') return blank('The agent cannot be reached',
    'This device has no connection to it. The screen loads by itself once it has one.', act);
  if (how === 'down') return blank('The agent is not answering',
    'Something in front of it answered instead, as happens while it restarts. The screen loads by itself once it answers.', act);
  return blank(refused || 'This screen did not load', 'The agent answered: ' + String((err && err.message) || err || ''), act);
}

// unreachable is what a screen shows when what it was asked to draw cannot be
// read. A link outlives what it names, so the commonest case — a conversation
// deleted since — is said plainly, with the way back to the list.
function unreachable(v, err) {
  const msg = String((err && err.message) || err || '');
  if (state.view === 'session') state.session = null;
  $('foot').innerHTML = '';
  v.innerHTML = '';
  state.failed = true;
  if (/no such session/i.test(msg)) {
    setHeader('Not found', true);
    v.append(blank('This conversation no longer exists', 'It may have been deleted, here or on another device.',
      [{ label: 'Back to conversations', fn: () => location.hash = '#sessions' }]));
    return;
  }
  setHeader('Not loaded', true);
  v.append(failure(err, () => render()));
  if (err && err.unanswered) retryWhenBack(drawing);
}

// retryWhenBack draws a screen that could not reach the agent again once it
// can. The socket opening again does that (catchUp); a socket that never
// noticed the agent was gone does not, so the page also checks in every few
// seconds while the screen says so.
function retryWhenBack(gen) {
  setTimeout(async () => {
    if (stale(gen)) return;
    if (await checkIn() !== 'ok') return retryWhenBack(gen);
    if (!stale(gen)) render();
  }, 5000);
}

function draw(v) {
  switch (state.view) {
    case 'session': return viewSession(v);
    case 'panels': return viewPanels(v);
    case 'jobs': return viewJobs(v);
    case 'metrics': return viewMetrics(v);
    case 'tools': return viewTools(v);
    case 'skills': return viewSkills(v);
    case 'personas': return viewPersonas(v);
    case 'search': return viewSearch(v);
    case 'history': return viewHistory(v);
    case 'settings': return viewSettings(v);
    case 'fork': return viewFork(v);
    case 'files': return viewFiles(v);
    case 'new': return viewNew(v);
    case 'toolpanel': return viewToolPanel(v);
    case 'app': return viewApp(v);
    default: return viewSessions(v);
  }
}

// ---------- sessions list ----------

// Recency is the default because the list is usually read to get back to what
// you were doing. Size is the other question worth asking of it: rotation copies
// a session's working directory into its successor, so disk use accumulates down
// a chain and the biggest holder is never the one you were last in.
function sortSessions(list, by) {
  const out = (list || []).slice();
  if (by === 'size') return out.sort((a, b) => (b.disk_bytes || 0) - (a.disk_bytes || 0));
  return out.sort((a, b) => new Date(b.last_active_at) - new Date(a.last_active_at));
}

async function viewSessions(v) {
  const gen = drawing;
  setHeader('Conversations', false);
  const bar = el('div', 'toolbar');
  const nw = el('button', 'btn primary only-narrow', 'New conversation');
  nw.onclick = () => location.hash = '#new';
  const search = el('button', 'btn only-narrow', 'Search');
  search.onclick = () => location.hash = '#search';
  const imp = el('button', 'btn', 'Import');
  const impFile = el('input'); impFile.type = 'file'; impFile.accept = '.zip'; impFile.hidden = true;
  imp.onclick = () => impFile.click();
  impFile.onchange = async () => {
    if (!impFile.files.length) return;
    const fd = new FormData();
    fd.append('file', impFile.files[0]);
    try {
      const s = await api('/sessions/import', { method: 'POST', body: fd });
      location.hash = '#session/' + s.id;
    } catch (e) { toast({ title: 'Import failed', body: String(e.message) }); }
    impFile.value = '';
  };
  const order = el('button', 'btn', 'Sort: ' + (state.sort === 'size' ? 'size' : 'recent'));
  order.title = 'order by last activity or by disk used';
  order.onclick = () => { state.sort = state.sort === 'size' ? 'recent' : 'size'; render(); };
  bar.append(nw, search, imp, order);

  const list = await api('/sessions');
  if (stale(gen)) return;
  state.sessions = list;
  // With nothing to sort or search, the list offers only the ways to have
  // something in it.
  if (!list.length) {
    v.append(blank('No conversations yet', 'A conversation keeps what you tell the agent, and the jobs it runs for you.', [
      { label: 'New conversation', fn: () => location.hash = '#new' },
      { label: 'Import', fn: () => impFile.click() }
    ]), impFile);
    return;
  }
  v.append(bar, impFile);
  sortSessions(list, state.sort).forEach(s => v.append(sessionRow(s)));
}

// A conversation in the list (webui.html, "Session management"): its title,
// and one line under it of when it last moved, what is unread and what jobs it
// has, what it holds, what it cost, and its model. Three grey lines a row
// were read as none of them. Deleting is why the size is shown, so the delete
// sits with the row, under it: a swipe to the left uncovers it on a touch
// screen, and a pointer finds it on hover or focus. It asks first.
function sessionRow(s) {
  const wrap = el('div', 'row-wrap');
  const rm = el('button', 'row-del', 'Delete');
  rm.type = 'button';
  rm.setAttribute('aria-label', 'Delete ' + (s.title || 'Untitled'));
  rm.onclick = async e => {
    if (e && e.stopPropagation) e.stopPropagation();
    if (!confirm('Delete "' + (s.title || 'Untitled') + '", its transcript, its files, and its jobs?')) return;
    await del('/sessions/' + s.id);
    render();
  };
  const row = el('button', 'row-item' + (s.unread ? ' unread' : ''));
  const m = el('div', 'm');
  m.append(el('div', 'n', s.title || 'Untitled'));
  const line = el('div', 's');
  line.append(el('span', null, ago(s.last_active_at)));
  if (s.unread) line.append(el('span', 'flag', s.unread + ' unread'));
  if (s.job_count) line.append(el('span', 'flag', s.job_count + ' job' + (s.job_count > 1 ? 's' : '')));
  if (s.forked_from) line.append(el('span', null, 'fork'));
  line.append(el('span', null, fmtBytes(s.disk_bytes)), el('span', null, fmtMoney(s.cost)),
    el('span', null, s.model.split('/').pop()));
  m.append(line);
  row.append(m);
  // The row comes first and its delete after it, as they are read and
  // tabbed through; the row is drawn over it all the same.
  wrap.append(row, rm);
  swipeable(wrap, row, () => location.hash = '#session/' + s.id);
  return wrap;
}

// swipeable lets a row be slid left, on a touch screen, to uncover what sits
// under it. A tap opens the row, unless the row is slid open, when it shuts
// it; the click some browsers send where a swipe ends does neither. Moving
// more up or down than sideways is a scroll, and is left to the browser.
const SWIPE = 96;
let swiped = null;
function swipeable(wrap, row, open) {
  let start = null, moved = false;
  const place = x => { row.style.transform = x ? 'translateX(' + x + 'px)' : ''; };
  const shut = () => { wrap.className = 'row-wrap'; place(0); if (swiped === wrap) swiped = null; };
  wrap._shut = shut;
  row.onpointerdown = e => {
    moved = false;
    if (e.pointerType === 'mouse') return;
    start = { x: e.clientX, y: e.clientY, from: /\bopen\b/.test(wrap.className) ? -SWIPE : 0, sideways: null };
  };
  row.onpointermove = e => {
    if (!start) return;
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    if (start.sideways == null && Math.max(Math.abs(dx), Math.abs(dy)) > 8) start.sideways = Math.abs(dx) > Math.abs(dy);
    if (!start.sideways) return;
    moved = true;
    place(Math.max(-SWIPE, Math.min(0, start.from + dx)));
  };
  row.onpointerup = row.onpointercancel = e => {
    if (!start) return;
    if (start.sideways) {
      if (start.from + (e.clientX - start.x) < -SWIPE / 2) {
        if (swiped && swiped !== wrap) swiped._shut();
        wrap.className = 'row-wrap open';
        place(-SWIPE);
        swiped = wrap;
      } else shut();
    }
    start = null;
  };
  row.onclick = () => {
    if (moved) { moved = false; return; }
    if (/\bopen\b/.test(wrap.className)) return shut();
    if (swiped) swiped._shut();
    open();
  };
}

// ---------- conversation ----------

async function viewSession(v) {
  const gen = drawing;
  // What arrives over the socket while the transcript is on its way collects
  // here, to be kept: the transcript was read before it was written.
  state.entries = [];
  // Which of the names the conversation uses are its files is asked afresh
  // each time it is opened: files come and go between visits.
  state.files = { id: state.arg, have: new Set(), asked: new Set() };
  // An answer that was arriving belongs to the conversation it was arriving
  // in, which finishes it where this page is no longer looking.
  state.streaming = '';
  // Neither waits on the other: on a phone each is a round trip of its own.
  const [res, entries] = await Promise.all([
    api('/sessions/' + state.arg), api('/sessions/' + state.arg + '/transcript')]);
  if (stale(gen)) return;
  state.session = res.session;
  state.entries = withArrivals(entries, state.entries);
  const id = state.session.id;
  // Where reading stopped, fixed for as long as the conversation is open: the
  // line stays put while the operator reads down from it.
  state.readFrom = res.session.unread ? (res.session.read_through || 0) : null;
  // Opened mid-turn, the wait counts from when the agent started, not from now.
  if (res.session.working_seconds != null) state.working[id] = Date.now() - res.session.working_seconds * 1000;
  else delete state.working[id];
  // What you do to a conversation belongs in its header, not on top of its
  // first message: the transcript starts at the top of the screen.
  setHeader(state.session.title || 'Conversation', true, [
    { label: 'Jobs', fn: () => location.hash = '#jobs/' + id },
    { label: 'Files', fn: () => location.hash = '#files/' + id },
    { label: 'Copy', fn: () => copyConversation() },
    { label: 'Search', fn: () => location.hash = '#search/' + id },
    { label: 'Compact', fn: () => compactNow(id) },
    { label: 'Fork', fn: () => location.hash = '#fork/' + id },
    { label: 'Details', fn: () => location.hash = '#settings/' + id },
  ]);
  const last = entries[entries.length - 1];
  readThrough(id, last ? last.seq : 0);

  const t = el('div'); t.id = 'transcript';
  v.append(t);
  renderTranscript();

  const foot = $('foot');
  const status = el('div', 'status'); status.id = 'statusline';
  const note = el('div', 'compactnote'); note.id = 'compactnote'; note.hidden = true;
  const form = el('form', 'composer');
  const ta = el('textarea'); ta.rows = 1; ta.placeholder = 'Message the agent';
  ta.setAttribute('aria-label', 'Message the agent');
  // A revert puts the message it took back here, and a fork from before a
  // message puts that message in the fork's.
  state.composer = ta;
  if (state.composeIn && state.composeIn.session === state.session.id) {
    ta.value = state.composeIn.text;
    state.composeIn = null;
  }
  // A conversation's plugins may offer prompts (ADR-098): a / at the start of
  // the composer offers them above it, narrowed as it goes, asked for once.
  const sessionId = state.session.id;
  const menu = el('div', 'pmenu'); menu.hidden = true;
  const promptBox = el('div', 'pbox');
  let prompts = null, matches = [];
  const closeMenu = () => { menu.hidden = true; menu.textContent = ''; matches = []; };
  const choosePrompt = p => {
    ta.value = ''; ta.style.height = 'auto';
    closeMenu();
    promptBox.textContent = '';
    promptBox.append(promptForm(sessionId, p, () => { promptBox.textContent = ''; }));
  };
  const offerPrompts = async () => {
    const typed = /^\/(\S*)$/.exec(ta.value);
    if (!typed) { closeMenu(); return; }
    if (!prompts) {
      try { prompts = (await api(`/sessions/${sessionId}/prompts`)).prompts || []; }
      catch (e) { prompts = []; }
    }
    if (ta.value !== typed[0]) return;
    const q = typed[1].toLowerCase();
    matches = prompts.filter(p => (p.name + ' ' + (p.title || '')).toLowerCase().includes(q)).slice(0, 8);
    menu.textContent = '';
    menu.hidden = !matches.length;
    for (const p of matches) {
      const item = el('button', 'pitem'); item.type = 'button';
      item.append(el('span', 'pn', '/' + p.name), el('span', 'pt', p.description || p.title || ''), el('span', 'ps', p.server));
      item.onclick = () => choosePrompt(p);
      menu.append(item);
    }
  };
  ta.oninput = () => {
    ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 180) + 'px';
    return offerPrompts();
  };
  // A keyboard sends on Enter, because that is what a keyboard expects. A touch
  // screen has no comfortable shift, so there Enter is a newline and the button
  // is how a message is sent.
  // Up and down walk through what the operator has sent here, newest first,
  // and back down to what was being typed when they started.
  const recall = { at: -1, draft: '' };
  ta.onkeydown = e => {
    // While prompts are offered, Enter takes the first and Escape puts them away.
    if (matches.length && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); choosePrompt(matches[0]); return; }
    if (matches.length && e.key === 'Escape') { e.preventDefault(); closeMenu(); return; }
    if (recallStep(e, ta, recall, sentTexts(state.entries))) { e.preventDefault(); ta.oninput(); return; }
    if (!sendsOnEnter(e, hasKeyboard())) return;
    e.preventDefault();
    form.requestSubmit();
  };
  // A file uploads the moment it is picked and waits above the composer as a
  // chip until the message goes. An upload writes nothing into the conversation,
  // so the message names what it carries, and the agent learns of it there.
  const attached = [];
  const chips = el('div', 'chips');
  const drawChips = () => {
    chips.innerHTML = '';
    chips.hidden = !attached.length;
    for (const a of attached) {
      const c = el('button', 'chip' + (a.error ? ' failed' : a.path ? '' : ' going')); c.type = 'button';
      const how = a.error ? 'failed: ' + a.error + (a.final ? '' : ' · tap to retry')
        : a.path ? fmtBytes(a.size) : Math.round(a.progress * 100) + '%';
      c.append(el('span', 'name', a.name), el('span', 's', how));
      const x = el('span', 'x', '×'); x.title = 'Take off this message';
      x.onclick = e => { e.stopPropagation(); attached.splice(attached.indexOf(a), 1); drawChips(); };
      c.append(x);
      c.onclick = a.error && !a.final ? () => startUpload(a) : null;
      chips.append(c);
    }
  };
  const startUpload = a => {
    a.error = null; a.progress = 0;
    drawChips();
    uploadFile(sessionId, a.file, p => { a.progress = p; drawChips(); })
      .then(r => { a.path = r.path; drawChips(); })
      .catch(e => { a.error = e.message; a.final = !!e.final; drawChips(); });
  };
  drawChips();
  const up = el('button', 'attach', '＋'); up.type = 'button'; up.title = 'Attach a file';
  const file = el('input'); file.type = 'file'; file.multiple = true; file.hidden = true;
  up.onclick = () => file.click();
  file.onchange = () => {
    for (const f of Array.from(file.files || [])) {
      const a = { name: f.name, size: f.size, file: f, progress: 0 };
      attached.push(a);
      startUpload(a);
    }
    file.value = '';
  };
  const send = el('button', 'send', '↑'); send.type = 'submit'; send.title = 'Send'; send.setAttribute && send.setAttribute('aria-label', 'Send');
  form.append(up, file, ta, send);
  form.onsubmit = async e => {
    e.preventDefault();
    // A message that named a file still on its way, or one that never arrived,
    // would send the agent looking for something that is not there.
    const pending = attached.find(a => !a.path);
    if (pending) {
      toast(pending.error
        ? { title: 'Not sent', body: pending.name + ' did not upload. Retry it or take it off.' }
        : { title: 'Still uploading', body: 'Send once ' + pending.name + ' has arrived.' });
      return;
    }
    // Plain names: a message you wrote is shown as written, not as markdown.
    const names = attached.map(a => a.path).join(', ');
    const text = [ta.value.trim(), names && 'Attached: ' + names].filter(Boolean).join('\n\n');
    if (!text) return;
    attached.length = 0; drawChips();
    recall.at = -1;
    ta.value = ''; ta.style.height = 'auto';
    // The wait starts when the message leaves, not when the server first says
    // so: that gap is part of what the operator is waiting through.
    const sid = state.session.id;
    if (state.working[sid] == null) state.working[sid] = Date.now();
    renderTranscript();
    scrollDown();
    try { await post('/sessions/' + sid + '/messages', { text }); }
    catch (err) {
      delete state.working[sid];
      renderTranscript();
      toast({ title: 'Not sent', body: String(err.message) });
    }
  };
  const hint = el('div', 'hint', 'Enter sends · Shift+Enter for a new line');
  foot.append(note, status, chips, menu, promptBox, form, hint);
  renderStatus();
  // The next call is priced from the catalogue, which the agent keeps; it is
  // not waited for, and the line is drawn again once it is here.
  loadModels().then(() => { if (!stale(gen)) renderStatus(); }).catch(() => {});
  if (!scrollToUnread()) scrollDown();
  // A conversation is opened to say something, so on a keyboard the cursor is
  // already there. On a touch screen focus would raise the keyboard over what
  // was opened to be read.
  if (hasKeyboard()) ta.focus({ preventScroll: true });
}

// promptForm fills in a plugin's prompt (ADR-098): each argument asks its
// server for values as it is typed, and Use sends the prompt as the
// operator's message, once what it requires is there.
function promptForm(sid, p, close) {
  const box = el('div', 'pform');
  const head = el('div', 'pfhead');
  head.append(el('span', 'pn', '/' + p.name), el('span', 'ps', p.server));
  box.append(head);
  if (p.description) box.append(el('div', 'pfdesc', p.description));
  const inputs = [];
  for (const a of p.arguments || []) {
    const row = el('div', 'parg');
    const label = el('label', 'pl');
    label.append(el('span', 'k', a.title || a.name));
    if (a.required) label.append(el('span', 'req', 'required'));
    const input = el('input', 'text pargin');
    input.autocomplete = 'off';
    input.id = `parg-${p.server}-${p.name}-${a.name}`;
    label.htmlFor = input.id;
    const suggestions = el('div', 'psuggs');
    let asked = 0;
    input.oninput = async () => {
      const n = ++asked;
      const others = {};
      for (const [k, i] of inputs) if (k !== a.name && i.value.trim()) others[k] = i.value.trim();
      let r;
      try { r = await post(`/sessions/${sid}/prompts/complete`, { server: p.server, name: p.name, argument: a.name, value: input.value, arguments: others }); }
      catch (e) { return; }
      if (n !== asked) return;
      suggestions.textContent = '';
      for (const v of (r && r.values) || []) {
        if (v === input.value) continue;
        const s = el('button', 'psug', v); s.type = 'button';
        s.onclick = () => { input.value = v; suggestions.textContent = ''; };
        suggestions.append(s);
      }
    };
    row.append(label, input, suggestions);
    if (a.description) row.append(el('div', 'pd', a.description));
    inputs.push([a.name, input, a]);
    box.append(row);
  }
  const note = el('div', 'pfnote');
  const use = el('button', 'btn primary puse', 'Use'); use.type = 'button';
  const cancel = el('button', 'btn pcancel', 'Cancel'); cancel.type = 'button';
  cancel.onclick = close;
  use.onclick = async () => {
    note.textContent = '';
    const args = {};
    for (const [k, i] of inputs) if (i.value.trim()) args[k] = i.value.trim();
    const missing = inputs.filter(([k, , a]) => a.required && !args[k]).map(([k, , a]) => a.title || k);
    if (missing.length) { note.append(el('div', 'pfail', `${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} required.`)); return; }
    // The wait starts when the prompt leaves, as a message's does.
    if (state.working[sid] == null) state.working[sid] = Date.now();
    try { await post(`/sessions/${sid}/prompts/use`, { server: p.server, name: p.name, arguments: args }); }
    catch (e) {
      delete state.working[sid];
      note.append(el('div', 'pfail', String(e.message)));
      renderTranscript();
      return;
    }
    close();
    renderTranscript();
    scrollDown();
  };
  const bar = el('div', 'pfbar'); bar.append(use, cancel);
  box.append(note, bar);
  return box;
}

// sentTexts is what the operator has typed into this conversation, newest
// first. A job's prompt is the agent talking to itself, not something to recall.
function sentTexts(entries) {
  return (entries || [])
    .filter(e => e.type === 'message' && e.role === 'user' && !e.job_id && e.text)
    .map(e => e.text).reverse();
}

// recallStep moves the composer one step through `sent` and says whether it
// did. Up reaches history only from the first line and down only from the last,
// so the arrows still move the cursor through a message of several lines; a
// modifier means selecting, which is left alone.
function recallStep(e, ta, rec, sent) {
  if (e.isComposing || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return false;
  const v = ta.value, from = ta.selectionStart, to = ta.selectionEnd;
  if (from !== to) return false;
  let next;
  if (e.key === 'ArrowUp' && !v.slice(0, from).includes('\n')) next = rec.at + 1;
  else if (e.key === 'ArrowDown' && rec.at >= 0 && !v.slice(to).includes('\n')) next = rec.at - 1;
  else return false;
  if (next >= sent.length) return false;
  if (rec.at < 0) rec.draft = v;
  rec.at = next;
  ta.value = next < 0 ? rec.draft : sent[next];
  ta.selectionStart = ta.selectionEnd = ta.value.length;
  return true;
}

// scrollToUnread opens a conversation at the first thing the operator has not
// seen, rather than at its end with what they missed above the fold.
function scrollToUnread() {
  const mark = $('transcript') && $('transcript').querySelector('.unread-mark');
  if (!mark) return false;
  requestAnimationFrame(() => mark.scrollIntoView({ block: 'start' }));
  return true;
}

// sendsOnEnter decides what Enter means in the composer. On a keyboard it sends,
// because that is what a keyboard expects, and shift is the newline. A touch
// screen has no comfortable shift, so there Enter is a newline and the button is
// the only send. Either way the platform's own combination still sends.
function sendsOnEnter(e, keyboard) {
  if (e.key !== 'Enter' || e.isComposing) return false;
  if (e.metaKey || e.ctrlKey) return true;
  return !!keyboard && !e.shiftKey && !e.altKey;
}

// hasKeyboard is asked before Enter is given a meaning. It answers false where
// the query is unavailable, so an unknown device keeps the safer of the two.
function hasKeyboard() {
  try { return !!(window.matchMedia && window.matchMedia('(pointer: fine)').matches); }
  catch (e) { return false; }
}

// renderNote says above the composer that the conversation was just made smaller:
// a summary replaced its older turns, or its old tool results were cleared. It is
// there until the operator writes, so coming back to a conversation that changed
// while they were away is not a surprise.
function renderNote() {
  const box = $('compactnote');
  if (!box) return;
  box.innerHTML = '';
  const j = justCompacted(state.entries || []);
  box.hidden = !j;
  if (!j) return;
  const e = j.entry;
  const figures = `${(e.tokens_before || 0).toLocaleString()} → ${(e.tokens_after || 0).toLocaleString()} tokens`;
  if (j.kind === 'trim') {
    box.append(el('b', null, 'Old tool results cleared'),
      el('span', null, ` · ${figures} · no messages were folded`));
    return;
  }
  box.append(el('b', null, 'Just compacted'),
    el('span', null, ` · ${e.folded_turns || 0} turns folded · ${figures} · cache reset`));
  const see = el('button', 'linkish', 'See summary');
  see.type = 'button';
  see.onclick = () => { const all = document.querySelectorAll ? document.querySelectorAll('.compaction') : []; const c = all[all.length - 1]; if (c && c.scrollIntoView) c.scrollIntoView({ block: 'start' }); };
  box.append(see);
}

function renderStatus() {
  const s = state.session;
  const line = $('statusline');
  if (!line || !s) return;
  renderNote();
  line.innerHTML = '';
  // One line of what moves while the operator watches, and the rest behind a
  // tap (webui.html, "Conversation view"): four lines of figures under every
  // conversation were read as none of them.
  const now = el('div', 'status-now');
  const more = el('div', 'status-more');
  more.hidden = !state.statusOpen;
  const detail = (label, val) => { const r = el('div', 'row'); r.append(el('span', 'k', label), el('span', 'v', val)); more.append(r); };
  // First on the line, because while it is there it is the only thing on the
  // line worth reading.
  const since = state.working[s.id];
  if (since != null) {
    now.append(el('span', 'gen working', 'working ' + waitingLabel((Date.now() - since) / 1000)));
    // A turn runs for as long as its work takes, so while one is running the
    // way to end it belongs next to the count of how long it has been.
    const stop = el('button', 'stop', 'stop');
    stop.type = 'button'; stop.title = 'Stop this turn';
    stop.onclick = async e => {
      e && e.stopPropagation && e.stopPropagation();
      stop.disabled = true;
      try { await post('/sessions/' + s.id + '/cancel'); }
      catch (err) { toast({ title: 'Nothing to stop', body: String(err.message) }); }
    };
    now.append(stop);
    if (state.progress[s.id]) now.append(el('span', 'progress', state.progress[s.id]));
    tickWorking();
  }
  now.append(el('b', null, fmtMoney(s.cost)));
  // The bar changes colour where rotation stops being far off, because that is
  // the point at which the number is worth reading.
  const pct = Math.min(100, 100 * s.context_used / s.compact_at_tokens);
  const bar = el('span', 'bar' + (pct >= 80 ? ' hot' : '')); const fill = el('i'); fill.style.width = pct + '%'; bar.append(fill);
  const context = el('span', 'ctx');
  context.append(bar, el('span', null, `${s.context_used.toLocaleString()} / ${s.compact_at_tokens.toLocaleString()}`));
  now.append(context);
  // The cache is what makes the next call cheap or not: the line counts down
  // to it lapsing, and the details say what it holds and what the next call
  // should cost.
  const cache = cacheState(s.cache, Date.now());
  if (cache && cache.by === 'agent') {
    const secs = Math.ceil(cache.left || 0);
    now.append(el('span', 'cache', cache.live ? 'cache ' + Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0') : 'cache expired'));
  }
  if (cache && cache.by === 'agent' && cache.live) tickWorking();
  const last = [...state.entries].reverse().find(e => e.usage && e.usage.tokens_per_second);
  if (last) now.append(el('span', 'speed', last.usage.tokens_per_second.toFixed(1) + ' tok/s'));
  if (state.streaming && since == null) now.append(el('span', 'gen', 'generating'));
  const toggle = el('button', 'status-toggle', '⌄');
  toggle.type = 'button';
  toggle.setAttribute('aria-label', 'Details');
  toggle.setAttribute('aria-expanded', String(!more.hidden));
  toggle.onclick = () => {
    state.statusOpen = !state.statusOpen;
    more.hidden = !state.statusOpen;
    toggle.setAttribute('aria-expanded', String(state.statusOpen));
  };
  now.append(toggle);

  detail('model', s.model);
  detail('context', `${s.context_used.toLocaleString()} of ${s.compact_at_tokens.toLocaleString()} tokens before it compacts`);
  detail('cost', fmtMoney(s.cost) + (s.cache_hit_rate ? ' · ' + Math.round(s.cache_hit_rate * 100) + '% of input cached' : ''));
  if (cache) detail('cache', cacheLabel(cache).replace(/^cache /, ''));
  const prompt = [...state.entries].reverse().find(e => e.type === 'prompt');
  const promptTokens = prompt ? (prompt.sections || []).reduce((a, x) => a + (x.tokens || 0), 0) : 0;
  const next = nextCall(promptTokens, s.context_used, cache, (state.models || []).find(m => m.id === s.model));
  if (next.cost != null) detail('next call', '~' + fmtMoney(next.cost) + (next.cached ? ' · cached' : ' · not cached'));
  if (last) detail('speed', last.usage.tokens_per_second.toFixed(1) + ' tok/s, the last answer');
  line.append(now, more);
}

// tickWorking redraws the status line once a second while the conversation on
// screen is waiting on the agent or its cache is counting down, and stops by
// itself when neither is: the draw after a cache lapses says it has expired.
let workingTicker = null;
function tickWorking() {
  if (workingTicker) return;
  workingTicker = setInterval(() => {
    const s = state.session;
    const cache = s && cacheState(s.cache, Date.now() - 1000);
    const counting = cache && cache.by === 'agent' && cache.live;
    if (state.view !== 'session' || !s || (state.working[s.id] == null && !counting)) {
      clearInterval(workingTicker);
      workingTicker = null;
      return;
    }
    renderStatus();
  }, 1000);
}

// copyConversation puts the whole conversation on the clipboard as Markdown.
// The clipboard API needs a secure page — https or localhost — so a plain http
// one falls back to the selection the browser has always been able to copy.
async function copyConversation() {
  const s = state.session;
  const text = conversationText(state.entries, s && s.title);
  const messages = state.entries.filter(e => e.type === 'message' && e.role !== 'tool').length;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
    else copyBySelection(text);
  } catch (err) {
    try { copyBySelection(text); }
    catch (e) { toast({ title: 'Not copied', body: String(err.message || err) }); return; }
  }
  toast({ title: 'Copied the conversation', body: `${messages} message${messages === 1 ? '' : 's'} · ${fmtBytes(text.length)} of Markdown` });
}

function copyBySelection(text) {
  const ta = el('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.append(ta);
  ta.select();
  const ok = document.execCommand && document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('the browser would not copy');
}

async function loadStatus() {
  if (!state.session) return;
  const id = state.session.id;
  const res = await api('/sessions/' + id);
  // Read for a conversation since left, the answer is not this one's.
  if (!state.session || state.session.id !== id) return;
  showSession(res.session);
}

// showSession takes a fresher reading of the conversation on screen into the
// header and the status line. Whether it is working is the socket's to say.
function showSession(fresh) {
  state.session = Object.assign({}, state.session, fresh);
  if (state.view === 'session' && state.arg === state.session.id) $('title').textContent = state.session.title || 'Conversation';
  renderStatus();
  syncForkControls();
}

function scrollDown() {
  const m = $('main');
  requestAnimationFrame(() => m.scrollTop = m.scrollHeight);
}

// atEnd says whether the reader is at the end of the conversation, which is
// where it stays as the conversation grows. Asked before anything is written,
// so the page lays out once rather than on every question.
function atEnd() {
  const m = $('main');
  return m.scrollHeight - m.scrollTop - m.clientHeight < 120;
}

// renderTranscript draws the whole conversation. It runs when one is opened or
// read afresh, and when what is folded changes; anything arriving afterwards is
// added where it belongs instead, so a long conversation is not rebuilt — and a
// result the reader opened not closed — for every step of a turn.
//
// After a compaction the conversation is drawn the way the agent reads it: the
// summary, then the turns it carried over word for word, grouped and labelled,
// then what was said since. What the summary stands for is not drawn; the
// banner offers a search of it instead.
function renderTranscript() {
  const t = $('transcript');
  if (!t) return;
  const atBottom = atEnd();
  t.innerHTML = '';
  const pending = new Set();
  const files = mentions(pending);
  const rows = transcriptRows(state.entries);
  const carried = rows.filter(r => r.part === 'carried');
  let group = null;
  let run = null;
  let marked = state.readFrom == null;
  for (const { entry: e, part } of rows) {
    let into = t;
    if (part === 'carried') {
      if (!group) {
        group = el('div', 'verbatim');
        const turns = carried.filter(r => r.entry.type === 'message' && r.entry.role === 'user').length;
        group.append(el('div', 'verbatim-label',
          `Carried over word for word · ${turns} turn${turns === 1 ? '' : 's'}`));
        t.append(group);
      }
      into = group;
    }
    // The summary is not something to read as new: it stands for what came
    // before it, so where reading stopped is placed by the turns around it.
    if (!marked && part !== 'summary' && e.seq > state.readFrom) {
      into.append(el('div', 'unread-mark', 'Unread'));
      marked = true;
      run = null;
    }
    if (part === 'summary') {
      into.append(compactionEntry(e, { carried: carried.length, files }));
      run = null;
      continue;
    }
    run = place(into, e, run, { revert: true, files }).run;
  }
  addTail(t);
  if (atBottom) scrollDown();
  renderStatus();
  // Asked once per name while the conversation is open: drawn again, it asks
  // only about names it has not asked about, so the redraw ends there.
  const asked = state.files ? state.files.asked : new Set();
  return linkLater([...pending].filter(p => !asked.has(p)), renderTranscript);
}

// ---- files the conversation names ----

// A file the conversation names is a link to it once the page knows the file
// is there, so no link points at nothing. Drawing links what is already known
// and collects the rest; the page then asks the server about those, in one
// request per hundred, and draws again if any of them are files.

// mentions says where a name the conversation on screen uses opens, or null.
// A name it does not know yet goes into pending, to be asked about.
function mentions(pending) {
  const f = state.files;
  if (!f || !state.session || f.id !== state.session.id) return null;
  return name => {
    const p = mentionPath(name, f.id);
    if (!p) return null;
    if (f.have.has(p)) return sessionFileURL(f.id, p);
    if (pending) pending.add(p);
    return null;
  };
}

// MENTIONS_ASKED is the most names one drawing asks about. A tool's output can
// name hundreds of things shaped like files; past this, they stay text.
const MENTIONS_ASKED = 500;

// linkLater asks which of paths are files, and redraws when any are.
async function linkLater(paths, redraw) {
  const f = state.files;
  if (!f || !paths.length) return;
  let found = false;
  const ask = paths.slice(0, MENTIONS_ASKED);
  for (let i = 0; i < ask.length; i += 100) {
    const batch = ask.slice(i, i + 100);
    for (const p of batch) f.asked.add(p);
    let got;
    try { got = await api('/sessions/' + f.id + '/files?' + batch.map(p => 'path=' + encodeURIComponent(p)).join('&')); }
    catch (e) { break; }
    for (const x of got || []) if (!x.dir && !f.have.has(x.path)) { f.have.add(x.path); found = true; }
  }
  // Read for a conversation since left, the answer is not this one's.
  if (found && state.files === f) redraw();
}

// linkedText puts text into a node exactly as it is, with each file it names
// that is known to be there a link to it. Built from parts, so nothing but text
// and anchors is inserted.
function linkedText(n, text, file) {
  const parts = file ? splitMentions(text, file) : [];
  if (!parts.some(p => p.href)) { n.textContent = text; return n; }
  for (const p of parts) {
    if (!p.href) { n.append(document.createTextNode(p.text)); continue; }
    const a = el('a', 'file', p.text);
    a.href = p.href; a.target = '_blank'; a.rel = 'noopener noreferrer';
    n.append(a);
  }
  return n;
}

// appendEntry adds one entry that arrived to the conversation on screen. A
// compaction folds what came before it, a prompt replaces the one shown, and a
// revert takes back what came after a message, so each redraws the whole.
function appendEntry(e) {
  const t = $('transcript');
  if (!t) return;
  // An answer changes the question card above it, so it redraws the whole too.
  if (e.type === 'compaction' || e.type === 'prompt' || (e.type === 'event' && (e.event_kind === 'revert' || e.event_kind === 'question_answered'))) return renderTranscript();
  const atBottom = atEnd();
  dropTail(t);
  if (state.readFrom != null && e.seq > state.readFrom && !t.querySelector('.unread-mark')) {
    t.append(el('div', 'unread-mark', 'Unread'));
  }
  const pending = new Set();
  // A run of tool work is continued only while it is the last thing on screen.
  const last = t.children[t.children.length - 1];
  const { drawn } = place(t, e, last && last._entries ? last : null, { revert: true, files: mentions(pending) });
  addTail(t);
  if (atBottom) scrollDown();
  renderStatus();
  // Asked again even about a name asked before: an entry that arrives is often
  // the one saying the file it names has just been written.
  return linkLater([...pending], () => {
    const again = entryParts(e, { revert: true, files: mentions() });
    if (drawn.read && again.read) drawn.read.replaceWith(again.read);
    drawn.work.forEach((n, i) => { if (again.work[i]) n.replaceWith(again.work[i]); });
  });
}

// ---- a turn's tool work ----

// A turn's tool calls and their results are folded into one line that names
// what ran and opens on a tap (webui.html, "Conversation view"). A run is
// everything between the things that are read: a message, an event, a
// summary. What the agent said before calling stays prose, ahead of its run.

// entryParts splits an entry into what is read, drawn in the column, and its
// tool work, drawn into a run.
function entryParts(e, o) {
  // A call whose server waits on the operator is folded into its run like
  // any other, and its question stands after the run, in the column, where it
  // cannot be folded away.
  if (e.type === 'message' && e.role === 'tool' && e.question) return { read: null, work: [renderEntry(e, o)], after: questionCard(e) };
  if (e.type === 'message' && e.role === 'tool') return { read: null, work: [renderEntry(e, o)] };
  if (e.type === 'message' && e.role === 'assistant' && (e.tool_calls || []).length) {
    return { read: e.text ? renderEntry(e, Object.assign({}, o, { calls: false })) : null, work: callNodes(e, o) };
  }
  return { read: renderEntry(e, o), work: [] };
}

// place draws an entry into the column, its tool work into the run it
// continues or a run it starts, and says which run the next entry continues.
function place(into, e, run, o) {
  const drawn = entryParts(e, o);
  if (drawn.read) { into.append(drawn.read); run = null; }
  if (!drawn.work.length) return { run: null, drawn };
  if (!run || run._into !== into) {
    run = workRun((state.session ? state.session.id : state.arg) + ':' + e.seq);
    run._into = into;
    into.append(run);
  }
  addToRun(run, e, drawn.work);
  if (drawn.after) { into.append(drawn.after); return { run: null, drawn }; }
  return { run, drawn };
}

// ---- a tool's question ----

// questionCard is what a bundle's server asked the operator before its tool
// could answer (ADR-094): a form drawn from what it asked, or an address to go
// to. Sending it is the answer; the agent then tries the call again with it.
function questionCard(e) {
  const q = e.question || {};
  const card = el('section', 'question');
  card.append(el('div', 'qhead', `${q.bundle || e.tool_name} asks, before ${e.tool_name} can go on`));
  const answered = (state.entries || []).find(x => x.event_kind === 'question_answered' && x.tool_call_id === e.tool_call_id);
  const ids = Object.keys(q.requests || {}).sort();
  const read = [];
  let forms = 0;
  for (const id of ids) {
    const r = q.requests[id] || {};
    card.append(el('p', 'qmsg', r.message || ''));
    if (r.mode === 'url') {
      let host = r.url;
      try { host = new URL(r.url).host; } catch (_) { /* shown whole */ }
      const where = el('div', 'qwhere', 'Goes to ');
      where.append(el('b', '', host));
      const go = el('a', 'btn qopen', 'Open ' + host);
      go.href = r.url; go.target = '_blank'; go.rel = 'noopener noreferrer';
      card.append(where, go);
      continue;
    }
    forms++;
    const fields = questionFields(id, r.requestedSchema || {}, !!answered);
    card.append(fields.node);
    read.push([id, fields.read]);
  }
  if (forms) card.append(el('div', 'qnote', 'What you enter goes to the plugin and into this conversation, where the agent reads it. Never enter a password or a key here.'));
  if (answered) {
    const how = { accept: 'Answered', decline: 'Declined', cancel: 'Dismissed' }[answered.text] || 'Answered';
    card.append(el('div', 'qdone', how));
    card.className = 'question done';
    return card;
  }
  const sid = state.session ? state.session.id : state.arg;
  const send = async (action, content) => {
    try { await post(`/sessions/${sid}/questions/${e.tool_call_id}`, content ? { action, content } : { action }); }
    catch (err) { toast({ title: 'Not sent', body: String(err.message) }); }
  };
  const bar = el('div', 'qbar');
  const ok = el('button', 'btn primary qsend', forms ? 'Send' : 'Done');
  ok.type = 'button';
  ok.onclick = () => {
    const content = {};
    for (const [id, get] of read) content[id] = get();
    return send('accept', content);
  };
  const no = el('button', 'btn qdecline', 'Decline');
  no.type = 'button';
  no.onclick = () => send('decline');
  const later = el('button', 'btn qcancel', 'Dismiss');
  later.type = 'button';
  later.onclick = () => send('cancel');
  bar.append(ok, no, later);
  card.append(bar);
  return card;
}

// questionFields draws a question's form from its flat schema: text, a
// number, a yes or no, one of a list, or several of one. read gathers what
// was filled in, in the types the schema asks for.
function questionFields(id, schema, locked) {
  const node = el('div', 'qfields');
  const props = schema.properties || {}, required = schema.required || [];
  const getters = [];
  for (const key of Object.keys(props)) {
    const p = props[key] || {};
    const row = el('label', 'qfield');
    const label = el('span', 'k', (p.title || key) + (required.includes(key) ? ' *' : ''));
    row.append(label);
    const choices = p.enum || (p.oneOf || []).map(o => o.const);
    const titles = p.enum ? p.enum : (p.oneOf || []).map(o => o.title || o.const);
    let input, get;
    if (p.type === 'boolean') {
      input = el('input', 'qinput'); input.type = 'checkbox';
      input.checked = p.default === true;
      get = () => input.checked;
    } else if (choices.length) {
      input = el('select', 'text qinput');
      if (!required.includes(key)) input.append(Object.assign(el('option', '', ''), { value: '' }));
      choices.forEach((c, i) => input.append(Object.assign(el('option', '', String(titles[i])), { value: String(c) })));
      input.value = p.default != null ? String(p.default) : (required.includes(key) ? String(choices[0]) : '');
      get = () => input.value === '' ? undefined : input.value;
    } else if (p.type === 'array') {
      const items = p.items || {};
      const opts = items.enum || (items.anyOf || items.oneOf || []).map(o => o.const);
      const boxes = opts.map(o => {
        const b = el('input', 'qinput'); b.type = 'checkbox'; b.value = String(o);
        b.checked = (p.default || []).includes(o);
        const l = el('span', 'qopt'); l.append(b, el('span', '', String(o)));
        row.append(l);
        return b;
      });
      input = null;
      get = () => boxes.filter(b => b.checked).map(b => b.value);
      if (locked) boxes.forEach(b => { b.disabled = true; });
    } else if (p.type === 'number' || p.type === 'integer') {
      input = el('input', 'text qinput'); input.type = 'number';
      if (p.minimum != null) input.min = String(p.minimum);
      if (p.maximum != null) input.max = String(p.maximum);
      input.step = p.type === 'integer' ? '1' : 'any';
      input.value = p.default != null ? String(p.default) : '';
      get = () => input.value === '' ? undefined : Number(input.value);
    } else {
      input = el('input', 'text qinput');
      input.type = { email: 'email', uri: 'url', date: 'date', 'date-time': 'datetime-local' }[p.format] || 'text';
      if (p.minLength != null) input.minLength = p.minLength;
      if (p.maxLength != null) input.maxLength = p.maxLength;
      input.value = p.default != null ? String(p.default) : '';
      get = () => input.value === '' ? undefined : input.value;
    }
    if (input) {
      input.name = id + '/' + key;
      if (locked) input.disabled = true;
      row.append(input);
    }
    if (p.description) row.append(el('span', 'pd', p.description));
    node.append(row);
    getters.push([key, get]);
  }
  const read = () => {
    const out = {};
    for (const [key, get] of getters) {
      const v = get();
      if (v !== undefined) out[key] = v;
    }
    return out;
  };
  return { node, read };
}

function workRun(key) {
  const g = el('div', 'work');
  const line = el('button', 'work-line');
  line.type = 'button';
  g._sum = el('span', 'sum');
  g._more = el('span', 'more');
  line.append(el('span', 'dot'), g._sum, g._more);
  g._line = line;
  // A page a result opened stays in reach whether the run is open or not.
  g._links = el('div', 'work-links');
  g._links.hidden = true;
  g._steps = el('div', 'steps');
  g.append(line, g._links, g._steps);
  g._entries = [];
  g._key = key;
  line.onclick = () => { state.workOpen[key] = g._steps.hidden; showRun(g); };
  return g;
}

function addToRun(g, e, nodes) {
  g._entries.push(e);
  g._steps.append(...nodes);
  for (const n of nodes) {
    if (!n._screen) continue;
    const open = el('a', 'btn', 'Open');
    open.href = n._screen;
    g._links.append(open);
    g._links.hidden = false;
  }
  showRun(g);
}

// showRun says again what a run holds, and folds or opens it: as the reader
// left it, or, until they touch it, open only when a call in it failed.
function showRun(g) {
  const names = [], results = [], failures = [];
  for (const e of g._entries) {
    for (const c of e.tool_calls || []) names.push(c.name);
    if (e.role !== 'tool') continue;
    results.push(e.tool_name);
    const res = toolResult(e.tool_result);
    if (res.ok === false) failures.push({ name: e.tool_name, error: resultBody(res) });
  }
  const open = g._key in state.workOpen ? state.workOpen[g._key] : failures.length > 0;
  g._sum.textContent = workSummary(names.length ? names : results, failures);
  g._steps.hidden = !open;
  g._line.setAttribute('aria-expanded', String(open));
  g._more.textContent = open ? 'Hide' : 'Show';
  g.className = 'work' + (failures.length ? ' failed' : '') + (open ? ' open' : '');
}

// The tail of the conversation is what stands after its last entry: the answer
// arriving, or the thinking row standing in for it while the agent works.
function dropTail(t) {
  for (const cls of ['.stream', '.thinking']) {
    const n = t.querySelector(cls);
    if (n) n.remove();
  }
}

function addTail(t) {
  if (state.streaming) t.append(streamNode());
  else if (state.session && state.working[state.session.id] != null) t.append(thinkingNode());
}

// refreshTail redraws only the tail, for a turn starting or ending.
function refreshTail() {
  const t = $('transcript');
  if (!t) return;
  const atBottom = atEnd();
  dropTail(t);
  addTail(t);
  if (atBottom) scrollDown();
  renderStatus();
}

// onNextFrame runs fn once at the next frame, however often it is asked for
// before then: tokens arrive faster than a screen draws, and those that land
// within one frame are drawn together. Asked again for the same key, the
// newest fn is the one that runs.
const frames = new Map();
function onNextFrame(key, fn) {
  const waiting = frames.has(key);
  frames.set(key, fn);
  if (waiting) return;
  requestAnimationFrame(() => {
    const f = frames.get(key);
    frames.delete(key);
    if (f) f();
  });
}

function renderStreaming() {
  const t = $('transcript');
  if (!t) return;
  const atBottom = atEnd();
  const n = t.querySelector('.stream');
  // The first word replaces the thinking row with the answer it was standing in for.
  if (!n) { dropTail(t); addTail(t); }
  else paintStream(n._stream, state.streaming);
  if (atBottom) scrollDown();
}

// thinkingNode stands where the agent's answer will appear, from the moment it
// is asked until its first word arrives, and between the steps of a turn.
function thinkingNode() {
  const w = el('div', 'msg agent thinking');
  w.append(whoLine({ role: 'assistant' }), el('div', 'bub', 'thinking'));
  return w;
}

function streamNode() {
  const w = streamMessage(state.streaming);
  w.id = 'streaming';
  return w;
}

// streamMessage is an answer still arriving. Its markdown is drawn in two parts
// that lay out as one: the blocks that can no longer change, drawn once each,
// and the block still arriving, drawn again as it grows. Drawing the whole
// answer for every token cost the square of its length.
function streamMessage(text) {
  const w = el('div', 'msg agent stream');
  const b = el('div', 'bub md');
  const settled = el('div', 'settled');
  const tail = el('div', 'tail');
  b.append(settled, tail);
  w.append(whoLine({ role: 'assistant' }), b);
  w._stream = { settled, tail, upTo: 0 };
  paintStream(w._stream, text);
  return w;
}

function paintStream(s, text) {
  text = String(text || '').replace(/\r\n?/g, '\n');
  // A shorter answer than was settled is a new one in the same place.
  if (text.length < s.upTo) { s.settled.innerHTML = ''; s.upTo = 0; }
  const cut = s.upTo + markdownSettled(text.slice(s.upTo));
  if (cut > s.upTo) {
    s.settled.insertAdjacentHTML('beforeend', renderMarkdown(text.slice(s.upTo, cut), { file: mentions() }));
    s.upTo = cut;
  }
  s.tail.innerHTML = renderMarkdown(text.slice(s.upTo), { file: mentions() });
}

// The agent writes markdown, so the agent's turn is rendered as markdown — the
// only model output in the interface that becomes markup, and markdown.js
// escapes it before it does. What the operator typed stays exactly as typed:
// rendering it would rewrite their own words back at them, and a job's wake is
// the stored prompt, not prose.
function bubble(e, file) {
  const b = el('div', 'bub');
  if (e.role === 'assistant') { b.className = 'bub md'; b.innerHTML = renderMarkdown(e.text, { file }); }
  else linkedText(b, e.text, file);
  return b;
}

// The transcript shows what the model sees. Entries a compaction covers are not
// drawn: showing messages the agent can no longer read is exactly the surprise
// the design forbids — you would read turn 12 and assume it knows. They are
// still on disk, found by search and read in the history.
function coveredThrough(entries) {
  let covers = 0;
  for (const e of entries) if (e.type === 'compaction') covers = e.covers_through || 0;
  return covers;
}

// What compacting is, for the ? on its banner: the banner says what happened,
// and this says what that means.
const COMPACTION_TIP = 'When what the agent is sent grows past this conversation’s threshold (set in Details), or when you ask from the header, the model folds the older turns into a summary, editing the one before rather than rewriting it. The newest turns, up to the size kept word for word, are carried over unchanged. From then on the agent reads the summary in place of what it folded. Nothing is deleted: the folded turns stay in the transcript, found by search and in the history. The working directory is untouched. What the provider had cached starts over.';

// compactionEntry is the banner a summary stands under. In the conversation it
// says what the agent reads in place of what came before, and offers to edit
// that and to search what it replaced; in the history it is a record, and
// offers neither.
function compactionEntry(e, opts) {
  const o = opts || {};
  const n = el('div', 'compaction');
  const before = (e.tokens_before || 0).toLocaleString();
  const after = (e.tokens_after || 0).toLocaleString();
  const head = el('div', 't');
  head.append(el('span', null, `⊙ COMPACTED · ${e.folded_turns || 0} turns · ${before} → ${after} tokens · cache reset`),
    help(COMPACTION_TIP));
  n.append(head);
  if (o.history) {
    n.append(el('div', 'note', 'Written here. The summary in force is the newest one; it stood for everything dimmed above it.'));
    const body = el('div', 'bub md'); body.innerHTML = renderMarkdown(e.text || '');
    n.append(body);
    return n;
  }
  n.append(el('div', 'note', o.carried
    ? 'Everything before this is folded into the summary below. The agent reads it in place of those messages, then the turns underneath, carried over word for word.'
    : 'Everything before this is folded into the summary below. The agent reads it in place of those messages.'));

  const body = el('div', 'bub md'); body.innerHTML = renderMarkdown(e.text || '', { file: o.files });
  n.append(body);

  const bar = el('div', 'row');
  const edit = el('button', 'btn', 'Edit');
  edit.onclick = () => {
    const ta = el('textarea'); ta.className = 'text'; ta.style.minHeight = '260px'; ta.value = e.text || '';
    const save = el('button', 'btn primary', 'Save');
    save.onclick = async () => {
      // An edit appends a superseding compaction rather than rewriting one: the
      // transcript is append-only, and what the summariser wrote stays beside it.
      await put('/sessions/' + state.session.id + '/compaction', { text: ta.value });
      location.hash = '#session/' + state.session.id;
    };
    body.replaceWith(ta); bar.replaceWith(save);
  };
  const search = el('button', 'btn', 'Search earlier messages');
  search.onclick = () => location.hash = '#search/' + state.session.id;
  bar.append(edit, search);
  n.append(bar);
  return n;
}

// renderEntry draws one entry. In the conversation itself, opts.revert, a
// message that started a turn carries the way back to before it; nothing else
// that draws entries — the history — offers one.
function renderEntry(e, opts) {
  const o = opts || {};
  if (e.type === 'compaction') return compactionEntry(e, { files: o.files });
  if (e.type === 'prompt') return promptEntry(e);
  if (e.type === 'event') {
    // Laid out as a log line — clock, kind, detail — so it cannot be read as
    // something the agent said or a tool returned.
    const n = el('div', 'ev' + (isFailure(e) ? ' bad' : ''));
    const detail = el('span', 'detail');
    detail.append(sessionLinks(eventDetail(e)));
    n.append(el('span', 'at', eventTime(e.created_at)),
             el('span', 'kind', eventLabel(e)),
             detail);
    // The files a revert replaced are kept, and forking from before it is how
    // it is undone.
    if (o.revert && e.event_kind === 'revert') n.append(forkFromControl(e));
    n.title = new Date(e.created_at).toLocaleString();
    return n;
  }
  if (e.role === 'tool') {
    const res = toolResult(e.tool_result);
    const failed = res.ok === false;
    const body = resultBody(res);
    const n = el('div', 'tool' + (failed ? ' err' : ''));
    const head = el('div', 't', '← ' + e.tool_name);
    head.style.cursor = 'pointer';
    const hint = resultPreview(body);
    const peek = hint ? el('span', 'peek', '  ·  ' + hint) : null;
    const pre = linkedText(el('pre'), body, o.files);
    // A failure is open by default: an error the operator has to go looking for
    // is an error they will not see.
    const show = open => { pre.hidden = !open; if (peek) peek.hidden = open; };
    show(failed);
    head.onclick = () => show(pre.hidden);
    if (peek) head.append(peek);
    n.append(head, pre);
    // A tool that opens a screen says so with a link to it. It stays in sight
    // when the result is folded, and whether or not the agent repeats it.
    // So does a tool whose bundle gives its result a page (ADR-090): the page
    // opens from here, in the conversation the call was made in.
    const screen = !failed && (panelLink(body) || (e.tool_app && o.revert ? '#app/' + state.arg + '/' + e.seq : ''));
    n._screen = screen || '';
    if (screen) {
      const open = el('a', 'btn', 'Open');
      open.href = screen;
      n.append(open);
    }
    // What the tool wrote to standard error, behind a toggle of its own. It has
    // always been kept with the result and never shown, which made a tool that
    // half-worked unreadable from here. It stays closed even when the call
    // failed: the error is the answer, the logs are the evidence, and an
    // operator reading the conversation is not debugging it until they are.
    const logs = String(e.stderr || '').trim();
    if (logs) {
      const out = el('pre', 'logs', logs);
      out.hidden = true;
      const toggle = el('button', 'logtoggle', 'logs');
      toggle.onclick = () => {
        out.hidden = !out.hidden;
        toggle.className = 'logtoggle' + (out.hidden ? '' : ' on');
      };
      n.append(toggle, out);
    }
    return n;
  }
  // Carried messages are marked by the style alone. Which session they came from
  // is said once, in the seeding event at the top, rather than on every bubble.
  const w = el('div', 'msg ' + bubbleClass(e) + (e.carried_from ? ' carried' : ''));
  const who = whoLine(e, messageTime(e.created_at));
  // The job's name is the only way back to the row that scheduled it.
  if (e.job_id && e.role === 'user') { who.style.cursor = 'pointer'; who.onclick = () => location.hash = '#jobs'; }
  // What the call behind an answer read from the cache, and who served it,
  // sits with the answer's time; a call that only ran tools says it in its run.
  const hit = e.role === 'assistant' && e.text ? callLine(e.usage) : '';
  if (hit) who.append(el('span', 'cachehit', hit));
  if (o.revert && e.role === 'user') {
    const back = el('button', 'revert', '↩️');
    back.type = 'button';
    back.title = 'Revert to before this message';
    back.setAttribute('aria-label', 'Revert to before this message');
    // A wake's speaker opens its job; the way back is not a way to the job.
    back.onclick = ev => { if (ev && ev.stopPropagation) ev.stopPropagation(); return confirmRevert(e); };
    who.append(back, forkFromControl(e));
  }
  w.append(who);
  if (e.reasoning && (e.text || !(e.tool_calls || []).length)) w.append(thoughtNode(e));
  if (e.text) w.append(bubble(e, o.files));
  if (o.calls !== false) w.append(...callNodes(e, o));
  return w;
}

// thoughtNode is what the model thought before it answered. It is folded: it is
// the model talking to itself, long, and rarely what the operator opened the
// conversation to read. It is not what the agent is sent back either.
function thoughtNode(e) {
  const d = el('details', 'thought');
  d.append(el('summary', null, 'Thinking'), el('div', 'thought-body', e.reasoning));
  return d;
}

// callNodes are a message's tool calls, each previewing what it asked for,
// and what the call to the model that made them hit in the provider's cache.
function callNodes(e, o) {
  const out = [];
  // Said with the answer when there is one; otherwise it leads the run.
  if (e.reasoning && !e.text && (e.tool_calls || []).length) out.push(thoughtNode(e));
  for (const c of (e.tool_calls || [])) {
    // A call previews what it asked for exactly as its result previews what came
    // back: half an exchange is not readable on its own.
    const n = el('div', 'tool');
    const head = el('div', 't', '→ ' + c.name);
    head.style.cursor = 'pointer';
    const hint = callPreview(c.arguments);
    const peek = hint ? el('span', 'peek', '  ·  ' + hint) : null;
    const pre = linkedText(el('pre'), callBody(c.arguments), o.files);
    const show = open => { pre.hidden = !open; if (peek) peek.hidden = open; };
    show(false);
    head.onclick = () => show(pre.hidden);
    if (peek) head.append(peek);
    n.append(head, pre);
    out.push(n);
  }
  const hit = e.role === 'assistant' && !e.text ? callLine(e.usage) : '';
  if (hit) out.push(el('div', 'cachehit', hit));
  return out;
}

// whoLine is the line above a message. The shape of a message already says
// who spoke, the operator's in a bubble and the agent's as prose, so the line
// names only a job's wake, which is neither; the others' names are kept for
// whoever hears the page rather than sees it. The name and the time are the
// message's heading, so a screen reader's headings step from one message to
// the next (webui.html, "Keyboard and screen reader"); what else the line
// carries is not part of it.
function whoLine(e, at) {
  const who = el('div', 'who');
  const said = el('h2', 'said');
  const name = speaker(e);
  said.append(el('span', bubbleClass(e) === 'job' ? 'name' : 'sr', name.charAt(0).toUpperCase() + name.slice(1)));
  if (at) said.append(el('span', 'sr', ', '), el('span', 'at', at));
  who.append(said);
  return who;
}

// promptEntry is the conversation's first entry and its largest: folded into
// one line saying how large it is, so a short conversation does not open on
// tool schemas, and open on a tap to its sections, each opening on its own.
function promptEntry(e) {
  const box = el('div', 'prompt');
  const total = (e.sections || []).reduce((a, s) => a + s.tokens, 0);
  const fold = (state.session ? state.session.id : state.arg) + ':' + e.seq;
  const head = el('button', 'prompt-line');
  head.type = 'button';
  const word = el('span', 'more');
  head.append(el('span', 'sum', 'Prompt · ' + total.toLocaleString() + ' tokens'), word);
  const secs = el('div', 'secs');
  const unfold = open => {
    secs.hidden = !open;
    word.textContent = open ? 'Hide' : 'Show';
    head.setAttribute('aria-expanded', String(open));
    box.className = 'prompt' + (open ? ' open' : '');
  };
  head.onclick = () => { const open = secs.hidden; state.promptOpen[fold] = open; unfold(open); };
  box.append(head, secs);
  unfold(!!state.promptOpen[fold]);
  for (const s of (e.sections || [])) {
    const sec = el('div', 'sec');
    const row = el('div', 'row');
    row.append(el('div', 'n', s.name.replace(/_/g, ' ')), el('div', 'tok', s.tokens.toLocaleString()));
    // Kept per conversation, so a section opened in one is not open in all.
    const key = (state.session ? state.session.id : '') + ':' + e.seq + ':' + s.name;
    const toggle = el('button');
    let body = null;
    // A section opens and closes where it is. Drawing the conversation again
    // to do it closed every tool result the reader had opened below.
    const show = open => {
      state.collapsed[key] = open;
      toggle.textContent = open ? 'collapse' : 'expand';
      if (open && !body) { body = el('pre'); body.append(sessionLinks(s.text)); sec.append(body); }
      if (!open && body) { body.remove(); body = null; }
    };
    toggle.onclick = () => show(!state.collapsed[key]);
    row.append(toggle);
    sec.append(row);
    show(!!state.collapsed[key]);
    secs.append(sec);
  }
  return box;
}

// Compacting on request folds the conversation now rather than at the threshold.
// The summary it writes is editable where it lands, in the transcript, rather
// than on a screen of its own.
//
// The request waits its turn behind any turn in progress, and the session says
// it is working until it is done; a refusal — nothing to fold yet — says why.
async function compactNow(id) {
  if (!confirm('Fold the older turns of this conversation into a summary? ' +
               'The newest turns are kept word for word. Nothing is deleted — what is folded stays on disk and stays searchable.')) return;
  try { await post('/sessions/' + id + '/compact', {}); }
  catch (e) { toast({ title: 'Not compacted', body: String(e.message) }); return; }
  if (state.session && state.session.id === id) await loadStatus();
}

// forkFromControl forks the conversation from before a message that started a
// turn, or before a revert: the conversation and its files as they were there,
// leaving this one as it is (ADR-082). It is offered only while the files from
// there are kept, which syncForkControls keeps true as turns add snapshots and
// the oldest go.
function forkFromControl(e) {
  const b = el('button', 'forkfrom', '🔀');
  b.type = 'button';
  const what = e.type === 'event' ? 'this revert' : 'this message';
  b.title = 'Fork from before ' + what;
  b.setAttribute('aria-label', 'Fork from before ' + what);
  b.forkSeq = e.seq;
  b.hidden = !filesKept(e.seq);
  b.onclick = ev => {
    if (ev && ev.stopPropagation) ev.stopPropagation();
    if (state.session) location.hash = '#fork/' + state.session.id + '/' + e.seq;
  };
  return b;
}

function filesKept(seq) {
  return !!(state.session && (state.session.snapshots || []).includes(seq));
}

function syncForkControls() {
  (function walk(n) {
    for (const c of (n && n.children) || []) {
      if (c.forkSeq != null) c.hidden = !filesKept(c.forkSeq);
      walk(c);
    }
  })($('transcript'));
}

// Reverting takes the conversation back to before a message that started a
// turn. It asks first, in a dialog, because what it takes back leaves the
// screen and the agent's reading of the conversation. It says what happens to
// the files: they go back to how they were before the message when that
// snapshot is kept (ADR-082), and stay as they are when it is not. Nothing is
// erased: the history and search still reach what is taken back, and the files
// it replaces are kept.
async function confirmRevert(e) {
  const s = state.session;
  if (!s) return;
  const id = s.id;
  const typed = !e.job_id;
  const d = openDialog('Revert to before this message?');
  if (state.working[id] != null) {
    d.body.append(el('p', null, 'The agent is working on this conversation. Stop the turn, or let it finish, then revert.'));
    return;
  }
  // Read now rather than trusted from the last reading: a turn since may
  // have let the oldest snapshot go.
  try { await loadStatus(); } catch (_) {}
  if (!state.session || state.session.id !== id || dialog !== d) return;
  const after = liveEntries(state.entries).filter(x => x.seq > e.seq);
  const n = after.length;
  const what = (typed ? 'Your message' : 'This wake') + ' from ' + messageTime(e.created_at);
  d.body.append(el('p', null, n
    ? `${what} and the ${n} entr${n === 1 ? 'y' : 'ies'} after it leave the conversation. The agent will no longer see them.`
    : `${what} leaves the conversation. The agent will no longer see it.`));
  if (after.some(x => x.type === 'compaction')) {
    d.body.append(el('p', null, 'A compaction written since is undone with them, and the turns it folded are sent in full again.'));
  }
  d.body.append(el('p', null, filesKept(e.seq)
    ? 'Files go back to how they were before this message. What they are now is kept: fork from the revert line to get it back.'
    : 'Files stay as they are: the ones from before this message are no longer kept.'));
  d.body.append(el('p', null, 'Not undone: jobs it created stay scheduled.'));
  if (typed) d.body.append(el('p', null, 'Your message goes back into the composer, to change and send again.'));
  d.body.append(el('p', 'note', 'Nothing is erased: the history and search still reach what is taken back.'));
  const cancel = el('button', 'btn', 'Cancel');
  cancel.onclick = () => closeDialog();
  const go = el('button', 'btn danger', 'Revert');
  go.onclick = async () => {
    // One press is one revert: a second, landing while the first is out, would
    // be refused as naming a message already taken back.
    if (go.disabled) return;
    go.disabled = true;
    try { await post('/sessions/' + id + '/revert', { seq: e.seq }); }
    catch (err) {
      closeDialog();
      toast({ title: 'Not reverted', body: String(err.message) });
      return;
    }
    closeDialog();
    // What is being typed is the operator's and is kept; Up still recalls the
    // message reverted.
    const ta = state.composer;
    if (typed && ta && !ta.value.trim() && state.session && state.session.id === id) {
      ta.value = e.text || '';
      if (ta.oninput) ta.oninput();
      if (hasKeyboard()) ta.focus({ preventScroll: true });
    }
    // The socket brings the revert to every page; this one reads it now
    // rather than waiting on a socket that may be down.
    catchUp();
  };
  d.foot.append(cancel, el('span', 'sp'), go);
}


// ---------- dialogs ----------

// A dialog is a choice that needs more room than the screen it is made on: the
// model catalogue, the environment. It slides over the page — up from the
// bottom on a phone, in from the right where there is room — and there is only
// ever one.
let dialog = null;

function openDialog(title) {
  closeDialog();
  const back = el('div', 'dialog-back');
  const box = el('div', 'dialog');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', title);
  const head = el('div', 'dialog-head');
  const close = el('button', 'icon dialog-close', '×');
  close.title = 'Close';
  close.setAttribute('aria-label', 'Close');
  close.onclick = () => closeDialog();
  head.append(el('div', 'dialog-title', title), close);
  const body = el('div', 'dialog-body');
  const foot = el('div', 'dialog-foot');
  box.append(head, body, foot);
  back.append(box);
  back.onclick = e => { if (e && e.target === back) closeDialog(); };
  document.body.append(back);
  dialog = { back, body, foot };
  // Drawn closed first and opened a frame later, so the slide has somewhere to
  // start from.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (dialog && dialog.back === back) back.className = 'dialog-back open';
  }));
  return dialog;
}

function closeDialog() {
  if (!dialog) return;
  const back = dialog.back;
  dialog = null;
  back.className = 'dialog-back';
  // Left in place long enough to slide back out.
  setTimeout(() => back.remove(), 300);
}
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (document.body.className === 'drawer') drawer(false, true);
  closeDialog();
});

function factList(m) {
  const w = el('div', 'facts');
  for (const [label, value] of modelFacts(m)) {
    const f = el('span', 'fact');
    f.append(el('span', null, label + ' '), el('b', null, value));
    w.append(f);
  }
  return w;
}

// loadModels fetches the catalogue every time a screen names a model. The page
// can stay open for days while the gateway's prices move, and the agent caches
// the catalogue itself, so asking again costs a local round trip and keeps what
// a screen says a model costs the same as what the dialog says.
async function loadModels() {
  const found = await api('/models').catch(() => null);
  if (found && found.length) state.models = found;
  return state.models || [];
}

// keepModels folds a search's answer into the catalogue the page holds, so a
// figure the dialog has just shown is the one every other screen shows too.
function keepModels(found) {
  const byID = new Map(found.map(m => [m.id, m]));
  state.models = (state.models || []).map(m => byID.get(m.id) || m);
}

const MODEL_SORTS = [['intelligence', 'Smartest'], ['price', 'Cheapest'], ['context', 'Largest context'], ['newest', 'Newest']];

// A row is a div acting as a button rather than a button, because it holds a
// link, and a link inside a button is not a link.
function modelRow(m, chosen, pick) {
  const row = el('div', 'model-row' + (chosen ? ' on' : ''));
  row.dataset.id = m.id;
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  const top = el('div', 'top');
  top.append(el('div', 'n', modelName(m)));
  if (chosen) top.append(el('span', 'tag on', 'chosen'));
  const link = el('a', 'openrouter', 'OpenRouter ↗');
  link.href = openRouterURL(m.id);
  link.target = '_blank';
  link.rel = 'noopener';
  link.title = 'Providers, uptime, and the full description, on OpenRouter';
  link.onclick = e => { if (e) e.stopPropagation(); };
  top.append(link);
  row.append(top, el('div', 's ident', m.id));
  if (m.description) row.append(el('div', 'desc', m.description));
  row.append(factList(m));
  row.onclick = pick;
  row.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } };
  return row;
}

// chooseModel opens the catalogue. It runs to hundreds of tool-calling models,
// so it is searched and sorted rather than scrolled. The model already chosen
// stays listed whatever the search says: searching never changes the choice,
// and only picking a row does.
async function chooseModel(current, pick) {
  const d = openDialog('Choose a model');
  const search = el('input', 'text');
  search.type = 'search';
  search.placeholder = 'search — provider, family, or version';
  const sorts = el('div', 'sorts');
  const note = el('p', 'note', '');
  const list = el('div', 'model-list');
  d.body.append(search, sorts, note, list);

  let models = state.models || [];
  let q = '';
  const draw = () => {
    sorts.innerHTML = '';
    for (const [key, label] of MODEL_SORTS) {
      const b = el('button', 'pill' + (state.modelSort === key ? ' on' : ''), label);
      b.onclick = () => { state.modelSort = key; draw(); };
      sorts.append(b);
    }
    list.innerHTML = '';
    const shown = sortModels(models, state.modelSort);
    if (current && !shown.some(m => m.id === current)) {
      shown.unshift((state.models || []).find(m => m.id === current) || { id: current });
    }
    for (const m of shown) list.append(modelRow(m, m.id === current, () => { closeDialog(); pick(m.id); }));
    if (models.length) note.textContent = `${models.length} model${models.length === 1 ? '' : 's'}` + (q ? ` match “${q}”` : ' support tool calling');
    else if (q) note.textContent = `No model matches “${q}”.`;
    else note.textContent = 'The model list is unavailable.';
  };

  // Each keystroke supersedes the one before it, so a slow answer to an earlier
  // query must not overwrite the list a later one already drew.
  let seq = 0;
  const load = async query => {
    const mine = ++seq;
    const found = await api('/models' + (query ? '?q=' + encodeURIComponent(query) : '')).catch(() => []) || [];
    if (mine !== seq) return;
    if (!query) state.models = found; else keepModels(found);
    models = found;
    q = query;
    draw();
  };
  let debounce = null;
  search.oninput = () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => load(search.value.trim()), 150);
  };
  if (models.length) draw();
  search.focus();
  await load('');
}

// envEditor edits a conversation's variables (ADR-068). A value is typed into a
// field that hides it and is never shown again, so what is listed is the names
// that are set, and replacing a value means typing it anew. apply is given each
// change as {NAME: value, or null to remove}; it answers with the names now set,
// or nothing to have them worked out here, and throws to refuse.
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
function secretInput(placeholder, said) {
  const i = el('input', 'text secret');
  i.type = 'password';
  i.autocomplete = 'off';
  i.placeholder = placeholder;
  i.setAttribute('aria-label', said);
  return i;
}
function envEditor(names, apply) {
  let held = (names || []).slice().sort();
  const box = el('div', 'envs');
  const change = async c => {
    let next;
    try { next = await apply(c); }
    catch (e) { toast({ title: 'Not saved', body: String(e.message) }); return; }
    if (!next) {
      const set = new Set(held);
      for (const [k, v] of Object.entries(c)) { if (v === null) set.delete(k); else set.add(k); }
      next = Array.from(set);
    }
    held = next.slice().sort();
    draw();
  };
  const draw = () => {
    box.innerHTML = '';
    for (const name of held) {
      const row = el('div', 'env-var');
      row.dataset.name = name;
      const plain = () => {
        row.innerHTML = '';
        const replace = el('button', 'act', 'replace');
        const remove = el('button', 'act', 'remove');
        replace.onclick = () => {
          row.innerHTML = '';
          const value = secretInput('new value', 'New value for ' + name);
          const save = el('button', 'btn', 'Save');
          const cancel = el('button', 'act', 'cancel');
          save.onclick = () => change({ [name]: value.value });
          cancel.onclick = plain;
          row.append(el('span', 'env-name', name), value, save, cancel);
          if (value.focus) value.focus();
        };
        remove.onclick = () => change({ [name]: null });
        row.append(el('span', 'env-name', name), el('span', 'env-held', 'value hidden'), replace, remove);
      };
      plain();
      box.append(row);
    }
    if (!held.length) box.append(el('div', 's', 'None.'));
    const add = el('div', 'env-add');
    const name = el('input', 'text env-new-name');
    name.placeholder = 'NAME';
    name.setAttribute('aria-label', 'Variable name');
    name.autocomplete = 'off';
    name.spellcheck = false;
    name.setAttribute('autocapitalize', 'characters');
    const value = secretInput('value', 'Variable value');
    const go = el('button', 'btn', 'Add');
    go.onclick = () => {
      const n = String(name.value || '').trim();
      if (!ENV_NAME.test(n)) {
        toast({ title: 'Not added', body: `${n || 'A blank'} is not a variable name: letters, digits, and _, not starting with a digit.` });
        return;
      }
      return change({ [n]: value.value });
    };
    add.append(name, value, go);
    box.append(add);
  };
  draw();
  return box;
}

// ---------- session configuration ----------

const VARIABLES_NOTE = 'What this conversation’s tools and checks receive as environment variables, such as a token ' +
  'for one repository. A value is hidden once it is entered and reaches no other conversation; a fork starts with a copy.';
const CONTEXT_NOTE = 'Past the first number, older turns are folded into a summary and the newest are kept word for ' +
  'word, up to the second. The second can be at most half the first.';
const PERSONA_NOTE = 'Who the agent is. Choosing one replaces the built-in persona entirely, working rules included. ' +
  'Write and edit them under More → Personas.';

// A screen that makes or describes a conversation is a few groups of one-line
// rows (webui.html, "Per-session details"). formGroup draws a group's heading
// and the line under it that says what its rows mean, and returns the box the
// rows go in.
function formGroup(v, heading, note) {
  const g = el('section', 'group');
  const rows = el('div', 'rows');
  if (heading) g.append(el('h2', null, heading));
  g.append(rows);
  if (note) g.append(el('p', 'note group-note', note));
  v.append(g);
  return rows;
}

// formRow is one row of a group: its label, then whatever it holds. A row that
// opens a choice is a button with a chevron at its end.
function formRow(rows, tag, cls, label) {
  const r = el(tag, 'item ' + cls);
  if (tag === 'button') r.type = 'button';
  r.append(el('span', 'l', label));
  rows.append(r);
  return r;
}
function chevron() {
  const c = el('span', 'chev', '›');
  c.setAttribute('aria-hidden', 'true');
  return c;
}

// describeChoice sums up a chosen set in the few words its row has room for:
// all of them, all but one or two, the few chosen, or how many of how many.
function describeChoice(on, names) {
  if (!names.length) return 'None available';
  const chosen = names.filter(n => on.includes(n));
  if (!chosen.length) return 'None';
  if (chosen.length === names.length) return 'All ' + names.length;
  const off = names.filter(n => !chosen.includes(n));
  if (off.length <= 2) return 'All but ' + off.join(', ');
  if (chosen.length <= 3) return chosen.join(', ');
  return chosen.length + ' of ' + names.length;
}

// pickRow is one tick or one choice in a sheet: its name, the first line of
// what it is, and whether it is chosen, which a screen reader hears as a box
// ticked or a choice made.
function pickRow(name, about, on, role, extra) {
  const p = el('button', 'pick' + (on ? ' on' : ''));
  p.type = 'button';
  p.dataset.name = name;
  p.setAttribute('role', role);
  p.setAttribute('aria-checked', String(on));
  const mark = el('span', 'mark', on ? '✓' : '');
  mark.setAttribute('aria-hidden', 'true');
  const t = el('span', 'pt');
  t.append(el('span', 'n', name));
  if (extra) t.append(el('span', 'off', extra));
  if (about) t.append(el('span', 'about', String(about).split('\n')[0]));
  p.append(mark, t);
  return p;
}

// contextFields are the two numbers that say when a conversation compacts,
// as two rows of the group they are drawn in.
function contextFields(rows, compactAt, keep) {
  const num = (cls, label, value) => {
    const r = formRow(rows, 'label', 'row-number', label);
    const i = el('input', 'text ' + cls);
    i.type = 'number'; i.min = '0'; i.step = '1000'; i.value = value == null ? '' : String(value);
    i.setAttribute('inputmode', 'numeric');
    r.append(i, el('span', 'unit', 'tokens'));
    return i;
  };
  return [num('compact-at', 'Fold older turns at', compactAt), num('keep-verbatim', 'Keep word for word', keep)];
}

// modelValue is what a row naming a model holds: its name, its identifier,
// and its figures as one wrapping row under them.
function modelValue(m) {
  const text = el('span', 'v');
  text.append(el('span', 'n', m.name ? modelName(m) : (m.id || 'Choose a model')));
  if (m.name) text.append(el('span', 's ident', m.id));
  text.append(factList(m));
  return text;
}

// configEditor renders a configuration and returns a reader for it. It does not
// save anything; what the caller does with it depends on whether the session has
// taken a turn, which is when model, tools, and skills stop being editable. It
// is drawn from several answers, and returns null, having drawn nothing more,
// once the screen it was drawing for has been replaced.
async function configEditor(v, current, gen = drawing, opts = {}) {
  const cfg = {
    model: current.model || null,
    enabled_tools: current.enabled_tools == null ? null : current.enabled_tools.slice(),
    enabled_skills: current.enabled_skills == null ? null : current.enabled_skills.slice(),
    persona: current.persona || '',
  };

  // Everything else that can be set about a conversation is set here too, so
  // nothing has to be set from its details afterwards. A fork starts from its
  // origin's; a new conversation from what /preferences says it would get, and
  // never from another conversation's variables.
  const rows = formGroup(v, 'This conversation',
    'The model, tools, skills and persona are fixed once it starts. Fork it later to change them.');
  const title = el('input', 'text start-title');
  title.value = opts.fork ? current.title || '' : '';
  title.placeholder = opts.fork ? 'The origin’s title' : 'Named from the first message';
  formRow(rows, 'label', 'row-title', 'Title').append(title);

  // The model is one row on the screen and a dialog to change it: the facts
  // that choose between hundreds of models do not fit in a select.
  const choice = formRow(rows, 'button', 'row-model model-choice stack', 'Model');
  const drawChoice = () => {
    choice.innerHTML = '';
    choice.append(el('span', 'l', 'Model'),
      modelValue((state.models || []).find(x => x.id === cfg.model) || { id: cfg.model || '' }), chevron());
  };
  // What else on this screen depends on the model, told when it changes.
  let onModel = () => {};
  choice.onclick = () => chooseModel(cfg.model, id => { cfg.model = id; drawChoice(); onModel(); });
  await loadModels();
  if (stale(gen)) return null;
  drawChoice();

  // A set nobody chose is the defaults: every tool, and every skill but those
  // that ship off. It stays unchosen (null) for as long as it matches them, so
  // a skill added to disk later still reaches conversations that never chose.
  // The row sums the set up; the ticks are a sheet below it.
  const picker = async (label, path, key) => {
    const data = await api(path);
    if (stale(gen)) return;
    const items = data.tools || data.skills;
    const names = items.map(x => x.name);
    const defaults = items.filter(x => x.default_enabled !== false).map(x => x.name);
    const settle = set => set.length === defaults.length && set.every(x => defaults.includes(x)) ? null : set;
    const chosen = () => (cfg[key] === null ? defaults : cfg[key]).slice();
    const row = formRow(rows, names.length ? 'button' : 'div', 'row-' + label.toLowerCase(), label);
    const value = el('span', 'v');
    row.append(value);
    const say = () => { value.textContent = describeChoice(chosen(), names); };
    say();
    if (!names.length) return;
    row.append(chevron());
    row.onclick = () => {
      const d = openDialog(label);
      const bar = el('div', 'sheet-bar');
      const all = el('button', 'act', 'All');
      const none = el('button', 'act', 'None');
      const list = el('div', 'picks');
      const draw = () => {
        list.innerHTML = '';
        for (const x of items) {
          const on = chosen().includes(x.name);
          const p = pickRow(x.name, x.description, on, 'checkbox',
            defaults.includes(x.name) ? '' : 'off unless chosen');
          p.onclick = () => {
            const cur = chosen();
            cfg[key] = settle(on ? cur.filter(n => n !== x.name) : cur.concat(x.name));
            draw(); say();
          };
          list.append(p);
        }
      };
      all.onclick = () => { cfg[key] = settle(names.slice()); draw(); say(); };
      none.onclick = () => { cfg[key] = settle([]); draw(); say(); };
      bar.append(all, none);
      d.body.append(bar, list);
      draw();
    };
  };
  await picker('Tools', '/tools', 'enabled_tools');
  if (stale(gen)) return null;
  await picker('Skills', '/skills', 'enabled_skills');
  if (stale(gen)) return null;

  // The persona is the opening section of the prompt, and choosing one replaces
  // the built-in whole. That is said where it is chosen rather than discovered
  // later, because a persona that leaves out the working rules is a different
  // agent and nothing downstream says why.
  const personas = ((await api('/personas').catch(() => null)) || {}).personas || [];
  if (stale(gen)) return null;
  const prow = formRow(rows, personas.length ? 'button' : 'div', 'row-persona', 'Persona');
  const pvalue = el('span', 'v', cfg.persona || 'default');
  prow.append(pvalue);
  if (personas.length) {
    prow.append(chevron());
    prow.onclick = () => {
      const d = openDialog('Persona');
      d.body.append(el('p', 'note', PERSONA_NOTE));
      const list = el('div', 'picks');
      for (const p of personas) {
        const b = pickRow(p.name, p.description, (cfg.persona || 'default') === p.name, 'radio');
        b.onclick = () => {
          cfg.persona = p.name === 'default' ? '' : p.name;
          pvalue.textContent = p.name;
          closeDialog();
        };
        list.append(b);
      }
      d.body.append(list);
    };
  }

  const envStart = opts.fork ? (current.env || []) : [];
  const envChange = {};
  formGroup(v, 'Variables', VARIABLES_NOTE).append(envEditor(envStart, async change => {
    for (const [k, val] of Object.entries(change)) {
      if (val === null && !envStart.includes(k)) delete envChange[k]; else envChange[k] = val;
    }
  }));

  const at = opts.fork ? current : (opts.defaults || {});
  const compactRows = formGroup(v, 'Compaction', CONTEXT_NOTE);
  const [compactAt, keep] = contextFields(compactRows, at.compact_at_tokens, at.keep_verbatim_tokens);
  const n = i => String(i.value || '').trim() === '' ? undefined : Number(i.value);

  // A new conversation says so when it would compact too late for its model.
  // Not a block: the number is the operator's, and a model whose size the
  // gateway does not report has nothing to be warned about.
  if (!opts.fork) {
    const warn = el('div', 'ctx-warn'); warn.hidden = true;
    compactRows.append(warn);
    const check = () => {
      const w = contextWarning((state.models || []).find(x => x.id === cfg.model), n(compactAt));
      warn.innerHTML = '';
      warn.hidden = !w;
      if (!w) return;
      const use = el('button', 'act', 'Use ' + w.suggest.toLocaleString());
      use.type = 'button';
      use.onclick = () => { compactAt.value = String(w.suggest); check(); };
      warn.append(el('span', null, w.text), use);
    };
    compactAt.oninput = check;
    onModel = check;
    check();
  }

  return () => Object.assign({}, cfg, {
    title: String(title.value || '').trim(),
    compact_at_tokens: n(compactAt),
    keep_verbatim_tokens: n(keep),
    env: envChange,
  });
}

// configFacts draws a configuration that cannot be changed, as rows of the
// group it is given. A conversation's is fixed for its life, so the screen
// that describes one names it in full, every tool and skill, with nothing to
// press: a different configuration is a different conversation, reached from
// Fork.
async function configFacts(rows, s, gen = drawing) {
  await loadModels();
  if (stale(gen)) return false;
  formRow(rows, 'div', 'row-model stack', 'Model')
    .append(modelValue((state.models || []).find(x => x.id === s.model) || { id: s.model || 'none' }));

  // A set nobody chose is the defaults, and the defaults live on disk rather
  // than on the session, so what the conversation actually runs with is only
  // known once they are fetched.
  const named = (label, list, cls = '') => {
    const value = el('span', 'v names');
    if (!list.length) value.append(el('span', 'none', 'None'));
    list.forEach((n, i) => value.append(i ? document.createTextNode(', ') : '', el('span', 'nm', n)));
    formRow(rows, 'div', 'row-' + label.toLowerCase() + cls, label).append(value);
  };
  const shown = async (label, path, chosen) => {
    const data = await api(path).catch(() => null) || {};
    if (stale(gen)) return;
    const items = data.tools || data.skills || [];
    named(label, chosen == null ? items.filter(x => x.default_enabled !== false).map(x => x.name) : chosen, ' stack');
  };
  await shown('Tools', '/tools', s.enabled_tools);
  if (stale(gen)) return false;
  await shown('Skills', '/skills', s.enabled_skills);
  if (stale(gen)) return false;
  named('Persona', [s.persona || 'default']);
  return true;
}

async function viewNew(v) {
  const gen = drawing;
  setHeader('New conversation', true);
  const recent = state.sessions[0] || (await api('/sessions').catch(() => []) || [])[0] || {};
  // Tools come from the most recent conversation, and skills from their
  // defaults: a skill ticked for that conversation says nothing about this one.
  // The model is the one last chosen, which the most recent conversation need
  // not be on.
  const prefs = await api('/preferences').catch(() => null) || {};
  if (stale(gen)) return;
  const read = await configEditor(v, Object.assign({}, recent, { model: prefs.model || recent.model, enabled_skills: null }), gen, { defaults: prefs });
  if (!read || stale(gen)) return;
  const start = el('button', 'btn primary', 'Start conversation');
  oneAtATime(start, 'Not started', 'Starting…', async () => {
    const s = await post('/sessions', read());
    location.hash = '#session/' + s.id;
  });
  const done = el('div', 'finish'); done.append(start);
  v.append(done);
}

// oneAtATime makes a button that creates something a single action. A tap that
// lands twice would otherwise create two, so the button stops offering while
// its request is out, and says what it is doing, since a disabled button looks
// like one that ignored the tap; a refusal says why, and offers it again.
function oneAtATime(button, refused, working, fn) {
  button.onclick = async () => {
    if (button.disabled) return;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = working;
    try { await fn(); }
    catch (e) {
      button.disabled = false;
      button.textContent = label;
      toast({ title: refused, body: String(e.message) });
    }
  };
}

// ---------- files ----------

// A session's files are its working directory: what its tools see, and what an
// upload lands in.
async function viewFiles(v) {
  const gen = drawing;
  const id = state.arg;
  setHeader('Files', true);
  v.append(el('p', 'note',
    'This conversation has a working directory of its own. Its tools run there, uploads land there, ' +
    'and a fork starts from a copy of it. Compacting does not touch it.'));

  const bar = el('div');
  const up = el('button', 'btn primary', 'Upload file');
  const file = el('input'); file.type = 'file'; file.multiple = true; file.hidden = true;
  up.onclick = () => file.click();
  file.onchange = async () => {
    for (const f of Array.from(file.files || [])) {
      up.textContent = 'uploading ' + f.name + '…';
      try {
        await uploadFile(id, f, p => { up.textContent = 'uploading ' + f.name + ' · ' + Math.round(p * 100) + '%'; });
      } catch (e) { toast({ title: 'Upload failed', body: f.name + ': ' + e.message }); }
    }
    file.value = '';
    render();
  };
  bar.append(up, file);
  v.append(bar);

  const entries = await api('/sessions/' + id + '/files');
  const files = entries.filter(f => !f.dir);
  const inFiles = files.reduce((n, f) => n + f.bytes, 0);
  const total = (await api('/sessions/' + id)).session.disk_bytes;
  if (stale(gen)) return;
  v.append(el('div', 'disk', `${fmtBytes(total)} on disk · ${files.length} file${files.length === 1 ? '' : 's'} of ${fmtBytes(inFiles)} · transcript ${fmtBytes(total - inFiles)}`));
  const root = fileTree(entries);
  if (!root.children.length) {
    v.append(blank('No files yet', 'What you upload here or attach to a message, and what the agent writes, is kept in this conversation’s folder and listed here.'));
    return;
  }

  // Which directories are folded outlives a redraw — an upload, a delete — so
  // it is kept per session. A large tree starts folded and a small one open;
  // what the operator toggles is kept as the difference from that.
  const fold = state.fileFolds[id] || (state.fileFolds[id] = { folded: entries.length > OPEN_TREE_MAX, flipped: new Set() });
  const isFolded = p => fold.folded !== fold.flipped.has(p);
  const tree = el('div', 'tree');
  const fileURL = p => sessionFileURL(id, p);
  const drafts = new Set(files.filter(f => /(^|\/)SKILL\.md$/.test(f.path)).map(f => f.path.replace(/\/?SKILL\.md$/, '')));
  const draw = () => {
    tree.innerHTML = '';
    const walk = (dir, depth) => {
      for (const n of dir.children) {
        const row = el('button', 'row-item' + (n.dir ? ' dir' : ''));
        row.dataset.depth = String(depth);
        row.style.paddingLeft = `calc(4px + ${depth} * 1.25rem)`;
        row.title = n.path;
        const m = el('div', 'm');
        if (n.dir) {
          const folded = isFolded(n.path);
          row.append(el('span', 'twisty', folded ? '▸' : '▾'));
          const holds = !n.children.length ? 'empty'
            : `${n.children.length} item${n.children.length === 1 ? '' : 's'} · ${fmtBytes(n.bytes)}`;
          m.append(el('div', 'n', n.name + '/'), el('div', 's', TOOL_FOLDERS[n.path] ? TOOL_FOLDERS[n.path] + ' · ' + holds : holds));
          row.append(m);
          // A folder holding SKILL.md is a skill the agent drafted, and is
          // installed from where it is.
          if (drafts.has(n.path)) {
            const inst = el('span', 'tag install', 'install as skill');
            inst.onclick = async e => { e.stopPropagation(); await installSkill(id, n.path); };
            row.append(inst);
          }
          row.onclick = () => {
            if (fold.flipped.has(n.path)) fold.flipped.delete(n.path); else fold.flipped.add(n.path);
            draw();
          };
          tree.append(row);
          if (!folded) walk(n, depth + 1);
          continue;
        }
        m.append(el('div', 'n', n.name), el('div', 's', `${fmtBytes(n.bytes)} · ${ago(n.modified_at)}`));
        row.append(m);
        // A file's delete sits under its row, as a conversation's does in
        // the list: a swipe uncovers it, a pointer finds it on hover.
        const wrap = el('div', 'row-wrap');
        const rm = el('button', 'row-del', 'Delete');
        rm.type = 'button';
        rm.setAttribute('aria-label', 'Delete ' + n.path);
        rm.onclick = async e => {
          if (e && e.stopPropagation) e.stopPropagation();
          if (!confirm('Delete ' + n.path + '?')) return;
          await del(fileURL(n.path));
          render();
        };
        wrap.append(row, rm);
        swipeable(wrap, row, () => window.open(fileURL(n.path), '_blank'));
        tree.append(wrap);
      }
    };
    walk(root, 0);
  };
  draw();
  v.append(tree);
}

// installSkill installs a skill the agent drafted in this conversation's
// directory as one of the operator's (ADR-071). Installing is the approval, so
// it does not replace a skill of the operator's without asking, by name; once
// installed, the skill opens, to be read.
async function installSkill(sessionId, path) {
  const send = replace => post('/skills/install', { session_id: sessionId, path, replace });
  let sk;
  try { sk = await send(false); }
  catch (e) {
    const taken = /already have a skill named "([^"]+)"/.exec(String(e.message));
    if (!taken) { toast({ title: 'Not installed', body: String(e.message) }); return; }
    if (!confirm('Replace your skill “' + taken[1] + '” with this draft? The version installed now is gone unless you kept a copy.')) return;
    try { sk = await send(true); }
    catch (e2) { toast({ title: 'Not installed', body: String(e2.message) }); return; }
  }
  location.hash = authoredPath('skills', sk.name);
}

// A tree with more entries than this opens with its directories folded, so a
// cloned repository does not bury everything beside it.
const OPEN_TREE_MAX = 100;

// TOOL_FOLDERS are the folders in a working directory that are the agent's
// rather than the conversation's: the home and the scratch space its tools are
// given (sandbox.go), each said for what it is.
const TOOL_FOLDERS = { '.home': 'the tools’ home folder', '.tmp': 'the tools’ scratch space' };

// fileTree turns the flat listing into nested directories. Within each one,
// directories come first by name, then files newest first, as the flat list
// had them. A directory's size is everything beneath it.
function fileTree(entries) {
  const root = { path: '', dir: true, children: [] };
  const dirs = new Map([['', root]]);
  const dirOf = p => {
    if (dirs.has(p)) return dirs.get(p);
    const i = p.lastIndexOf('/');
    const d = { path: p, name: p.slice(i + 1), dir: true, bytes: 0, children: [] };
    dirs.set(p, d);
    dirOf(i < 0 ? '' : p.slice(0, i)).children.push(d);
    return d;
  };
  for (const f of entries) {
    if (f.dir) { dirOf(f.path); continue; }
    const i = f.path.lastIndexOf('/');
    dirOf(i < 0 ? '' : f.path.slice(0, i)).children.push(Object.assign({ name: f.path.slice(i + 1) }, f));
  }
  const settle = d => {
    d.children.sort((a, b) => a.dir !== b.dir ? (a.dir ? -1 : 1)
      : a.dir ? a.name.localeCompare(b.name) : String(b.modified_at).localeCompare(String(a.modified_at)));
    d.bytes = 0;
    for (const c of d.children) d.bytes += c.dir ? settle(c) : c.bytes;
    return d.bytes;
  };
  settle(root);
  // The tools' own folders say nothing while they are empty, and come after
  // the conversation's own files once they hold something.
  const own = root.children.filter(c => c.dir && TOOL_FOLDERS[c.path]);
  root.children = root.children.filter(c => !own.includes(c)).concat(own.filter(c => c.children.length));
  return root;
}

// Forking is the same act as starting a conversation: choose the configuration,
// then create the session. The origin's settings are the starting point.
//
// A fork from a point — #fork/<id>/<seq> — copies only what came before it,
// and starts from the files as they were there (ADR-082).
async function viewFork(v) {
  const gen = drawing;
  const id = state.arg;
  const before = state.arg2 ? Number(state.arg2) : 0;
  const res = await api('/sessions/' + id);
  if (stale(gen)) return;
  setHeader('Fork', true);
  // The files are a snapshot, shared with this conversation until either
  // writes, so the copy is quick whatever it holds.
  const at = before ? (state.entries || []).find(x => x.seq === before && state.session && state.session.id === id) : null;
  const point = !before ? '' : at
    ? (at.type === 'event' ? 'the revert from ' : (at.job_id ? 'the wake from ' : 'your message from ')) + messageTime(at.created_at)
    : 'entry ' + before;
  v.append(el('p', 'note', before
    ? 'A fork from before ' + point + ' copies everything before it into a new session, with the files as they were then. ' +
      'This one stays as it is, stays active, and keeps its jobs. ' +
      'The fork\'s configuration is chosen here and fixed once it exists.'
    : 'A fork copies this whole conversation, and its files, into a new session. ' +
      'This one stays where it is, stays active, and keeps its jobs. ' +
      'The fork\'s configuration is chosen here and fixed once it exists.'));
  const read = await configEditor(v, res.session, gen, { fork: true });
  if (!read || stale(gen)) return;
  const go = el('button', 'btn primary', 'Create fork');
  oneAtATime(go, 'Not forked', 'Forking…', async () => {
    const body = read();
    if (before) body.before = before;
    const succ = await post('/sessions/' + id + '/fork', body);
    // A message the operator typed goes into the fork's composer, as a revert
    // puts it back into this one's.
    if (at && at.type === 'message' && !at.job_id && at.text) state.composeIn = { session: succ.id, text: at.text };
    location.hash = '#session/' + succ.id;
  });
  const done = el('div', 'finish'); done.append(go);
  v.append(done);
}

async function viewSettings(v) {
  const gen = drawing;
  const id = state.arg;
  const res = await api('/sessions/' + id);
  if (stale(gen)) return;
  const s = res.session;
  setHeader('Details', true);

  // What the conversation is comes first, and all of it but the title is
  // fixed for its life: a different configuration is a different
  // conversation, which Fork makes, leaving this one as it is.
  const about = formGroup(v, 'This conversation', 'The model, tools, skills and persona are fixed for its life. ' +
    'A different configuration is a different conversation, which Fork makes, leaving this one as it is.');

  // The title is the exception: nothing in the prompt reads it, so it can be
  // changed in place instead of by forking.
  const name = el('input', 'text');
  name.value = s.title || '';
  name.placeholder = 'What this conversation is about';
  name.setAttribute('aria-label', 'Title');
  const rename = el('button', 'btn', 'Rename');
  rename.onclick = async () => {
    const chosen = name.value.trim();
    // A conversation with no title is harder to find again than one with a
    // title that has gone stale, so a blank is not a rename.
    if (!chosen || chosen === (s.title || '')) return;
    try { await patch('/sessions/' + id, { title: chosen }); }
    catch (e) { toast({ title: 'Not renamed', body: String(e.message) }); return; }
    s.title = chosen;
    if (state.session && state.session.id === id) state.session.title = chosen;
    renderSidebar();
    toast({ title: 'Renamed', body: chosen });
  };
  formRow(about, 'div', 'row-title', 'Title').append(name, rename);
  if (!await configFacts(about, s, gen) || stale(gen)) return;

  // How the conversation is kept is not what it is: no prompt reads either
  // number, so they change here, for this conversation alone, at any time.
  const kept = formGroup(v, 'Compaction', CONTEXT_NOTE);
  const [compactAt, keep] = contextFields(kept, s.compact_at_tokens || 0, s.keep_verbatim_tokens || 0);
  const save = el('button', 'btn', 'Save');
  save.onclick = async () => {
    const chosen = { compact_at_tokens: Number(compactAt.value), keep_verbatim_tokens: Number(keep.value) };
    try { await patch('/sessions/' + id, chosen); }
    catch (e) { toast({ title: 'Not saved', body: String(e.message) }); return; }
    Object.assign(s, chosen);
    if (state.session && state.session.id === id) Object.assign(state.session, chosen);
    toast({ title: 'Saved', body: `compacts at ${chosen.compact_at_tokens.toLocaleString()} tokens, ` +
      `keeping ${chosen.keep_verbatim_tokens.toLocaleString()} word for word` });
  };
  const end = el('div', 'item row-save');
  end.append(save);
  kept.append(end);

  // Nor does any prompt read the variables: each change reaches the next tool
  // call, and the conversation records it by name.
  formGroup(v, 'Variables', VARIABLES_NOTE).append(envEditor(s.env, async change => {
    const r = await patch('/sessions/' + id, { env: change });
    return (r && r.env) || [];
  }));

  const keepOr = formGroup(v, 'Export or delete', 'The export is a zip of its transcript, its jobs and their logs, ' +
    'and its working directory, to keep or to import into another agent. Variables go by name; their values stay here.');
  const exp = formRow(keepOr, 'button', 'row-export', 'Export conversation');
  exp.append(el('span', 'v', 'zip'));
  exp.onclick = () => location.href = '/sessions/' + id + '/export';
  const d = formRow(keepOr, 'button', 'row-delete', 'Delete conversation');
  d.onclick = async () => { if (confirm('Delete this conversation, its transcript, and its jobs?')) { await del('/sessions/' + id); location.hash = '#sessions'; } };
}

// ---------- old panel links ----------

// panelLink is the link to a tool's screen in what the tool returned, if any:
// ask_operator's, in a conversation from before it went (ADR-092).
function panelLink(text) {
  const m = /#toolpanel\/[\w-]+\/[\w/-]+/.exec(String(text || ''));
  return m ? m[0] : '';
}

// viewToolPanel is where such a link leads now: nothing is loaded, and the
// conversation it came from is one tap away.
async function viewToolPanel(v) {
  setHeader('Ask', true);
  v.append(el('div', 'empty', 'Asks of this kind are no longer shown. The agent asks in its reply now, ' +
    'and a plugin\'s page opens from its own result.'));
  const m = /#toolpanel\/[\w-]+\/([^/]+)/.exec(String(location.hash || ''));
  if (m) {
    const back = el('a', 'link', 'Back to the conversation');
    back.href = '#session/' + m[1];
    v.append(back);
  }
}

// ---------- a bundle's page ----------

// appListener is the one listener for the page in the box, taken down when
// another screen is drawn so a page left behind is heard by nobody.
let appListener = null;
function dropAppListener() {
  if (appListener) window.removeEventListener('message', appListener);
  appListener = null;
}

// viewApp shows the page a bundle's tool brought (ADR-090), in a box with no
// network and no origin. What the page asks for goes through appHost, and
// what it sends to the conversation is said on this screen.
async function viewApp(v) {
  const gen = drawing;
  const sid = state.arg, seq = state.arg2;
  setHeader('Page', true);
  const app = await api('/sessions/' + sid + '/apps/' + seq);
  if (stale(gen)) return;
  setHeader(app.tool.name, true);
  const note = el('div', 'app-note');
  note.append('A page from ' + app.bundle + ', in a box. It cannot reach the network or this agent. It can call its own bundle’s tools and send a message to ');
  const back = el('a', null, 'this conversation');
  back.href = '#session/' + sid;
  note.append(back, '.');
  const sent = el('div', 'app-sent');
  const frame = el('iframe', 'app-frame');
  frame.setAttribute('sandbox', 'allow-scripts');
  const host = appHost({
    app,
    version: state.status && state.status.version,
    theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    send: m => { if (frame.contentWindow) frame.contentWindow.postMessage(m, '*'); },
    callTool: (name, args) => post('/sessions/' + sid + '/apps/' + seq + '/call', { name, arguments: args }),
    sendMessage: async text => {
      await post('/sessions/' + sid + '/messages', { text });
      sent.append(el('div', null, 'The page sent: ' + text));
    },
  });
  dropAppListener();
  appListener = e => { if (e.source === frame.contentWindow) host.receive(e.data); };
  window.addEventListener('message', appListener);
  frame.srcdoc = appFrameDoc(app.html);
  v.append(note, frame, sent);
}

// More (webui.html, "Panels") is a few groups of one-line rows, as a
// conversation's details are: the screens the rail has no room for, what this
// device does, and which build this is. The credit and the sandbox are on the
// rail beside every screen, so they are not said again here.
const MORE_LINKS = [
  ['personas', 'Personas', 'who the agent starts as'],
  ['metrics', 'Metrics', 'what gets used'],
];

async function viewPanels(v) {
  const gen = drawing;
  setHeader('More', true);
  const prefs = api('/preferences').catch(() => null);
  const version = api('/version').catch(() => null);
  const links = formGroup(v);
  for (const [hash, label, about] of MORE_LINKS) {
    const r = formRow(links, 'button', 'row-' + hash, label);
    r.dataset.go = hash;
    r.append(el('span', 'v', about), chevron());
    r.onclick = () => location.hash = '#' + hash;
  }
  const device = formGroup(v, 'This device');
  device.append(notifyControl());
  const chosen = await prefs;
  if (stale(gen)) return;
  if (chosen && chosen.accents) formRow(device, 'div', 'row-accent', 'Accent').append(accentControl(chosen));
  await versionSection(v, gen, version);
}

// Which build is answering, and what changed in it. The version is the commit
// the image was built from, so what is on screen is what a rollback names. Both
// are read once after an upgrade and never again, so they sit at the foot of
// More, and the changelog opens in a sheet only when it is asked for.
async function versionSection(v, gen = drawing, asked) {
  const info = await (asked || api('/version').catch(() => null));
  if (!info || stale(gen)) return;
  const rows = formGroup(v, 'This agent', info.changelog ? '' : 'No changelog shipped with this build.');
  const built = info.built_at ? ', built ' + ago(info.built_at) : '';
  formRow(rows, 'div', 'row-version', 'Version').append(el('span', 'v', (info.version || 'unknown') + built));
  if (!info.changelog) return;
  const newest = /^##\s+(.+)$/m.exec(info.changelog);
  const log = formRow(rows, 'button', 'row-changes', 'What changed');
  log.append(el('span', 'v', newest ? newest[1].trim() : ''), chevron());
  log.onclick = () => {
    const md = el('div', 'changelog md');
    md.innerHTML = renderMarkdown(info.changelog);
    openDialog('What changed').body.append(md);
  };
}

async function viewJobs(v) {
  const gen = drawing;
  setHeader('Jobs', true);
  const scope = state.arg ? '&session_id=' + state.arg : '';
  const jobs = await api('/jobs' + (state.arg ? '?session_id=' + state.arg : ''));
  if (stale(gen)) return;
  if (!jobs || !jobs.length) {
    v.append(blank('No jobs scheduled', 'Ask the agent ' + (state.arg ? 'here' : 'in a conversation') +
      ' to do something later, or again and again, and the job it schedules is listed here.'));
    return;
  }
  // A finished job is kept for its log, and a session that reminds every ten
  // minutes leaves one per reminder. Clearing them is offered only while there
  // are some, and says how many it will take.
  const finished = jobs.filter(j => j.status === 'done');
  if (finished.length) {
    const bar = el('div', 'toolbar');
    const clear = el('button', 'btn danger', `Delete ${finished.length} finished job${finished.length > 1 ? 's' : ''}`);
    clear.title = 'Deletes finished jobs and their run logs. Scheduled jobs are untouched.';
    clear.onclick = async () => {
      if (!confirm(`Delete ${finished.length} finished job${finished.length > 1 ? 's' : ''} and their run logs? Scheduled jobs are untouched.`)) return;
      try { await del('/jobs?status=done' + scope); }
      catch (e) { toast({ title: 'Nothing deleted', body: String(e.message) }); }
      render();
    };
    bar.append(clear);
    v.append(bar);
  }
  const grid = el('div', 'cards');
  v.append(grid);
  for (const j of jobs) {
    const row = el('div', 'row-item');
    const m = el('div', 'm');
    const name = el('div', 'n', j.prompt);
    name.title = j.prompt;
    m.append(name);
    m.append(el('span', 'tag ' + (j.status === 'done' ? '' : 'on'), j.status || 'scheduled'));
    // The job's own settings, as set. Nothing is derived and no category is
    // inferred — what you see is what the job is.
    const settings = el('dl', 'settings');
    const field = (k, val, cls) => { settings.append(el('dt', null, k), el('dd', cls || null, val)); };
    field('Schedule', j.schedule, 'code');
    field('Check', j.check || '—', j.check ? 'code' : null);
    field('After acting', j.after_acting);
    field('Next wake', j.status === 'done' ? '—' : until(j.next_run_at));
    m.append(settings);
    m.append(el('div', 's', `${j.run_count} runs` + (j.last_status ? ` · last ${j.last_status.replace(/_/g, ' ')}` : '')));
    // Nothing refuses a cadence, so the price sits on the row that sets one.
    const price = jobCost(j.estimate);
    if (price && j.status !== 'done') m.append(el('div', 's cost', price));

    // The log is what makes a job checkable without reading the conversation it
    // fires into, so it opens in place rather than on a screen of its own.
    const log = el('div', 'joblog'); log.hidden = true;
    const toggle = el('button', 'btn', 'Log');
    let loaded = false;
    toggle.onclick = async () => {
      log.hidden = !log.hidden;
      if (log.hidden || loaded) return;
      loaded = true;
      log.textContent = 'loading…';
      try { renderRuns(log, await api('/jobs/' + j.id + '/runs')); }
      catch (e) { log.textContent = String(e.message); }
    };
    const acts = el('div');
    const open = el('button', 'btn', 'Open conversation');
    open.onclick = () => location.hash = '#session/' + j.session_id;
    const rm = el('button', 'btn danger', 'Delete');
    rm.onclick = async () => { await del('/jobs/' + j.id); render(); };
    acts.append(toggle, open, rm);
    m.append(acts, log);
    row.append(m);
    grid.append(row);
  }
}

// renderRuns lists what a job has done, newest first: when it woke, what came
// of it, and what was said.
function renderRuns(into, runs) {
  into.innerHTML = '';
  if (!runs || !runs.length) { into.append(el('div', 's', 'This job has not run yet.')); return; }
  for (const r of runs) {
    const line = el('div', 'run ' + (r.outcome === 'failed' ? 'bad' : ''));
    const head = el('div', 'h');
    head.append(el('span', 'at', runTime(r.at)), el('span', 'kind', r.outcome));
    if (r.due_at && lateBy(r)) head.append(el('span', 'late', lateBy(r)));
    line.append(head);
    if (r.message) line.append(el('div', 'b', r.message));
    into.append(line);
  }
}


// What each skill, tool, and job has been used for, over a window. The agent
// counts it from the transcripts and job logs it already holds, so this screen
// only asks and lays out: the window's totals first, then what can be compared
// at a glance drawn as bars. The window is in the address, so going back
// returns to the one that was being read.
const METRIC_WINDOWS = [['7', '7 days'], ['30', '30 days'], ['all', 'All time']];

// What each ? on the Metrics screen says: the things its labels cannot.
const METRIC_TIPS = {
  source: 'Counted from the transcripts and job logs each time this screen opens; nothing is stored for it, so it cannot disagree with them. A deleted conversation takes its numbers with it, and what a fork copied is counted once, in the conversation it came from.',
  conversations: 'Conversations with at least one model call in the window. One created and never spoken in showed its model nothing, so it is not counted. Every “in how many conversations” below is out of these.',
  cost: 'What the model calls of every job’s wakes cost, from the prices the gateway reported. A check runs before the model and costs nothing, so a wake it skipped adds nothing.',
  failed: 'A call failed when its result said it did not succeed: the tool broke, or the model called it wrongly. The newest failure’s message, under the tool, usually tells which. Tap it to read all of it.',
  offered: 'A conversation is offered a skill when the skills index in its prompt listed it. The bar is how many of those conversations read it. A skill offered often and seldom read is one whose description isn’t doing its job.',
  wakes: 'Acted: the job woke and ran its prompt. Skipped: its check said not this time, before any model call, so it cost nothing. Failed: the wake went wrong; the job’s log says how. Tap a prompt to open the conversation it runs in.',
};

async function viewMetrics(v) {
  const gen = drawing;
  setHeader('Metrics', true);
  const win = METRIC_WINDOWS.some(([k]) => k === state.arg) ? state.arg : '30';
  const page = el('div', 'metrics');
  const bar = el('div', 'toolbar');
  const seg = el('div', 'mseg');
  for (const [key, label] of METRIC_WINDOWS) {
    const b = el('button', 'mwin' + (key === win ? ' on' : ''), label);
    b.onclick = () => location.hash = '#metrics' + (key === '30' ? '' : '/' + key);
    seg.append(b);
  }
  const since = el('span', 'msince');
  bar.append(seg, since);
  page.append(bar);
  v.append(page);
  const m = await api('/metrics?days=' + (win === 'all' ? 0 : win));
  if (stale(gen)) return;
  since.append(el('span', null, m.since ? 'since ' + new Date(m.since).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : 'everything stored'),
    help(METRIC_TIPS.source));
  const tools = m.tools || [], skills = m.skills || [], jobs = m.jobs || [];
  const sum = (xs, k) => xs.reduce((n, x) => n + (x[k] || 0), 0);
  const calls = sum(tools, 'calls'), failures = sum(tools, 'failures');
  const failedSub = el('span');
  if (failures) failedSub.append(el('span', 'x', `${count(failures)} failed`), el('span', null, ' · ' + share(failures, calls)));
  else failedSub.textContent = calls ? 'none failed' : 'none called';
  const tiles = el('div', 'mtiles');
  tiles.append(
    metricTile('Conversations', count(m.conversations || 0), 'with a model call', METRIC_TIPS.conversations),
    metricTile('Tool calls', count(calls), failedSub),
    metricTile('Skill reads', count(sum(skills, 'reads')), `${skills.filter(s => s.reads).length} of ${skills.length} skills read`),
    metricTile('Job cost', cents(sum(jobs, 'cost')), `${jobs.length} job${jobs.length === 1 ? '' : 's'} · ${count(sum(jobs, 'fired'))} acted`, METRIC_TIPS.cost));
  page.append(tiles);

  const legend = el('span', 'right');
  legend.append(el('span', 'mkey fine', 'succeeded'), el('span', 'mkey bad', 'failed'));
  page.append(metricHead('Tools', METRIC_TIPS.failed, legend));
  page.append(tools.length ? metricTools(tools) : el('div', 'empty', 'No tools loaded or called.'));
  page.append(metricHead('Skills', METRIC_TIPS.offered, el('span', 'right', 'read in, out of offered')));
  page.append(skills.length ? metricSkills(skills) : el('div', 'empty', 'No skills loaded or read.'));
  page.append(metricHead('Jobs', METRIC_TIPS.wakes, el('span', 'right', 'costliest first')));
  page.append(jobs.length ? metricJobs(jobs) : el('div', 'empty', 'No job woke in this window, and none is scheduled.'));
}

// A count is grouped the way the reader's locale writes it; money is to the
// cent, and a cost too small for a cent says so rather than reading as free.
const count = n => (n || 0).toLocaleString();
const cents = v => !v ? '$0' : v < 0.005 ? '<$0.01' : '$' + v.toFixed(2);
const share = (part, whole) => { const p = 100 * part / whole; return (p > 0 && p < 1 ? '<1' : Math.round(p)) + '%'; };
const lastUse = t => t ? ago(t).replace(/ ago$/, '') : 'never';
const times = n => n === 1 ? 'once' : n === 2 ? 'twice' : `${count(n)} times`;

function metricTile(label, value, sub, tip) {
  const t = el('div', 'tcard mtile');
  const k = el('div', 'mk');
  k.append(el('span', null, label));
  if (tip) k.append(help(tip));
  const s = el('div', 'ms');
  if (typeof sub === 'string') s.textContent = sub; else s.append(sub);
  t.append(k, el('div', 'mv', value), s);
  return t;
}

// metricHead is a section's heading, with its explanation and its key beside
// the title; a screen reader's list of headings names only the title.
function metricHead(title, tip, right) {
  const h = el('h2', 'msec');
  h.setAttribute('aria-label', title);
  h.append(el('span', null, title), help(tip), right);
  return h;
}

// metricName is an item's name, cut short rather than wrapped, with its whole
// self as the title, and marked when it is no longer loaded.
function metricName(name, loaded) {
  const n = el('div', 'mnm');
  const t = el('span', 't', name);
  t.title = name;
  n.append(t);
  if (!loaded) n.append(el('span', 'mchip', 'not loaded'));
  return n;
}

// Each tool's calls are a bar against the most-called tool, the failed share
// at its end in red, so a large tool's few failures and a small tool's many
// both show. The bar says its numbers on hover and on tap.
function metricTools(tools) {
  const most = Math.max(1, ...tools.map(t => t.calls || 0));
  const pct = n => +(100 * n / most).toFixed(1) + '%';
  const box = el('div', 'tcard mrows mtools');
  const hd = el('div', 'mhd');
  hd.append(el('span', null, 'tool'), el('span', 'mgap'), el('span', 'mnum', 'calls'), el('span', 'mnum', 'failed'), el('span', 'mnum', 'last'));
  box.append(hd);
  for (const t of tools) {
    const r = el('div', 'mrow' + (t.calls ? '' : ' idle'));
    const b = el('div', 'mbar');
    let mark = b;
    if (t.calls) {
      const fine = el('i');
      fine.style.width = pct(t.calls - t.failures);
      b.append(fine);
      if (t.failures) {
        const bad = el('i', 'b');
        bad.style.width = pct(t.failures);
        b.append(bad);
      }
      mark = help(`${t.name}: ${count(t.calls)} call${t.calls === 1 ? '' : 's'} in ${count(t.conversations)} conversation${t.conversations === 1 ? '' : 's'}. ` +
        (t.failures ? `${count(t.calls - t.failures)} succeeded, ${count(t.failures)} failed (${share(t.failures, t.calls)}).` : 'None failed.'), b);
    }
    const failed = el('div', 'mnum mfailed' + (t.failures ? '' : ' dim'));
    failed.append(el('span', null, t.calls ? count(t.failures) : '–'));
    if (t.failures) failed.append(el('span', 'mpc', share(t.failures, t.calls)));
    r.append(metricName(t.name, t.loaded), mark, el('div', 'mnum mcalls', count(t.calls)), failed, el('div', 'mnum dim mlast', lastUse(t.last_at)));
    if (t.last_error) {
      // One line until it is tapped: the whole message is often a paragraph.
      const why = el('div', 'mfail');
      const msg = el('span', 'm');
      msg.append(el('b', null, 'last failure'), el('span', null, t.last_error));
      why.append(msg);
      why.onclick = () => why.className = /\bopen\b/.test(why.className) ? 'mfail' : 'mfail open';
      r.append(why);
    }
    box.append(r);
  }
  return box;
}

// Each skill's bar is the conversations that read it out of those offered it:
// a skill offered often and seldom read has a description not doing its job.
function metricSkills(skills) {
  const box = el('div', 'tcard mrows mskills');
  const hd = el('div', 'mhd');
  hd.append(el('span', null, 'skill'), el('span', 'mgap'), el('span', 'mof', 'read in'), el('span', 'mnum', 'reads'), el('span', 'mnum', 'last'));
  box.append(hd);
  for (const s of skills) {
    const r = el('div', 'mrow' + (s.reads ? '' : ' idle'));
    const meter = el('div', 'mmeter');
    const fill = el('i');
    fill.style.width = (s.offered ? +(100 * s.conversations / s.offered).toFixed(1) : 0) + '%';
    meter.append(fill);
    const said = s.reads
      ? `${s.name} was read in ${count(s.conversations)} of the ${count(s.offered)} conversations offered it, ${times(s.reads)} in all.`
      : `${s.name} was offered in ${count(s.offered)} conversation${s.offered === 1 ? '' : 's'} and read in none.`;
    r.append(metricName(s.name, s.loaded), help(said + (s.loaded ? '' : ' It is no longer loaded, and keeps the uses it had.'), meter),
      el('div', 'mof', `${count(s.conversations)} of ${count(s.offered)}`), el('div', 'mnum mreads', count(s.reads)), el('div', 'mnum dim mlast', lastUse(s.last_at)));
    box.append(r);
  }
  return box;
}

// Each job is a card: the prompt is how a job is recognised, and opens the
// conversation it fires into; its wakes are counted by what they did.
function metricJobs(jobs) {
  const box = el('div', 'tcard mjobs');
  for (const j of jobs) {
    const woke = j.fired + j.skipped + j.failed;
    const c = el('div', 'mjob' + (woke ? '' : ' idle'));
    const p = el('button', 'mprompt', j.prompt);
    p.title = j.prompt;
    p.onclick = () => location.hash = '#session/' + j.session_id;
    const cost = el('div', 'mcost');
    cost.append(el('span', null, cents(j.cost)));
    if (j.fired > 1) cost.append(el('small', null, `${cents(j.cost / j.fired)} when it acts`));
    else if (j.fired === 1) cost.append(el('small', null, 'acted once'));
    const meta = el('div', 'mmeta');
    meta.append(el('span', 'mtag mono', j.schedule));
    if (j.check) {
      const t = el('span', 'mtag', 'checks first ');
      t.append(help('Runs before every wake, and only a zero exit lets the job act: `' + j.check + '`'));
      meta.append(t);
    }
    if (j.status === 'done') meta.append(el('span', 'mtag done', 'done'));
    meta.append(el('span', 'mtag conv', 'in ' + (j.session_title || j.session_id)));
    c.append(p, cost, meta);
    if (woke) {
      const w = el('div', 'mwakes');
      for (const [n, label] of [[j.fired, 'acted'], [j.skipped, 'skipped'], [j.failed, 'failed']]) {
        const x = el('div', 'mwake ' + label + (n ? '' : ' zero'));
        x.append(el('div', 'n', count(n)), el('div', 'l', label));
        w.append(x);
      }
      c.append(w);
    } else c.append(el('div', 'mquiet', 'Scheduled, and hasn’t woken in this window.'));
    box.append(c);
  }
  return box;
}

// The Plugins screen answers what a tool is to the model and what it is to the
// agent: how a call goes, the sandbox every tool program runs in, and for each
// tool what the model is sent beside what the agent uses to run it (ADR-067).
async function viewTools(v) {
  const gen = drawing;
  setHeader('Plugins', true);
  const [data, listed] = await Promise.all([api('/tools'), api('/plugins')]);
  if (stale(gen)) return;
  const tools = data.tools || [], plugins = (listed && listed.plugins) || [];
  // A bundle that did not load says so on its own card.
  const failures = (data.failures || []).filter(f => !plugins.some(p => p.name === f.dir));
  const page = el('div', 'tools');
  const add = el('button', 'btn primary pnew', 'Install a bundle');
  const addRemote = el('button', 'btn pnewremote', 'Add a server');
  const rl = el('button', 'btn', 'Reload from disk');
  rl.onclick = async () => { const r = await post('/tools/reload', {}); toast({ title: 'Reloaded', body: (r.loaded || []).join(', ') }); render(); };
  const count = el('span', 'tcount', `${tools.length} tools · ${tools.filter(t => t.builtin).length} built in`);
  if (failures.length) count.append(el('span', 'bad', ` · ${failures.length} didn’t load`));
  const bar = el('div', 'toolbar'); bar.append(add, addRemote, rl, count);
  // One form at a time: a bundle installed, or a server added.
  const installing = el('div', 'pinstalling');
  const openForm = form => { if (!installing.children.length) installing.append(form(() => installing.children[0].remove())); };
  add.onclick = () => openForm(pluginInstall);
  addRemote.onclick = () => openForm(pluginRemote);
  page.append(bar, installing, toolsHow());
  for (const f of failures) {
    const c = el('div', 'tcard fail');
    c.append(el('div', 'h', `tools/${f.dir} didn’t load`), el('div', 'r', f.reason));
    page.append(c);
  }
  if (data.sandbox) page.append(toolSandbox(data.sandbox));
  const mine = p => tools.filter(t => t.bundle === `${p.name} ${p.version}`);
  page.append(el('h2', 'tsec', 'Bundles and servers'));
  if (!plugins.length) page.append(el('div', 'empty', 'None yet. A bundle is a set of tools installed from a file; a server offers its tools at an address.'));
  for (const p of plugins) page.append(pluginCard(p, mine(p)));
  const rest = tools.filter(t => !t.bundle);
  for (const [title, list] of [['Built in', rest.filter(t => t.builtin)], ['Tools on disk', rest.filter(t => !t.builtin)]]) {
    if (!list.length) continue;
    page.append(el('h2', 'tsec', title));
    for (const t of list) page.append(toolCard(t));
  }
  v.append(page);
}

const PLUGIN_SOURCE = { image: 'ships with the agent', installed: 'installed', remote: 'remote server' };

// pluginFacts is what a bundle is, said the same way on its card and when it is
// looked at before being installed: its name and version, where it came from,
// what it reads beyond the sandbox, how long a call may take, and why it does
// not load if it does not.
function pluginFacts(p) {
  const box = el('div', 'pfacts');
  const head = el('div', 'phead');
  const name = el('span', 'pname');
  name.append(el('span', 'n', p.name), el('span', 'ver', p.version || ''));
  head.append(name);
  if (PLUGIN_SOURCE[p.source]) head.append(el('span', 'tchip ' + (p.source === 'image' ? 'builtin' : ''), PLUGIN_SOURCE[p.source]));
  // A remote server is named by its host alone: the rest of its address may
  // hold a key, and the agent does not serve it (ADR-095).
  if (p.host) {
    const where = el('span', 'tchip host', p.host);
    where.append(help(TOOL_TIPS.remote));
    head.append(where);
  }
  if (p.sign_in && p.sign_in.signed_in) head.append(el('span', 'tchip signed', 'signed in' + (p.sign_in.at ? ' at ' + p.sign_in.at : '')));
  if ((p.reads || []).length) head.append(el('span', 'tchip reads', 'reads ' + p.reads.join(' ')));
  head.append(el('span', 'meta', (p.timeout_seconds || 0) + ' s'));
  box.append(head);
  if (p.description) box.append(el('div', 'tdesc', p.description));
  if (p.failure) box.append(el('div', 'pfail', 'Not loaded: ' + p.failure));
  return box;
}

const settingName = c => c.title || c.key;

// pluginCard is one bundle: what it is, what it asks the operator for, and the
// tools it brings. A value is typed and saved and never shown again, because
// the agent never serves one.
function pluginCard(p, tools) {
  const card = el('section', 'tcard plugin');
  card.append(pluginFacts(p));
  const config = p.config || [];
  const change = async body => {
    try { await put(`/plugins/${p.name}/config`, body); render(); }
    catch (e) { toast({ title: 'Not saved', body: String(e.message) }); }
  };
  if ((p.needs || []).length) {
    const names = p.needs.map(k => settingName(config.find(c => c.key === k) || { key: k }));
    card.append(el('div', 'pneeds', `Needs ${names.join(', ')}. Its tools are not offered until ${names.length > 1 ? 'they are' : 'it is'} set.`));
  }
  if (p.sign_in) card.append(pluginSignIn(p));
  if (config.length) {
    const form = el('div', 'psettings');
    const inputs = [];
    for (const c of config) {
      const row = el('div', 'pset');
      const label = el('label', 'pl');
      label.append(el('span', 'k', settingName(c)), el('span', 'state ' + (c.set ? 'on' : ''), c.set ? 'set' : c.required ? 'not set · required' : 'not set'));
      const input = el('input', 'text pin');
      input.id = 'pset-' + p.name + '-' + c.key;
      label.htmlFor = input.id;
      input.type = c.sensitive ? 'password' : 'text';
      input.placeholder = c.set ? 'Type to replace it' : '';
      input.autocomplete = 'off';
      inputs.push([c.key, input]);
      row.append(label, input);
      if (c.set) {
        const clear = el('button', 'btn pclear', 'Clear');
        clear.onclick = () => change({ [c.key]: null });
        row.append(clear);
      }
      if (c.description) row.append(el('div', 'pd', c.description));
      form.append(row);
    }
    const save = el('button', 'btn primary psave', 'Save');
    save.onclick = () => {
      const body = {};
      for (const [key, input] of inputs) if (input.value) body[key] = input.value;
      if (Object.keys(body).length) return change(body);
    };
    form.append(save, el('span', 'pnote', 'Kept by the agent and never shown again.'));
    card.append(form);
  }
  if (p.resources) card.append(pluginResources(p));
  for (const t of tools) card.append(toolCard(t));
  if (p.source === 'installed' || p.source === 'remote') {
    const remove = el('button', 'btn danger premove', 'Remove');
    remove.onclick = async () => {
      if (!confirm(`Remove ${p.name}? Its tools go with it, and so does what you told it.`)) return;
      try { await del('/plugins/' + p.name); render(); }
      catch (e) { toast({ title: 'Not removed', body: String(e.message) }); }
    };
    card.append(remove);
  }
  return card;
}

// pluginInstall is the two steps of installing a bundle: look inside a file or
// an address, which installs nothing, then install what was looked at.
function pluginInstall(close) {
  const box = el('div', 'tcard pinstall');
  const file = el('input', 'pfile'); file.type = 'file'; file.accept = '.mcpb,.zip';
  const url = el('input', 'text purl'); url.type = 'url'; url.placeholder = 'or an https address';
  const look = el('button', 'btn primary plook', 'Look inside');
  const cancel = el('button', 'btn', 'Cancel');
  cancel.onclick = close;
  const from = el('div', 'pfrom'); from.append(file, url, look, cancel);
  const seen = el('div', 'pseen');
  box.append(el('div', 'lede', 'A bundle is a .mcpb file. Looking inside installs nothing.'), from, seen);
  // The archive goes twice, as a file or as the address it is at: once to be
  // looked at, once to be installed.
  const send = path => {
    const f = (file.files || [])[0];
    return f ? api(path, { method: 'POST', headers: { 'content-type': 'application/zip' }, body: f }) : post(path, { url: url.value.trim() });
  };
  look.onclick = async () => {
    seen.textContent = '';
    let p;
    try { p = await send('/plugins/inspect'); }
    catch (e) { seen.append(el('div', 'pfail', String(e.message))); return; }
    seen.append(pluginFacts(p));
    const list = (title, items) => {
      const row = el('div', 'kv');
      row.append(el('div', 'k', title), el('div', 'v', items.length ? items.join(', ') : 'nothing'));
      seen.append(row);
    };
    list('Tools', p.tools || []);
    list('Asks you for', (p.config || []).map(c => settingName(c) + (c.required ? ' (required)' : '')));
    if (p.failure) return;
    const go = el('button', 'btn primary pgo', `Install ${p.name} ${p.version}`);
    go.onclick = async () => {
      try { await send('/plugins?sha256=' + p.sha256); toast({ title: 'Installed', body: p.name }); render(); }
      catch (e) { toast({ title: 'Not installed', body: String(e.message) }); }
    };
    seen.append(go);
  };
  return box;
}

// pluginResources lists what a plugin's server offers to read (ADR-097), when
// asked: listing starts its server. A resource opens to its text, or to its
// type and size when it is not text, which the agent does not serve.
function pluginResources(p) {
  const box = el('div', 'presources');
  const open = el('button', 'btn presbtn', 'Resources');
  const list = el('div', 'preslist');
  box.append(open, list);
  open.onclick = async () => {
    list.textContent = '';
    let r;
    try { r = await api(`/plugins/${p.name}/resources`); }
    catch (e) { list.append(el('div', 'pfail', String(e.message))); return; }
    const res = r.resources || [], tpl = r.templates || [];
    if (!res.length && !tpl.length) list.append(el('div', 'pnote', 'It lists none.'));
    for (const x of res) {
      const row = el('div', 'pres');
      const head = el('button', 'presopen');
      head.type = 'button';
      head.append(el('code', 'u', x.uri), el('span', 'n', x.title || x.name));
      if (x.mime_type) head.append(el('span', 'm', x.mime_type));
      row.append(head);
      if (x.description) row.append(el('div', 'pd', x.description));
      head.onclick = async () => {
        const shown = row.querySelector ? row.querySelector('.presbody') : null;
        if (shown) { shown.remove(); return; }
        const body = el('div', 'presbody');
        row.append(body);
        let got;
        try { got = await api(`/plugins/${p.name}/resources/read?uri=${encodeURIComponent(x.uri)}`); }
        catch (e) { body.append(el('div', 'pfail', String(e.message))); return; }
        for (const c of got.contents || []) {
          if (c.text != null) body.append(el('pre', 'prestext', c.text));
          else body.append(el('div', 'pnote', `${fmtBytes(c.bytes)} of ${c.mime_type || 'a type not given'}, not text, so not shown here.`));
        }
      };
      list.append(row);
    }
    if (tpl.length) {
      const t = el('div', 'prestemplates');
      t.append(el('div', 'pnote', 'Templates: the agent fills in each {…} to read one.'));
      for (const x of tpl) {
        const row = el('div', 'prestpl');
        row.append(el('code', 'u', x.uri_template), el('span', 'n', ' ' + (x.title || x.name)));
        if (x.description) row.append(el('div', 'pd', x.description));
        t.append(row);
      }
      list.append(t);
    }
  };
  return box;
}

// pluginSignIn is the sign-in of a server that is signed in to (ADR-096):
// whether it is, and Sign in, which hands over the address to sign in at, to
// be followed in a tab of its own with its host named first. The screen draws
// itself again when the sign-in comes back.
function pluginSignIn(p) {
  const box = el('div', 'psign');
  const signed = p.sign_in.signed_in;
  if (!signed) box.append(el('div', 'pneeds psignin', 'Not signed in. Its tools are not offered until you sign in.'));
  const go = el('button', 'btn ' + (signed ? '' : 'primary ') + 'psigngo', signed ? 'Sign in again' : 'Sign in');
  const out = el('div', 'psignout');
  go.onclick = async () => {
    out.textContent = '';
    let r;
    try { r = await post(`/plugins/${p.name}/signin`, {}); }
    catch (e) { out.append(el('div', 'pfail', String(e.message))); return; }
    let host = r.url;
    try { host = new URL(r.url).host; } catch (_) { /* shown whole */ }
    const link = el('a', 'btn primary psignlink', 'Continue at ' + host);
    link.href = r.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
    out.append(link, el('div', 'pnote', 'Sign in there. This screen shows the result when you come back.'));
  };
  const bar = el('div', 'pfrom'); bar.append(go);
  box.append(bar, out, el('div', 'pnote predirect',
    `An app registered by hand needs the redirect address ${location.protocol}//${location.host}/oauth/callback.`));
  return box;
}

// pluginRemote adds a server at an https address, with the header it needs
// (an API key, most often). The agent asks the server what it offers before it
// adds it, and says why when it does not.
function pluginRemote(close) {
  const box = el('div', 'tcard pinstall premote');
  const input = (cls, type, placeholder, label) => {
    const i = el('input', 'text ' + cls); i.type = type; i.placeholder = placeholder; i.autocomplete = 'off';
    i.setAttribute('aria-label', label);
    return i;
  };
  const name = input('prname', 'text', 'Name, such as github', 'Name');
  const url = input('prurl', 'url', 'https address', 'Address');
  const hname = input('prhname', 'text', 'Header', 'Header name'); hname.value = 'Authorization';
  const hvalue = input('prhvalue', 'password', 'Its value, such as Bearer …', 'Header value');
  const go = el('button', 'btn primary pradd', 'Add');
  const cancel = el('button', 'btn', 'Cancel');
  cancel.onclick = close;
  const where = el('div', 'pfrom'); where.append(name, url);
  const header = el('div', 'pfrom'); header.append(hname, hvalue);
  const bar = el('div', 'pfrom'); bar.append(go, cancel);
  const seen = el('div', 'pseen');
  box.append(el('div', 'lede', 'A server that offers its tools at an https address. It is asked what it offers before it is added. The header is kept by the agent and never shown again. Leave the header empty for a server you sign in to.'),
    where, header, bar, seen);
  go.onclick = async () => {
    seen.textContent = '';
    const headers = {};
    if (hname.value.trim() && hvalue.value) headers[hname.value.trim()] = hvalue.value;
    try {
      await post('/plugins/remote', { name: name.value.trim(), url: url.value.trim(), headers });
      toast({ title: 'Added', body: name.value.trim() });
      render();
    } catch (e) { seen.append(el('div', 'pfail', String(e.message))); }
  };
  return box;
}

// A bundle tool's hints, as its card names them.
const TOOL_HINTS = { 'read-only': 'read-only', destructive: 'may delete', idempotent: 'safe to repeat', 'open-world': 'reaches outside' };

// What each ? on the Plugins screen says: the things its labels cannot.
const TOOL_TIPS = {
  sandbox: 'Landlock, a Linux kernel feature, limits what each tool program can touch. Every list here is an allow-list: anything not named is refused by the kernel, whatever the tool tries. Built-in tools run inside the agent and are not sandboxed.',
  readWrite: 'The only places a tool can change anything.',
  folder: 'The folder the tool runs in, one per conversation. Its temp folder and `HOME` are inside it too, so scratch files stay confined, and show on the Files screen.',
  read: 'A bundle’s own folder holds its server: readable by that server so it can start, writable by none, and closed to every other bundle. The rest is the system: the programs, libraries, and certificates a tool needs to start. `/proc` is left out because it would show the agent’s own environment, API key included; a bundle that needs it asks in its manifest.',
  devices: 'Files a program opens before any of its own code runs: a shell cannot redirect output without `/dev/null`. They are named one by one because granting `/dev` would grant every device.',
  network: 'Outgoing TCP to these ports only. Starting a server, and all UDP, are not restricted. This needs Linux 6.7 or later; on an older kernel this row says it is not enforced.',
  never: 'The API this screen uses. It can create a conversation holding a credential and send it a message, so a tool that reached it could hand itself any credential you have set.',
  model: 'Sent with every model call, in the standard OpenAI tools format: the name, this description, and the parameters as JSON Schema. The model knows nothing else about the tool, so a parameter without a description is only its type.',
  agent: 'What the tool’s bundle says about running it. The agent reads it to run the tool, and never sends it to the model.',
  timeout: 'The program is stopped after this, and the model is told the call failed.',
  reads: 'Paths this tool may read on top of what every tool gets.',
  hints: 'What the tool’s server says of it. The agent does not check it and decides nothing from it.',
  remote: 'This server runs at its own address, not here, so the sandbox does not reach it. Each call sends it the call’s arguments and the headers set below, and nothing else from the conversation. Only the host is shown, because the rest of an address can hold a key.',
};

// help is a ? beside a term the screen cannot explain in its label. It opens on
// hover with a pointer (the stylesheet) and on tap, which is all a phone has.
// One is open at a time, and a tap anywhere else or a scroll closes it. Given a
// mark, such as a bar, the mark is what is hovered or tapped instead of a ?.
let openHelp = null;
function help(text, mark) {
  const h = el('span', mark ? 'help on-mark' : 'help');
  const base = h.className;
  let q = mark;
  if (!q) {
    q = el('button', 'help-q', '?');
    q.type = 'button';
    q.setAttribute('aria-label', 'Explain');
  }
  h.append(q, rich('span', 'tip', text));
  h.onmouseover = () => placeHelp(h);
  h.close = () => h.className = base;
  q.onclick = e => {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    const was = openHelp === h;
    closeHelp();
    if (was) return;
    h.className = base + ' open';
    openHelp = h;
    placeHelp(h);
  };
  if (!help.wired) {
    help.wired = true;
    document.addEventListener('click', closeHelp);
    addEventListener('scroll', closeHelp, { passive: true, capture: true });
  }
  return h;
}

function closeHelp() {
  if (openHelp) openHelp.close();
  openHelp = null;
}

// placeHelp puts an explanation under its ?, or above it where there is no room
// below, and inside the screen, so one beside an edge is read whole rather than
// cut off.
function placeHelp(h) {
  const [q, tip] = h.children;
  if (!q.getBoundingClientRect || !document.documentElement) return;
  const b = q.getBoundingClientRect();
  const vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
  const w = tip.offsetWidth, ht = tip.offsetHeight;
  tip.style.left = Math.max(8, Math.min(b.left - 8, vw - w - 8)) + 'px';
  tip.style.top = (b.bottom + ht + 14 > vh ? b.top - ht - 6 : b.bottom + 6) + 'px';
}

// rich is text with its `code` marked the way the rest of the screen marks it.
function rich(tag, cls, text) {
  const n = el(tag, cls);
  String(text).split(/(`[^`]+`)/).forEach((part, i) => {
    if (part) n.append(i % 2 ? el('code', null, part.slice(1, -1)) : el('span', null, part));
  });
  return n;
}

const TOOL_HOW = [
  ['Offer', 'Every model call lists the tools: each one’s name, description, and parameters, in the standard OpenAI format. That is all the model knows about a tool.',
    '{"type": "function", "function": {"name": "web_search", "description": "Search the web…", "parameters": {…}}}'],
  ['Call', 'The model answers with a tool call instead of text: a name, and arguments as JSON.',
    '{"id": "call_7", "function": {"name": "web_search", "arguments": "{\\"query\\": \\"Go 1.25\\"}"}}'],
  ['Run', 'A built-in tool runs inside the agent. Any other comes from a bundle: the agent starts the bundle’s MCP server inside the sandbox below, sends it the call, and ends it when it answers or at its timeout.',
    'tools/call  {"name": "web_search", "arguments": {"query": "Go 1.25"}}\nresult      {"content": [{"type": "text", "text": "1. Go 1.25 Release Notes …"}]}'],
  ['Return', 'The answer is kept in the transcript and sent back to the model as a `tool` message. The model then answers, or calls another tool.'],
];

function toolsHow() {
  const d = el('details', 'tcard how');
  const s = el('summary');
  s.append(el('span', 'chev', '›'), el('span', 't', 'How a tool call works'), el('span', 's', 'four steps'));
  const ol = el('ol', 'steps');
  for (const [title, text, code] of TOOL_HOW) {
    const li = el('li', 'step');
    li.append(el('b', null, title), rich('span', 'd', text));
    if (code) li.append(el('pre', null, code));
    ol.append(li);
  }
  d.append(s, ol, rich('div', 'split', 'A tool has two parts. `name`, `description`, and `parameters` are what step 1 sends. How it is run, its timeout and what the sandbox adds for it, is its bundle’s to say and the agent’s to read; it is never sent to the model. What a bundle asks you for, such as a key, is set on its card above.'));
  return d;
}

// toolSandbox is the boundary every tool program runs in, said once: one
// folded line saying what enforces it, which opens to what a tool may read,
// write and connect to, as rows of plain text. Where either half is not
// enforced it opens unfolded and says so first, and then what it would be
// where it is.
function toolSandbox(s) {
  const box = el('details', 'tcard how sandbox');
  const whole = s.enforced && s.network_enforced;
  box.open = !whole;
  const line = el('summary');
  line.append(el('span', 'chev', '›'), el('span', 't', 'The sandbox'), el('span', 'tpill ' + (whole ? 'ok' : 'bad'),
    !s.enforced ? 'not enforced' : whole ? `${s.mechanism} · enforced` : `${s.mechanism} · network not enforced`));
  const card = el('div', 'tbox');
  box.append(line, card);
  card.append(s.enforced ? el('div', 'lede', 'Every tool program runs inside this. A tool’s card says what it adds.')
    : el('div', 'twarn', `Not enforced here (${s.reason || 'no sandbox'}): a tool can read and write anything the agent can. Where it is enforced, this applies:`));
  const row = (label, tip, cls) => {
    const r = el('div', 'kv');
    const k = el('div', 'k', label);
    k.append(help(tip));
    const v = el('div', 'v ' + cls);
    r.append(k, v);
    card.append(r);
    return v;
  };
  // A list of paths is text, its commas included, so it reads and copies as
  // one; a path is set in code and a description in the screen's own type.
  const paths = (v, list, tip) => list.forEach((p, i) => {
    const c = el('span', p.startsWith('/') ? 'path' : 'path plain', p);
    if (tip) c.append(help(tip));
    v.append(i ? document.createTextNode(', ') : '', c);
  });
  paths(row('Read & write', TOOL_TIPS.readWrite, 'paths'), s.read_write || [], TOOL_TIPS.folder);
  paths(row('Read only', TOOL_TIPS.read, 'paths'), s.read || []);
  paths(row('Devices', TOOL_TIPS.devices, 'paths'), s.files || []);
  const net = row('Network', TOOL_TIPS.network, 'ports');
  if (s.enforced && !s.network_enforced) {
    net.append(el('div', 'twarn', `Not enforced here (${s.network_reason || 'no network rules'}): a tool can connect to any port, yours included. Where it is enforced, this applies:`));
  }
  const port = (label, n, cls, tip) => {
    const c = el('div', 'port ' + (cls || ''));
    c.append(el('span', 'l', label), el('span', 'n', String(n)));
    if (tip) c.append(help(tip));
    net.append(c);
  };
  for (const [label, ports] of portGroups(s.ports || [])) port(label, ports.join(', '));
  if (s.operator_port) port('never your API', s.operator_port, 'never', TOOL_TIPS.never);
  card.append(el('div', 'refused', 'Anything not listed is refused by the kernel: other conversations’ folders, the transcripts, the skills, and the home folder.'));
  return box;
}

const PORT_GROUPS = [['ssh, git', [22, 9418]], ['DNS', [53]], ['web', [80, 443]],
  ['dev servers', [3000, 4000, 5000, 5173, 8000, 8080, 8443, 8888]], ['databases', [3306, 5432, 6379, 27017]]];

// portGroups sorts the ports a tool may open by what they are usually for.
function portGroups(left) {
  const out = [];
  for (const [label, known] of PORT_GROUPS) {
    const mine = left.filter(p => known.includes(p));
    if (mine.length) out.push([label, mine]);
  }
  const other = left.filter(p => !PORT_GROUPS.some(([, known]) => known.includes(p)));
  if (other.length) out.push(['other', other]);
  return out;
}

// toolCard is one tool, folded to a line that says only what is unusual about
// it. Opened, it shows what the model is sent apart from what the agent uses.
function toolCard(t) {
  const d = el('details', 'tcard tooldef');
  const props = (t.parameters && t.parameters.properties) || {};
  const bare = Object.keys(props).filter(k => !props[k].description);
  const a = t.agent || {};
  const name = el('div', 'tname');
  name.append(el('span', 'n', t.name));
  if (t.title) name.append(el('span', 'ttitle', t.title));
  if (t.builtin) name.append(el('span', 'tchip builtin', 'built in'));
  for (const h of t.hints || []) {
    const chip = el('span', 'tchip hint', TOOL_HINTS[h] || h);
    chip.title = TOOL_TIPS.hints;
    name.append(chip);
  }
  if (t.app) name.append(el('span', 'tchip', 'opens a page'));
  if (t.page_only) name.append(el('span', 'tchip', 'for its page only'));
  if ((a.reads || []).length) name.append(el('span', 'tchip reads', 'reads ' + a.reads.join(' ')));
  if (bare.length) name.append(el('span', 'tchip warn', `${bare.length} parameter${bare.length > 1 ? 's' : ''} undescribed`));
  const meta = el('div', 'meta', a.timeout_seconds ? a.timeout_seconds + ' s' : '');
  meta.append(el('span', 'chev', '›'));
  const s = el('summary', 'tsum');
  s.append(name, meta, el('div', 'tdesc', t.description));
  d.append(s, modelSees(t, props));
  d.append(t.builtin ? el('div', 'builtinnote', 'Runs inside the agent: no program, no sandbox, and no manifest file.')
    : t.bundle ? el('div', 'builtinnote', 'Served by its bundle’s server, started in the sandbox for each call. What it may read and how long it may take are the bundle’s.')
    : agentUses(a));
  d.append(toolJSON(t));
  return d;
}

function modelSees(t, props) {
  const sec = el('div', 'sect model-sees');
  const h = el('div', 'sh', 'What the model sees');
  h.append(help(TOOL_TIPS.model));
  sec.append(h, el('p', 'modeldesc', t.description));
  const req = (t.parameters && t.parameters.required) || [];
  const list = el('div', 'params');
  const names = Object.keys(props);
  if (!names.length) list.append(el('div', 'noparams', 'No parameters.'));
  for (const k of names) {
    const p = props[k], ty = typeOf(p);
    const type = el('span', 'pt', ty + ' · ');
    type.append(el('span', req.includes(k) ? 'req' : 'opt', req.includes(k) ? 'required' : 'optional'));
    const what = p.enum ? 'one of ' + p.enum.join(', ') : (/^[aeiou]/.test(ty) ? 'an ' : 'a ') + ty;
    const row = el('div', 'param');
    row.append(el('span', 'pn', k), type, p.description ? el('span', 'pd', p.description)
      : el('span', 'pd none', `No description. The model sees only that it is ${what}.`));
    list.append(row);
  }
  sec.append(list);
  return sec;
}

// typeOf is a parameter's JSON Schema type as a person would say it.
function typeOf(p) {
  let t = Array.isArray(p.type) ? p.type.join(' or ') : (p.type || 'any');
  if (t === 'array' && p.items && p.items.type) t = 'array of ' + p.items.type;
  if (p.enum) t += ' · one of ' + p.enum.join(', ');
  return t;
}

function agentUses(a) {
  const sec = el('div', 'sect agent-uses');
  const h = el('div', 'sh', 'What the agent uses');
  h.append(help(TOOL_TIPS.agent));
  const facts = el('div', 'tfacts');
  const fact = (label, tip, value, mono) => {
    const f = el('div', 'tfact');
    const k = el('div', 'k', label);
    k.append(help(tip));
    f.append(k, el('div', 'v' + (!value ? ' none' : mono ? ' mono' : ''), value || 'none'));
    facts.append(f);
  };
  fact('Timeout', TOOL_TIPS.timeout, a.timeout_seconds ? a.timeout_seconds + ' seconds' : '');
  fact('Extra reads', TOOL_TIPS.reads, (a.reads || []).join(' '), true);
  sec.append(h, facts);
  return sec;
}

// toolJSON shows the manifest, with the agent block set apart from the part the
// model is sent, and the entry the model is sent, as the agent sends it. The two
// share one place under their buttons, and one is open at a time.
function toolJSON(t) {
  const box = el('div', 'jsons');
  const btns = el('div', 'jbtns');
  box.append(btns);
  const views = [];
  const view = (label, cls, body, cap) => {
    const b = el('button', 'jb', label);
    b.type = 'button';
    const panel = el('div', 'jpanel ' + cls);
    panel.hidden = true;
    panel.append(body, rich('div', 'cap', cap));
    views.push([b, panel]);
    b.onclick = () => {
      const open = panel.hidden;
      for (const [ob, op] of views) {
        op.hidden = !(open && op === panel);
        ob.className = open && op === panel ? 'jb on' : 'jb';
      }
    };
    btns.append(b);
    box.append(panel);
  };
  if (!t.builtin && !t.bundle) {
    const std = JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }, null, 2);
    const pre = el('pre', 'json');
    pre.append(el('span', 'std', std.slice(0, -2) + ',\n'),
      el('span', 'ours', '  "agent": ' + JSON.stringify(t.agent || {}, null, 2).replace(/\n/g, '\n  ')),
      el('span', 'std', '\n}'));
    view('manifest.json', 'json-manifest', pre, 'The `agent` block, in colour, is this agent’s own and is never sent; the rest is the standard part the model is sent.');
  }
  view('Sent to the model', 'json-sent', el('pre', 'json', JSON.stringify(t.sent, null, 2)),
    'One entry of the request’s `tools` list, exactly as sent.');
  return box;
}

// A skill and a persona are the same thing on disk: a Markdown file with
// frontmatter that the operator writes. So they are listed, written, and deleted
// through one screen, and only the wording differs.
const AUTHORED = {
  skills: {
    path: '/skills', list: 'skills', one: 'skill',
    blurb: 'Prose that teaches the agent how to do one thing. Only the name and description reach the ' +
      'system prompt; the agent reads the body when it judges the skill relevant. A skill you add here ' +
      'is in the conversations started after it, not the ones already running.',
  },
  personas: {
    path: '/personas', list: 'personas', one: 'persona',
    blurb: 'The opening section of the system prompt. Choosing one for a conversation replaces the ' +
      'built-in persona whole — including its working rules about scheduling, unattended wakes, and ' +
      'what the agent cannot do — so write in the ones you want kept.',
  },
};

async function viewAuthored(v, kind) {
  const gen = drawing;
  const spec = AUTHORED[kind];
  const title = kind === 'skills' ? 'Skills' : 'Personas';
  // Each document, its editor, and a new one have an address of their own, so
  // the back button retraces them. A name holds no '+', so '+new' is never a
  // document.
  if (state.arg === '+new') return editAuthored(kind, null, gen);
  if (state.arg) {
    const name = decodeURIComponent(state.arg);
    return state.arg2 === 'edit' ? editAuthored(kind, name, gen) : showAuthored(kind, name, gen);
  }
  setHeader(title, true, [{ label: 'New ' + spec.one, fn: () => location.hash = '#' + kind + '/+new' }]);
  const data = await api(spec.path);
  if (stale(gen)) return;
  v.append(el('p', 'note', spec.blurb));
  const grid = el('div', 'cards');
  v.append(grid);
  for (const f of (data.failures || [])) {
    const row = el('div', 'row-item');
    const m = el('div', 'm');
    m.append(el('div', 'n', f.dir), el('div', 's', f.reason), el('span', 'tag bad', 'skipped'));
    row.append(m); grid.append(row);
  }
  const items = data[spec.list] || [];
  if (!items.length && !(data.failures || []).length) {
    v.append(blank('No ' + kind + ' yet', null, [{ label: 'New ' + spec.one, fn: () => location.hash = '#' + kind + '/+new' }]));
  }
  for (const s of items) {
    const row = el('button', 'row-item');
    const m = el('div', 'm');
    m.append(el('div', 'n', s.name), el('div', 's', s.description));
    const tags = el('div');
    if (!s.editable) tags.append(el('span', 'tag', 'ships with the agent'));
    if (s.files > 1) tags.append(el('span', 'tag on', s.files + ' files'));
    tags.append(el('span', 'tag', fmtBytes(s.bytes)));
    if (kind === 'skills' && s.default_enabled === false) tags.append(el('span', 'tag', 'off unless chosen'));
    m.append(tags);
    row.append(m);
    row.onclick = () => location.hash = '#' + kind + '/' + encodeURIComponent(s.name);
    grid.append(row);
  }
}

function viewSkills(v) { return viewAuthored(v, 'skills'); }
function viewPersonas(v) { return viewAuthored(v, 'personas'); }

// loadAuthored fetches one document, or says there is none and answers null.
// Opened and left before its answer came back, it draws nothing, not over the
// screen that replaced it and not its Delete in that header.
async function loadAuthored(kind, name, gen) {
  const spec = AUTHORED[kind];
  let doc;
  try { doc = await api(spec.path + '/' + encodeURIComponent(name)); }
  catch (e) {
    if (stale(gen)) return null;
    if (e.unanswered) throw e;
    setHeader(name, true);
    $('view').append(blank('There is no ' + spec.one + ' called ' + name, 'It may have been renamed or deleted.',
      [{ label: 'Back to ' + kind, fn: () => location.hash = '#' + kind }]));
    return null;
  }
  return stale(gen) ? null : doc;
}

// docFiles is a document as the files it is on disk: the main one first, then
// a skill's others in the order they sort.
function docFiles(doc) {
  // The blank line after the front matter is the file's, not the body's.
  const main = { path: doc.main || doc.name + '.md', body: String(doc.body || '').replace(/^\n+/, ''),
    source: doc.source || doc.body, main: true };
  return [main].concat((doc.files || []).map(f => ({ path: f.path, body: f.body, source: f.body })));
}

// utf8Bytes is how much room text takes on disk, which is what a size says.
const utf8Bytes = s => {
  let n = 0;
  for (const ch of String(s == null ? '' : s)) {
    const c = ch.codePointAt(0);
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
};

const authoredPath = (kind, name) => '#' + kind + '/' + encodeURIComponent(name);

// deleteAuthoredAction is the header's Delete for a document the operator wrote.
const deleteAuthoredAction = (kind, doc) => ({
  label: 'Delete', danger: true, fn: async () => {
    try { await del(AUTHORED[kind].path + '/' + encodeURIComponent(doc.name)); backToList(kind); }
    catch (e) { toast({ title: 'Not deleted', body: String(e.message) }); }
  }
});

// showAuthored opens one document to read. Its front matter is set apart at
// the top, because the description is the one part every conversation sees;
// below it, each file is a tab, rendered or as written.
async function showAuthored(kind, name, gen = drawing) {
  const spec = AUTHORED[kind];
  const doc = await loadAuthored(kind, name, gen);
  if (!doc) return;
  const v = $('view');
  v.innerHTML = '';
  setHeader(doc.name, true, doc.editable ? [
    { label: 'Edit', fn: () => location.hash = authoredPath(kind, doc.name) + '/edit' },
    deleteAuthoredAction(kind, doc),
  ] : null);
  const page = el('div', 'authored');
  v.append(page);
  if (!doc.editable) {
    page.append(el('p', 'note', 'This ' + spec.one + ' ships with the agent. It is read-only here; ' +
      'copy it under another name to write your own.'));
  }
  page.append(frontMatter(kind, doc));
  page.append(fileViewer(kind, doc, docFiles(doc)));
}

// frontMatter is the block every prompt or picker reads: the description, set
// large, and the fields beside it.
function frontMatter(kind, doc) {
  const box = el('div', 'fm');
  const lbl = el('div', 'lbl', 'Front matter');
  const tags = el('span', 'tags');
  tags.append(el('span', 'tag', doc.editable ? 'yours' : 'ships with the agent'));
  if (kind === 'skills') {
    tags.append(el('span', 'tag' + (doc.default_enabled !== false ? ' on' : ''),
      doc.default_enabled !== false ? 'on by default' : 'off unless chosen'));
  }
  lbl.append(tags);
  const desc = el('div', 'desc md');
  desc.innerHTML = renderMarkdown(doc.description);
  box.append(lbl, desc, el('p', 'why', kind === 'skills'
    ? 'The line every conversation’s prompt carries. The agent decides from it alone whether to open the rest.'
    : 'What you are shown when you choose a persona for a conversation.'));
  const fields = el('div', 'fields');
  const field = (k, val) => { const f = el('span', null, k); f.append(el('b', null, val)); fields.append(f); };
  field('name', doc.name);
  if (kind === 'skills') {
    field('default', doc.default_enabled !== false ? 'on' : 'off');
    field('files', String(1 + (doc.files || []).length));
  }
  field('size', fmtBytes(doc.bytes || utf8Bytes(doc.source || doc.body)));
  box.append(fields);
  return box;
}

// fileViewer shows a document's files one at a time: a tab each, and whether
// the open one is shown rendered or as its source.
function fileViewer(kind, doc, files) {
  const box = el('div', 'docfiles');
  const bar = el('div', 'filebar');
  const tabs = el('div', 'tabs');
  const seg = el('div', 'seg');
  const pane = el('div', 'file');
  bar.append(tabs, seg);
  box.append(bar, pane);
  let at = 0, raw = false;
  const draw = () => {
    tabs.innerHTML = '';
    files.forEach((f, i) => {
      const t = el('button', 'tab' + (i === at ? ' on' : ''), f.path);
      if (f.main) t.append(el('span', 'main', 'main'));
      t.onclick = () => { at = i; draw(); };
      tabs.append(t);
    });
    seg.innerHTML = '';
    for (const [label, on] of [['Rendered', false], ['Source', true]]) {
      const b = el('button', raw === on ? 'on' : '', label);
      b.onclick = () => { raw = on; draw(); };
      seg.append(b);
    }
    const f = files[at];
    pane.innerHTML = '';
    const info = el('p', 'fileinfo');
    if (kind === 'skills' && files.length > 1) {
      info.append(el('span', null, f.main
        ? 'What skill_read returns first, with the other files named after it.'
        : 'Read with skill_read, file “' + f.path + '”.'));
    }
    info.append(el('span', 'grow'), el('span', null, fmtBytes(utf8Bytes(f.main ? f.source : f.body))));
    pane.append(info, fileBody(f, raw));
  };
  draw();
  return box;
}

// fileBody draws one file. Markdown is rendered as the transcript renders it,
// a CSV as its table, and anything else as it was written. Its source shows a
// main file's front matter in the accent, as the same block as the one above.
function fileBody(f, raw) {
  if (raw) {
    const pre = el('pre', 'src');
    const lines = String(f.source).split('\n');
    let inFront = f.main && lines[0] === '---';
    lines.forEach((line, i) => {
      const fence = inFront && line === '---';
      pre.append(el('span', fence ? 'fence' : inFront ? 'fmline' : null, line + (i < lines.length - 1 ? '\n' : '')));
      if (fence && i > 0) inFront = false;
    });
    return pre;
  }
  if (f.main || /\.(md|markdown)$/i.test(f.path)) {
    const md = el('div', 'md');
    md.innerHTML = renderMarkdown(f.body, { soft: true });
    return md;
  }
  if (/\.csv$/i.test(f.path)) return csvTable(f.body);
  return el('pre', 'src', f.body);
}

// csvRows reads CSV as written by hand or by a spreadsheet: commas between
// fields, quotes around a field that holds one, and a doubled quote inside.
function csvRows(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  const src = String(text).replace(/\r\n?/g, '\n');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function csvTable(text) {
  const [head, ...rows] = csvRows(text);
  const box = el('div', 'md');
  const table = el('table');
  const tr = (cells, tag) => { const r = el('tr'); for (const c of cells) r.append(el(tag, null, c)); return r; };
  const thead = el('thead'); thead.append(tr(head || [], 'th'));
  const tbody = el('tbody'); for (const r of rows) tbody.append(tr(r, 'td'));
  table.append(thead, tbody);
  box.append(table);
  return box;
}

// editAuthored opens one document for writing, or a new one. What ships in the
// image is read-only: writing a copy would shadow the original until the next
// deployment brought it back, which is the one state nothing on screen could
// explain — so it opens to be read instead.
async function editAuthored(kind, name, gen = drawing) {
  const spec = AUTHORED[kind];
  let doc = null;
  if (name) {
    doc = await loadAuthored(kind, name, gen);
    if (!doc) return;
    if (!doc.editable) return showAuthored(kind, name, gen);
  }
  if (stale(gen)) return;
  const v = $('view');
  v.innerHTML = '';
  setHeader(doc ? doc.name : 'New ' + spec.one, true, doc ? [deleteAuthoredAction(kind, doc)] : null);
  const page = el('div', 'authored');
  v.append(page);

  const fm = el('div', 'fm');
  fm.append(el('div', 'lbl', 'Front matter'));
  fm.append(el('label', null, 'name'));
  const nameInput = el('input', 'text');
  nameInput.placeholder = 'one-word-name';
  if (doc) { nameInput.value = doc.name; nameInput.disabled = true; }
  fm.append(nameInput);

  fm.append(el('label', null, kind === 'skills' ? 'description — the line every prompt carries' : 'description'));
  // One line, which wraps rather than scrolls out of sight: a description says
  // when to use a skill, and that is a sentence, not a word.
  const desc = el('textarea', 'desc-in');
  desc.rows = 2;
  if (doc) desc.value = doc.description;
  const count = el('div', 'count');
  const counted = el('span');
  count.append(el('span', null, kind === 'skills'
    ? 'One line. Say when to use it before what is in it.'
    : 'One line, so you can tell them apart when you start a conversation.'), counted);
  const recount = () => { counted.textContent = desc.value.length + ' characters'; };
  desc.onkeydown = e => { if (e.key === 'Enter') e.preventDefault(); };
  desc.oninput = () => { desc.value = desc.value.replace(/[\r\n]+/g, ' '); recount(); };
  recount();
  fm.append(desc, count);

  let on = doc ? doc.default_enabled !== false : true;
  if (kind === 'skills') {
    fm.append(el('label', null, 'by default'));
    const toggle = el('button', 'pill' + (on ? ' on' : ''), on ? 'on by default' : 'off unless chosen');
    toggle.onclick = () => {
      on = !on;
      toggle.className = 'pill' + (on ? ' on' : '');
      toggle.textContent = on ? 'on by default' : 'off unless chosen';
    };
    fm.append(toggle);
  }
  page.append(fm);

  // The files being written: the main one, whose text is the body, then a
  // skill's others. Only the open one is on screen, so what was typed into it
  // is read back before anything else is drawn or saved.
  const files = doc ? docFiles(doc) : [{ path: kind === 'skills' ? 'SKILL.md' : 'body', body: '', main: true }];
  let at = 0, preview = false, typing = null;
  const keep = () => {
    if (!typing) return;
    files[at].body = typing.body.value;
    if (typing.path) files[at].path = typing.path.value;
  };
  const bar = el('div', 'filebar');
  const tabs = el('div', 'tabs');
  const seg = el('div', 'seg');
  const pane = el('div', 'file');
  bar.append(tabs, seg);
  page.append(bar, pane);
  const draw = () => {
    tabs.innerHTML = '';
    files.forEach((f, i) => {
      const t = el('button', 'tab' + (i === at ? ' on' : ''), f.path || 'new file');
      if (f.main) t.append(el('span', 'main', 'main'));
      t.onclick = () => { keep(); at = i; draw(); };
      tabs.append(t);
    });
    if (kind === 'skills') {
      const add = el('button', 'tab add', '+ File');
      add.onclick = () => { keep(); files.push({ path: '', body: '' }); at = files.length - 1; preview = false; draw(); };
      tabs.append(add);
    }
    seg.innerHTML = '';
    for (const [label, on] of [['Write', false], ['Preview', true]]) {
      const b = el('button', preview === on ? 'on' : '', label);
      b.onclick = () => { keep(); preview = on; draw(); };
      seg.append(b);
    }
    const f = files[at];
    pane.innerHTML = '';
    typing = null;
    if (preview) { pane.append(fileBody(f, false)); return; }
    let path = null;
    if (f.main) {
      pane.append(el('p', 'fileinfo', 'The main file. The front matter above is written at its top.'));
    } else {
      const row = el('div', 'pathrow');
      path = el('input');
      path.placeholder = 'notes.md';
      path.value = f.path;
      path.oninput = () => { f.path = path.value; tabs.children[at].textContent = path.value || 'new file'; };
      const remove = el('button', 'btn small danger', 'Remove file');
      remove.onclick = () => { files.splice(at, 1); at = 0; typing = null; draw(); };
      row.append(path, remove);
      pane.append(row);
    }
    const body = el('textarea', 'text');
    body.rows = 20;
    body.value = f.body;
    pane.append(body);
    typing = { body, path };
  };
  draw();

  const save = el('button', 'btn primary', 'Save');
  save.onclick = async () => {
    keep();
    const [main, ...rest] = files;
    const payload = { name: nameInput.value.trim(), description: desc.value.trim(), body: main.body };
    if (kind === 'skills') {
      payload.default_enabled = on;
      payload.files = rest.map(f => ({ path: f.path.trim(), body: f.body }));
    }
    try {
      if (doc) {
        await put(spec.path + '/' + encodeURIComponent(doc.name), payload);
        backToDoc(kind, doc.name);
      } else {
        await post(spec.path, payload);
        backToList(kind);
      }
    } catch (e) {
      toast({ title: 'Not saved', body: String(e.message) });
    }
  };
  const cancel = el('button', 'btn', 'Cancel');
  cancel.onclick = () => doc ? backToDoc(kind, doc.name) : backToList(kind);
  const done = el('div', 'finish'); done.append(cancel, save);
  page.append(done);
}

// backToDoc leaves an editor for the document it was editing, the same way
// backToList leaves for the list.
function backToDoc(kind, name) {
  const here = authoredPath(kind, name);
  if (state.from === here) history.back();
  else location.replace(here);
}

// backToList leaves an editor for its list: back, when the list is where the
// editor was opened from, and otherwise the list in the editor's place, so the
// history never holds the list twice or an editor for something just saved.
function backToList(kind) {
  const list = '#' + kind;
  if (state.from === list) history.back();
  else location.replace(list);
}

// Search reads the transcripts as they lie on disk, so what a compaction folded
// away is found here as well, and says so. Opened from a conversation it looks
// there first, and can widen to every conversation. A hit opens the history at
// the entry, because the conversation itself no longer draws a folded one.
async function viewSearch(v) {
  const gen = drawing;
  const here = state.arg || '';
  let scope = here;
  setHeader('Search', true, here ? [{ label: 'History', fn: () => location.hash = '#history/' + here }] : []);
  const inp = el('input', 'text'); inp.type = 'search';
  const out = el('div');
  let asked = 0;
  const run = async () => {
    // The agent reads a search as words, punctuation and all, so what was
    // typed is what is asked for.
    const q = inp.value.trim();
    const mine = ++asked;
    out.innerHTML = '';
    if (!q) { out.append(hint()); return; }
    let hits;
    try { hits = await api('/search?q=' + encodeURIComponent(q) + (scope ? '&session=' + encodeURIComponent(scope) : '')) || []; }
    catch (e) { if (mine === asked) out.append(failure(e, run, 'The search did not run')); return; }
    if (mine !== asked) return;
    if (!hits.length) {
      out.append(blank('No matches for “' + q + '”', 'Every word has to start a word in the same entry. Try fewer words' +
        (scope ? ', or search every conversation.' : '.')));
      return;
    }
    const grid = el('div', 'cards');
    for (const h of hits) grid.append(hitRow(h, !scope));
    out.append(grid);
  };
  if (here) {
    let title = 'This conversation';
    try { const res = await api('/sessions/' + here); title = res.session.title || title; } catch (e) {}
    if (stale(gen)) return;
    const mine = el('button', 'pill on', title);
    const all = el('button', 'pill', 'All conversations');
    const pick = (to, on, off) => { scope = to; on.className = 'pill on'; off.className = 'pill'; named(); run(); };
    mine.onclick = () => pick(here, mine, all);
    all.onclick = () => pick('', all, mine);
    const scopes = el('div', 'scopes');
    scopes.append(mine, all);
    v.append(scopes);
  }
  const placeholder = () => scope ? 'Search this conversation…' : 'Search every transcript…';
  // What the field searches is its name as well as its placeholder, since a
  // placeholder is gone once something is typed.
  const named = () => { inp.placeholder = placeholder(); inp.setAttribute('aria-label', scope ? 'Search this conversation' : 'Search every conversation'); };
  named();
  // Before anything is typed the screen says what a search looks for.
  const hint = () => blank(scope ? 'Search this conversation' : 'Search every conversation',
    'Each word you type finds the words that start with it, wherever they all stand in one entry.');
  out.append(hint());
  // Typing searches as it goes; Enter searches at once.
  let debounce = null;
  inp.oninput = () => { clearTimeout(debounce); debounce = setTimeout(run, 250); };
  inp.onchange = () => { clearTimeout(debounce); return run(); };
  v.append(inp, out);
  inp.focus();
}

// hitRow is one search result: who said it and when, the words around the
// match with the match marked, and whether the agent can still see it.
function hitRow(h, withTitle) {
  const row = el('button', 'row-item hit-row');
  const m = el('div', 'm');
  const who = h.type === 'compaction' ? 'summary' : h.role === 'tool' ? 'tool result' : h.role ? speaker(h) : (h.type || 'entry');
  m.append(el('div', 'n', (withTitle ? (h.title || h.session_id) + ' · ' : '') + who +
    (h.created_at ? ' · ' + ago(h.created_at) : '')));
  const snip = el('div', 's');
  for (const p of snippetParts(h.snippet)) snip.append(p.hit ? el('mark', 'match', p.text) : document.createTextNode(p.text));
  m.append(snip);
  if (h.reverted) m.append(el('span', 'tag', 'reverted · the agent no longer sees this'));
  else if (h.compacted) m.append(el('span', 'tag', 'compacted · the agent no longer sees this'));
  row.append(m);
  row.onclick = () => location.hash = '#history/' + h.session_id + '/' + h.seq;
  return row;
}

// ---------- history ----------

// The history is everything a conversation has stored, oldest first: folded
// turns and superseded summaries included. It is what a search hit opens into.
// What the agent no longer sees is dimmed, so it is never read as context, and
// nothing here can be edited or sent.
async function viewHistory(v) {
  const gen = drawing;
  const id = state.arg;
  const [res, entries] = await Promise.all([api('/sessions/' + id), api('/sessions/' + id + '/transcript')]);
  if (stale(gen)) return;
  const s = res.session;
  setHeader('History · ' + (s.title || 'Conversation'), true, [
    { label: 'Conversation', fn: () => location.hash = '#session/' + id },
    { label: 'Search', fn: () => location.hash = '#search/' + id },
  ]);
  // The summary in force is the newest a revert has not taken back.
  const covers = coveredThrough(liveEntries(entries));
  const gone = takenBack(entries);
  const dims = [covers && 'folded into a summary', gone.size && 'taken back by a revert'].filter(Boolean);
  v.append(el('p', 'note', dims.length
    ? 'Everything this conversation has stored, oldest first. Dimmed entries are ' + dims.join(' or ') + ': the agent no longer sees them.'
    : 'Everything this conversation has stored, oldest first. Nothing has been folded away yet.'));
  const target = state.arg2 ? Number(state.arg2) : null;
  const t = el('div', 'history');
  let hit = null;
  for (const e of entries) {
    const n = e.type === 'compaction' ? compactionEntry(e, { history: true }) : renderEntry(e);
    if (gone.has(e.seq) || (covers > 0 && e.seq <= covers && e.type !== 'prompt')) n.className += ' folded';
    if (e.seq === target) { n.className += ' hit'; hit = n; }
    t.append(n);
  }
  v.append(t);
  if (hit) requestAnimationFrame(() => hit.scrollIntoView && hit.scrollIntoView({ block: 'center' }));
}

// ---------- notifications ----------

// notifyControl is the row that states what this browser will do with a new
// message, and asks for permission when it can. A device that will never show
// one has to say so: silence and "working, nothing to report" look identical
// otherwise. Its state is one word beside its label; what that means, and
// what can be done about it, sit under them.
function notifyControl() {
  const row = el('div', 'item notify');
  const has = 'Notification' in window;
  const perm = has ? Notification.permission : '';
  const support = pushSupport(pushEnv());
  const head = (tone, word) => row.append(el('span', 'l', 'Notifications'), el('span', 'v ' + tone, word));
  const say = (text, cls) => row.append(el('p', 'about' + (cls ? ' ' + cls : ''), text));
  if (support === 'home-screen') {
    head('warn', 'Home screen only');
    say('On an iPhone or iPad, notifications work only in the home-screen app. Tap Share, then Add to Home Screen, open the agent from there, and turn them on here.');
    return row;
  }
  if (!has) {
    head('bad', 'Unavailable');
    say('This browser has no notification API here. It needs a secure origin — https, or localhost. The unread count on the session list is the only signal.');
    return row;
  }
  if (perm === 'denied') {
    head('bad', 'Blocked');
    say('Blocked for this site in the browser\'s own settings. Allow it there to turn notifications back on.');
    return row;
  }
  if (support === 'push' && state.push.device) {
    head('ok', 'Push');
    say('A message you have not read reaches this device ten seconds after it was written, even with the browser closed. One you read in that time, on any device, is not sent.');
    row.append(pushActions(), pushDevices());
    return row;
  }
  if (support !== 'push' && perm === 'granted') {
    head('ok', 'While open');
    say('This browser cannot be pushed to, so a banner shows only while it is open and you are not reading that conversation. Nothing reaches you once it is closed.');
    return row;
  }
  if (support === 'push' && perm === 'granted') {
    head('warn', 'While open');
    say('A banner shows while this browser is open. Turn on push to be told with it closed too.');
  } else {
    head('warn', 'Off');
    say('Not turned on for this device. Until they are, a new message only changes the unread count.');
  }
  if (state.push.error) say('Push could not be turned on: ' + state.push.error, 'bad');
  const b = el('button', 'btn primary', support === 'push' ? 'Turn on push notifications' : 'Enable notifications');
  b.onclick = async () => {
    b.disabled = true;
    try {
      // Asked first and directly from the tap: Safari refuses a request made
      // after anything else has been awaited.
      const granted = await Notification.requestPermission() === 'granted';
      if (granted && support === 'push') await subscribePush();
    } catch (e) { state.push.error = e.message || String(e); }
    render();
  };
  const acts = el('div', 'acts');
  acts.append(b);
  row.append(acts);
  return row;
}

// ---------- push ----------

// pushEnv is what pushSupport reads, taken from this browser.
function pushEnv() {
  return {
    hasServiceWorker: 'serviceWorker' in navigator,
    hasPushManager: 'PushManager' in window,
    hasNotification: 'Notification' in window,
    standalone: navigator.standalone
  };
}

// registerWorker installs the service worker wherever a browser has one, push
// or no push: it also answers the app opened on a device with no connection
// (webui.html, "Installation").
async function registerWorker() {
  if (!('serviceWorker' in navigator)) return;
  try { await navigator.serviceWorker.register('/sw.js'); } catch (e) {}
}

// startPush installs the service worker and listens for it, and registers a
// device that is already subscribed with the agent again: an agent whose
// state was reset learns of it, and a subscription made under a key the agent
// no longer holds is replaced.
async function startPush() {
  if (pushSupport(pushEnv()) !== 'push') return;
  navigator.serviceWorker.addEventListener('message', e => {
    if (e.data && 'open' in e.data) location.hash = e.data.open ? '#session/' + e.data.open : '#sessions';
  });
  try {
    await navigator.serviceWorker.register('/sw.js');
    if (Notification.permission !== 'granted') return;
    const reg = await navigator.serviceWorker.ready;
    if (await reg.pushManager.getSubscription()) await subscribePush();
  } catch (e) { state.push.error = e.message || String(e); }
  if (state.view === 'panels') render();
}

// subscribePush subscribes this device under the agent's key, keeping a
// subscription it already has under that key, and registers it.
async function subscribePush() {
  await navigator.serviceWorker.register('/sw.js');
  const reg = await navigator.serviceWorker.ready;
  const key = (await api('/push')).public_key;
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options && sub.options.applicationServerKey, key)) {
    await sub.unsubscribe();
    sub = null;
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
  const d = await post('/push/devices', sub.toJSON());
  state.push.device = d.id;
  state.push.error = '';
}

// pushActions are the test and the way out. The test reports what each push
// service answered, because a push that fails looks exactly like a quiet agent.
function pushActions() {
  const row = el('div', 'acts');
  const test = el('button', 'btn', 'Send a test');
  test.onclick = async () => {
    test.disabled = true;
    try { state.push.test = (await post('/push/test')).devices; }
    catch (e) { state.push.error = e.message || String(e); }
    render();
  };
  const off = el('button', 'btn danger', 'Turn off on this device');
  off.onclick = async () => {
    off.disabled = true;
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) await sub.unsubscribe();
      await del('/push/devices/' + state.push.device);
    } catch (e) {}
    state.push.device = '';
    state.push.test = null;
    render();
  };
  row.append(test, off);
  return row;
}

// pushDevices lists every registered device with what its push service last
// answered. One this device does not recognise can be forgotten from here.
function pushDevices() {
  const box = el('div', 'devices');
  const draw = list => {
    box.innerHTML = '';
    if (state.push.test) box.append(el('div', 's', 'Test sent to ' + state.push.test.length + (state.push.test.length === 1 ? ' device.' : ' devices.')));
    for (const d of list) {
      const mine = d.id === state.push.device;
      const l = deviceLine(d, mine);
      const row = el('div', 'device');
      const m = el('div');
      m.append(el('div', null, l.who), el('div', 's' + (l.bad ? ' bad' : ''), l.said));
      row.append(m);
      if (!mine) {
        const forget = el('button', 'btn danger', 'Forget');
        forget.onclick = async () => { try { await del('/push/devices/' + d.id); } catch (e) {} render(); };
        row.append(forget);
      }
      box.append(row);
    }
  };
  api('/push').then(r => draw(r.devices || [])).catch(() => {});
  return box;
}

// ---------- accent ----------

// The accent is the operator's choice, kept by the agent so every device draws
// the same one (webui.html, "Look"). The last one seen is kept on this device
// too, so a page opened again starts in it rather than in copper until the
// agent answers.
const ACCENT_NAMES = { copper: 'Copper', ink: 'Ink', plum: 'Plum', graphite: 'Graphite' };

function putAccent(name) {
  if (!name) return;
  document.documentElement.dataset.accent = name;
  try { localStorage.setItem('accent', name); } catch (e) {}
}
try { putAccent(localStorage.getItem('accent')); } catch (e) {}

async function readAccent() {
  try {
    const p = await api('/preferences');
    if (p && p.accent) putAccent(p.accent);
  } catch (e) {}
}

// accentControl offers the accents as a row of round swatches, each drawn in
// its own and named to a screen reader, the current one pressed and its name
// beside them. Choosing one keeps it in the agent first, so what the page
// shows is what the next device will.
function accentControl(prefs) {
  const box = el('div', 'swatches');
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', 'Accent colour');
  const draw = current => {
    box.textContent = '';
    box.append(el('span', 'v', ACCENT_NAMES[current] || current || ''));
    for (const name of prefs.accents) {
      const b = el('button', 'swatch');
      b.setAttribute('aria-label', ACCENT_NAMES[name] || name);
      b.title = ACCENT_NAMES[name] || name;
      b.dataset.accent = name;
      b.setAttribute('aria-pressed', String(name === current));
      b.onclick = async () => {
        if (name === current) return;
        try { await put('/preferences/accent', { accent: name }); }
        catch (e) { toast({ title: 'Accent not changed', body: String(e.message) }); return; }
        putAccent(name);
        draw(name);
      };
      box.append(b);
    }
  };
  draw(prefs.accent);
  return box;
}

// ---------- boot ----------

async function boot() {
  document.addEventListener('visibilitychange', onVisible);
  // The device's connection going is said at once; coming back, it is a page
  // coming back, over a socket that may never have noticed it was gone.
  window.addEventListener('offline', () => linked(false, true));
  window.addEventListener('online', () => { if (ws && ws.readyState === 1) linked(true); onVisible(); });
  connect();
  route();
  readStatus();
  readAccent();
  registerWorker();
  startPush();
}

// readStatus reads the agent's status — the breaker, the credit, the sandbox —
// into the banner and the foot of the rail. Not read, it leaves them as they
// were: the line across the top says the agent cannot be reached.
async function readStatus() {
  try {
    state.status = await api('/status');
    drawBreaker(state.status.breaker);
  } catch (e) {}
  renderSideFoot();
}

// drawBreaker puts a paused scheduler across the top of every screen
// (jobs.html, "Circuit breaker"): one line saying jobs are paused and why,
// which opens to the whole of it and what happens next. Told again, as on
// every status event, it stays as open as it was.
function drawBreaker(b) {
  const box = $('breaker');
  box.innerHTML = '';
  box.hidden = !(b && b.open);
  if (box.hidden) { state.breakerOpen = false; box.className = ''; return; }
  const head = el('button', 'why');
  head.type = 'button';
  head.append(el('b', null, 'Jobs are paused'), el('span', 'cause', breakerCause(b.reason)), chevron());
  const more = el('p', 'more', 'Paused ' + ago(b.opened_at) + '. One job is tried again every five minutes, ' +
    'and all of them resume when it succeeds.');
  const show = () => {
    head.setAttribute('aria-expanded', String(!!state.breakerOpen));
    more.hidden = !state.breakerOpen;
    box.className = state.breakerOpen ? 'open' : '';
  };
  head.onclick = () => { state.breakerOpen = !state.breakerOpen; show(); };
  show();
  box.append(head, more);
}

// breakerCause is what paused the scheduler, in words: the gateway's own
// message taken out of the JSON it came in, after who said it.
function breakerCause(reason) {
  const m = /^openrouter (\d{3}): ([\s\S]*)$/.exec(reason || '');
  if (!m) return reason || 'Jobs failed one after another.';
  let said = m[2].trim();
  try { const j = JSON.parse(said); said = (j.error && j.error.message) || j.message || said; } catch (e) {}
  return 'OpenRouter ' + m[1] + ': ' + said;
}
boot();
