'use strict';

// The shell is the part of the interface that is the same on every screen: a
// rail of conversations, a header that carries the current view's actions, and
// one pane between them, plus the panels that fill that pane. These drive the
// real functions in app.js, and the stylesheet rules that decide which shape the
// rail takes, because at what width the rail stops being a drawer is a
// requirement and not a detail.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const WEB = __dirname;

function node(tag) {
  const n = {
    tagName: tag, children: [], style: {}, hidden: false, className: '', id: '',
    title: '', type: '', value: '', parent: null, _text: '', _html: null, dataset: {},
    get textContent() { return this._text; },
    set textContent(v) { this._text = String(v); this._html = null; this.children = []; },
    set innerHTML(v) { this._html = String(v); this.children = []; },
    get innerHTML() { return this._html == null ? this._text : this._html; },
    append(...k) {
      for (const x of k) {
        if (!x) continue;
        if (x.tagName === '#fragment') { for (const c of x.children) { c.parent = this; this.children.push(c); } }
        else { x.parent = this; this.children.push(x); }
      }
    },
    appendChild(k) { k.parent = this; this.children.push(k); return k; },
    querySelector(sel) { return find(this, sel.replace(/^\./, '')); },
    insertAdjacentHTML(where, html) { this._html = (this._html == null ? '' : this._html) + String(html); },
    setAttribute(k, v) { (this._attrs = this._attrs || {})[k] = String(v); },
    getAttribute(k) { return (this._attrs || {})[k] ?? null; },
    focus(o) { this._focused = o || {}; }, addEventListener() {},
    scrollIntoView(o) { this._scrolledInto = o || {}; },
    remove() {
      if (!this.parent) return;
      this.parent.children = this.parent.children.filter(c => c !== this);
      this.parent = null;
    },
    before(x) {
      if (!this.parent) return;
      const kids = this.parent.children;
      x.parent = this.parent;
      kids.splice(kids.indexOf(this), 0, x);
    },
    replaceWith(x) {
      if (!this.parent) return;
      const kids = this.parent.children;
      kids[kids.indexOf(this)] = x;
      x.parent = this.parent;
      this.parent = null;
    },
    scrollHeight: 0, scrollTop: 0, clientHeight: 0
  };
  return n;
}

function find(n, cls) {
  for (const c of n.children || []) {
    if (String(c.className || '').split(/\s+/).includes(cls)) return c;
    const deeper = find(c, cls);
    if (deeper) return deeper;
  }
  return null;
}

function findAll(n, cls, out) {
  out = out || [];
  for (const c of n.children || []) {
    if (String(c.className || '').split(/\s+/).includes(cls)) out.push(c);
    findAll(c, cls, out);
  }
  return out;
}

const session = over => Object.assign({
  id: 'S1', title: 'Greenhouse sensors', model: 'x/y', entry_count: 3,
  context_used: 10, compact_at_tokens: 40000, cost: 0, disk_bytes: 0,
  last_active_at: new Date().toISOString(), unread: 0
}, over);

// load boots app.js against a DOM small enough to read, with the pages the rail
// asks for served from `routes`.
function load(routes) {
  const ids = {};
  const ctx = {
    console, clearTimeout, requestAnimationFrame: f => f(),
    // A toast lingers for seconds; unref'd, its timer still fires while a test
    // waits and no longer holds the process open after the last one.
    setTimeout: (f, ms) => { const h = setTimeout(f, ms); if (h && h.unref) h.unref(); return h; },
    // A ticking clock would keep the test process alive; a test that needs the
    // tick calls the view again instead.
    setInterval: () => 0, clearInterval: () => {},
    document: {
      createElement: node, createTextNode: t => ({ text: t, textContent: t }),
      createDocumentFragment: () => node('#fragment'),
      getElementById: id => ids[id] || (ids[id] = node('div')),
      body: node('body'), documentElement: node('html'), addEventListener() {}, hidden: false
    },
    location: {
      hash: '', protocol: 'http:', host: 'x',
      replace(h) { (ctx._replaced = ctx._replaced || []).push(h); this.hash = h; },
      reload() { ctx._reloads = (ctx._reloads || 0) + 1; }
    },
    history: { length: 1 },
    navigator: {},
    fetch: async (p, opts) => {
      const method = (opts || {}).method || 'GET';
      (ctx._calls = ctx._calls || []).push({ path: p, method, body: (opts || {}).body });
      // The password in front of the agent has lapsed: the proxy refuses
      // everything before the agent sees it.
      if (ctx._signedOut) return { ok: false, status: 401, text: async () => '401 Unauthorized' };
      const body = (routes || {})[p];
      if (method !== 'GET') {
        // A write answers with nothing unless the test gave it a reply, keyed
        // by method and path: creating a session has to name the one created.
        const reply = (routes || {})[method + ' ' + p];
        if (reply == null) return { ok: true, status: 204, text: async () => '' };
        // A reply with a status of its own is the agent refusing the write.
        if (reply._status) return { ok: false, status: reply._status, text: async () => JSON.stringify({ error: reply.error }) };
        return { ok: true, status: 201, text: async () => JSON.stringify(reply) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify(body == null ? [] : body) };
    },
    confirm: () => ctx._confirm !== false,
    WebSocket: function () { return {}; },
    // An upload is the one request that reports its progress, which fetch
    // cannot, so it goes by XMLHttpRequest. Each one waits here for the test to
    // move it along, answer it, or drop it.
    FormData: function () { this.parts = []; this.append = (k, v) => this.parts.push([k, v]); },
    XMLHttpRequest: function () {
      const x = this;
      x.upload = {};
      x.open = (method, url) => { x.method = method; x.url = url; };
      x.send = body => { x.body = body; (ctx._xhrs = ctx._xhrs || []).push(x); };
      x.progress = (loaded, total) => x.upload.onprogress({ lengthComputable: true, loaded, total });
      x.respond = (status, body) => {
        x.status = status; x.responseText = typeof body === 'string' ? body : JSON.stringify(body);
        x.onload();
      };
      x.drop = () => x.onerror();
    }
  };
  ctx.Notification = function () {};
  ctx.Notification.permission = 'default';
  ctx.addEventListener = () => {};
  ctx.matchMedia = q => ({ matches: /pointer: fine/.test(q) });
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['markdown.js', 'transcript.js', 'notify.js', 'models.js', 'apphost.js', 'app.js']) {
    let src = fs.readFileSync(path.join(WEB, f), 'utf8');
    if (f === 'app.js') src = src.replace(/^boot\(\);$/m, '');
    vm.runInContext(src, ctx, { filename: f });
  }
  ctx._id = id => ids[id] || (ids[id] = node('div'));
  return ctx;
}

// ---------- the rail ----------

// A conversation is kept or deleted; there is no third state to sort it into,
// so the rail is one list, newest activity first, and nothing on it is set
// apart as archived.
test('the rail lists every conversation, newest activity first', async () => {
  const ctx = load({
    '/sessions': [
      session({ id: 'A', title: 'Old', last_active_at: '2026-09-01T00:00:00Z' }),
      session({ id: 'B', title: 'Newest', last_active_at: '2026-09-06T00:00:00Z' }),
      session({ id: 'C', title: 'Newer', last_active_at: '2026-09-05T00:00:00Z' }),
    ].map(s => { delete s.status; return s; })
  });
  vm.runInContext("state.view = 'jobs';", ctx);
  await ctx.renderSidebar();
  const rows = findAll(ctx._id('side-list'), 'side-item');
  assert.deepStrictEqual(rows.map(r => find(r, 'n').textContent), ['Newest', 'Newer', 'Old']);
  for (const r of rows) {
    assert.ok(!String(r.className).split(/\s+/).includes('arch'), 'a conversation is set apart as archived');
    assert.doesNotMatch(textOf(r), /archived/, 'a conversation is labelled archived');
  }
});

test('the conversation list is one list, with no archived section', async () => {
  const ctx = load({
    '/sessions': [session({ id: 'A', title: 'One' }), session({ id: 'B', title: 'Two' })].map(s => { delete s.status; return s; })
  });
  const v = ctx._id('view');
  await ctx.viewSessions(v);
  assert.strictEqual(findAll(v, 'row-item').length, 2, 'not every conversation is listed');
  assert.doesNotMatch(textOf(v), /archived/i, 'the list still has an archived section');
});

// The rail is on screen while a conversation is, so it has to say which of its
// rows is the one being read.
test('the rail marks the conversation on screen', async () => {
  const ctx = load({ '/sessions': [session({ id: 'A', title: 'One' }), session({ id: 'B', title: 'Two' })] });
  vm.runInContext("state.view = 'session'; state.arg = 'B';", ctx);
  await ctx.renderSidebar();
  const rows = findAll(ctx._id('side-list'), 'side-item');
  const on = rows.filter(r => String(r.className).split(/\s+/).includes('on'));
  assert.strictEqual(on.length, 1, 'exactly one row should be marked current');
  assert.strictEqual(find(on[0], 'n').textContent, 'Two');
});

test('a rail row carries the unread count and opens its conversation', async () => {
  const ctx = load({});
  const row = ctx.sideItem(session({ id: 'S9', title: 'Kiln firing log', unread: 3 }));
  assert.strictEqual(find(row, 'badge').textContent, '3');
  row.onclick();
  assert.strictEqual(ctx.location.hash, '#session/S9');
});

// The rail carries the list and the panels opened every day. Personas are
// chosen when a conversation starts and written rarely, so they sit behind
// More, which leads only to what the rail does not.
test('the rail links the list and the daily panels, and More the rest', async () => {
  const ctx = load({ '/sessions': [] });
  vm.runInContext("state.view = 'sessions';", ctx);
  await ctx.renderSidebar();
  const links = ctx._id('side-nav').children;
  assert.deepStrictEqual(links.map(b => b.textContent), ['Conversations', 'Jobs', 'Plugins', 'Skills', 'More']);
  assert.deepStrictEqual(links.map(b => b.getAttribute('aria-current')), ['page', null, null, null, null],
    'the rail does not say the list is the screen on show');
  links[0].onclick();
  assert.strictEqual(ctx.location.hash, '#sessions');
  const v = ctx._id('view');
  await ctx.viewPanels(v);
  assert.deepStrictEqual(moreLinks(v), ['Personas', 'Metrics'], 'More repeats the rail, or leaves something out');
});

// The list is drawn once. On the list screen the pane holds it, so the rail
// beside it, or the drawer over it on a phone, holds only the way elsewhere;
// beside any other screen the rail lists the conversations to switch to.
test('the rail lists the conversations only while the pane does not', async () => {
  const ctx = load({ '/sessions': [session({ id: 'A', title: 'One' }), session({ id: 'B', title: 'Two' })] });
  vm.runInContext("state.view = 'sessions';", ctx);
  await ctx.renderSidebar();
  const list = ctx._id('side-list');
  assert.strictEqual(findAll(list, 'side-item').length, 0, 'the rail lists the conversations beside the list');
  assert.strictEqual(list.hidden, true, 'the rail keeps an empty list on screen beside the list');
  vm.runInContext("state.view = 'jobs';", ctx);
  await ctx.renderSidebar();
  assert.strictEqual(list.hidden, false);
  assert.deepStrictEqual(findAll(list, 'side-item').map(r => find(r, 'n').textContent).sort(), ['One', 'Two']);
});

test('the rail says so when there is nothing to list', async () => {
  const ctx = load({ '/sessions': [] });
  vm.runInContext("state.view = 'jobs';", ctx);
  await ctx.renderSidebar();
  assert.match(find(ctx._id('side-list'), 's').textContent, /No conversations/);
});

// What the gateway has left is a fact about the whole agent, so it belongs to
// the rail rather than to a screen that has to be opened to see it.
test('the rail states the credit remaining and whether tools are sandboxed', () => {
  const ctx = load({});
  vm.runInContext("state.status = { key: { usage: 1.5, remaining: 8.25 }, sandbox: { mechanism: 'seatbelt' } };", ctx);
  ctx.renderSideFoot();
  const text = findAll(ctx._id('side-foot'), 'l').map(l => l.children.map(c => c.textContent || c.text || '').join('')).join(' | ');
  assert.match(text, /8\.2500 left/);
  assert.match(text, /seatbelt/);
});

// The agent answers /status at once, with the credit it last heard of, and
// says so over the socket when a fresher figure arrives.
test('the rail shows the credit once the agent has heard it', async () => {
  const ctx = load({ '/status': { key: { usage: 1.5, remaining: 3.5 }, sandbox: { mechanism: 'landlock' } } });
  vm.runInContext("state.status = { sandbox: { mechanism: 'landlock' } };", ctx);
  ctx.handle({ kind: 'status' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const text = findAll(ctx._id('side-foot'), 'l').map(l => l.children.map(c => c.textContent || c.text || '').join('')).join(' | ');
  assert.match(text, /3\.5000 left/, 'the rail did not read the status again: ' + text);
});

test('a sandbox that is not enforced says so rather than naming a mechanism', () => {
  const ctx = load({});
  vm.runInContext("state.status = { sandbox: { mechanism: 'none', reason: 'no sandbox-exec' } };", ctx);
  ctx.renderSideFoot();
  const text = findAll(ctx._id('side-foot'), 'l').map(l => l.children.map(c => c.textContent || c.text || '').join('')).join(' ');
  assert.match(text, /not enforced/);
});

// ---------- the drawer ----------

test('the rail opens as a drawer and closes on the scrim', () => {
  const ctx = load({});
  ctx._id('menu').onclick();
  assert.strictEqual(ctx.document.body.className, 'drawer');
  ctx._id('scrim').onclick();
  assert.strictEqual(ctx.document.body.className, '');
});

// Following a link with the drawer open would leave it covering the screen the
// link went to.
test('going somewhere closes the drawer', () => {
  const ctx = load({});
  ctx._id('menu').onclick();
  ctx.location.hash = '#jobs';
  ctx.route();
  assert.strictEqual(ctx.document.body.className, '');
});

// ---------- the header ----------

// The actions the header offers, as its one button lists them: the menu is
// opened and its buttons returned; pressing one closes it and acts.
function headerActions(ctx) {
  ctx.closeMenu();
  if (ctx._id('more-wrap').hidden) return [];
  ctx._id('more').onclick({ stopPropagation() {} });
  const menu = find(ctx._id('more-wrap'), 'menu');
  return menu ? menu.children : [];
}

// A view's actions sit behind one button at every width: seven links along a
// laptop's header, none ranked above another, were read as none of them.
test("a view's actions are behind one button in the header", () => {
  const ctx = load({});
  let opened = '';
  ctx.setHeader('Greenhouse sensors', true, [
    { label: 'Jobs', fn: () => opened = 'jobs' },
    { label: 'Files', fn: () => opened = 'files' },
  ]);
  assert.strictEqual(ctx._id('more-wrap').hidden, false, 'a view with actions offers no button for them');
  const menu = headerActions(ctx);
  assert.deepStrictEqual(menu.map(b => b.textContent), ['Jobs', 'Files']);
  menu[0].onclick();
  assert.strictEqual(opened, 'jobs');
  assert.strictEqual(find(ctx._id('more-wrap'), 'menu'), null, 'the menu stayed open after acting');
  const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /head-acts/, 'the header still has a row of its own for actions');
});

test('a view with no actions offers no fold', () => {
  const ctx = load({});
  ctx.setHeader('Tools', true);
  assert.strictEqual(ctx._id('more-wrap').hidden, true);
  assert.deepStrictEqual(headerActions(ctx), []);
});

// On a phone the conversation list is the way into everything, so it alone
// offers the drawer; every screen below it offers the way back instead. Both
// at once were two ways out of one screen, side by side.
test('the header offers the drawer or the way back, never both', () => {
  const ctx = load({});
  ctx.setHeader('Conversations', false);
  assert.strictEqual(ctx._id('menu').hidden, false, 'the list offers no drawer');
  assert.strictEqual(ctx._id('back').hidden, true);
  ctx.setHeader('Files', true);
  assert.strictEqual(ctx._id('back').hidden, false, 'a screen below the list offers no way back');
  assert.strictEqual(ctx._id('menu').hidden, true, 'a screen with a way back still offers the drawer');
  ctx.setHeader('Conversations', false);
  assert.strictEqual(ctx._id('menu').hidden, false, 'the drawer did not come back with the list');
});

// ---------- sliding ----------

// Going deeper slides the new screen in; going back, by the header or the
// browser, slides it away; moving sideways, from the rail or the drawer, and
// drawing the same screen again, do not move at all (webui.html, "Shell").
test('which way a move slides follows the screens already passed through', () => {
  const ctx = load({});
  let trail = [];
  const go = (to, sideways) => { const m = ctx.moveOn(trail, to, sideways); trail = m.trail; return m.dir; };
  assert.strictEqual(go('#sessions'), null, 'the first screen slid in');
  assert.strictEqual(go('#session/A'), 'forward', 'the list to a conversation');
  assert.strictEqual(go('#settings/A'), 'forward', 'a conversation to its details');
  assert.strictEqual(go('#settings/A'), null, 'drawing the same screen again');
  assert.strictEqual(go('#session/A'), 'back', 'back from the details');
  assert.strictEqual(go('#session/B', true), null, 'a conversation chosen from the rail');
  assert.strictEqual(go('#session/A'), 'back', 'the browser back to the conversation before it');
  assert.strictEqual(go('#sessions'), 'back', 'back to the list');
  assert.strictEqual(go('#jobs', true), null, 'a panel opened from the drawer');
  for (let i = 0; i < 200; i++) go('#session/' + i);
  assert.ok(trail.length <= 100, 'the trail grows without end: ' + trail.length);
});

// A pane whose parts can move: every node made from here on records the
// movement it is given, and the pane's own main and foot report theirs.
function slidingPane(ctx) {
  const runs = [];
  const moving = (n, id) => {
    n.animate = (frames, opts) => {
      n._animated = { frames, opts };
      if (id) runs.push({ id, frames, opts });
      return { finished: Promise.resolve(), finish() {} };
    };
    return n;
  };
  const make = ctx.document.createElement;
  ctx.document.createElement = tag => moving(make(tag));
  moving(ctx._id('main'), 'main');
  moving(ctx._id('foot'), 'foot');
  ctx._id('pane').append(ctx._id('main'), ctx._id('foot'));
  ctx._id('main').offsetTop = 52;
  return runs;
}

function para(text) { const p = node('p'); p.textContent = text; return p; }

test('a screen left behind slides out as it was drawn, under the one sliding in', () => {
  const ctx = load({});
  const runs = slidingPane(ctx);
  const left = ctx._id('view');
  left.append(para('the list as it was'));
  ctx._id('foot').append(para('composer'));
  ctx.slide('forward', () => { left.innerHTML = ''; ctx._id('foot').innerHTML = ''; });
  const layer = find(ctx._id('pane'), 'leaving');
  assert.ok(layer, 'the screen left behind was not kept to slide away');
  assert.match(textOf(layer), /the list as it was/);
  assert.match(textOf(layer), /composer/);
  const by = id => runs.find(r => r.id === id);
  assert.ok(by('main') && by('foot'), 'the new screen did not move: ' + JSON.stringify(runs.map(r => r.id)));
  assert.match(by('main').frames[0].transform, /translateX\(100%\)/, 'going deeper did not come in from the right');
});

test('a screen gone back from slides away to the right, over the one beneath', () => {
  const ctx = load({});
  const runs = slidingPane(ctx);
  ctx._id('view').append(para('details'));
  ctx.slide('back', () => {});
  const layer = find(ctx._id('pane'), 'leaving');
  assert.ok(layer && layer._animated, 'the screen gone back from did not move');
  assert.match(layer._animated.frames[layer._animated.frames.length - 1].transform, /translateX\(100%\)/);
  assert.match(runs.find(r => r.id === 'main').frames[0].transform, /translateX\(-/, 'the screen beneath did not come from the left');
});

test('with less motion asked for, screens change without sliding', () => {
  const ctx = load({});
  const runs = slidingPane(ctx);
  ctx.matchMedia = q => ({ matches: /reduced-motion/.test(q) });
  ctx._id('view').append(para('the list'));
  let drawn = false;
  ctx.slide('forward', () => { drawn = true; });
  assert.ok(drawn, 'the new screen was not drawn');
  assert.deepStrictEqual(runs, [], 'something moved');
  assert.strictEqual(find(ctx._id('pane'), 'leaving'), null);
});

test('the header says whether there is a way back', () => {
  const ctx = load({});
  ctx.setHeader('agent', false);
  assert.strictEqual(ctx._id('back').hidden, true);
  ctx.setHeader('Jobs', true);
  assert.strictEqual(ctx._id('back').hidden, false);
});

// ---------- the jobs panel ----------

const job = over => Object.assign({
  id: 'J1', session_id: 'S1', prompt: 'Remind me to stretch', schedule: '10m',
  check: '', after_acting: 'continue', status: 'scheduled', run_count: 1,
  next_run_at: new Date(Date.now() + 60000).toISOString(), last_status: ''
}, over);

// clearButton returns the button that deletes finished jobs, if the panel drew
// one at all.
const clearButton = v => findAll(v, 'btn').find(b => /finished/i.test(b.textContent || ''));

// A finished job is kept for its log, so a session that reminds every ten
// minutes buries its live jobs under its dead ones. Clearing them is one action.
test('the jobs panel clears every finished job in one action', async () => {
  const ctx = load({ '/jobs': [job({ id: 'A', status: 'done' }), job({ id: 'B', status: 'done' }), job({ id: 'C' })] });
  const v = ctx._id('view');
  await ctx.viewJobs(v);
  const clear = clearButton(v);
  assert.ok(clear, 'the panel offers no way to clear finished jobs');
  assert.match(clear.textContent, /2 finished jobs/);
  await clear.onclick();
  assert.ok(ctx._calls.some(c => c.method === 'DELETE' && c.path === '/jobs?status=done'),
    'the button deleted nothing: ' + JSON.stringify(ctx._calls));
});

test('nothing finished, nothing to clear', async () => {
  const ctx = load({ '/jobs': [job({ id: 'A' }), job({ id: 'B' })] });
  const v = ctx._id('view');
  await ctx.viewJobs(v);
  assert.strictEqual(clearButton(v), undefined, 'a clear was offered with nothing to clear');
});

// The delete is the one action here that cannot be undone, and the log goes with
// the job, so it asks first.
test('a declined confirmation clears nothing', async () => {
  const ctx = load({ '/jobs': [job({ id: 'A', status: 'done' })] });
  ctx._confirm = false;
  const v = ctx._id('view');
  await ctx.viewJobs(v);
  await clearButton(v).onclick();
  assert.ok(!ctx._calls.some(c => c.method === 'DELETE'),
    'a declined confirmation still deleted: ' + JSON.stringify(ctx._calls));
});

// The panel can be opened for one conversation, and what it clears is what it
// is showing.
test('a clear from one conversation names that conversation', async () => {
  const ctx = load({ '/jobs?session_id=S9': [job({ id: 'A', status: 'done', session_id: 'S9' })] });
  vm.runInContext("state.view = 'jobs'; state.arg = 'S9';", ctx);
  const v = ctx._id('view');
  await ctx.viewJobs(v);
  await clearButton(v).onclick();
  assert.ok(ctx._calls.some(c => c.method === 'DELETE' && c.path === '/jobs?status=done&session_id=S9'),
    'the clear was not scoped to the conversation: ' + JSON.stringify(ctx._calls));
});

// ---------- the composer ----------

// A keyboard expects Enter to send. A phone has no comfortable shift, so there
// Enter has to stay a newline or every second message is sent half-written.
test('a keyboard sends on Enter and breaks the line on shift', () => {
  const ctx = load({});
  const key = over => Object.assign({ key: 'Enter' }, over);
  assert.strictEqual(ctx.sendsOnEnter(key(), true), true);
  assert.strictEqual(ctx.sendsOnEnter(key({ shiftKey: true }), true), false);
  assert.strictEqual(ctx.sendsOnEnter(key({ altKey: true }), true), false);
});

test('a touch screen sends only on the platform combination', () => {
  const ctx = load({});
  const key = over => Object.assign({ key: 'Enter' }, over);
  assert.strictEqual(ctx.sendsOnEnter(key(), false), false);
  assert.strictEqual(ctx.sendsOnEnter(key({ metaKey: true }), false), true);
  assert.strictEqual(ctx.sendsOnEnter(key({ ctrlKey: true }), false), true);
});

// A character being composed — an accent, a kana, a pinyin candidate — ends on
// Enter, and sending there would cut the word in half.
test('a key that finishes a composition sends nothing', () => {
  const ctx = load({});
  assert.strictEqual(ctx.sendsOnEnter({ key: 'Enter', isComposing: true }, true), false);
  assert.strictEqual(ctx.sendsOnEnter({ key: 'a' }, true), false);
});

// ---------- the pane ----------

// A transcript is read in a column; a list of jobs or tools is read across the
// width the screen actually has.
test('a list view takes the room a transcript does not', () => {
  const ctx = load({ '/sessions/S1': { session: session() }, '/sessions/S1/transcript': [] });
  ctx.location.hash = '#jobs';
  ctx.route();
  assert.match(ctx._id('view').className, /roomy/);
  ctx.location.hash = '#session/S1';
  ctx.route();
  assert.ok(!/roomy/.test(ctx._id('view').className), 'a transcript was given the wide layout');
});

// Two conversations opened one after the other race each other: the first is
// still being fetched when the second is asked for. Whichever answered last
// used to paint the pane, so the screen could show one conversation while the
// address bar named the other, and the composer could be laid down twice.
test('a conversation still loading never paints over the one opened after it', async () => {
  const ctx = load({
    '/sessions/A': { session: session({ id: 'A', title: 'First' }) },
    '/sessions/A/transcript': [],
    '/sessions/B': { session: session({ id: 'B', title: 'Second' }) },
    '/sessions/B/transcript': [],
  });
  const answer = ctx.fetch;
  let release;
  const held = new Promise(r => { release = r; });
  ctx.fetch = async (p, opts) => {
    if (String(p).startsWith('/sessions/A')) await held;
    return answer(p, opts);
  };
  ctx.location.hash = '#session/A';
  const first = ctx.route();
  ctx.location.hash = '#session/B';
  await ctx.route();
  release();
  await first;
  assert.strictEqual(vm.runInContext('state.session.id', ctx), 'B',
    'the conversation left behind took the screen back');
  assert.strictEqual(findAll(ctx._id('foot'), 'composer').length, 1,
    'the composer was laid down more than once');
  assert.strictEqual(ctx._id('view').children.length, 1,
    'the pane holds more than one transcript');
});

// ---------- the stylesheet ----------

const CSS = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');

// block returns the body of the first @media block whose query contains `q`.
function block(q) {
  const at = CSS.indexOf('@media ' + q);
  assert.ok(at >= 0, 'no @media block for ' + q);
  const start = CSS.indexOf('{', at);
  let depth = 0;
  for (let i = start; i < CSS.length; i++) {
    if (CSS[i] === '{') depth++;
    else if (CSS[i] === '}' && --depth === 0) return CSS.slice(start + 1, i);
  }
  assert.fail('unclosed @media block for ' + q);
}

// rule returns the declarations of the first `sel { ... }` rule in `css`. The
// selector is matched at the start of a line, which is where every rule in the
// stylesheet begins.
function rule(css, sel) {
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp('^[ \\t]*' + esc + '\\s*\\{([^}]*)\\}', 'm'));
  assert.ok(m, 'no rule for ' + sel);
  return m[1];
}

test('the rail is an overlay by default and a column once there is room', () => {
  assert.match(rule(CSS, '.side'), /position:\s*fixed/);
  assert.match(rule(CSS, '.side'), /transform:\s*translateX\(-101%\)/);
  assert.match(rule(CSS, 'body.drawer .side'), /transform:\s*none/);

  const wide = block('(min-width: 900px)');
  assert.match(rule(wide, '#shell'), /grid-template-columns:\s*var\(--rail\)/);
  assert.match(rule(wide, '.side'), /position:\s*static/);
  assert.match(rule(wide, '.side'), /transform:\s*none/);
  // With the rail on screen the pane needs no way back, and the drawer has no
  // handle because there is no drawer.
  assert.match(rule(wide, '#menu, #side-close'), /display:\s*none/);
  assert.match(rule(wide, '#back'), /display:\s*none/);
});

// A hidden control has to be gone: the author stylesheet sets display on the
// header buttons, and that outranks the browser's own rule for [hidden].
test('a hidden control is hidden whatever else the stylesheet says', () => {
  assert.match(rule(CSS, '[hidden]'), /display:\s*none\s*!important/);
});

// Every screen is the same layout at a different size, so nothing may be laid
// out for one width alone.
test('the layout is fluid: no fixed page width anywhere', () => {
  const fixed = CSS.match(/(^|[^-])width:\s*\d{3,}px/g) || [];
  assert.deepStrictEqual(fixed, [], 'a fixed page width was introduced: ' + fixed.join(', '));
  assert.match(rule(CSS, '.wide'), /max-width:\s*var\(--column\)/);
});

test('the interface respects a request for less motion', () => {
  const quiet = block('(prefers-reduced-motion: reduce)');
  assert.match(quiet, /animation-duration:\s*\.01ms\s*!important/);
  assert.match(quiet, /transition-duration:\s*\.01ms\s*!important/);
});

test('the interface is legible in both colour schemes', () => {
  const dark = block('(prefers-color-scheme: dark)');
  // Sizes, spacing, timing and typefaces are the same in either scheme; every
  // colour and shadow has a dark value of its own.
  const tokens = (rule(CSS, ':root').match(/--[a-z0-9-]+:/g) || []).filter(t => !/--(r|r-sm|r-lg|rail|column|mono|sans|serif|t-[a-z]+|sp-\d|dur|ease|control)\b/.test(t));
  for (const t of tokens) assert.ok(dark.includes(t), 'dark mode never redefines ' + t);
});

// ---------- version ----------

// Everything the node and its descendants would put on screen, as one string:
// the panel's version line is a div among others and asserting on the whole
// screen is what says it is visible without opening anything.
function textOf(n) {
  let out = String(n._text || '') + ' ' + String(n._html == null ? '' : n._html);
  for (const c of n.children || []) out += ' ' + textOf(c);
  return out;
}

// Which build is answering is a question asked once, after an upgrade. It sits
// at the foot of the More panel, and the changelog opens in a sheet only when
// it is asked for, so neither is ever in the way of a conversation.
test('the More panel names the running build', async () => {
  const ctx = load({ '/version': { version: '7da7e74', built_at: '2026-09-11T10:00:00Z', changelog: '## 2026-09-11\n\n- Compact in place.\n' } });
  const v = ctx._id('view');
  await ctx.viewPanels(v);
  const row = findAll(v, 'item').find(r => find(r, 'l').textContent === 'Version');
  assert.ok(row, 'the panel has no Version row');
  assert.match(find(row, 'v').textContent, /^7da7e74, built /, 'the row does not say which build it is');
});

test('the changelog opens in a sheet, and only when asked for', async () => {
  const ctx = load({ '/version': { version: '7da7e74', built_at: '2026-09-11T10:00:00Z', changelog: '## 2026-09-11\n\n- Compact in place.\n' } });
  const v = ctx._id('view');
  await ctx.viewPanels(v);
  assert.strictEqual(find(v, 'changelog'), null, 'the changelog is on the panel before it was asked for');
  const row = findAll(v, 'item').find(r => find(r, 'l').textContent === 'What changed');
  assert.ok(row, 'nothing offers to show what changed');
  assert.ok(find(row, 'chev'), 'the row does not say it opens something');
  row.onclick();
  const sheet = openDialog(ctx);
  assert.ok(sheet, 'asking for the changelog opened no sheet');
  const log = find(sheet, 'changelog');
  assert.match(String(log.innerHTML), /Compact in place\./, 'the changelog is not rendered markdown');
});

// The changelog ships in the image. Its absence is a packaging mistake, and the
// version has to stay readable through it.
test('a build without a changelog still names itself', async () => {
  const ctx = load({ '/version': { version: '7da7e74', built_at: '', changelog: '' } });
  const v = ctx._id('view');
  await ctx.viewPanels(v);
  assert.match(textOf(v), /7da7e74/, 'the version went missing with the changelog');
  assert.ok(!findAll(v, 'item').some(r => /What changed/.test(textOf(r))), 'an empty changelog is offered anyway');
  assert.match(textOf(v), /No changelog shipped with this build/);
});

// More is a few groups of one-line rows, as a conversation's details are: the
// screens the rail has no room for, what this device does, and which build
// this is. The credit and the sandbox are on the rail beside every screen, so
// they are not said again here.
test('More is grouped rows, and does not repeat the rail', async () => {
  const ctx = load({ '/preferences': { model: 'x/m', accent: 'ink', accents: ACCENTS },
    '/version': { version: '7da7e74', built_at: '', changelog: '## x\n' } });
  vm.runInContext("state.status = { key: { usage: 2, remaining: 8 }, sandbox: { mechanism: 'landlock' } };", ctx);
  const v = ctx._id('view');
  await ctx.viewPanels(v);
  const groups = findAll(v, 'group');
  assert.deepStrictEqual(groups.map(g => { const h = g.children.find(c => String(c.tagName).toLowerCase() === 'h2'); return h ? h.textContent : ''; }),
    ['', 'This device', 'This agent']);
  assert.deepStrictEqual(groups.map(g => findAll(g, 'item').map(r => find(r, 'l').textContent)),
    [['Personas', 'Metrics'], ['Notifications', 'Accent'], ['Version', 'What changed']]);
  assert.strictEqual(findAll(v, 'tag').length, 0, 'More still draws its states as pills');
  assert.doesNotMatch(textOf(v), /landlock|remaining|usage/, 'More repeats what the rail says');
});

// ---------- accent ----------

// The accent is the operator's to choose (webui.html, "Look"), on the More
// panel, among the few the agent offers. The choice goes to the agent, which
// keeps it for every device, and the page is drawn in it at once.
const ACCENTS = ['copper', 'ink', 'plum', 'graphite'];

test('the More panel offers the accents and keeps the one chosen', async () => {
  const ctx = load({ '/preferences': { model: 'x/m', accent: 'ink', accents: ACCENTS } });
  const v = ctx._id('view');
  await ctx.viewPanels(v);
  let swatches = findAll(v, 'swatch');
  assert.deepStrictEqual(swatches.map(b => b.getAttribute('aria-label')), ['Copper', 'Ink', 'Plum', 'Graphite']);
  assert.deepStrictEqual(swatches.map(b => b.dataset.accent), ACCENTS, 'a swatch is not drawn in its own accent');
  assert.deepStrictEqual(swatches.map(b => b.getAttribute('aria-pressed')), ['false', 'true', 'false', 'false']);

  await swatches[2].onclick();
  const put = (ctx._calls || []).find(c => c.method === 'PUT');
  assert.ok(put, 'choosing an accent sent nothing to the agent');
  assert.strictEqual(put.path, '/preferences/accent');
  assert.deepStrictEqual(JSON.parse(put.body), { accent: 'plum' });
  assert.strictEqual(ctx.document.documentElement.dataset.accent, 'plum', 'the page is still drawn in the old accent');
  swatches = findAll(v, 'swatch');
  assert.deepStrictEqual(swatches.map(b => b.getAttribute('aria-pressed')), ['false', 'false', 'true', 'false']);
});

test('the interface is drawn in the agent\'s accent when it starts', async () => {
  const ctx = load({ '/preferences': { model: 'x/m', accent: 'graphite', accents: ACCENTS } });
  await ctx.readAccent();
  assert.strictEqual(ctx.document.documentElement.dataset.accent, 'graphite');
});

// ---------- metrics ----------

const METRICS = {
  days: 30, since: '2026-09-23T00:00:00Z', conversations: 4,
  skills: [
    { name: 'watering', reads: 3, conversations: 1, offered: 4, last_at: new Date().toISOString(), loaded: true },
    { name: 'pruning', reads: 0, conversations: 0, offered: 4, loaded: true },
    { name: 'changing-yourself', reads: 2, conversations: 2, offered: 2, loaded: false },
  ],
  tools: [
    { name: 'read', calls: 3, failures: 1, conversations: 2, last_at: new Date().toISOString(),
      last_error: 'no-such-file.txt: no such file', loaded: true },
    { name: 'web_fetch', calls: 5, failures: 0, conversations: 1, last_at: new Date().toISOString(), loaded: true },
    { name: 'bash', calls: 0, failures: 0, conversations: 0, loaded: true },
  ],
  jobs: [
    { id: 'J1', session_id: 'S1', session_title: 'Pets', prompt: 'Remind me to feed the cat.',
      schedule: '20m', status: 'scheduled', fired: 5, skipped: 12, failed: 1, cost: 0.25 },
    { id: 'J2', session_id: 'S2', prompt: 'Tell me when the build is green.', schedule: '5m',
      check: 'test -f /tmp/green', status: 'done', fired: 1, skipped: 30, failed: 0, cost: 0.004 },
    { id: 'J3', session_id: 'S3', session_title: 'Reading', prompt: 'Every Sunday, summarise the saved articles.',
      schedule: '0 9 * * 0', status: 'scheduled', fired: 0, skipped: 0, failed: 0, cost: 0 },
  ],
};

// How much each skill, tool, and job is used was answered once by copying the
// transcripts off the server and counting by hand. It is a screen behind More.
test('More leads to the metrics screen', async () => {
  const ctx = load({});
  const v = ctx._id('view');
  await ctx.viewPanels(v);
  const row = findAll(v, 'item').find(r => find(r, 'l').textContent === 'Metrics');
  assert.ok(row, 'More does not lead to metrics');
  row.onclick();
  assert.strictEqual(ctx.location.hash, '#metrics');
});

// words is a node's text as it reads: its pieces joined, its spacing collapsed.
const words = n => textOf(n).replace(/\s+/g, ' ').trim();
const metricRow = (v, name) => findAll(v, 'mrow').find(r => find(find(r, 'mnm'), 't').textContent === name);
const metricJob = (v, prompt) => findAll(v, 'mjob').find(j => find(j, 'mprompt').textContent === prompt);
const tipOf = n => textOf(find(n, 'tip'));

async function metricsScreen() {
  const ctx = load({ '/metrics?days=30': METRICS });
  const v = ctx._id('view');
  vm.runInContext("state.view = 'metrics'; state.arg = undefined;", ctx);
  await ctx.viewMetrics(v);
  return { ctx, v };
}

// The tables gave every figure the same weight, so the screen had to be read
// row by row to find the one thing that needed a look. It opens with the
// totals, and draws what can be compared at a glance.
test('the metrics screen opens with the window\'s totals', async () => {
  const { v } = await metricsScreen();
  const tiles = findAll(v, 'mtile');
  assert.deepStrictEqual(tiles.map(t => find(t, 'mk').children[0].textContent), ['Conversations', 'Tool calls', 'Skill reads', 'Job cost']);
  assert.deepStrictEqual(tiles.map(t => find(t, 'mv').textContent), ['4', '8', '5', '$0.25']);
  const subs = tiles.map(t => words(find(t, 'ms')));
  assert.match(subs[0], /with a model call/);
  assert.match(subs[1], /1 failed · 13%/, 'the tool calls do not say how many failed');
  assert.match(subs[2], /2 of 3 skills read/);
  assert.match(subs[3], /3 jobs · 6 acted/);
  assert.deepStrictEqual(findAll(v, 'msec').map(h => h.children[0].textContent), ['Tools', 'Skills', 'Jobs']);
  assert.strictEqual(findAll(v, 'mtable').length, 0, 'the figures are still tables');
});

test('each tool\'s calls are a bar with its failed share at the end, and its newest failure beneath it', async () => {
  const { v } = await metricsScreen();
  const read = metricRow(v, 'read');
  assert.strictEqual(find(read, 'mcalls').textContent, '3');
  const failed = find(read, 'mfailed');
  assert.strictEqual(failed.children[0].textContent, '1');
  assert.strictEqual(find(failed, 'mpc').textContent, '33%', 'a tool does not say what share of its calls failed');
  assert.notStrictEqual(find(read, 'mlast').textContent, 'never');
  // web_fetch is called most, so its bar is the whole width; read's is 3 of 5.
  const segs = find(read, 'mbar').children;
  assert.deepStrictEqual(segs.map(i => [i.className, i.style.width]), [['', '40%'], ['b', '20%']]);
  const fetch = metricRow(v, 'web_fetch');
  assert.deepStrictEqual(find(fetch, 'mbar').children.map(i => i.style.width), ['100%'], 'a tool that never failed is drawn a failed share');
  assert.strictEqual(find(fetch, 'mpc'), null, 'a tool that never failed is given a percentage of nothing');
  assert.strictEqual(find(fetch, 'mfail'), null);

  const why = find(read, 'mfail');
  assert.match(textOf(why), /last failure.*no-such-file\.txt: no such file/, 'a tool does not say what its last failure said');
  why.onclick();
  assert.match(why.className, /\bopen\b/, 'a failure cut to one line does not open to the whole of it');
  why.onclick();
  assert.doesNotMatch(why.className, /\bopen\b/);

  const bash = metricRow(v, 'bash');
  assert.match(bash.className, /\bidle\b/, 'a tool nobody called is not dimmed');
  assert.strictEqual(find(bash, 'mlast').textContent, 'never');
  assert.strictEqual(find(bash, 'mbar').children.length, 0, 'a tool nobody called is drawn a bar');
});

test('each skill\'s bar is the conversations that read it out of those offered it', async () => {
  const { v } = await metricsScreen();
  const watering = metricRow(v, 'watering');
  assert.strictEqual(find(watering, 'mof').textContent, '1 of 4');
  assert.strictEqual(find(watering, 'mreads').textContent, '3');
  assert.strictEqual(find(watering, 'mmeter').children[0].style.width, '25%');
  assert.match(tipOf(watering), /read in 1 of the 4 conversations offered it, 3 times/);

  const pruning = metricRow(v, 'pruning');
  assert.match(pruning.className, /\bidle\b/, 'a skill nobody read is not dimmed');
  assert.strictEqual(find(pruning, 'mof').textContent, '0 of 4');
  assert.strictEqual(find(pruning, 'mlast').textContent, 'never', 'a skill nobody read does not say so');
  assert.match(tipOf(pruning), /read in none/);

  const gone = metricRow(v, 'changing-yourself');
  assert.strictEqual(words(find(gone, 'mchip')), 'not loaded', 'a skill that is gone is not marked so');
  assert.match(tipOf(gone), /no longer loaded/);
});

test('each job says what its wakes did and cost, and opens where it fires', async () => {
  const { ctx, v } = await metricsScreen();
  const cat = metricJob(v, 'Remind me to feed the cat.');
  assert.ok(cat, 'the job is not listed by its prompt');
  assert.strictEqual(find(cat, 'mcost').children[0].textContent, '$0.25', 'money is not to the cent');
  assert.match(textOf(find(cat, 'mcost')), /\$0\.05 when it acts/);
  assert.deepStrictEqual(findAll(cat, 'mwake').map(w => [find(w, 'n').textContent, find(w, 'l').textContent]),
    [['5', 'acted'], ['12', 'skipped'], ['1', 'failed']], 'a job does not say what its wakes did');
  assert.deepStrictEqual(findAll(cat, 'mtag').map(words), ['20m', 'in Pets']);
  find(cat, 'mprompt').onclick();
  assert.strictEqual(ctx.location.hash, '#session/S1');

  const build = metricJob(v, 'Tell me when the build is green.');
  const tags = findAll(build, 'mtag');
  const check = tags.find(t => /checks first/.test(textOf(t)));
  assert.ok(check, 'a job gated by a check does not say so');
  assert.match(tipOf(check), /test -f \/tmp\/green/, 'the check a job runs is not shown');
  assert.ok(tags.some(t => words(t) === 'done'), 'a finished job is not marked done');
  assert.ok(tags.some(t => words(t) === 'in S2'), 'a job in an untitled conversation does not name it');
  assert.strictEqual(find(build, 'mcost').children[0].textContent, '<$0.01');
  assert.match(textOf(find(build, 'mcost')), /acted once/);

  const sunday = metricJob(v, 'Every Sunday, summarise the saved articles.');
  assert.match(sunday.className, /\bidle\b/, 'a job that never woke is not dimmed');
  assert.match(textOf(find(sunday, 'mquiet')), /hasn.t woken in this window/);
  assert.strictEqual(findAll(sunday, 'mwake').length, 0);
  assert.strictEqual(find(sunday, 'mcost').children[0].textContent, '$0');
});

test('a bar says its numbers on hover and tap, and a ? explains what a label cannot', async () => {
  const { v } = await metricsScreen();
  const read = metricRow(v, 'read');
  const bar = find(read, 'mbar');
  assert.match(tipOf(read), /read: 3 calls in 2 conversations\. 2 succeeded, 1 failed \(33%\)/);
  bar.onclick({ preventDefault() {}, stopPropagation() {} });
  assert.match(bar.parent.className, /\bopen\b/, 'tapping a bar does not give its numbers');
  const tips = findAll(v, 'help').map(h => tipOf(h)).join('\n');
  for (const [what, re] of [['the window', /deleted conversation takes its numbers with it/], ['a conversation', /model call/],
    ['failed', /did not succeed/], ['offered', /offered/], ['the wakes', /skipped/i], ['the cost', /check/]]) {
    assert.match(tips, re, `no ? explains ${what}`);
  }
});

// The window is in the address, so going back returns to the one that was read.
test('the metrics window is chosen on the screen and kept in the address', async () => {
  const ctx = load({ '/metrics?days=30': METRICS, '/metrics?days=7': Object.assign({}, METRICS, { days: 7 }), '/metrics?days=0': METRICS });
  const v = ctx._id('view');
  vm.runInContext("state.view = 'metrics'; state.arg = undefined;", ctx);
  await ctx.viewMetrics(v);
  const wins = findAll(v, 'mwin');
  assert.deepStrictEqual(wins.map(p => p.textContent), ['7 days', '30 days', 'All time']);
  assert.ok(/\bon\b/.test(wins[1].className), 'the window shown is not the one marked');
  wins[0].onclick();
  assert.strictEqual(ctx.location.hash, '#metrics/7');
  wins[2].onclick();
  assert.strictEqual(ctx.location.hash, '#metrics/all');

  for (const [arg, path] of [['7', '/metrics?days=7'], ['all', '/metrics?days=0']]) {
    ctx._calls = [];
    vm.runInContext(`state.arg = ${JSON.stringify(arg)};`, ctx);
    v.innerHTML = '';
    await ctx.viewMetrics(v);
    assert.ok(ctx._calls.some(c => c.path === path), `#metrics/${arg} did not ask for ${path}`);
  }
});

// ---------- the configuration screen ----------

// moreLinks names the rows on the More panel that lead to another screen.
const moreLinks = v => findAll(v, 'item').filter(r => r.dataset && r.dataset.go).map(r => find(r, 'l').textContent);

// The dialog a control opens is appended to the page, not to the view, so that
// it can cover the whole screen and slide in over it.
const openDialog = ctx => {
  const back = findAll(ctx.document.body, 'dialog-back').filter(d => String(d.className).includes('open'));
  return back.length ? back[back.length - 1] : null;
};

// What the page would POST when the configuration screen is confirmed.
async function startConversation(ctx, v) {
  const start = findAll(v, 'btn').find(b => /Start conversation/.test(b.textContent));
  assert.ok(start, 'no way to start the conversation');
  await start.onclick();
  const sent = ctx._calls.filter(c => c.method === 'POST' && c.path === '/sessions');
  assert.strictEqual(sent.length, 1, 'starting did not create exactly one session');
  return JSON.parse(sent[0].body);
}

// Enough of a new-conversation screen to drive: no catalogue, no tools, no
// skills, no environment, unless the test says otherwise.
function newScreen(routes) {
  return load(Object.assign({
    '/sessions': [], '/models': [], '/preferences': {},
    '/tools': { tools: [] }, '/skills': { skills: [] },
    'POST /sessions': session({ id: 'NEW' }),
  }, routes));
}

const FABLE = {
  id: 'anthropic/claude-fable-5.1', name: 'Anthropic: Claude Fable 5.1', created: 300,
  context_length: 1000000, prompt_price: 0.00001, completion_price: 0.00005,
  intelligence_index: 53.4, coding_index: 81.6, agentic_index: 58,
};
const SMALL = {
  id: 'small/unmeasured', name: 'Small: Unmeasured', created: 400,
  context_length: 32000, prompt_price: 0.0000001, completion_price: 0.0000002,
};

// ---------- waiting, and copying ----------

function conversationScreen(sess, entries) {
  const ctx = load({ '/sessions/S1': { session: sess }, '/sessions/S1/transcript': entries || [] });
  ctx.location.hash = '#session/S1';
  vm.runInContext("state.view = 'session'; state.arg = 'S1';", ctx);
  return ctx;
}

// A turn can take a minute. Nothing on screen during it reads as stuck, so the
// status line says the agent is working and counts the seconds.
test('the status line counts how long the agent has been working', async () => {
  const ctx = conversationScreen(session({ id: 'S1', working_seconds: 7 }));
  await ctx.viewSession(node('div'));
  assert.match(textOf(ctx._id('statusline')), /working\s+7s/, 'a working session does not say how long it has been');

  ctx.handle({ kind: 'idle', session_id: 'S1' });
  assert.ok(!/working/.test(textOf(ctx._id('statusline'))), 'the indicator stayed after the agent finished');

  ctx.handle({ kind: 'working', session_id: 'S1' });
  assert.match(textOf(ctx._id('statusline')), /working\s+0s/, 'a turn that starts on screen does not show at once');
});

// What a running tool's server says of how far it has got is on the status
// line while the agent works, the latest each time, and goes when the result
// arrives.
test('the status line says how far a running tool has got', async () => {
  const ctx = conversationScreen(session({ id: 'S1', working_seconds: 3 }));
  await ctx.viewSession(node('div'));
  ctx.handle({ kind: 'progress', session_id: 'S1', text: 'voiceover_render: Speaking (2 of 12)' });
  ctx.handle({ kind: 'progress', session_id: 'S1', text: 'voiceover_render: Speaking (3 of 12)' });
  const said = textOf(ctx._id('statusline'));
  assert.match(said, /Speaking \(3 of 12\)/, 'the latest progress is not shown');
  assert.doesNotMatch(said, /2 of 12/, 'an earlier progress stayed');
  ctx.handle({ kind: 'entry', session_id: 'S1', entry: { seq: 9, type: 'message', role: 'tool', tool_name: 'voiceover_render',
    tool_call_id: 'c9', tool_result: { ok: true, content: 'done' }, created_at: new Date().toISOString() } });
  assert.doesNotMatch(textOf(ctx._id('statusline')), /Speaking/, 'the progress stayed after the result arrived');
});

// A turn runs for as long as its work takes, so the one thing the operator
// needs while it does is a way to end it.
test('a working conversation can be stopped from the status line', async () => {
  const ctx = conversationScreen(session({ id: 'S1', working_seconds: 7 }));
  await ctx.viewSession(node('div'));
  const stop = find(ctx._id('statusline'), 'stop');
  assert.ok(stop, 'a working conversation offers no way to stop it');
  await stop.onclick({ stopPropagation() {} });
  assert.ok(ctx._calls.some(c => c.method === 'POST' && c.path === '/sessions/S1/cancel'),
    'the button stopped nothing: ' + JSON.stringify(ctx._calls));

  ctx.handle({ kind: 'idle', session_id: 'S1' });
  assert.ok(!find(ctx._id('statusline'), 'stop'),
    'the button stayed after the conversation finished');
});

// Between sending and the first word back, the status line is the only thing
// that moves, and it is out of the way at the foot. The transcript itself says
// the agent is on it, where the answer is about to appear.
test('the transcript shows the agent thinking until it answers', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  assert.ok(!find(ctx._id('transcript'), 'thinking'), 'an idle conversation says it is thinking');

  ctx.handle({ kind: 'working', session_id: 'S1' });
  assert.ok(find(ctx._id('transcript'), 'thinking'), 'a working conversation shows no thinking indicator');

  ctx.handle({ kind: 'delta', session_id: 'S1', text: 'The humidity' });
  assert.ok(!find(ctx._id('transcript'), 'thinking'), 'the indicator stayed once the answer began');

  ctx.handle({ kind: 'idle', session_id: 'S1' });
  assert.ok(!find(ctx._id('transcript'), 'thinking'), 'the indicator stayed after the turn ended');
});

// Reading back up while the agent works is fine; when it is done, the answer is
// what the operator is waiting for, so the conversation goes to it.
test('a finished turn scrolls the conversation to its answer', async () => {
  const ctx = conversationScreen(session({ id: 'S1', working_seconds: 3 }));
  await ctx.viewSession(node('div'));
  const main = ctx._id('main');
  main.scrollHeight = 5000; main.clientHeight = 500; main.scrollTop = 0;

  ctx.handle({ kind: 'entry', session_id: 'S1',
    entry: { seq: 9, type: 'message', role: 'assistant', text: 'Done.', created_at: '2026-09-25T10:00:00Z' } });
  assert.strictEqual(main.scrollTop, 0, 'an entry mid-turn pulled a reader who had scrolled up');

  ctx.handle({ kind: 'idle', session_id: 'S1' });
  assert.strictEqual(main.scrollTop, 5000, 'the finished answer was left below the fold');
});

// ---------- an answer arriving ----------

// What the stream shows is the answer as it will finally read: the part that
// can no longer change plus the block still arriving.
const streamedMarkup = t => {
  const settled = find(t, 'settled'), tail = find(t, 'tail');
  return (settled && settled._html || '') + (tail && tail._html || '');
};

test('an answer arriving reads as the whole answer will', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  ctx.handle({ kind: 'working', session_id: 'S1' });
  const doc = '# Plan\n\nFirst **step**.\n\n- a\n- b\n\n```\ncode\n\nmore\n```\n\nDone, with `code`.';
  for (let i = 0; i < doc.length; i += 3) ctx.handle({ kind: 'delta', session_id: 'S1', text: doc.slice(i, i + 3) });
  assert.strictEqual(streamedMarkup(ctx._id('transcript')), ctx.renderMarkdown(doc));
});

// Rendering the whole answer again for every few characters costs the square of
// its length; on a phone a long answer stuttered. What has settled is drawn once.
test('a long answer is not rendered again from its start for every token', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  const sizes = [];
  const real = ctx.renderMarkdown;
  ctx.renderMarkdown = src => { sizes.push(String(src).length); return real(src); };
  ctx.handle({ kind: 'working', session_id: 'S1' });
  const doc = Array.from({ length: 40 }, (_, i) => 'Paragraph ' + i + ' has a finding in it.').join('\n\n');
  for (let i = 0; i < doc.length; i += 4) ctx.handle({ kind: 'delta', session_id: 'S1', text: doc.slice(i, i + 4) });
  assert.ok(Math.max(...sizes) < doc.length / 4,
    'the answer was rendered again from its start: largest render ' + Math.max(...sizes) + ' of ' + doc.length);
  assert.strictEqual(streamedMarkup(ctx._id('transcript')), real(doc));
});

// Tokens come faster than a screen draws. Those that land within one frame are
// drawn together.
test('tokens arriving within one frame are drawn once', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  const frames = [];
  ctx.requestAnimationFrame = f => { frames.push(f); return frames.length; };
  let renders = 0;
  const real = ctx.renderMarkdown;
  ctx.renderMarkdown = src => { renders++; return real(src); };
  ctx.handle({ kind: 'working', session_id: 'S1' });
  for (const w of ['The ', 'humidity ', 'in ', 'the ', 'greenhouse ', 'is ', 'high.']) {
    ctx.handle({ kind: 'delta', session_id: 'S1', text: w });
  }
  assert.strictEqual(renders, 0, 'tokens were drawn before the frame');
  while (frames.length) frames.shift()();
  assert.ok(renders <= 2, 'one frame of tokens was drawn ' + renders + ' times');
  assert.strictEqual(streamedMarkup(ctx._id('transcript')), real('The humidity in the greenhouse is high.'));
});

// Reading back up while an answer arrives is allowed; the reader is left there.
// One already at the end stays at the end as it grows.
test('an answer arriving leaves a reader who scrolled up where they are', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  const main = ctx._id('main');
  main.scrollHeight = 5000; main.clientHeight = 500; main.scrollTop = 0;
  ctx.handle({ kind: 'working', session_id: 'S1' });
  ctx.handle({ kind: 'delta', session_id: 'S1', text: 'The humidity' });
  ctx.handle({ kind: 'delta', session_id: 'S1', text: ' is high.' });
  assert.strictEqual(main.scrollTop, 0, 'the answer pulled a reader who had scrolled up');

  main.scrollTop = 4500;
  ctx.handle({ kind: 'delta', session_id: 'S1', text: ' And rising.' });
  assert.strictEqual(main.scrollTop, 5000, 'a reader at the end was left behind as the answer grew');
});

// An answer belongs to the conversation that asked for it. Left mid-answer, it
// finishes where nobody is looking, and what had arrived of it used to stay
// behind: drawn at the foot of every conversation opened after, each one saying
// it was generating.
test('an answer left mid-stream is not drawn in the conversation opened next', async () => {
  const ctx = load({
    '/sessions/S1': { session: session({ id: 'S1' }) }, '/sessions/S1/transcript': [],
    '/sessions/S2': { session: session({ id: 'S2', title: 'Kiln firing log' }) }, '/sessions/S2/transcript': [],
  });
  vm.runInContext("state.view = 'session'; state.arg = 'S1';", ctx);
  await ctx.viewSession(node('div'));
  ctx.handle({ kind: 'working', session_id: 'S1' });
  ctx.handle({ kind: 'delta', session_id: 'S1', text: 'The humidity is high.' });

  vm.runInContext("state.arg = 'S2';", ctx);
  await ctx.viewSession(node('div'));
  const check = when => {
    assert.doesNotMatch(textOf(ctx._id('transcript')), /humidity/, 'the other answer is drawn here ' + when);
    assert.doesNotMatch(textOf(ctx._id('statusline')), /generating/, 'this conversation says it is generating ' + when);
  };
  check('once opened');

  ctx.handle({ kind: 'entry', session_id: 'S1',
    entry: { seq: 1, type: 'message', role: 'assistant', text: 'The humidity is high.', created_at: '2026-10-22T12:00:00Z' } });
  ctx.handle({ kind: 'idle', session_id: 'S1' });
  check('after it finished');
});

// A turn with many tool calls appends many entries. Each is added where it
// belongs; what is already on screen stays as it is, a result the reader opened
// included.
test('an entry arriving is added without redrawing the conversation', async () => {
  const entries = [
    { seq: 1, type: 'message', role: 'user', text: 'Check the sensor.', created_at: '2026-10-06T10:00:00Z' },
    { seq: 2, type: 'message', role: 'tool', tool_name: 'clock', tool_result: '{"ok":true,"content":"10:00"}', created_at: '2026-10-06T10:00:01Z' },
  ];
  const ctx = conversationScreen(session({ id: 'S1', working_seconds: 2 }), entries);
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const shown = t.children.filter(c => !String(c.className).includes('thinking'));
  const pre = find(t, 'tool').children.find(c => c.tagName === 'pre');
  pre.hidden = false;

  ctx.handle({ kind: 'entry', session_id: 'S1',
    entry: { seq: 3, type: 'message', role: 'assistant', text: 'It reads 41%.', created_at: '2026-10-06T10:00:02Z' } });
  ctx.handle({ kind: 'idle', session_id: 'S1' });
  ctx.handle({ kind: 'working', session_id: 'S1' });

  for (const n of shown) assert.ok(t.children.includes(n), 'an entry already on screen was drawn again');
  assert.strictEqual(pre.hidden, false, 'a result the reader had opened closed again');
  assert.match(textOf(t), /It reads 41%\./, 'the new entry is not on screen');
  assert.ok(find(t, 'thinking'), 'working again shows no thinking row');
});

// A conversation opened while it is working hears its entries over the socket
// before the transcript it asked for has come back. The transcript was read
// before they were written, so they are not in it, and the page used to replace
// what it held with that transcript and lose them: the message just sent and
// the answer to it missing until the socket next reconnected.
test('an entry that arrives while the conversation is loading is kept', async () => {
  const entries = [
    { seq: 0, type: 'prompt', sections: [], text: 'system prompt', created_at: '2026-10-06T10:00:00Z' },
    { seq: 1, type: 'message', role: 'user', text: 'Check the sensor.', created_at: '2026-10-06T10:00:00Z' },
  ];
  const ctx = conversationScreen(session({ id: 'S1' }), entries);
  const held = [];
  const fetch = ctx.fetch;
  ctx.fetch = (p, o) => /\/transcript$/.test(p) ? new Promise(r => held.push(() => r(fetch(p, o)))) : fetch(p, o);
  const opening = ctx.viewSession(node('div'));
  await new Promise(r => setImmediate(r));
  assert.strictEqual(held.length, 1, 'the transcript was not asked for');

  const late = [
    { seq: 2, type: 'message', role: 'user', text: 'RACE: and the other one?', created_at: '2026-10-06T10:00:02Z' },
    { seq: 3, type: 'message', role: 'assistant', text: 'RACE: it reads 39%.', created_at: '2026-10-06T10:00:03Z' },
  ];
  for (const entry of late) ctx.handle({ kind: 'entry', session_id: 'S1', entry });
  held.splice(0).forEach(f => f());
  await opening;

  const seqs = JSON.parse(vm.runInContext('JSON.stringify(state.entries.map(e => e.seq))', ctx));
  assert.deepStrictEqual(seqs, [0, 1, 2, 3], 'what arrived while loading was lost or doubled');
  const text = textOf(ctx._id('transcript'));
  assert.match(text, /and the other one\?/, 'the message sent while loading is not on screen');
  assert.match(text, /it reads 39%/, 'the answer that arrived while loading is not on screen');

  // Heard again — a socket that delivered it twice, a catch-up overlapping it —
  // an entry is still shown once.
  ctx.handle({ kind: 'entry', session_id: 'S1', entry: late[1] });
  assert.deepStrictEqual(JSON.parse(vm.runInContext('JSON.stringify(state.entries.map(e => e.seq))', ctx)), [0, 1, 2, 3], 'an entry heard twice was added twice');
  assert.strictEqual((textOf(ctx._id('transcript')).match(/it reads 39%/g) || []).length, 1, 'an entry heard twice is drawn twice');
});

// The header and the status line describe the conversation as it stands. A
// first message earns it a title and every turn moves its cost and context,
// and both used to keep the figures the conversation was opened with — "New
// session", $0.0000, 0 tokens — however long it stayed open.
test('the header and status line follow the conversation while it is open', async () => {
  const opened = session({ id: 'S1', title: 'New session', cost: 0, context_used: 0 });
  const routes = { '/sessions/S1': { session: opened }, '/sessions/S1/transcript': [], '/sessions': [opened] };
  const ctx = load(routes);
  ctx.location.hash = '#session/S1';
  vm.runInContext("state.view = 'session'; state.arg = 'S1';", ctx);
  await ctx.viewSession(node('div'));
  assert.strictEqual(ctx._id('title').textContent, 'New session');

  // The first answer titles it: the list moves, and the rail reads it.
  const titled = session({ id: 'S1', title: 'Kiln firing log', cost: 0.0026, context_used: 331 });
  routes['/sessions'] = [titled];
  ctx.handle({ kind: 'sessions' });
  await new Promise(r => setImmediate(r));
  assert.strictEqual(ctx._id('title').textContent, 'Kiln firing log', 'the header kept the title it opened with');
  assert.match(textOf(ctx._id('statusline')), /\$0\.0026/, 'the status line kept the cost it opened with');
  assert.match(textOf(ctx._id('statusline')), /331 \/ 40,000/, 'the status line kept the context it opened with');

  // The turn ends after its cost is counted, and the page reads it then too.
  routes['/sessions/S1'] = { session: session({ id: 'S1', title: 'Kiln firing log', cost: 0.0051, context_used: 702 }) };
  ctx.handle({ kind: 'idle', session_id: 'S1' });
  await new Promise(r => setImmediate(r));
  assert.match(textOf(ctx._id('statusline')), /\$0\.0051/, 'the end of a turn did not move the cost');
  assert.match(textOf(ctx._id('statusline')), /702 \/ 40,000/, 'the end of a turn did not move the context');
});

// A link can outlive what it names: a conversation deleted on another device,
// a fork's origin, a notification tapped late. Opening one used to leave the
// pane blank under the previous conversation's header — its title, and actions
// that still acted on it — with the refusal thrown and caught by nothing.
test('a conversation that no longer exists says so, under a header of its own', async () => {
  const there = session({ id: 'S1', title: 'Kiln firing log' });
  const ctx = load({ '/sessions/S1': { session: there }, '/sessions/S1/transcript': [], '/sessions': [there] });
  const fetch = ctx.fetch;
  ctx.fetch = (p, o) => /^\/sessions\/GONE/.test(p)
    ? Promise.resolve({ ok: false, status: 404, text: async () => '{"error":"no such session"}' })
    : fetch(p, o);
  ctx.location.hash = '#session/S1';
  await ctx.route();
  assert.strictEqual(ctx._id('title').textContent, 'Kiln firing log');

  ctx.location.hash = '#session/GONE';
  await ctx.route();
  assert.notStrictEqual(ctx._id('title').textContent, 'Kiln firing log', 'the header still names the conversation left');
  assert.deepStrictEqual(headerActions(ctx).map(b => b.textContent), [], 'the header still offers the last conversation\'s actions');
  assert.match(textOf(ctx._id('view')), /no longer exists|does not exist/i, 'the pane does not say what happened');
  assert.strictEqual(vm.runInContext('state.session', ctx), null, 'the page still holds the conversation it left');
});

// ---------- banners ----------

// A paused scheduler is one banner across every screen (jobs.html, "Circuit
// breaker"). It names the cause in a line, in words: what the gateway said,
// not the JSON it said it in. Tapped, it opens to the whole cause and what
// happens next.
test('a paused scheduler is one banner naming its cause, opening to the rest', async () => {
  const reason = 'openrouter 402: {"error":{"message":"Insufficient credits. Add more at the credits page.","code":402}}';
  const ctx = load({ '/status': { breaker: { open: true, reason, opened_at: new Date(Date.now() - 12 * 60000).toISOString() } } });
  await ctx.readStatus();
  const b = ctx._id('breaker');
  assert.strictEqual(b.hidden, false, 'a paused scheduler shows no banner');
  const head = find(b, 'why');
  assert.ok(head, 'the banner has no line to open it by');
  assert.match(textOf(head), /Jobs are paused/);
  assert.match(textOf(head), /Insufficient credits/, 'the banner does not name the cause');
  assert.doesNotMatch(textOf(b), /\{"error"/, 'the gateway\'s JSON is shown as the cause');
  const more = find(b, 'more');
  assert.strictEqual(more.hidden, true, 'the banner opens on its own');
  head.onclick();
  assert.strictEqual(more.hidden, false, 'tapping the banner does not open it');
  assert.strictEqual(head.getAttribute('aria-expanded'), 'true');
  assert.match(textOf(more), /every five minutes/, 'the banner does not say what happens next');
  assert.match(textOf(more), /12m ago/, 'the banner does not say since when');

  // Told again by the agent, as it is on every status event, it stays open.
  await ctx.readStatus();
  assert.strictEqual(find(ctx._id('breaker'), 'more').hidden, false, 'reading the status again closed the banner');
});

test('a running scheduler shows no banner', async () => {
  const ctx = load({ '/status': { breaker: { open: false, reason: '' } } });
  await ctx.readStatus();
  assert.strictEqual(ctx._id('breaker').hidden, true);
});

// The socket is the page's line to the agent. A phone woken from its pocket
// takes a moment to open it again, which says nothing; down for longer, a line
// across the top says so, and goes when it opens again.
test('a connection down for longer than a moment says so, and goes when it is back', async () => {
  const ctx = load({ '/sessions': [] });
  const timers = [];
  ctx.setTimeout = (f, ms) => timers.push({ f, ms });
  ctx.clearTimeout = id => { if (timers[id - 1]) timers[id - 1].f = null; };
  const grace = vm.runInContext('LINK_GRACE', ctx);
  const elapse = ms => timers.filter(t => t.f && t.ms === ms).forEach(t => { const f = t.f; t.f = null; f(); });
  const conn = ctx._id('conn');

  ctx.connect();
  vm.runInContext('ws', ctx).onopen();
  assert.strictEqual(conn.hidden, true, 'an open connection says it is down');
  vm.runInContext('ws', ctx).onclose();
  assert.strictEqual(conn.hidden, true, 'a connection down for a moment already says so');
  elapse(grace);
  assert.strictEqual(conn.hidden, false, 'a connection down for longer does not say so');
  assert.match(textOf(conn), /Not connected to the agent/);

  ctx.connect();
  vm.runInContext('ws', ctx).onopen();
  assert.strictEqual(conn.hidden, true, 'the line stays once the connection is back');
});

test('a device that goes offline says so at once', async () => {
  const ctx = load({});
  ctx.navigator.onLine = false;
  ctx.linked(false, true);
  const conn = ctx._id('conn');
  assert.strictEqual(conn.hidden, false);
  assert.match(textOf(conn), /This device is offline/);
});

// The worker carries pushes where a device takes them, and the page saying a
// device is offline everywhere (webui.html, "Installation"), so it is
// registered wherever a browser has one, push or no push.
test('the worker is registered on a device that takes no pushes', async () => {
  const ctx = load({});
  const registered = [];
  ctx.navigator.serviceWorker = { register: async p => { registered.push(p); return {}; } };
  assert.notStrictEqual(vm.runInContext('pushSupport(pushEnv())', ctx), 'push', 'the device takes pushes after all');
  await ctx.registerWorker();
  assert.deepStrictEqual(registered, ['/sw.js']);
});

// ---------- states ----------

// blankOf reads what a screen shows in place of what it would hold: its
// heading, all it says, and the buttons it offers.
const blankOf = v => {
  const b = find(v, 'blank');
  if (!b) return null;
  const h = b.children.find(c => c.tagName === 'h2');
  const buttons = findAll(b, 'btn');
  return { title: h && h.textContent, says: textOf(b), actions: buttons.map(x => x.textContent), buttons };
};

// A list with nothing in it used to be a grey sentence in a dashed box. It
// says what would be there and how it gets there, and offers the one thing to
// do about it where there is one.
test('an empty list says what fills it, and offers to start it where it can', async () => {
  const ctx = load({ '/sessions': [], '/jobs': [], '/skills': { skills: [] } });
  const v = node('div');
  await ctx.viewSessions(v);
  let b = blankOf(v);
  assert.ok(b, 'an empty conversation list is not a designed state');
  assert.strictEqual(b.title, 'No conversations yet');
  assert.deepStrictEqual(b.actions, ['New conversation', 'Import'], 'the empty list does not offer to start one');
  assert.ok(!find(v, 'toolbar'), 'an empty list still offers to sort and search nothing');
  b.buttons[0].onclick();
  assert.strictEqual(ctx.location.hash, '#new');

  const j = node('div');
  await ctx.viewJobs(j);
  b = blankOf(j);
  assert.strictEqual(b && b.title, 'No jobs scheduled');
  assert.match(b.says, /in a conversation/, 'the empty jobs screen does not say where a job comes from');

  const s = node('div');
  vm.runInContext("state.arg = undefined;", ctx);
  await ctx.viewSkills(s);
  b = blankOf(s);
  assert.strictEqual(b && b.title, 'No skills yet');
  assert.deepStrictEqual(b.actions, ['New skill']);
  b.buttons[0].onclick();
  assert.strictEqual(ctx.location.hash, '#skills/+new');

  for (const [name, n] of [['conversations', v], ['jobs', j], ['skills', s]]) {
    assert.ok(!find(n, 'empty'), `the empty ${name} screen is still a bare sentence in a box`);
  }
});

test('search says what it looks for before anything is typed, and when nothing matches', async () => {
  const ctx = load({ '/search?q=kiln': [] });
  vm.runInContext("state.arg = undefined;", ctx);
  const v = node('div');
  await ctx.viewSearch(v);
  let b = blankOf(v);
  assert.strictEqual(b && b.title, 'Search every conversation', 'the search screen is a bare input');
  assert.match(b.says, /start/, 'it does not say a word matches as a prefix');
  const inp = v.children.find(c => c.tagName === 'input');
  inp.value = 'kiln';
  await inp.onchange();
  b = blankOf(v);
  assert.strictEqual(b && b.title, 'No matches for “kiln”');
});

// A screen is drawn from requests that take their time. While they do, the
// view says it is busy, and a line under the header moves once the wait is
// long enough to notice; only the newest draw clears it.
test('a screen is marked busy until its answers arrive', async () => {
  const ctx = load({ '/jobs': [] });
  const fetch = ctx.fetch;
  const held = [];
  ctx.fetch = (p, o) => new Promise(r => held.push(() => r(fetch(p, o))));
  const busy = () => [ctx._id('view').getAttribute('aria-busy'), ctx._id('busy').hidden];
  const tick = () => new Promise(r => setImmediate(r));

  vm.runInContext("state.view = 'jobs';", ctx);
  const first = ctx.render();
  assert.deepStrictEqual(busy(), ['true', false], 'a screen waiting on the agent is not marked busy');
  const second = ctx.render();
  held.shift()();
  await first;
  assert.deepStrictEqual(busy(), ['true', false], 'a draw already replaced cleared the mark of the one on screen');
  held.shift()();
  await second;
  await tick();
  assert.deepStrictEqual(busy(), ['false', true], 'a screen drawn is still marked busy');

  ctx.fetch = () => Promise.reject(new TypeError('Failed to fetch'));
  await ctx.render();
  assert.deepStrictEqual(busy(), ['false', true], 'a screen that failed is still marked busy');
});

// A screen whose answers did not come says which of the ways that happens it
// was, in words, and offers the way on.
test('a screen the agent cannot be reached for says so, and tries again', async () => {
  const ctx = load({ '/jobs': [] });
  const fetch = ctx.fetch;
  let down = true;
  ctx.fetch = (p, o) => down ? Promise.reject(new TypeError('Failed to fetch')) : fetch(p, o);
  ctx.location.hash = '#jobs';
  await ctx.route();
  const v = ctx._id('view');
  let b = blankOf(v);
  assert.strictEqual(b && b.title, 'The agent cannot be reached');
  assert.doesNotMatch(b.says, /Failed to fetch/, 'the browser\'s words for it are shown');
  assert.deepStrictEqual(b.actions, ['Try again']);
  down = false;
  await b.buttons[0].onclick();
  assert.strictEqual(blankOf(v).title, 'No jobs scheduled', 'trying again did not draw the screen');
});

test('a screen the agent refused says what it answered, and offers to try again', async () => {
  const ctx = load({ '/jobs': [] });
  ctx.fetch = async () => ({ ok: false, status: 500, text: async () => '{"error":"the scheduler is busy"}' });
  ctx.location.hash = '#jobs';
  await ctx.route();
  const b = blankOf(ctx._id('view'));
  assert.strictEqual(b && b.title, 'This screen did not load');
  assert.match(b.says, /the scheduler is busy/, 'what the agent answered is not shown');
  assert.deepStrictEqual(b.actions, ['Try again']);
});

// A proxy in front of an agent that is down answers for it, in a page of its
// own: that is the agent not answering, not a message to show.
test('a proxy answering for an agent that is down is read as the agent not answering', async () => {
  const ctx = load({ '/jobs': [] });
  ctx.fetch = async () => ({ ok: false, status: 502, text: async () => '<html><body><h1>502 Bad Gateway</h1></body></html>' });
  ctx.location.hash = '#jobs';
  await ctx.route();
  const b = blankOf(ctx._id('view'));
  assert.strictEqual(b && b.title, 'The agent is not answering');
  assert.doesNotMatch(b.says, /<html|Bad Gateway/, 'the proxy\'s page is shown as the message');
});

test('a conversation that no longer exists offers the way back to the list', async () => {
  const ctx = load({});
  ctx.fetch = async () => ({ ok: false, status: 404, text: async () => '{"error":"no such session"}' });
  ctx.location.hash = '#session/GONE';
  await ctx.route();
  const b = blankOf(ctx._id('view'));
  assert.strictEqual(b && b.title, 'This conversation no longer exists');
  assert.deepStrictEqual(b.actions, ['Back to conversations']);
  b.buttons[0].onclick();
  assert.strictEqual(ctx.location.hash, '#sessions');
});

// The connection coming back is when a screen that could not reach the agent
// can: the socket opening draws it again without being asked.
test('a screen that could not reach the agent is drawn again when the socket opens', async () => {
  const ctx = load({ '/jobs': [] });
  const fetch = ctx.fetch;
  let down = true;
  ctx.fetch = (p, o) => down ? Promise.reject(new TypeError('Failed to fetch')) : fetch(p, o);
  ctx.location.hash = '#jobs';
  await ctx.route();
  assert.strictEqual(blankOf(ctx._id('view')).title, 'The agent cannot be reached');
  down = false;
  await ctx.catchUp();
  await new Promise(r => setImmediate(r));
  assert.strictEqual(blankOf(ctx._id('view')).title, 'No jobs scheduled', 'the socket opening left the failure on screen');
});

// Opening a section of the prompt opens that section. It used to draw the
// whole conversation again to do it, closing every tool result the reader had
// opened further down.
test('opening a prompt section leaves the rest of the conversation as it was', async () => {
  const entries = [
    { seq: 0, type: 'prompt', sections: [{ name: 'persona', text: 'PERSONA TEXT', tokens: 5 }], text: 'system prompt', created_at: '2026-10-06T10:00:00Z' },
    { seq: 1, type: 'message', role: 'user', text: 'Check the sensor.', created_at: '2026-10-06T10:00:00Z' },
    { seq: 2, type: 'message', role: 'tool', tool_name: 'clock', tool_result: '{"ok":true,"content":"10:00"}', created_at: '2026-10-06T10:00:01Z' },
  ];
  const ctx = conversationScreen(session({ id: 'S1' }), entries);
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const shown = t.children.slice();
  const pre = find(t, 'tool').children.find(c => c.tagName === 'pre');
  pre.hidden = false;

  const opened = () => {
    const sec = find(find(t, 'prompt'), 'sec');
    const body = sec.children.find(c => c.tagName === 'pre');
    return body ? body.children.map(c => c.textContent).join('') : null;
  };
  const toggle = () => find(find(t, 'prompt'), 'sec').children[0].children.find(c => c.tagName === 'button');
  toggle().onclick();
  assert.strictEqual(opened(), 'PERSONA TEXT', 'the section did not open');
  for (const n of shown) assert.ok(t.children.includes(n), 'opening a section drew the conversation again');
  assert.strictEqual(pre.hidden, false, 'opening a section closed a tool result the reader had opened');
  toggle().onclick();
  assert.strictEqual(opened(), null, 'the section did not close again');
});

// ---------- unread ----------

const said = (seq, role, text) => ({ seq, type: 'message', role, text, created_at: '2026-09-29T10:00:00Z' });

function unreadScreen(sess, entries, sessions) {
  const routes = {
    '/sessions/S1': { session: sess },
    '/sessions/S1/transcript': entries,
    '/sessions': sessions || [sess],
  };
  const ctx = load(routes);
  // What the agent holds, which a test moves on when something is written.
  ctx._routes = routes;
  ctx.location.hash = '#session/S1';
  vm.runInContext("state.view = 'session'; state.arg = 'S1';", ctx);
  return ctx;
}

const readsOf = ctx => (ctx._calls || []).filter(c => c.method === 'POST' && /\/read$/.test(c.path));

// Opening a conversation reads what it shows, and the rail says so at once. It
// cannot wait for the server's word over the socket: a phone back from the
// background has no socket yet, and the badge would stay until something else
// happened to move the list.
test('opening a conversation marks what it shows read and redraws the rail', async () => {
  const entries = [said(1, 'user', 'Hi'), said(2, 'assistant', 'Hello.'), said(3, 'assistant', 'Reminder.')];
  const ctx = unreadScreen(session({ id: 'S1', unread: 2, read_through: 1 }), entries);
  // The agent answers that the read cleared the two it counted.
  ctx._routes['POST /sessions/S1/read'] = { cleared: true };
  await ctx.viewSession(node('div'));
  await new Promise(r => setImmediate(r));

  const reads = readsOf(ctx);
  assert.strictEqual(reads.length, 1, 'opening did not mark the conversation read');
  assert.deepStrictEqual(JSON.parse(reads[0].body), { through: 3 }, 'the read did not name what was shown');
  const after = ctx._calls.slice(ctx._calls.indexOf(reads[0]) + 1);
  assert.ok(after.some(c => c.method === 'GET' && c.path === '/sessions'), 'the rail was not redrawn after the read');
});

// The operator picks up where they stopped: the first thing they have not seen
// is at the top of the screen, under a line that says where reading stopped.
test('a conversation with unread messages opens at the first of them', async () => {
  const entries = [said(1, 'user', 'Hi'), said(2, 'assistant', 'Hello.'),
    said(3, 'user', 'Remind me.'), said(4, 'assistant', 'Reminder one.'), said(5, 'assistant', 'Reminder two.')];
  const ctx = unreadScreen(session({ id: 'S1', unread: 2, read_through: 2 }), entries);
  const main = ctx._id('main');
  main.scrollHeight = 5000; main.clientHeight = 500; main.scrollTop = 0;
  await ctx.viewSession(node('div'));

  const t = ctx._id('transcript');
  const at = t.children.findIndex(c => String(c.className).split(/\s+/).includes('unread-mark'));
  assert.ok(at >= 0, 'no line marks where the unread messages begin');
  assert.strictEqual(textOf(t.children[at + 1]).includes('Remind me.'), true,
    'the line is not before the first entry after the read point');
  assert.ok(t.children[at]._scrolledInto, 'the conversation did not open at the unread line');
  assert.strictEqual(main.scrollTop, 0, 'the conversation jumped past the unread messages to the end');
});

test('a conversation with nothing unread opens at the end, unmarked', async () => {
  const entries = [said(1, 'user', 'Hi'), said(2, 'assistant', 'Hello.')];
  const ctx = unreadScreen(session({ id: 'S1', unread: 0, read_through: 2 }), entries);
  const main = ctx._id('main');
  main.scrollHeight = 5000; main.clientHeight = 500; main.scrollTop = 0;
  await ctx.viewSession(node('div'));
  assert.ok(!find(ctx._id('transcript'), 'unread-mark'), 'a read conversation shows an unread line');
  assert.strictEqual(main.scrollTop, 5000, 'a read conversation did not open at its end');
});

// A reply that arrives on screen is read as it arrives. Left alone, the count
// on the rail would rise for the conversation being looked at.
test('a message arriving in the conversation on screen is read', async () => {
  const ctx = unreadScreen(session({ id: 'S1', read_through: 1 }), [said(1, 'user', 'Hi')]);
  await ctx.viewSession(node('div'));
  const before = readsOf(ctx).length;

  ctx.handle({ kind: 'entry', session_id: 'S1', entry: said(2, 'assistant', 'Hello.') });
  await new Promise(r => setImmediate(r));
  const reads = readsOf(ctx).slice(before);
  assert.strictEqual(reads.length, 1, 'the message on screen was not marked read');
  assert.deepStrictEqual(JSON.parse(reads[0].body), { through: 2 });

  ctx.handle({ kind: 'entry', session_id: 'OTHER', entry: said(9, 'assistant', 'Elsewhere.') });
  await new Promise(r => setImmediate(r));
  assert.strictEqual(readsOf(ctx).length, before + 1, 'a message in another conversation was marked read');
});

// Most of what arrives on screen is a tool call or its result, and reading past
// it clears no count. Redrawing the rail for every one of those sent the agent
// for the whole session list — its costliest answer — once per entry per page.
test('a read that clears nothing leaves the rail alone', async () => {
  const ctx = unreadScreen(session({ id: 'S1', read_through: 1 }), [said(1, 'user', 'Hi')]);
  await ctx.viewSession(node('div'));
  await new Promise(r => setImmediate(r));
  ctx._routes['POST /sessions/S1/read'] = { cleared: false };
  const before = ctx._calls.length;

  ctx.handle({ kind: 'entry', session_id: 'S1',
    entry: { seq: 2, type: 'message', role: 'tool', tool_name: 'clock', tool_result: '{}', created_at: '2026-09-29T10:00:00Z' } });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const after = ctx._calls.slice(before);
  assert.strictEqual(after.filter(c => c.method === 'POST' && /\/read$/.test(c.path)).length, 1,
    'the entry on screen was not read');
  assert.ok(!after.some(c => c.method === 'GET' && c.path === '/sessions'),
    'a read that cleared nothing redrew the rail');
});

// Hidden, the page is not being read, whatever it shows. It is read when it is
// looked at again.
test('a message arriving while the page is hidden stays unread until it is shown', async () => {
  const ctx = unreadScreen(session({ id: 'S1', read_through: 1 }), [said(1, 'user', 'Hi')]);
  await ctx.viewSession(node('div'));
  const before = readsOf(ctx).length;

  ctx.document.hidden = true;
  ctx._routes['/sessions/S1/transcript'] = [said(1, 'user', 'Hi'), said(2, 'assistant', 'Hello.')];
  ctx.handle({ kind: 'entry', session_id: 'S1', entry: said(2, 'assistant', 'Hello.') });
  await new Promise(r => setImmediate(r));
  assert.strictEqual(readsOf(ctx).length, before, 'a message nobody could see was marked read');

  ctx.document.hidden = false;
  ctx.onVisible();
  await new Promise(r => setImmediate(r));
  const reads = readsOf(ctx).slice(before);
  assert.strictEqual(reads.length, 1, 'coming back to the page did not read what it shows');
  assert.deepStrictEqual(JSON.parse(reads[0].body), { through: 2 });
});

// Two redraws of the rail can be in flight at once: one for the route change,
// one for the list moving. Whichever answers last must not be the older one.
test('an older answer does not overwrite a newer one on the rail', async () => {
  const ctx = load({});
  vm.runInContext("state.view = 'jobs';", ctx);
  const pending = [];
  ctx.fetch = (p, opts) => new Promise(res => pending.push({ p, res }));
  const first = ctx.renderSidebar();
  const second = ctx.renderSidebar();
  const reply = list => ({ ok: true, status: 200, text: async () => JSON.stringify(list) });
  pending[1].res(reply([session({ id: 'S1', unread: 0 })]));
  await second;
  pending[0].res(reply([session({ id: 'S1', unread: 3 })]));
  await first;
  const rows = findAll(ctx._id('side-list'), 'side-item');
  assert.strictEqual(rows.length, 1);
  assert.ok(!find(rows[0], 'badge'), 'a stale count came back after the newer one was drawn');
});

// A socket that dropped missed every change to the list while it was down.
// It is read again wherever it is drawn: in the rail beside another screen, or
// in the pane on the list screen.
test('the list is read again when the socket connects', async () => {
  for (const view of ['jobs', 'sessions']) {
    const ctx = load({ '/sessions': [], '/jobs': [] });
    vm.runInContext(`state.view = '${view}';`, ctx);
    let sock;
    ctx.WebSocket = function () { sock = this; };
    ctx.connect();
    const before = (ctx._calls || []).filter(c => c.path === '/sessions').length;
    sock.onopen();
    await new Promise(r => setImmediate(r));
    const after = ctx._calls.filter(c => c.path === '/sessions').length;
    assert.strictEqual(after, before + 1, `connecting did not read the list again beside ${view}`);
  }
});

// ---------- another device ----------

// The same conversation is open on a laptop and a phone. Whatever one of them
// sends, the other shows without a reload, including what it missed while it
// was asleep or its socket was down.

test('a reconnected socket brings the conversation on screen up to date', async () => {
  const ctx = unreadScreen(session({ id: 'S1', read_through: 1 }), [said(1, 'user', 'Hi')]);
  let sock;
  ctx.WebSocket = function () { sock = this; this.readyState = 0; };
  ctx.connect();
  await ctx.viewSession(node('div'));

  ctx._routes['/sessions/S1/transcript'] = [said(1, 'user', 'Hi'), said(2, 'user', 'Sent from the phone.')];
  sock.readyState = 1;
  sock.onopen();
  await new Promise(r => setImmediate(r));
  assert.match(textOf(ctx._id('transcript')), /Sent from the phone\./,
    'a message sent while the socket was down did not appear');
});

test('a page shown again shows what was sent elsewhere, and reads it', async () => {
  const ctx = unreadScreen(session({ id: 'S1', read_through: 1 }), [said(1, 'user', 'Hi')]);
  let sock;
  ctx.WebSocket = function () { sock = this; this.readyState = 1; };
  ctx.WebSocket.OPEN = 1;
  ctx.connect();
  await ctx.viewSession(node('div'));
  const before = readsOf(ctx).length;

  // The socket still looks open: a phone back from the background can hold one
  // that heard nothing, so what is on screen is read again whatever it says.
  ctx._routes['/sessions/S1/transcript'] = [said(1, 'user', 'Hi'),
    said(2, 'user', 'Sent from the laptop.'), said(3, 'assistant', 'Answered.')];
  ctx.onVisible();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.match(textOf(ctx._id('transcript')), /Sent from the laptop\.[\s\S]*Answered\./,
    'what was sent from the other device did not appear');
  const reads = readsOf(ctx).slice(before);
  assert.deepStrictEqual(reads.map(r => JSON.parse(r.body)), [{ through: 3 }],
    'what was caught up on was not read through its newest entry');
});

test('a page shown again with a closed socket reconnects at once, only once', async () => {
  const ctx = unreadScreen(session({ id: 'S1', read_through: 1 }), [said(1, 'user', 'Hi')]);
  const socks = [];
  const timers = new Map();
  ctx.setTimeout = f => { timers.set(timers.size + 1, f); return timers.size; };
  ctx.clearTimeout = h => timers.delete(h);
  ctx.WebSocket = function () { socks.push(this); this.readyState = 0; };
  ctx.WebSocket.OPEN = 1; ctx.WebSocket.CONNECTING = 0;
  ctx.connect();
  socks[0].readyState = 3;
  socks[0].onclose();
  assert.strictEqual(socks.length, 1, 'reconnected before the wait');

  ctx.document.hidden = false;
  await ctx.onVisible();
  assert.strictEqual(socks.length, 2, 'a page shown with its socket closed did not reconnect at once');

  for (const f of timers.values()) f();
  assert.strictEqual(socks.length, 2, 'the waiting reconnect opened a second socket');
});

// A long conversation is a large download, and a phone comes back to the page
// often. What it already holds is not fetched again: it asks for what was
// written since, and draws only that.
const fromZero = (seq, role, text) => ({ seq, type: 'message', role, text, created_at: '2026-10-06T10:00:00Z' });

test('catching up reads only what was written since, and draws only that', async () => {
  const ctx = unreadScreen(session({ id: 'S1', read_through: 1 }),
    [fromZero(0, 'user', 'Hi'), fromZero(1, 'assistant', 'Hello.')]);
  let sock;
  ctx.WebSocket = function () { sock = this; this.readyState = 1; };
  ctx.WebSocket.OPEN = 1;
  ctx.connect();
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const shown = t.children.slice();
  ctx._routes['/sessions/S1/transcript?from=2'] = [fromZero(2, 'user', 'Sent from the laptop.')];
  ctx._calls = [];

  await ctx.onVisible();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const reads = ctx._calls.filter(c => /\/transcript/.test(c.path)).map(c => c.path);
  assert.deepStrictEqual(reads, ['/sessions/S1/transcript?from=2'], 'the whole conversation was fetched again');
  assert.match(textOf(t), /Sent from the laptop\./, 'what was written elsewhere did not appear');
  for (const n of shown) assert.ok(t.children.includes(n), 'what was already on screen was drawn again');
});

// Opening a conversation needs the session and its transcript, and neither
// waits for the other.
test('opening a conversation asks for the session and its transcript together', async () => {
  const ctx = unreadScreen(session({ id: 'S1' }), [fromZero(0, 'user', 'Hi')]);
  const pending = [];
  const real = ctx.fetch;
  ctx.fetch = (p, opts) => new Promise(res => pending.push({ p, go: () => res(real(p, opts)) }));
  const opened = ctx.viewSession(node('div'));
  await new Promise(r => setImmediate(r));
  assert.deepStrictEqual(pending.map(x => x.p).sort(), ['/sessions/S1', '/sessions/S1/transcript'],
    'the transcript waited for the session');
  ctx.fetch = real;
  for (const x of pending) x.go();
  await opened;
  assert.match(textOf(ctx._id('transcript')), /Hi/);
});

test('catching up with nothing new changes nothing on screen', async () => {
  const ctx = unreadScreen(session({ id: 'S1', read_through: 1 }),
    [fromZero(0, 'user', 'Hi'), fromZero(1, 'assistant', 'Hello.')]);
  ctx.WebSocket = function () { this.readyState = 1; };
  ctx.WebSocket.OPEN = 1;
  ctx.connect();
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const shown = t.children.slice();
  ctx._routes['/sessions/S1/transcript?from=2'] = [];
  ctx._calls = [];

  await ctx.onVisible();
  await new Promise(r => setImmediate(r));
  assert.deepStrictEqual(t.children, shown, 'nothing new arrived and the conversation was drawn again');
});

// ---------- signed out ----------

// The agent sits behind a password the proxy asks for, and a browser forgets it.
// Every request the page makes is then refused and answered with a request for
// the password, and a phone that is asked for it by several requests at once —
// the socket, the rail, the conversation — can crash rather than ask. So a page
// coming back makes one request first, and when that one is refused it reloads:
// the password is asked for once, by the page itself, the way it was at first.

test('a page shown again checks in with one request before making any other', async () => {
  const ctx = unreadScreen(session({ id: 'S1', read_through: 1 }), [said(1, 'user', 'Hi')]);
  const socks = [];
  ctx.WebSocket = function () { socks.push(this); this.readyState = 3; };
  ctx.WebSocket.OPEN = 1; ctx.WebSocket.CONNECTING = 0;
  await ctx.viewSession(node('div'));
  ctx._calls = [];
  ctx.document.hidden = false;
  const shown = ctx.onVisible();
  assert.deepStrictEqual(ctx._calls.map(c => c.path), ['/status'], 'more than one request went out before the check');
  assert.strictEqual(socks.length, 0, 'the socket opened before the check');
  await shown;
  await new Promise(r => setImmediate(r));
  assert.strictEqual(socks.length, 1, 'the socket did not open after the check');
  assert.ok(ctx._calls.some(c => c.path === '/sessions/S1/transcript'), 'the conversation was not read after the check');
});

test('a page shown again while signed out reloads, having made one request', async () => {
  const ctx = unreadScreen(session({ id: 'S1', read_through: 1 }), [said(1, 'user', 'Hi')]);
  const socks = [];
  ctx.WebSocket = function () { socks.push(this); this.readyState = 3; };
  ctx.WebSocket.OPEN = 1; ctx.WebSocket.CONNECTING = 0;
  ctx._calls = [];
  ctx._signedOut = true;
  ctx.document.hidden = false;
  await ctx.onVisible();
  await new Promise(r => setImmediate(r));
  assert.deepStrictEqual(ctx._calls.map(c => c.path), ['/status'], 'a refused page went on asking');
  assert.strictEqual(socks.length, 0, 'a refused page opened a socket');
  assert.strictEqual(ctx._reloads, 1, 'a refused page did not reload to ask for the password');
});

test('a page shown again twice in quick succession checks in once', async () => {
  const ctx = unreadScreen(session({ id: 'S1', read_through: 1 }), [said(1, 'user', 'Hi')]);
  ctx.WebSocket = function () { this.readyState = 3; };
  ctx.WebSocket.OPEN = 1; ctx.WebSocket.CONNECTING = 0;
  ctx._calls = [];
  ctx._signedOut = true;
  ctx.document.hidden = false;
  await Promise.all([ctx.onVisible(), ctx.onVisible()]);
  assert.strictEqual(ctx._calls.filter(c => c.path === '/status').length, 1, 'the check went out twice');
  assert.strictEqual(ctx._reloads, 1, 'the page reloaded more than once');
});

test('a dropped socket checks in before opening again, and reloads when signed out', async () => {
  const ctx = unreadScreen(session({ id: 'S1', read_through: 1 }), [said(1, 'user', 'Hi')]);
  const socks = [];
  const timers = [];
  ctx.setTimeout = f => { timers.push(f); return timers.length; };
  ctx.clearTimeout = () => {};
  ctx.WebSocket = function () { socks.push(this); this.readyState = 0; };
  ctx.WebSocket.OPEN = 1; ctx.WebSocket.CONNECTING = 0;
  ctx.connect();
  ctx._calls = [];
  ctx._signedOut = true;
  socks[0].readyState = 3;
  socks[0].onclose();
  await timers.shift()();
  await new Promise(r => setImmediate(r));
  assert.deepStrictEqual(ctx._calls.map(c => c.path), ['/status'], 'the retry asked for more than the check');
  assert.strictEqual(socks.length, 1, 'a socket was opened against a refusal');
  assert.strictEqual(ctx._reloads, 1, 'a refused retry did not reload');
});

test('an idle conversation shows no indicator', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  assert.ok(!/working/.test(textOf(ctx._id('statusline'))));
});

test('sending a message shows the indicator before the server answers', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  const form = findAll(ctx._id('foot'), 'composer')[0];
  form.children.find(c => c.tagName === 'textarea').value = 'hello';
  await form.onsubmit({ preventDefault() {} });
  assert.match(textOf(ctx._id('statusline')), /working\s+0s/);
});

// Opening a conversation is opening it to say something, so on a keyboard the
// cursor is already in the composer. On a touch screen it is not: focus would
// raise the keyboard over what was opened to be read.
test('opening a conversation on a keyboard puts the cursor in the composer', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  const ta = composerOf(ctx).children.find(c => c.tagName === 'textarea');
  assert.ok(ta._focused, 'the composer was not focused');
  assert.strictEqual(ta._focused.preventScroll, true, 'focusing the composer scrolled the transcript');

  const touch = conversationScreen(session({ id: 'S1' }));
  touch.matchMedia = () => ({ matches: false });
  await touch.viewSession(node('div'));
  assert.ok(!composerOf(touch).children.find(c => c.tagName === 'textarea')._focused,
    'a touch screen had its keyboard raised on opening');
});

// Up walks back through what the operator has sent in this conversation, the
// way a shell walks its history, and down walks forward to what was being typed.
const key = (k, over) => Object.assign({ key: k, preventDefault() { this.prevented = true; } }, over);
const at = (ta, i) => { ta.selectionStart = ta.selectionEnd = i == null ? ta.value.length : i; };

test('up and down step through the messages sent in this conversation', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }), [
    { seq: 1, type: 'message', role: 'user', text: 'How warm is it?' },
    { seq: 2, type: 'message', role: 'assistant', text: '21.5 degrees.' },
    { seq: 3, type: 'message', role: 'user', text: 'Check the sensors', job_id: 'J1' },
    { seq: 4, type: 'message', role: 'user', text: 'And the humidity?' },
  ]);
  await ctx.viewSession(node('div'));
  const ta = composerOf(ctx).children.find(c => c.tagName === 'textarea');
  ta.value = 'half wri'; at(ta);
  let e = key('ArrowUp'); ta.onkeydown(e);
  assert.ok(e.prevented);
  assert.strictEqual(ta.value, 'And the humidity?');
  at(ta); ta.onkeydown(key('ArrowUp'));
  assert.strictEqual(ta.value, 'How warm is it?', "a job's prompt was offered as something the operator sent");
  at(ta); e = key('ArrowUp'); ta.onkeydown(e);
  assert.strictEqual(ta.value, 'How warm is it?', 'up went past the oldest message');
  assert.ok(!e.prevented, 'up at the oldest message was swallowed');
  at(ta); ta.onkeydown(key('ArrowDown'));
  assert.strictEqual(ta.value, 'And the humidity?');
  at(ta); ta.onkeydown(key('ArrowDown'));
  assert.strictEqual(ta.value, 'half wri', 'what was being typed was lost');
  at(ta); e = key('ArrowDown'); ta.onkeydown(e);
  assert.ok(!e.prevented, 'down below the draft was swallowed');
});

// A message of several lines is edited with the arrows too: up only reaches
// back into history from the first line, and down only from the last.
test('up and down move within a message of several lines', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }), [
    { seq: 1, type: 'message', role: 'user', text: 'Earlier' },
  ]);
  await ctx.viewSession(node('div'));
  const ta = composerOf(ctx).children.find(c => c.tagName === 'textarea');
  ta.value = 'one\ntwo'; at(ta);
  let e = key('ArrowUp'); ta.onkeydown(e);
  assert.ok(!e.prevented, 'up on the second line left the message');
  assert.strictEqual(ta.value, 'one\ntwo');
  at(ta, 1); e = key('ArrowUp'); ta.onkeydown(e);
  assert.strictEqual(ta.value, 'Earlier', 'up on the first line did not reach history');
  e = key('ArrowUp', { shiftKey: true }); ta.onkeydown(e);
  assert.ok(!e.prevented, 'shift-up, which selects, was taken for history');
});

test('the whole conversation copies to the clipboard from its header', async () => {
  const ctx = conversationScreen(session({ id: 'S1', title: 'Greenhouse sensors' }), [
    { seq: 1, type: 'message', role: 'user', text: 'How warm is it?', created_at: '2026-09-15T10:01:00Z' },
    { seq: 2, type: 'message', role: 'assistant', text: '21.5 degrees.', created_at: '2026-09-15T10:01:05Z' },
  ]);
  let copied = null;
  ctx.navigator.clipboard = { writeText: async t => { copied = t; } };
  await ctx.viewSession(node('div'));
  const copy = headerActions(ctx).find(b => /copy/i.test(b.textContent));
  assert.ok(copy, 'the conversation header offers no copy');
  await copy.onclick();
  assert.ok(copied && copied.includes('How warm is it?') && copied.includes('21.5 degrees.'),
    'the clipboard does not hold the conversation: ' + copied);
  assert.ok(copied.includes('Greenhouse sensors'), 'the copy does not carry the title');
});

// ---------- attaching a file ----------

const composerOf = ctx => findAll(ctx._id('foot'), 'composer')[0];
const fileInputOf = ctx => composerOf(ctx).children.find(c => c.tagName === 'input');
const chipsOf = ctx => findAll(ctx._id('foot'), 'chip');
const settle = () => new Promise(r => setImmediate(r));
const MB = 1 << 20;

function attach(ctx, ...files) {
  const input = fileInputOf(ctx);
  input.files = files;
  input.onchange();
}

// A file on a phone takes seconds to leave it. Until it has, the composer says
// which file is going and how much of it has gone.
test('an attached file shows its progress until it is uploaded', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  attach(ctx, { name: 'report.pdf', size: 4 * MB });
  const x = ctx._xhrs[0];
  assert.strictEqual(x.method + ' ' + x.url, 'POST /sessions/S1/files');
  x.progress(1 * MB, 4 * MB);
  assert.match(textOf(chipsOf(ctx)[0]), /report\.pdf[\s\S]*25%/, 'the chip does not say how far the upload has got');
  x.respond(201, { path: 'report.pdf', bytes: 4 * MB });
  await settle();
  const chip = textOf(chipsOf(ctx)[0]);
  assert.match(chip, /report\.pdf/);
  assert.ok(!/%/.test(chip), 'a finished upload still shows progress: ' + chip);
});

// An upload writes nothing into the conversation. The message it goes with
// names it, so the agent knows it is there without being told separately.
test('sending names the attached files, and the chips go with the message', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  attach(ctx, { name: 'report.pdf', size: 10 }, { name: 'photo.jpg', size: 10 });
  ctx._xhrs[0].respond(201, { path: 'report.pdf', bytes: 10 });
  ctx._xhrs[1].respond(201, { path: 'photo.jpg', bytes: 10 });
  await settle();
  const form = composerOf(ctx);
  form.children.find(c => c.tagName === 'textarea').value = 'Summarise these';
  await form.onsubmit({ preventDefault() {} });
  const sent = ctx._calls.filter(c => c.path === '/sessions/S1/messages');
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(JSON.parse(sent[0].body).text, 'Summarise these\n\nAttached: report.pdf, photo.jpg');
  assert.strictEqual(chipsOf(ctx).length, 0, 'the chips stayed after the message went');
});

test('a file can be sent with no words', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  attach(ctx, { name: 'report.pdf', size: 10 });
  ctx._xhrs[0].respond(201, { path: 'report.pdf', bytes: 10 });
  await settle();
  await composerOf(ctx).onsubmit({ preventDefault() {} });
  const sent = ctx._calls.filter(c => c.path === '/sessions/S1/messages');
  assert.strictEqual(sent.length, 1, 'an attachment with no words was not sent');
  assert.strictEqual(JSON.parse(sent[0].body).text, 'Attached: report.pdf');
});

// Sending before the file has arrived would name a file the agent cannot open.
test('a message is not sent while its files are still uploading', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  attach(ctx, { name: 'report.pdf', size: 10 });
  const form = composerOf(ctx);
  const ta = form.children.find(c => c.tagName === 'textarea');
  ta.value = 'Summarise this';
  await form.onsubmit({ preventDefault() {} });
  assert.strictEqual(ctx._calls.filter(c => c.path === '/sessions/S1/messages').length, 0,
    'the message left before its file had');
  assert.strictEqual(ta.value, 'Summarise this', 'the words were lost while the file was still going');
});

test('a failed upload says why, and tapping it tries again', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  attach(ctx, { name: 'report.pdf', size: 10 });
  ctx._xhrs[0].respond(413, '<html><title>413 Request Entity Too Large</title></html>');
  await settle();
  let chip = chipsOf(ctx)[0];
  assert.match(textOf(chip), /failed/i, 'a failed upload does not say so');
  assert.match(textOf(chip), /retry/i, 'a failed upload does not offer to try again');
  chip.onclick();
  assert.strictEqual(ctx._xhrs.length, 2, 'tapping a failed upload did not try again');
  ctx._xhrs[1].respond(201, { path: 'report.pdf', bytes: 10 });
  await settle();
  chip = chipsOf(ctx)[0];
  assert.ok(!/failed/i.test(textOf(chip)), 'the retry succeeded and the chip still says it failed');

  attach(ctx, { name: 'photo.jpg', size: 10 });
  ctx._xhrs[2].drop();
  await settle();
  assert.match(textOf(chipsOf(ctx)[1]), /failed/i, 'a dropped connection is not a failed upload');
});

// The server refuses anything over 250 MB. Sending it all first, only to be
// told so, costs a phone minutes of data for nothing.
test('a file over 250 MB is refused before any of it is sent', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  attach(ctx, { name: 'video.mov', size: 251 * MB });
  await settle();
  assert.strictEqual((ctx._xhrs || []).length, 0, 'an oversized file was sent');
  assert.match(textOf(chipsOf(ctx)[0]), /250 MB/, 'the refusal does not say why');
});

test('a chip can be taken off the message', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }));
  await ctx.viewSession(node('div'));
  attach(ctx, { name: 'report.pdf', size: 10 });
  ctx._xhrs[0].respond(201, { path: 'report.pdf', bytes: 10 });
  await settle();
  find(chipsOf(ctx)[0], 'x').onclick({ stopPropagation() {} });
  assert.strictEqual(chipsOf(ctx).length, 0);
  const form = composerOf(ctx);
  form.children.find(c => c.tagName === 'textarea').value = 'hello';
  await form.onsubmit({ preventDefault() {} });
  const sent = ctx._calls.filter(c => c.path === '/sessions/S1/messages');
  assert.strictEqual(JSON.parse(sent[0].body).text, 'hello', 'a removed attachment was still named');
});

// ---------- the files screen ----------

const FILE = (path, over) => Object.assign({ path, bytes: 2, modified_at: '2026-09-19T10:00:00Z' }, over);
const DIR = path => ({ path, dir: true, bytes: 0, modified_at: '2026-09-19T10:00:00Z' });

function filesScreen(files) {
  const ctx = load({ '/sessions/S1/files': files, '/sessions/S1': { session: session({ id: 'S1', disk_bytes: 5000 }) } });
  vm.runInContext("state.view = 'files'; state.arg = 'S1';", ctx);
  return ctx;
}
const rowsOf = v => findAll(v, 'row-item').map(r => find(r, 'n').textContent);

// The working directory is a tree — a cloned repository, an unpacked archive —
// and the files screen draws it as one, directories first, empty ones included.
test('the files screen shows the working directory as a tree', async () => {
  const ctx = filesScreen([
    FILE('notes.txt', { bytes: 5 }), DIR('src'), FILE('src/main.go', { bytes: 3 }), DIR('src/empty'),
  ]);
  const v = node('div');
  await ctx.viewFiles(v);
  assert.deepStrictEqual(rowsOf(v), ['src/', 'empty/', 'main.go', 'notes.txt']);
  const rows = findAll(v, 'row-item');
  assert.deepStrictEqual(rows.map(r => r.dataset.depth), ['0', '1', '1', '0'], 'the rows are not nested');
  assert.match(textOf(rows[0]), /2 items/, 'a directory does not say what it holds');
  assert.match(textOf(rows[1]), /empty/, 'an empty directory does not say so');
  assert.match(textOf(v), /2 files/, 'directories were counted as files');
});

test('a directory folds and unfolds when tapped', async () => {
  const ctx = filesScreen([DIR('src'), FILE('src/main.go'), FILE('notes.txt')]);
  const v = node('div');
  await ctx.viewFiles(v);
  const src = () => findAll(v, 'row-item').find(r => find(r, 'n').textContent === 'src/');
  src().onclick();
  assert.deepStrictEqual(rowsOf(v), ['src/', 'notes.txt']);
  src().onclick();
  assert.deepStrictEqual(rowsOf(v), ['src/', 'main.go', 'notes.txt']);
});

// A cloned repository holds thousands of files. Opened in full it buries
// everything else, so a large tree opens with its directories folded.
test('a large tree opens folded', async () => {
  const many = [DIR('repo'), FILE('notes.txt')];
  for (let i = 0; i < 150; i++) many.push(FILE('repo/f' + i));
  const ctx = filesScreen(many);
  const v = node('div');
  await ctx.viewFiles(v);
  assert.deepStrictEqual(rowsOf(v), ['repo/', 'notes.txt']);
});

// The home and scratch folders are the tools', not the conversation's: they
// say nothing while empty, and come last once they hold something.
test('the tools\' own folders are left out while empty and listed last when not', async () => {
  const empty = filesScreen([DIR('.home'), DIR('.tmp'), FILE('notes.txt'), DIR('src'), DIR('src/.tmp')]);
  const v = node('div');
  await empty.viewFiles(v);
  assert.deepStrictEqual(rowsOf(v), ['src/', '.tmp/', 'notes.txt'], 'an empty tools\' folder is listed, or a nested .tmp is not');

  const used = filesScreen([DIR('.home'), DIR('.tmp'), FILE('.tmp/x.txt'), FILE('notes.txt'), DIR('src')]);
  const u = node('div');
  await used.viewFiles(u);
  assert.deepStrictEqual(rowsOf(u), ['src/', 'notes.txt', '.tmp/', 'x.txt']);
  assert.match(textOf(findAll(u, 'row-item')[2]), /scratch/, 'the scratch folder does not say what it is');

  const only = filesScreen([DIR('.home'), DIR('.tmp')]);
  const o = node('div');
  await only.viewFiles(o);
  assert.strictEqual((blankOf(o) || {}).title, 'No files yet', 'a directory holding only the tools\' empty folders does not say it has no files');
});

// A file's delete sits under its row, as a conversation's does in the list.
test('a file is deleted from under its row, after asking', async () => {
  const ctx = filesScreen([FILE('notes.txt')]);
  const asked = [];
  ctx.confirm = q => { asked.push(q); return true; };
  const v = node('div');
  await ctx.viewFiles(v);
  assert.ok(!findAll(v, 'tag').some(t => t.textContent === 'delete'), 'a file row still carries a delete pill');
  const wrap = find(v, 'row-wrap');
  assert.ok(wrap && find(wrap, 'row-item'), 'the file row has nothing under it');
  await find(wrap, 'row-del').onclick({ stopPropagation() {} });
  assert.match(asked[0] || '', /notes\.txt/, 'the delete did not ask, naming the file');
  assert.ok(ctx._calls.some(c => c.method === 'DELETE' && /notes\.txt/.test(c.path)), 'the file was not deleted');
});

// A skill the agent drafted is a folder holding SKILL.md, and it is installed
// from where it is: the folder offers it, and installing over one of the
// operator's skills asks first, naming the skill it would replace (ADR-071).
test('a drafted skill installs from its folder, asking before it replaces one', async () => {
  const ctx = filesScreen([DIR('skills'), DIR('skills/voice-over'), FILE('skills/voice-over/SKILL.md'),
    FILE('skills/voice-over/scripts/mux.sh'), DIR('src'), FILE('src/main.go')]);
  const sent = [];
  const fetch = ctx.fetch;
  ctx.fetch = async (p, opts) => {
    if (p !== '/skills/install') return fetch(p, opts);
    const body = JSON.parse(opts.body);
    sent.push(body);
    if (!body.replace) return { ok: false, status: 409, text: async () => JSON.stringify({ error: 'you already have a skill named "voice-over"; installing this replaces it' }) };
    return { ok: true, status: 201, text: async () => JSON.stringify({ name: 'voice-over' }) };
  };
  const asked = [];
  ctx.confirm = q => { asked.push(q); return true; };
  const v = node('div');
  await ctx.viewFiles(v);
  const row = name => findAll(v, 'row-item').find(r => find(r, 'n').textContent === name);
  assert.ok(!find(row('src/'), 'install'), 'a folder without SKILL.md offers to be installed');
  const install = find(row('voice-over/'), 'install');
  assert.ok(install, 'the skill folder does not offer to be installed');
  await install.onclick({ stopPropagation() {} });
  assert.deepStrictEqual(sent, [{ session_id: 'S1', path: 'skills/voice-over', replace: false },
    { session_id: 'S1', path: 'skills/voice-over', replace: true }]);
  assert.strictEqual(asked.length, 1);
  assert.match(asked[0], /voice-over/, 'the question does not name the skill it replaces');
  assert.strictEqual(ctx.location.hash, '#skills/voice-over', 'installed, the skill does not open');
});

test('a skill is not replaced when the operator says no', async () => {
  const ctx = filesScreen([DIR('voice-over'), FILE('voice-over/SKILL.md')]);
  const sent = [];
  const fetch = ctx.fetch;
  ctx.fetch = async (p, opts) => {
    if (p !== '/skills/install') return fetch(p, opts);
    sent.push(JSON.parse(opts.body));
    return { ok: false, status: 409, text: async () => JSON.stringify({ error: 'you already have a skill named "voice-over"; installing this replaces it' }) };
  };
  ctx.confirm = () => false;
  const v = node('div');
  await ctx.viewFiles(v);
  await find(findAll(v, 'row-item')[0], 'install').onclick({ stopPropagation() {} });
  assert.strictEqual(sent.length, 1, 'it replaced the skill without a yes');
});

// ---------- the tools screen ----------

const SANDBOX = {
  mechanism: 'landlock', enforced: true, network_enforced: true,
  read_write: ['this session’s working directory', '/app/state/data/db'],
  read: ['/app/tools', '/usr', '/etc'], files: ['/dev/null'],
  ports: [22, 443, 5432, 8080], operator_port: 7770,
};
const sent = t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } });
const SEARCH = {
  name: 'web_search', description: 'Search the web. It calls a search API.',
  parameters: { type: 'object', required: ['query'], properties: {
    query: { type: 'string', description: 'Search query.' },
    limit: { type: 'integer' },
  } },
  agent: { timeout_seconds: 60 },
};
SEARCH.sent = sent(SEARCH);
const BROWSE = {
  name: 'web_browse', description: 'Open a page in a browser.',
  parameters: { type: 'object', properties: { url: { type: 'string', description: 'The page.' } } },
  agent: { timeout_seconds: 60, reads: ['/proc', '/sys'] },
};
BROWSE.sent = sent(BROWSE);
const RELOAD = { name: 'reload_tools', description: 'Validate and register tools from disk.',
  parameters: { type: 'object', properties: {} }, builtin: true };
RELOAD.sent = sent(RELOAD);

async function toolsScreen(over) {
  const ctx = load({ '/tools': Object.assign({ failures: [], sandbox: SANDBOX, tools: [RELOAD, BROWSE, SEARCH] }, over) });
  const v = node('div');
  await ctx.viewTools(v);
  return { ctx, v };
}
const toolCard = (v, name) => findAll(v, 'tooldef').find(c => textOf(find(c, 'tname')).includes(name));
// flat is the text a node shows, run together as the page would show it in a <pre>.
const flat = n => String(n._text || '') + (n.children || []).map(flat).join('');

// A tool's title and its server's hints are on its card, as its server's word.
test('a tool card gives its title and what its server says of it', async () => {
  const PARTS = { name: 'parts', title: 'Every part', description: 'Answer with every kind of part.',
    parameters: { type: 'object', properties: {} }, agent: { timeout_seconds: 5 },
    hints: ['read-only', 'open-world'] };
  PARTS.sent = sent(PARTS);
  const { v } = await toolsScreen({ tools: [RELOAD, PARTS] });
  const head = textOf(find(toolCard(v, 'parts'), 'tsum'));
  for (const want of ['Every part', 'read-only', 'reaches outside']) assert.match(head, new RegExp(want), `the card does not say ${want}`);
  assert.doesNotMatch(textOf(find(toolCard(v, 'reload_tools'), 'tsum')), /read-only|reaches outside/, 'a tool with no hints shows some');
});

// The boundary is the same for every tool program, so it is said once, where
// the tools used to repeat it on every card.
test('the tools screen shows the sandbox once: what a tool may read, write, and connect to', async () => {
  const { v } = await toolsScreen();
  assert.strictEqual(findAll(v, 'sandbox').length, 1, 'the sandbox is not shown exactly once');
  const box = textOf(find(v, 'sandbox'));
  for (const want of ['working directory', '/app/state/data/db', '/app/tools', '/usr', '/dev/null', '22', '443', '5432', '8080']) {
    assert.ok(box.includes(want), `the sandbox does not say ${want}: ${box}`);
  }
  assert.match(box, /7770/, 'the sandbox does not say the operator port is out of reach');
  assert.doesNotMatch(box, /tool API/, 'the sandbox shows a way for a tool to reach the agent, and there is none');
  assert.match(box, /landlock/, 'the sandbox does not say what enforces it');
  assert.doesNotMatch(textOf(toolCard(v, 'web_search')), /\/usr|5432/, 'a tool card repeats the sandbox');
});

test('the ports are grouped by what they are for', async () => {
  const { ctx } = await toolsScreen();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(ctx.portGroups([22, 53, 80, 443, 3000, 5432, 9418, 12345]))), [
    ['ssh, git', [22, 9418]], ['DNS', [53]], ['web', [80, 443]], ['dev servers', [3000]],
    ['databases', [5432]], ['other', [12345]],
  ]);
});

test('a boundary that is not enforced says so', async () => {
  const off = Object.assign({}, SANDBOX, { enforced: false, reason: 'Landlock is a Linux facility',
    network_enforced: false, network_reason: 'Landlock is a Linux facility' });
  const { v } = await toolsScreen({ sandbox: off });
  assert.match(textOf(find(v, 'sandbox')), /not enforced/i, 'an unenforced boundary is presented as though it holds');
  assert.strictEqual(find(v, 'sandbox').open, true, 'an unenforced boundary is folded away');
  const net = Object.assign({}, SANDBOX, { network_enforced: false, network_reason: 'this kernel predates Landlock ABI 4' });
  const second = await toolsScreen({ sandbox: net });
  const row = findAll(second.v, 'kv').find(r => textOf(r).includes('Network'));
  assert.match(textOf(row), /not enforced/i, 'an unenforced network is presented as though it holds');
  assert.match(textOf(row), /ABI 4/);
  assert.strictEqual(find(second.v, 'sandbox').open, true, 'an unenforced network is folded away');
  assert.match(textOf(find(find(second.v, 'sandbox'), 'tpill')), /network not enforced/, 'the folded line says it holds');
});

// The sandbox is said once, as one line that opens; enforced, it opens folded.
test('an enforced sandbox is one folded line saying what enforces it', async () => {
  const { v } = await toolsScreen();
  const box = find(v, 'sandbox');
  assert.strictEqual(box.tagName, 'details');
  assert.strictEqual(box.open, false, 'an enforced sandbox opens unfolded');
  assert.match(textOf(find(box, 'tpill')), /landlock · enforced/);
});

// The question the screen has to answer: which part of a tool does the model
// see, and which part is only the agent's.
test('each tool shows what the model is sent apart from what the agent uses', async () => {
  const { v } = await toolsScreen();
  const card = toolCard(v, 'web_search');
  const model = textOf(find(card, 'model-sees'));
  for (const want of ['Search the web. It calls a search API.', 'query', 'string', 'required', 'Search query.', 'limit', 'integer', 'optional']) {
    assert.ok(model.includes(want), `what the model sees does not say ${want}: ${model}`);
  }
  assert.doesNotMatch(model, /60 seconds/, 'the agent’s own settings are shown as what the model sees');
  const agent = textOf(find(card, 'agent-uses'));
  for (const want of ['60 seconds']) {
    assert.ok(agent.includes(want), `what the agent uses does not say ${want}: ${agent}`);
  }
  assert.match(textOf(find(toolCard(v, 'web_browse'), 'agent-uses')), /\/proc/, 'a tool’s extra reads are not shown');
  assert.match(textOf(find(toolCard(v, 'web_browse'), 'tsum')), /\/proc/, 'a tool that reads more does not say so before it is opened');
});

test('a parameter without a description is flagged on the parameter and on the summary', async () => {
  const { v } = await toolsScreen();
  const card = toolCard(v, 'web_search');
  assert.match(textOf(find(card, 'tsum')), /1 parameter undescribed/);
  const limit = findAll(card, 'param').find(p => textOf(p).includes('limit'));
  assert.ok(find(limit, 'none'), 'the undescribed parameter is not marked');
  assert.match(textOf(limit), /only that it is an integer/);
  assert.doesNotMatch(textOf(find(toolCard(v, 'web_browse'), 'tsum')), /undescribed/);
});

test('a parameter is shown with its allowed values and its item type', async () => {
  const { ctx } = await toolsScreen();
  assert.strictEqual(ctx.typeOf({ type: 'string', enum: ['create', 'list'] }), 'string · one of create, list');
  assert.strictEqual(ctx.typeOf({ type: 'array', items: { type: 'string' } }), 'array of string');
  assert.strictEqual(ctx.typeOf({ type: ['string', 'null'] }), 'string or null');
  assert.strictEqual(ctx.typeOf({}), 'any');
});

test('the manifest sets the agent block apart, and the entry the model is sent is shown as sent', async () => {
  const { v } = await toolsScreen();
  const card = toolCard(v, 'web_search');
  const manifest = find(card, 'json-manifest');
  assert.ok(manifest && manifest.hidden, 'the manifest is not there, or is open before it is asked for');
  assert.deepStrictEqual(JSON.parse(flat(find(manifest, 'json'))), {
    name: SEARCH.name, description: SEARCH.description, parameters: SEARCH.parameters, agent: SEARCH.agent });
  assert.match(flat(find(manifest, 'ours')), /"agent"[\s\S]*timeout_seconds/, 'the agent block is not set apart');
  assert.doesNotMatch(flat(find(manifest, 'std')), /agent|web_search_/, 'the standard part holds the agent’s own settings');
  const asSent = find(card, 'json-sent');
  assert.deepStrictEqual(JSON.parse(flat(find(asSent, 'json'))), SEARCH.sent);
  const [showManifest, showSent] = findAll(card, 'jb');
  showManifest.onclick();
  assert.strictEqual(manifest.hidden, false, 'the manifest button did not open the manifest');
  showSent.onclick();
  assert.ok(manifest.hidden && !asSent.hidden, 'the two views are open at once');
  showSent.onclick();
  assert.ok(asSent.hidden, 'a second press does not close the view');
});

test('a builtin says it runs inside the agent, and has no manifest', async () => {
  const { v } = await toolsScreen();
  const card = toolCard(v, 'reload_tools');
  assert.match(textOf(card), /inside the agent/, 'a builtin does not say it runs inside the agent');
  assert.match(textOf(find(card, 'tsum')), /built in/);
  assert.strictEqual(find(card, 'json-manifest'), null, 'a builtin offers a manifest it does not have');
  assert.ok(find(card, 'json-sent'), 'a builtin is sent to the model, and the card does not show it');
  assert.strictEqual(find(card, 'agent-uses'), null);
});

test('a tool that failed to load says why, and the count says how many', async () => {
  const { v } = await toolsScreen({ failures: [{ dir: 'notes', reason: 'manifest.json: no such file' }] });
  const fail = textOf(find(v, 'fail'));
  assert.match(fail, /notes/);
  assert.match(fail, /manifest.json: no such file/);
  assert.match(textOf(find(v, 'tcount')), /3 tools.*1 built in.*1 didn’t load/s);
});

test('how a tool call works is explained, folded', async () => {
  const { v } = await toolsScreen();
  const how = find(v, 'how');
  assert.ok(how && !how.open, 'the explanation is missing, or open on arrival');
  assert.strictEqual(findAll(how, 'step').length, 4);
  assert.match(textOf(how), /never sent to the model/);
});

// A ? opens on tap, which is all a phone has, and only one is open at a time.
test('a ? explains a term on tap, one at a time', async () => {
  const { v } = await toolsScreen();
  const helps = findAll(v, 'help');
  assert.ok(helps.length >= 8, `only ${helps.length} terms are explained`);
  for (const h of helps) assert.ok(textOf(find(h, 'tip')).trim().length > 20, 'a ? explains nothing: ' + textOf(h));
  const [a, b] = helps;
  const tap = h => find(h, 'help-q').onclick({ stopPropagation() {}, preventDefault() {} });
  tap(a);
  assert.match(a.className, /\bopen\b/, 'a tap did not open the explanation');
  tap(b);
  assert.doesNotMatch(a.className, /\bopen\b/, 'two explanations are open at once');
  tap(b);
  assert.doesNotMatch(b.className, /\bopen\b/, 'a second tap does not close it');
});

// ---------- bundles on the plugins screen ----------

const SH = { name: 'sh', description: 'Run a shell command.', bundle: 'shell 1.2.3',
  parameters: { type: 'object', properties: { command: { type: 'string', description: 'The command.' } } },
  agent: { timeout_seconds: 930 } };
SH.sent = sent(SH);
const plugin = over => Object.assign({ name: 'shell', version: '1.2.3', description: 'A shell.', source: 'installed',
  tools: ['sh'], config: [], needs: [], reads: [], timeout_seconds: 930 }, over);
const SEARCHER = plugin({ name: 'web-search', version: '0.1.0', description: 'Search the web.', source: 'image',
  tools: ['web_search'], timeout_seconds: 60, needs: ['tavily_api_key'], config: [
    { key: 'tavily_api_key', title: 'Tavily key', description: 'From tavily.com.', required: true, sensitive: true, set: false },
    { key: 'tavily_url', title: 'Address', required: false, sensitive: false, set: true }] });

async function pluginsScreen(plugins, routes) {
  const ctx = load(Object.assign({
    '/tools': { failures: [], sandbox: SANDBOX, tools: [RELOAD, SH, SEARCH] },
    '/plugins': { plugins },
  }, routes));
  const v = node('div');
  await ctx.viewTools(v);
  return { ctx, v };
}
const pluginCard = (v, name) => findAll(v, 'plugin').find(c => textOf(find(c, 'pname')).includes(name));
const sentTo = (ctx, method, path) => (ctx._calls || []).filter(c => c.method === method && c.path === path);

// A bundle is the unit that is installed and allowed things, so the screen
// lists bundles, each with the tools it brings, apart from what is built in.
test('the plugins screen lists each bundle with where it came from and the tools it brings', async () => {
  const { v } = await pluginsScreen([plugin({ reads: ['/proc'] }), SEARCHER]);
  const card = pluginCard(v, 'shell');
  assert.match(textOf(find(card, 'phead')), /1\.2\.3/);
  assert.match(textOf(find(card, 'phead')), /installed/);
  assert.match(textOf(find(card, 'phead')), /\/proc/, 'what a bundle reads beyond the sandbox is not on its card');
  assert.match(textOf(card), /930 s/);
  assert.ok(findAll(card, 'tooldef').some(c => textOf(find(c, 'tname')).includes('sh')), 'a bundle’s tool is not under it');
  assert.match(textOf(find(pluginCard(v, 'web-search'), 'phead')), /ships with the agent/);
  // A bundle's tool has no manifest of the older kind and no table prefix.
  const sh = findAll(card, 'tooldef')[0];
  assert.strictEqual(find(sh, 'json-manifest'), null);
  assert.strictEqual(find(sh, 'agent-uses'), null);
  assert.ok(find(sh, 'json-sent'));
  // What is built in, and a tool with a program of its own, are listed once, outside any bundle.
  const outside = findAll(v, 'tooldef').filter(c => !findAll(v, 'plugin').some(p => findAll(p, 'tooldef').includes(c)));
  assert.deepStrictEqual(outside.map(c => find(find(c, 'tname'), 'n').textContent), ['reload_tools', 'web_search']);
});

test('a bundle that did not load says why on its own card, and is not repeated as a failed tool', async () => {
  const { v } = await pluginsScreen([plugin({ tools: [], failure: 'there is already a tool named sh' })],
    { '/tools': { failures: [{ dir: 'shell', reason: 'there is already a tool named sh' }], sandbox: SANDBOX, tools: [RELOAD] } });
  assert.match(textOf(find(pluginCard(v, 'shell'), 'pfail')), /already a tool named sh/);
  assert.strictEqual(find(v, 'fail'), null, 'the bundle’s failure is listed a second time');
});

// What a bundle is told is a credential: the screen says whether it is set and
// has nothing else to show, because the agent never serves it.
test('a bundle says what it needs, and its settings are saved without ever being shown', async () => {
  const { ctx, v } = await pluginsScreen([SEARCHER]);
  const card = pluginCard(v, 'web-search');
  assert.match(textOf(find(card, 'pneeds')), /Tavily key/, 'a bundle that cannot run does not say what it needs');
  const rows = findAll(card, 'pset');
  assert.strictEqual(rows.length, 2);
  const [key, url] = rows;
  assert.match(textOf(key), /Tavily key.*From tavily\.com/s);
  assert.match(textOf(key), /not set/);
  assert.match(textOf(url), /set/);
  assert.strictEqual(find(key, 'pin').type, 'password', 'a sensitive value is typed in the clear');
  assert.strictEqual(find(url, 'pin').type, 'text');
  assert.strictEqual(find(url, 'pin').value, '', 'a value the agent never serves is shown');
  assert.strictEqual(find(key, 'pclear'), null, 'a value that is not set offers to be cleared');

  // Only what was typed is sent: an empty box leaves a value as it is.
  find(key, 'pin').value = 'tvly-1';
  await find(card, 'psave').onclick();
  const saved = sentTo(ctx, 'PUT', '/plugins/web-search/config');
  assert.strictEqual(saved.length, 1);
  assert.deepStrictEqual(JSON.parse(saved[0].body), { tavily_api_key: 'tvly-1' });

  await find(url, 'pclear').onclick();
  assert.deepStrictEqual(JSON.parse(sentTo(ctx, 'PUT', '/plugins/web-search/config')[1].body), { tavily_url: null });
});

test('a bundle the operator installed can be removed, after asking; one that ships cannot', async () => {
  const { ctx, v } = await pluginsScreen([plugin(), SEARCHER]);
  assert.strictEqual(find(pluginCard(v, 'web-search'), 'premove'), null, 'a shipped bundle offers to be removed');
  const remove = find(pluginCard(v, 'shell'), 'premove');
  ctx._confirm = false;
  await remove.onclick();
  assert.strictEqual(sentTo(ctx, 'DELETE', '/plugins/shell').length, 0, 'a bundle was removed without asking');
  ctx._confirm = true;
  await remove.onclick();
  assert.strictEqual(sentTo(ctx, 'DELETE', '/plugins/shell').length, 1);
});

// Installing is two steps so that what a bundle is, brings, and asks for is
// read before it is on disk.
test('installing shows what the bundle is and asks for first, and installs that same archive', async () => {
  const seen = Object.assign(plugin({ name: 'notes', version: '2.0.0', description: 'Keeps notes.', tools: ['note_add', 'note_find'],
    reads: ['/var'], timeout_seconds: 45,
    config: [{ key: 'token', title: 'Token', required: true, sensitive: true, set: false }], needs: ['token'] }), { sha256: 'abc123' });
  const { ctx, v } = await pluginsScreen([], {
    'POST /plugins/inspect': seen, 'POST /plugins?sha256=abc123': seen });
  assert.strictEqual(find(v, 'pinstall'), null, 'the install form is open before it is asked for');
  find(v, 'pnew').onclick();
  const form = find(v, 'pinstall');
  assert.strictEqual(find(form, 'pgo'), null, 'install is offered before the bundle was looked at');
  find(form, 'purl').value = 'https://example.test/notes.mcpb';
  await find(form, 'plook').onclick();
  const look = sentTo(ctx, 'POST', '/plugins/inspect');
  assert.deepStrictEqual(JSON.parse(look[0].body), { url: 'https://example.test/notes.mcpb' });
  const what = textOf(find(form, 'pseen'));
  for (const want of ['notes', '2.0.0', 'Keeps notes.', 'note_add', 'note_find', 'Token', '/var', '45 s']) {
    assert.ok(what.includes(want), `the inspection does not show ${want}: ${what}`);
  }
  assert.strictEqual(sentTo(ctx, 'POST', '/plugins?sha256=abc123').length, 0, 'the bundle was installed by looking at it');
  await find(form, 'pgo').onclick();
  const done = sentTo(ctx, 'POST', '/plugins?sha256=abc123');
  assert.strictEqual(done.length, 1);
  assert.deepStrictEqual(JSON.parse(done[0].body), { url: 'https://example.test/notes.mcpb' });
});

test('a file is sent as it is, and a bundle that cannot be installed offers no install', async () => {
  const file = { name: 'twin.mcpb', size: 10 };
  const { ctx, v } = await pluginsScreen([], {
    'POST /plugins/inspect': Object.assign(plugin({ name: 'twin', failure: 'there is already a tool named sh' }), { sha256: 'f00' }) });
  find(v, 'pnew').onclick();
  const form = find(v, 'pinstall');
  find(form, 'pfile').files = [file];
  await find(form, 'plook').onclick();
  const look = sentTo(ctx, 'POST', '/plugins/inspect')[0];
  assert.strictEqual(look.body, file, 'the file was wrapped rather than sent as the body');
  assert.match(textOf(find(form, 'pseen')), /already a tool named sh/);
  assert.strictEqual(find(form, 'pgo'), null, 'a bundle that cannot be installed offers to be');
});

// ---------- remote servers on the plugins screen ----------

const FAR = plugin({ name: 'far', version: '1.2.3', description: 'A server far away.', source: 'remote',
  host: 'mcp.example.test', tools: [], reads: [], timeout_seconds: 30,
  config: [{ key: 'Authorization', description: 'Sent in every request to mcp.example.test.', required: true, sensitive: true, set: true }] });

// A remote server is a plugin like a bundle: its card says where it is, by its
// host alone, and its headers are its settings, set and never shown.
test('a remote server says where it is, its headers are its settings, and it can be removed', async () => {
  const { ctx, v } = await pluginsScreen([FAR]);
  const card = pluginCard(v, 'far');
  const head = textOf(find(card, 'phead'));
  assert.match(head, /remote server/);
  assert.match(head, /mcp\.example\.test/, 'the card does not say where the server is');
  assert.ok(find(card, 'help'), 'the card does not say that the sandbox does not reach a remote server');
  const [row] = findAll(card, 'pset');
  assert.match(textOf(row), /Authorization.*set/s);
  assert.strictEqual(find(row, 'pin').type, 'password');
  ctx._confirm = true;
  await find(card, 'premove').onclick();
  assert.strictEqual(sentTo(ctx, 'DELETE', '/plugins/far').length, 1);
});

test('adding a server sends its name, address and header, and says why one was not added', async () => {
  const { ctx, v } = await pluginsScreen([], { 'POST /plugins/remote': FAR });
  assert.strictEqual(find(v, 'premote'), null, 'the form is open before it is asked for');
  find(v, 'pnewremote').onclick();
  const form = find(v, 'premote');
  assert.strictEqual(find(form, 'prhname').value, 'Authorization', 'the usual header is not offered');
  assert.strictEqual(find(form, 'prhvalue').type, 'password', 'a key is typed in the clear');
  find(form, 'prname').value = 'far';
  find(form, 'prurl').value = ' https://mcp.example.test/mcp ';
  find(form, 'prhvalue').value = 'Bearer k1';
  await find(form, 'pradd').onclick();
  const sent = sentTo(ctx, 'POST', '/plugins/remote');
  assert.strictEqual(sent.length, 1);
  assert.deepStrictEqual(JSON.parse(sent[0].body),
    { name: 'far', url: 'https://mcp.example.test/mcp', headers: { Authorization: 'Bearer k1' } });

  // A server that needs no header is sent none.
  find(form, 'prhvalue').value = '';
  await find(form, 'pradd').onclick();
  assert.deepStrictEqual(JSON.parse(sentTo(ctx, 'POST', '/plugins/remote')[1].body).headers, {});

  const refused = await pluginsScreen([], { 'POST /plugins/remote': { _status: 409, error: 'far is not added: its server did not answer' } });
  find(refused.v, 'pnewremote').onclick();
  const again = find(refused.v, 'premote');
  find(again, 'prname').value = 'far';
  find(again, 'prurl').value = 'https://mcp.example.test/mcp';
  await find(again, 'pradd').onclick();
  assert.match(textOf(find(again, 'pfail')), /did not answer/, 'the form does not say why the server was not added');
});

// A server signed in to (ADR-096): its card says whether it is, and Sign in
// hands the operator the address to sign in at, in a tab of its own. The
// screen draws itself again when the sign-in comes back.
const SIGNS_IN = plugin({ name: 'far', version: '1.2.3', description: 'A server far away.', source: 'remote',
  host: 'mcp.example.test', tools: [], reads: [], timeout_seconds: 30, sign_in: { signed_in: false },
  config: [
    { key: 'oauth:client_id', title: 'Client ID', description: 'Only when …', required: false, sensitive: false, set: false },
    { key: 'oauth:client_secret', title: 'Client secret', required: false, sensitive: true, set: false }] });

test('a server signed in to says whether it is, and Sign in sends the operator to sign in', async () => {
  const { ctx, v } = await pluginsScreen([SIGNS_IN], {
    'POST /plugins/far/signin': { url: 'https://auth.example.test/authorize?client_id=dyn-1', redirect: 'http://x/oauth/callback' } });
  const card = pluginCard(v, 'far');
  assert.match(textOf(find(card, 'psignin')), /Not signed in/);
  assert.match(textOf(find(card, 'predirect')), /http:\/\/x\/oauth\/callback/, 'the address to register an app with is not given');
  const go = find(card, 'psigngo');
  assert.strictEqual(go.textContent, 'Sign in');
  await go.onclick();
  assert.strictEqual(sentTo(ctx, 'POST', '/plugins/far/signin').length, 1);
  const link = find(card, 'psignlink');
  assert.ok(link, 'there is nothing to follow to sign in');
  assert.strictEqual(link.href, 'https://auth.example.test/authorize?client_id=dyn-1');
  assert.strictEqual(link.target, '_blank');
  assert.match(link.rel, /noopener/);
  assert.match(textOf(link), /auth\.example\.test/, 'where the operator is sent is not named before they go');

  const signed = await pluginsScreen([Object.assign({}, SIGNS_IN, { sign_in: { signed_in: true, at: 'auth.example.test' }, tools: ['far_echo'] })]);
  const done = pluginCard(signed.v, 'far');
  assert.match(textOf(find(done, 'phead')), /signed in at auth\.example\.test/);
  assert.strictEqual(find(done, 'psignin'), null);
  assert.strictEqual(find(done, 'psigngo').textContent, 'Sign in again');
});

test('a sign-in that cannot start says why on the card', async () => {
  const { v } = await pluginsScreen([SIGNS_IN], {
    'POST /plugins/far/signin': { _status: 409, error: 'far’s authorization server does not register the agent itself.' } });
  const card = pluginCard(v, 'far');
  await find(card, 'psigngo').onclick();
  assert.match(textOf(find(card, 'pfail')), /does not register the agent/);
  assert.strictEqual(find(card, 'psignlink'), null);
});

// A plugin's resources (ADR-097) are listed from its card on request, and one
// opens to its text, or to its type and size when it is not text.
test('a plugin that offers resources lists them on request, and one opens to its text', async () => {
  const RICH = plugin({ name: 'rich', version: '0.1.0', tools: [], resources: true });
  const { ctx, v } = await pluginsScreen([RICH, plugin()], {
    '/plugins/rich/resources': {
      resources: [{ uri: 'file:///notes.txt', name: 'notes', description: 'Some notes.', mime_type: 'text/plain' },
        { uri: 'file:///blob.bin', name: 'blob', mime_type: 'application/octet-stream' }],
      templates: [{ uri_template: 'file:///days/{day}.txt', name: 'day', description: 'What happened on a day.' }] },
    '/plugins/rich/resources/read?uri=file%3A%2F%2F%2Fnotes.txt': { contents: [{ uri: 'file:///notes.txt', mime_type: 'text/plain', text: 'a note', bytes: 6 }] },
    '/plugins/rich/resources/read?uri=file%3A%2F%2F%2Fblob.bin': { contents: [{ uri: 'file:///blob.bin', mime_type: 'application/octet-stream', bytes: 4 }] } });
  assert.strictEqual(find(pluginCard(v, 'shell'), 'presbtn'), null, 'a plugin that offers none offers to list them');
  const card = pluginCard(v, 'rich');
  assert.strictEqual(sentTo(ctx, 'GET', '/plugins/rich/resources').length, 0, 'resources were asked for before anyone looked');
  await find(card, 'presbtn').onclick();
  const rows = findAll(card, 'pres');
  assert.strictEqual(rows.length, 2);
  assert.match(textOf(rows[0]), /file:\/\/\/notes\.txt.*Some notes\./s);
  assert.match(textOf(find(card, 'prestemplates')), /file:\/\/\/days\/\{day\}\.txt.*What happened on a day\./s);
  await find(rows[0], 'presopen').onclick();
  assert.strictEqual(find(rows[0], 'prestext').textContent, 'a note');
  await find(rows[1], 'presopen').onclick();
  assert.strictEqual(find(rows[1], 'prestext'), null, 'bytes were shown as text');
  assert.match(textOf(rows[1]), /4 B.*application\/octet-stream|application\/octet-stream.*4 B/s);
});

// A conversation's plugins' prompts (ADR-098) are offered in the composer
// under /: typing narrows them, one opens to a form for its arguments with
// what its server suggests, and Use sends it as the operator's message.
const PROMPTS = { failures: [], prompts: [
  { server: 'rich', name: 'summarize', title: 'Summarize', description: 'Summarize what is known about a topic.',
    arguments: [{ name: 'topic', description: 'What to summarize.', required: true }, { name: 'length', description: 'How many sentences.', required: false }] },
  { server: 'rich', name: 'review', description: 'Review the notes.', arguments: [] }] };

async function promptComposer(routes) {
  const ctx = load(Object.assign({ '/sessions/S1': { session: session({ id: 'S1' }) }, '/sessions/S1/transcript': [],
    '/sessions/S1/prompts': PROMPTS }, routes));
  ctx.location.hash = '#session/S1';
  vm.runInContext("state.view = 'session'; state.arg = 'S1';", ctx);
  await ctx.viewSession(node('div'));
  return { ctx, foot: ctx._id('foot'), ta: vm.runInContext('state.composer', ctx) };
}
const offered = foot => findAll(foot, 'pitem').map(i => find(i, 'pn').textContent);

test('typing / at the start of the composer offers the conversation’s prompts, narrowed as it goes', async () => {
  const { ctx, foot, ta } = await promptComposer();
  assert.deepStrictEqual(offered(foot), []);
  assert.strictEqual(sentTo(ctx, 'GET', '/sessions/S1/prompts').length, 0, 'prompts were asked for before a / was typed');
  ta.value = '/';
  await ta.oninput();
  assert.deepStrictEqual(offered(foot), ['/summarize', '/review']);
  ta.value = '/sum';
  await ta.oninput();
  assert.deepStrictEqual(offered(foot), ['/summarize']);
  assert.match(textOf(findAll(foot, 'pitem')[0]), /Summarize what is known about a topic\..*rich/s, 'a prompt does not say what it is and whose');
  assert.strictEqual(sentTo(ctx, 'GET', '/sessions/S1/prompts').length, 1, 'the prompts were asked for again on every key');
  ta.value = 'hello /sum';
  await ta.oninput();
  assert.deepStrictEqual(offered(foot), [], 'a / inside a message offers prompts');
});

test('a prompt opens to its arguments, suggests what its server offers, and Use sends it', async () => {
  const { ctx, foot, ta } = await promptComposer({ 'POST /sessions/S1/prompts/complete': { values: ['apples', 'apricots'] },
    'POST /sessions/S1/prompts/use': { ok: true, text: 'Summarize what you know about apples.' } });
  ta.value = '/sum';
  await ta.oninput();
  await findAll(foot, 'pitem')[0].onclick();
  const form = find(foot, 'pform');
  assert.ok(form, 'choosing a prompt opens nothing');
  assert.strictEqual(ta.value, '', 'the / stayed in the composer');
  assert.deepStrictEqual(offered(foot), []);
  const [topic] = findAll(form, 'parg');
  assert.match(textOf(topic), /topic.*required.*What to summarize\./s);
  const input = find(topic, 'pargin');
  input.value = 'ap';
  await input.oninput();
  assert.deepStrictEqual(JSON.parse(sentTo(ctx, 'POST', '/sessions/S1/prompts/complete')[0].body),
    { server: 'rich', name: 'summarize', argument: 'topic', value: 'ap', arguments: {} });
  const suggested = findAll(topic, 'psug');
  assert.deepStrictEqual(suggested.map(x => x.textContent), ['apples', 'apricots']);
  suggested[0].onclick();
  assert.strictEqual(input.value, 'apples');
  await find(form, 'puse').onclick();
  const used = sentTo(ctx, 'POST', '/sessions/S1/prompts/use');
  assert.strictEqual(used.length, 1);
  assert.deepStrictEqual(JSON.parse(used[0].body), { server: 'rich', name: 'summarize', arguments: { topic: 'apples' } });
  assert.strictEqual(find(foot, 'pform'), null, 'the form stayed after the prompt was sent');
});

test('a prompt is not sent without what it requires, and a refused one says why', async () => {
  const { ctx, foot, ta } = await promptComposer({ 'POST /sessions/S1/prompts/use': { _status: 502, error: 'rich did not give review' } });
  ta.value = '/';
  await ta.oninput();
  await findAll(foot, 'pitem')[0].onclick();
  await find(find(foot, 'pform'), 'puse').onclick();
  assert.strictEqual(sentTo(ctx, 'POST', '/sessions/S1/prompts/use').length, 0, 'a prompt went without what it requires');
  assert.match(textOf(find(find(foot, 'pform'), 'pfail')), /topic is required/);
  await find(find(foot, 'pform'), 'pcancel').onclick();
  assert.strictEqual(find(foot, 'pform'), null);

  ta.value = '/rev';
  await ta.oninput();
  await findAll(foot, 'pitem')[0].onclick();
  await find(find(foot, 'pform'), 'puse').onclick();
  assert.match(textOf(find(find(foot, 'pform'), 'pfail')), /did not give review/);
});

// ---------- the model dialog ----------

test('the model is chosen in a dialog that says what each costs and how it measured', async () => {
  const ctx = newScreen({ '/models': [SMALL, FABLE], '/preferences': { model: SMALL.id } });
  const v = node('div');
  await ctx.viewNew(v);

  const choice = find(v, 'model-choice');
  assert.ok(choice, 'the model is not a control that opens a dialog');
  assert.strictEqual(openDialog(ctx), null, 'a dialog is open before anything was clicked');
  await choice.onclick();
  const dialog = openDialog(ctx);
  assert.ok(dialog, 'clicking the model opened no dialog');

  const rows = findAll(dialog, 'model-row');
  assert.deepStrictEqual(rows.map(r => find(r, 'n').textContent), ['Claude Fable 5.1', 'Unmeasured'],
    'the dialog does not rank the measured model first');
  const fable = textOf(rows[0]);
  for (const want of ['$10', '$50', '1M', '53.4', '81.6', '58']) {
    assert.ok(fable.includes(want), `the row does not say ${want}: ${fable}`);
  }
  const link = findAll(rows[0], 'openrouter')[0];
  assert.ok(link, 'the row has no link to OpenRouter');
  assert.strictEqual(link.href, 'https://openrouter.ai/anthropic/claude-fable-5.1');
  assert.strictEqual(link.target, '_blank');

  rows[0].onclick();
  assert.strictEqual(openDialog(ctx), null, 'choosing a model left the dialog open');
  assert.ok(textOf(find(v, 'model-choice')).includes('Claude Fable 5.1'), 'the chosen model is not shown on the screen');
  assert.strictEqual((await startConversation(ctx, v)).model, FABLE.id);
});

// The most recent conversation is not necessarily what the operator wants next:
// it may be a fork onto something experimental. The model last chosen is.
test('a new conversation is preselected on the model last chosen', async () => {
  const ctx = newScreen({
    '/sessions': [session({ model: 'y/most-recent' })],
    '/preferences': { model: 'x/last-chosen' },
  });
  const v = node('div');
  await ctx.viewNew(v);
  assert.ok(textOf(find(v, 'model-choice')).includes('x/last-chosen'),
    'the screen is not preselected on the model last chosen');
  assert.strictEqual((await startConversation(ctx, v)).model, 'x/last-chosen');
});

test('searching narrows the dialog, and the model already chosen stays in it', async () => {
  const ctx = newScreen({ '/models': [SMALL, FABLE], '/models?q=unmeasured': [SMALL], '/preferences': { model: FABLE.id } });
  const v = node('div');
  await ctx.viewNew(v);
  await find(v, 'model-choice').onclick();
  const dialog = openDialog(ctx);
  const search = findAll(dialog, 'text').find(n => n.type === 'search');
  assert.ok(search, 'the dialog has no search');
  search.value = 'unmeasured';
  search.oninput();
  await new Promise(r => setTimeout(r, 220));
  const ids = findAll(openDialog(ctx), 'model-row').map(r => r.dataset.id);
  assert.ok(ids.includes(SMALL.id), 'the match is not listed');
  assert.ok(ids.includes(FABLE.id), 'the chosen model vanished from a search that excluded it');
  assert.strictEqual(ids.length, 2);
});

test('the dialog can rank by price instead of intelligence', async () => {
  const ctx = newScreen({ '/models': [SMALL, FABLE], '/preferences': { model: SMALL.id } });
  const v = node('div');
  await ctx.viewNew(v);
  await find(v, 'model-choice').onclick();
  const cheapest = findAll(openDialog(ctx), 'pill').find(p => p.textContent === 'Cheapest');
  assert.ok(cheapest, 'the dialog offers no ranking by price');
  cheapest.onclick();
  assert.deepStrictEqual(findAll(openDialog(ctx), 'model-row').map(r => r.dataset.id), [SMALL.id, FABLE.id],
    'ranking by price did not put the cheaper model first');
});

test('closing the dialog keeps the model that was chosen', async () => {
  const ctx = newScreen({ '/models': [SMALL, FABLE], '/preferences': { model: SMALL.id } });
  const v = node('div');
  await ctx.viewNew(v);
  await find(v, 'model-choice').onclick();
  find(openDialog(ctx), 'dialog-close').onclick();
  assert.strictEqual(openDialog(ctx), null, 'the close button left the dialog open');
  assert.strictEqual((await startConversation(ctx, v)).model, SMALL.id);
});

// ---------- variables, title, and thresholds when starting ----------

// envNames is the variables the editor lists as set.
const envNames = v => findAll(v, 'env-var').map(r => r.dataset.name);

// addVar types a variable into the editor's empty row and adds it.
async function addVar(v, name, value) {
  const row = find(v, 'env-add');
  find(row, 'env-new-name').value = name;
  find(row, 'secret').value = value;
  await findAll(row, 'btn').find(b => b.textContent === 'Add').onclick();
}

// Everything that can be set about a conversation is set where it starts: the
// variables, the title, and when it compacts, as well as its configuration.
test('a new conversation is started with its variables, title, and thresholds', async () => {
  const ctx = newScreen({
    '/sessions': [session({ env: ['SOMEONE_ELSES'] })],
    '/preferences': { compact_at_tokens: 40000, keep_verbatim_tokens: 10000 },
  });
  const v = node('div');
  await ctx.viewNew(v);
  assert.deepStrictEqual(envNames(v), [], 'a new conversation took another conversation\'s variables');
  assert.strictEqual(find(find(v, 'env-add'), 'secret').type, 'password', 'a value is typed into a field that shows it');
  await addVar(v, 'DEPLOY_TOKEN', 'tok-1');
  assert.deepStrictEqual(envNames(v), ['DEPLOY_TOKEN']);
  assert.ok(!textOf(v).includes('tok-1'), 'a value is shown once it is entered');

  find(v, 'start-title').value = '  Deploys ';
  assert.strictEqual(find(v, 'compact-at').value, '40000', 'the threshold offered is not the one a conversation gets');
  assert.strictEqual(find(v, 'keep-verbatim').value, '10000');
  find(v, 'compact-at').value = '60000';
  const body = await startConversation(ctx, v);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(body.env)), { DEPLOY_TOKEN: 'tok-1' });
  assert.strictEqual(body.title, 'Deploys');
  assert.strictEqual(body.compact_at_tokens, 60000);
  assert.strictEqual(body.keep_verbatim_tokens, 10000);
  assert.strictEqual(body.granted_env, undefined, 'the screen still grants from the agent\'s environment');
});

test('a name that is no variable name is not added', async () => {
  const ctx = newScreen({});
  const v = node('div');
  await ctx.viewNew(v);
  await addVar(v, 'MY-TOKEN', 'x');
  assert.deepStrictEqual(envNames(v), []);
  assert.strictEqual(JSON.stringify((await startConversation(ctx, v)).env || {}), '{}');
});

// A fork is a copy: it holds what its origin holds, and the screen that makes
// it can take a variable away or give one a new value before it exists.
test('a fork carries its origin\'s variables and thresholds, and can change them', async () => {
  const ctx = load({
    '/sessions/S1': { session: session({ id: 'S1', title: 'Deploys', env: ['ALPHA', 'BETA'], compact_at_tokens: 8000, keep_verbatim_tokens: 2000 }) },
    '/models': [], '/preferences': {}, '/tools': { tools: [] }, '/skills': { skills: [] }, '/personas': { personas: [] },
    'POST /sessions/S1/fork': session({ id: 'F1' }),
  });
  vm.runInContext("state.view = 'fork'; state.arg = 'S1';", ctx);
  const v = node('div');
  await ctx.viewFork(v);
  assert.deepStrictEqual(envNames(v), ['ALPHA', 'BETA']);
  assert.strictEqual(find(v, 'start-title').value, 'Deploys');
  assert.strictEqual(find(v, 'compact-at').value, '8000');
  const row = name => findAll(v, 'env-var').find(r => r.dataset.name === name);
  await findAll(row('BETA'), 'act').find(b => b.textContent === 'remove').onclick();
  findAll(row('ALPHA'), 'act').find(b => b.textContent === 'replace').onclick();
  find(row('ALPHA'), 'secret').value = 'new';
  await findAll(row('ALPHA'), 'btn').find(b => b.textContent === 'Save').onclick();
  assert.deepStrictEqual(envNames(v), ['ALPHA']);
  await findAll(v, 'btn').find(b => /Create fork/.test(b.textContent)).onclick();
  const sent = ctx._calls.find(c => c.method === 'POST' && c.path === '/sessions/S1/fork');
  const body = JSON.parse(sent.body);
  assert.deepStrictEqual(body.env, { BETA: null, ALPHA: 'new' });
  assert.strictEqual(body.compact_at_tokens, 8000);
  assert.strictEqual(body.title, 'Deploys');
});

// ---------- skills that ship off ----------

const SKILLS = { skills: [{ name: 'changing-yourself', default_enabled: false }, { name: 'scheduling', default_enabled: true }] };
const isOn = p => String(p.className).split(/\s+/).includes('on');

// The ticks a row of the configuration opens: the skills row opens a sheet
// with one row to tick for each skill, read here by name.
const sheetPicks = (ctx, v, row) => {
  if (!openDialog(ctx)) find(v, row).onclick();
  return findAll(openDialog(ctx), 'pick');
};
const pills = (ctx, v) => sheetPicks(ctx, v, 'row-skills').filter(p => ['changing-yourself', 'scheduling'].includes(p.dataset.name));
const byName = picks => Object.fromEntries(picks.map(p => [p.dataset.name, isOn(p)]));
const pick = (picks, name) => picks.find(p => p.dataset.name === name);

test('a skill that ships off starts unticked in a configuration that did not choose skills', async () => {
  const ctx = newScreen({ '/skills': SKILLS, '/sessions': [session({ enabled_skills: null })] });
  const v = node('div');
  await ctx.viewNew(v);
  assert.deepStrictEqual(byName(pills(ctx, v)), { 'changing-yourself': false, scheduling: true });
  assert.strictEqual((await startConversation(ctx, v)).enabled_skills, null,
    'an untouched configuration should leave the skills to their defaults');
});

test('a new conversation starts from the default skills, whatever the last one ticked', async () => {
  const ctx = newScreen({ '/skills': SKILLS, '/sessions': [session({ enabled_skills: ['changing-yourself', 'scheduling'] })] });
  const v = node('div');
  await ctx.viewNew(v);
  assert.deepStrictEqual(byName(pills(ctx, v)), { 'changing-yourself': false, scheduling: true }, 'a skill ticked for the last conversation carried over');
  assert.strictEqual((await startConversation(ctx, v)).enabled_skills, null, 'the skills should be left to their defaults');
});

test('ticking a skill that ships off chooses the skills, and unticking it goes back to the defaults', async () => {
  const ctx = newScreen({ '/skills': SKILLS, '/sessions': [session({ enabled_skills: null })] });
  const v = node('div');
  await ctx.viewNew(v);
  pick(pills(ctx, v), 'changing-yourself').onclick();
  assert.ok(isOn(pick(pills(ctx, v), 'changing-yourself')), 'the tick did not turn on');
  pick(pills(ctx, v), 'changing-yourself').onclick();
  pick(pills(ctx, v), 'changing-yourself').onclick();
  const body = await startConversation(ctx, v);
  assert.deepStrictEqual(Array.from(body.enabled_skills).sort(), ['changing-yourself', 'scheduling']);
});

test('all turns on the skills that ship off as well', async () => {
  const ctx = newScreen({ '/skills': SKILLS });
  const v = node('div');
  await ctx.viewNew(v);
  find(v, 'row-skills').onclick();
  const all = findAll(openDialog(ctx), 'act').find(b => /^all$/i.test(b.textContent));
  assert.ok(all, 'the skills sheet offers no way to tick them all');
  all.onclick();
  assert.ok(pills(ctx, v).every(isOn), 'all left a skill off');
  assert.deepStrictEqual(Array.from((await startConversation(ctx, v)).enabled_skills).sort(), ['changing-yourself', 'scheduling']);
});

// ---------- the configuration as rows ----------

// A row sums a set up in the few words it has room for, so the screen opens on
// what was chosen rather than on every name ticked.
test('a chosen set is summed up in a few words', () => {
  const ctx = load({});
  const names = ['bash', 'read', 'write', 'edit', 'clock'];
  assert.strictEqual(ctx.describeChoice(names, names), 'All 5');
  assert.strictEqual(ctx.describeChoice(['bash', 'read', 'write', 'edit'], names), 'All but clock');
  assert.strictEqual(ctx.describeChoice(['bash', 'read', 'write'], names), 'All but edit, clock');
  assert.strictEqual(ctx.describeChoice(['bash', 'read'], names), 'bash, read');
  assert.strictEqual(ctx.describeChoice([], names), 'None');
  assert.strictEqual(ctx.describeChoice(['gone'], names), 'None', 'a name the agent no longer has counted as chosen');
  assert.strictEqual(ctx.describeChoice([], []), 'None available');
  const many = 'abcdefghij'.split('');
  assert.strictEqual(ctx.describeChoice(many.slice(0, 5), many), '5 of 10');
});

const TOOLS = { tools: [{ name: 'bash', description: 'Runs a command.\nMore.' }, { name: 'read' }, { name: 'clock' }] };

// The tools were a wall of chips, every one filled in the accent: the default
// was the heaviest thing on the screen. They are one row now, and the ticks a
// sheet below it.
test('the tools are one row that opens a sheet of ticks', async () => {
  const ctx = newScreen({ '/tools': TOOLS, '/skills': SKILLS });
  const v = node('div');
  await ctx.viewNew(v);
  assert.strictEqual(findAll(v, 'pill').length, 0, 'the screen still shows tools or skills as chips');
  const say = () => find(find(v, 'row-tools'), 'v').textContent;
  assert.strictEqual(say(), 'All 3');
  assert.strictEqual(find(v, 'row-skills') && find(find(v, 'row-skills'), 'v').textContent, 'All but changing-yourself');
  assert.ok(find(find(v, 'row-tools'), 'chev'), 'the tools row does not say it opens');

  const picks = sheetPicks(ctx, v, 'row-tools');
  assert.deepStrictEqual(picks.map(p => p.dataset.name), ['bash', 'read', 'clock']);
  assert.ok(picks.every(isOn), 'a tool nobody unticked is shown off');
  assert.strictEqual(picks[0].getAttribute('role'), 'checkbox');
  assert.strictEqual(picks[0].getAttribute('aria-checked'), 'true');
  assert.strictEqual(find(picks[0], 'about').textContent, 'Runs a command.', 'the sheet does not say what a tool is in a line');
  pick(picks, 'clock').onclick();
  assert.strictEqual(say(), 'All but clock', 'the row does not follow the ticks');
  assert.strictEqual(pick(sheetPicks(ctx, v, 'row-tools'), 'clock').getAttribute('aria-checked'), 'false');
  find(openDialog(ctx), 'dialog-close').onclick();
  assert.strictEqual(say(), 'All but clock', 'closing the sheet undid a tick');
  assert.deepStrictEqual(Array.from((await startConversation(ctx, v)).enabled_tools), ['bash', 'read']);
});

test('none in the tools sheet unticks every tool in one tap', async () => {
  const ctx = newScreen({ '/tools': TOOLS });
  const v = node('div');
  await ctx.viewNew(v);
  find(v, 'row-tools').onclick();
  findAll(openDialog(ctx), 'act').find(b => /^none$/i.test(b.textContent)).onclick();
  assert.ok(!sheetPicks(ctx, v, 'row-tools').some(isOn), 'none left a tool ticked');
  assert.strictEqual(find(find(v, 'row-tools'), 'v').textContent, 'None');
  assert.deepStrictEqual(Array.from((await startConversation(ctx, v)).enabled_tools), []);
});

// Every button on a screen, whatever it is drawn as: a pill, a row, a link.
function buttonsIn(n, out = []) {
  for (const c of n.children || []) {
    if (c.tagName === 'button') out.push(c);
    buttonsIn(c, out);
  }
  return out;
}

function detailsScreen(sess, extra) {
  const ctx = load(Object.assign({
    '/sessions/S1': { session: sess },
    '/tools': { tools: [] }, '/skills': { skills: [] }, '/models': [], '/personas': { personas: [] },
  }, extra));
  ctx.location.hash = '#settings/S1';
  ctx.route();
  return ctx;
}

// What a conversation's tools receive is not fixed: the details screen lists
// the names, and sets, replaces, and removes them there and then.
test('the details screen changes a conversation\'s variables', async () => {
  const ctx = detailsScreen(session({ id: 'S1', env: ['GH_TOKEN', 'AGENT_REPO'] }), {
    'PATCH /sessions/S1': session({ id: 'S1', env: ['AGENT_REPO'] }),
  });
  const v = node('div');
  await ctx.viewSettings(v);
  assert.deepStrictEqual(envNames(v), ['AGENT_REPO', 'GH_TOKEN']);
  const row = findAll(v, 'env-var').find(r => r.dataset.name === 'GH_TOKEN');
  await findAll(row, 'act').find(b => b.textContent === 'remove').onclick();
  const sent = ctx._calls.filter(c => c.method === 'PATCH');
  assert.deepStrictEqual(sent.map(c => JSON.parse(c.body)), [{ env: { GH_TOKEN: null } }]);
  assert.deepStrictEqual(envNames(v), ['AGENT_REPO'], 'the list does not show what the conversation now holds');
  await addVar(v, 'REGION', 'eu');
  assert.deepStrictEqual(JSON.parse(ctx._calls.filter(c => c.method === 'PATCH')[1].body), { env: { REGION: 'eu' } });
});

// An export is the conversation as a whole, so it is offered where the rest of
// the conversation is: its details, not the files it holds.
test('a conversation is exported from its details, not its files', async () => {
  const ctx = detailsScreen(session({ id: 'S1' }));
  const v = node('div');
  await ctx.viewSettings(v);
  const exp = buttonsIn(v).find(b => /export/i.test(textOf(b)));
  assert.ok(exp, 'the details screen offers no export');
  exp.onclick();
  assert.strictEqual(ctx.location.href, '/sessions/S1/export');

  const files = load({ '/sessions/S1/files': [], '/sessions/S1': { session: session({ id: 'S1' }) } });
  vm.runInContext("state.view = 'files'; state.arg = 'S1';", files);
  const fv = node('div');
  await files.viewFiles(fv);
  assert.ok(!buttonsIn(fv).some(b => /export/i.test(textOf(b))), 'the files screen still exports');
});

// The title is the one thing about a conversation that is not fixed once it
// exists, so the controls screen is where it is changed.
test('a conversation is renamed from its controls screen', async () => {
  const ctx = load({
    '/sessions/S1': { session: session({ id: 'S1', title: 'Greenhouse sensors' }) },
    '/tools': { tools: [] }, '/skills': { skills: [] }, '/models': [],
  });
  ctx.location.hash = '#settings/S1';
  ctx.route();
  const v = node('div');
  await ctx.viewSettings(v);
  const input = findAll(v, 'text').find(n => n.value === 'Greenhouse sensors');
  assert.ok(input, 'the controls screen does not offer the title for editing');
  input.value = '  Tomato bed telemetry  ';
  const save = findAll(v, 'btn').find(b => /rename/i.test(b.textContent));
  assert.ok(save, 'the controls screen offers no way to save a new title');
  await save.onclick();
  const wrote = (ctx._calls || []).filter(c => c.method === 'PATCH');
  assert.deepEqual(wrote.map(c => c.path), ['/sessions/S1'],
    'renaming did not patch the session exactly once');
  assert.deepEqual(JSON.parse(wrote[0].body), { title: 'Tomato bed telemetry' },
    'the rename sent something other than the trimmed title');
});

// A conversation with no title at all is harder to find than one with a bad
// one, so a blank is not a rename.
test('a blank title renames nothing', async () => {
  const ctx = load({
    '/sessions/S1': { session: session({ id: 'S1', title: 'Greenhouse sensors' }) },
    '/tools': { tools: [] }, '/skills': { skills: [] }, '/models': [],
  });
  ctx.location.hash = '#settings/S1';
  ctx.route();
  const v = node('div');
  await ctx.viewSettings(v);
  findAll(v, 'text').find(n => n.value === 'Greenhouse sensors').value = '   ';
  await findAll(v, 'btn').find(b => /rename/i.test(b.textContent)).onclick();
  assert.equal((ctx._calls || []).filter(c => c.method === 'PATCH').length, 0,
    'a blank title was sent to the server');
});

// A conversation's configuration is fixed once it exists, so the screen that
// describes one shows it and nothing more: the way to a different configuration
// is Fork, which has a screen of its own. Two screens offering the same editor
// made the same act look like two.
test('the details screen offers no way to change the configuration', async () => {
  const ctx = load({
    '/sessions/S1': { session: session({ id: 'S1', enabled_tools: ['shell'], enabled_skills: ['research'] }) },
    '/tools': { tools: [{ name: 'shell' }, { name: 'browse' }] },
    '/skills': { skills: [{ name: 'research' }] },
    '/models': [], '/personas': { personas: [] },
  });
  ctx.location.hash = '#settings/S1';
  ctx.route();
  const v = node('div');
  await ctx.viewSettings(v);
  assert.equal(findAll(v, 'model-choice').length, 0,
    'the details screen still opens the model dialog');
  const clickable = findAll(v, 'pill').concat(findAll(v, 'pick')).filter(p => p.onclick);
  assert.deepEqual(clickable.map(p => p.textContent), [],
    'the details screen still offers the configuration for editing');
  assert.equal(findAll(v, 'chev').length, 0, 'a row of the details screen opens a choice');
  for (const row of ['row-model', 'row-tools', 'row-skills', 'row-persona']) {
    assert.ok(find(v, row), 'the details screen has no ' + row);
    assert.notEqual(find(v, row).tagName, 'button', row + ' is something to press');
  }
  const buttons = buttonsIn(v).map(b => textOf(b));
  assert.ok(!buttons.some(t => /fork/i.test(t)),
    'the details screen still forks; that belongs to the fork screen: ' + buttons.join(', '));
});

// The header of every conversation already carries Files, so a second way in
// from this screen is a duplicate and not a shortcut.
test('the details screen does not repeat the files link', async () => {
  const ctx = load({
    '/sessions/S1': { session: session({ id: 'S1' }) },
    '/tools': { tools: [] }, '/skills': { skills: [] }, '/models': [], '/personas': { personas: [] },
  });
  ctx.location.hash = '#settings/S1';
  ctx.route();
  const v = node('div');
  await ctx.viewSettings(v);
  const buttons = buttonsIn(v).map(b => textOf(b));
  assert.ok(!buttons.some(t => /files/i.test(t)),
    'the details screen repeats the header\'s files link: ' + buttons.join(', '));
});

// Read-only is not the same as absent: what a conversation is fixed on is the
// reason to open this screen, so it is named here rather than inferred from a
// count in the summary.
test('the details screen names the configuration the conversation is fixed on', async () => {
  const ctx = load({
    '/sessions/S1': {
      session: session({
        id: 'S1', model: 'acme/fast', persona: 'terse',
        enabled_tools: ['shell'], enabled_skills: ['research'],
      })
    },
    '/tools': { tools: [{ name: 'shell' }, { name: 'browse' }] },
    '/skills': { skills: [{ name: 'research' }, { name: 'write' }] },
    '/models': [], '/personas': { personas: [] },
  });
  ctx.location.hash = '#settings/S1';
  ctx.route();
  const v = node('div');
  await ctx.viewSettings(v);
  const shown = findAll(v, 'nm').map(p => p.textContent);
  assert.ok(shown.includes('shell') && !shown.includes('browse'),
    'the tools the conversation runs with are not the ones shown: ' + shown.join(', '));
  assert.ok(shown.includes('research') && !shown.includes('write'),
    'the skills the conversation runs with are not the ones shown: ' + shown.join(', '));
  assert.ok(shown.includes('terse'), 'the persona is not shown: ' + shown.join(', '));
  assert.ok(findAll(v, 'n').some(c => c.textContent === 'acme/fast'),
    'the model the conversation runs on is not shown');
});

// ---------- the persona, chosen before a conversation starts ----------

const PERSONAS = {
  personas: [
    { name: 'default', description: 'The agent as it ships.', bytes: 900, editable: false },
    { name: 'terse', description: 'Says little.', bytes: 40, editable: true },
  ]
};

// The persona row opens a sheet with one row to pick for each persona.
const personaPicks = (ctx, v) => sheetPicks(ctx, v, 'row-persona');

test('a new conversation starts on the built-in persona', async () => {
  const ctx = newScreen({ '/personas': PERSONAS });
  const v = node('div');
  await ctx.viewNew(v);
  assert.strictEqual(find(find(v, 'row-persona'), 'v').textContent, 'default', 'the persona row does not say the built-in one');
  const chosen = personaPicks(ctx, v).filter(isOn).map(p => p.dataset.name);
  assert.deepStrictEqual(chosen, ['default'], 'the built-in persona is not the one preselected');
  const body = await startConversation(ctx, v);
  assert.strictEqual(body.persona, '', 'an unchosen persona should be the built-in one');
});

test('choosing a persona sends it, and the sheet says it replaces the built-in one', async () => {
  const ctx = newScreen({ '/personas': PERSONAS });
  const v = node('div');
  await ctx.viewNew(v);
  find(v, 'row-persona').onclick();
  const said = findAll(openDialog(ctx), 'note').map(n => n.textContent).join(' ');
  assert.ok(/replaces the built-in persona entirely/.test(said),
    'the sheet does not say that choosing a persona replaces the built-in one: ' + said);
  pick(personaPicks(ctx, v), 'terse').onclick();
  assert.strictEqual(openDialog(ctx), null, 'picking a persona left its sheet open');
  assert.strictEqual(find(find(v, 'row-persona'), 'v').textContent, 'terse', 'the persona row does not say the one picked');
  assert.ok(isOn(pick(personaPicks(ctx, v), 'terse')), 'the persona picked is not the one marked');
  assert.strictEqual((await startConversation(ctx, v)).persona, 'terse');
});

// ---------- writing skills and personas ----------

const SKILL_LIST = {
  skills: [
    { name: 'scheduling', description: 'Turning a request into a job.', bytes: 900, editable: false, default_enabled: true },
    { name: 'watering', description: 'When to water.', bytes: 40, editable: true, default_enabled: true },
  ]
};

test('the skills panel marks what ships with the agent apart from what you wrote', async () => {
  const ctx = load({ '/skills': SKILL_LIST });
  const v = node('div');
  await ctx.viewAuthored(v, 'skills');
  const names = findAll(v, 'n').map(n => n.textContent);
  assert.deepStrictEqual(names, ['scheduling', 'watering']);
  const tags = findAll(v, 'tag').map(t => t.textContent);
  assert.ok(tags.includes('ships with the agent'), 'nothing says which skill is read-only: ' + tags.join(', '));
});

test('a skill that ships with the agent is read-only and says so', async () => {
  const ctx = load({
    '/skills': SKILL_LIST,
    '/skills/scheduling': { name: 'scheduling', description: 'Turning a request into a job.', body: 'A time or a condition.', editable: false },
  });
  await ctx.editAuthored('skills', 'scheduling');
  const v = ctx._id('view');
  const said = findAll(v, 'note').map(n => n.textContent).join(' ');
  assert.ok(/ships with the agent/.test(said), 'it does not say why it cannot be edited: ' + said);
  assert.ok(!findAll(v, 'btn').some(b => /Save/.test(b.textContent)),
    'a skill that ships with the agent offers a save that would be refused');
});

test('a skill you wrote is saved with its name, description, and body', async () => {
  const ctx = load({ '/skills': { skills: [] } });
  vm.runInContext("state.view = 'skills';", ctx);
  await ctx.editAuthored('skills', null);
  const v = ctx._id('view');
  const name = findAll(v, 'text').find(n => n.tagName === 'input'), desc = find(v, 'desc-in');
  const body = findAll(v, 'text').find(n => n.tagName === 'textarea');
  name.value = 'watering';
  desc.value = 'When to water.';
  body.value = 'Twice a week.';
  await findAll(v, 'btn').find(b => /Save/.test(b.textContent)).onclick();
  const sent = ctx._calls.filter(c => c.method === 'POST' && c.path === '/skills');
  assert.strictEqual(sent.length, 1, 'saving did not write exactly one skill');
  assert.deepStrictEqual(JSON.parse(sent[0].body),
    { name: 'watering', description: 'When to water.', body: 'Twice a week.', default_enabled: true, files: [] });
});

test('a skill you wrote can be turned off by default, and deleted', async () => {
  const ctx = load({
    '/skills': SKILL_LIST,
    '/skills/watering': { name: 'watering', description: 'When to water.', body: 'Twice a week.', editable: true, default_enabled: true },
  });
  vm.runInContext("state.view = 'skills';", ctx);
  await ctx.editAuthored('skills', 'watering');
  const v = ctx._id('view');
  findAll(v, 'pill').find(p => /on by default/.test(p.textContent)).onclick();
  await findAll(v, 'btn').find(b => /Save/.test(b.textContent)).onclick();
  const sent = ctx._calls.filter(c => c.method === 'PUT' && c.path === '/skills/watering');
  assert.strictEqual(sent.length, 1, 'saving did not replace the skill');
  assert.strictEqual(JSON.parse(sent[0].body).default_enabled, false);

  await ctx.editAuthored('skills', 'watering');
  // A view's own actions are put in the header, which is where the delete is.
  const remove = headerActions(ctx).find(b => /Delete/.test(b.textContent));
  assert.ok(remove, 'no way to delete the skill');
  await remove.onclick();
  assert.ok(ctx._calls.some(c => c.method === 'DELETE' && c.path === '/skills/watering'),
    'the skill was not deleted');
});

// Opening a document, or starting a new one, is a screen of its own, so it has
// an address of its own and the back button returns to the list.
test('opening a skill, or starting one, changes the address', async () => {
  const ctx = load({ '/skills': SKILL_LIST });
  vm.runInContext("state.view = 'skills';", ctx);
  const v = ctx._id('view');
  await ctx.viewAuthored(v, 'skills');
  findAll(v, 'row-item').find(r => find(r, 'n').textContent === 'watering').onclick();
  assert.strictEqual(ctx.location.hash, '#skills/watering');
  headerActions(ctx).find(b => /New skill/.test(b.textContent)).onclick();
  assert.strictEqual(ctx.location.hash, '#skills/+new');
});

test('the address of a skill, or of a new persona, opens it', async () => {
  const ctx = load({
    '/skills': SKILL_LIST,
    '/skills/watering': { name: 'watering', description: 'When to water.', body: 'Twice a week.', editable: true, default_enabled: true },
    '/personas': PERSONAS,
  });
  vm.runInContext("state.view = 'skills'; state.arg = 'watering'; state.arg2 = undefined;", ctx);
  await ctx.viewAuthored(ctx._id('view'), 'skills');
  assert.match(textOf(find(ctx._id('view'), 'file')), /Twice a week/, 'the address of a skill did not open it');
  assert.ok(headerActions(ctx).some(b => /Edit/.test(b.textContent)), 'a skill you wrote offers no edit');

  vm.runInContext("state.arg2 = 'edit';", ctx);
  await ctx.viewAuthored(ctx._id('view'), 'skills');
  const body = findAll(ctx._id('view'), 'text').find(n => n.tagName === 'textarea');
  assert.ok(body, 'the address of a skill\'s editor did not open it');
  assert.strictEqual(body.value, 'Twice a week.');

  vm.runInContext("state.view = 'personas'; state.arg = '+new';", ctx);
  await ctx.viewAuthored(ctx._id('view'), 'personas');
  const name = findAll(ctx._id('view'), 'text').find(n => n.tagName === 'input');
  assert.ok(name && !name.disabled && name.value === '', 'the address of a new persona did not open an empty one');
});

// Saving leaves the editor the way back would: to the list it was opened from,
// without adding a second copy of that list to the history.
test('saving goes back to the list the editor was opened from', async () => {
  const ctx = load({ '/skills': { skills: [] } });
  let backs = 0;
  ctx.history.back = () => { backs++; };
  vm.runInContext("state.view = 'skills'; state.from = '#skills';", ctx);
  await ctx.editAuthored('skills', null);
  const v = ctx._id('view');
  const name = findAll(v, 'text').find(n => n.tagName === 'input'), desc = find(v, 'desc-in');
  name.value = 'watering'; desc.value = 'When to water.';
  findAll(v, 'text').find(n => n.tagName === 'textarea').value = 'Twice a week.';
  await findAll(v, 'btn').find(b => /Save/.test(b.textContent)).onclick();
  assert.strictEqual(backs, 1, 'saving did not go back to the list');
});

// Arriving at an editor from outside — a bookmark, a pasted link — there is no
// list behind it to go back to, so saving replaces the editor with the list.
test('saving an editor opened directly lands on the list in its place', async () => {
  const ctx = load({ '/skills': { skills: [] } });
  ctx.history.back = () => assert.fail('went back out of the app');
  vm.runInContext("state.view = 'skills'; state.from = '';", ctx);
  ctx.location.hash = '#skills/+new';
  await ctx.editAuthored('skills', null);
  const v = ctx._id('view');
  const name = findAll(v, 'text').find(n => n.tagName === 'input'), desc = find(v, 'desc-in');
  name.value = 'watering'; desc.value = 'When to water.';
  findAll(v, 'text').find(n => n.tagName === 'textarea').value = 'Twice a week.';
  await findAll(v, 'btn').find(b => /Save/.test(b.textContent)).onclick();
  assert.strictEqual(ctx.location.hash, '#skills');
  assert.deepStrictEqual(ctx._replaced, ['#skills'], 'the list was pushed, not put in the editor\'s place');
});

// A skill can be more than one file. Its front matter is set apart at the top,
// each file is a tab, markdown is rendered and a CSV is a table, and the source
// of the main file shows the front matter as written.
const TRIP = {
  name: 'trip', description: 'Use when a trip is planned — keep the `packing` list.', editable: true, default_enabled: false,
  main: 'SKILL.md', bytes: 120, body: '## Before anything\n\nRead packing.md.\n',
  source: '---\nname: trip\ndescription: Use when a trip is planned.\ndefault: off\n---\n\n## Before anything\n\nRead packing.md.\n',
  files: [
    { path: 'packing.md', body: '- chargers\n- passport\n', bytes: 21 },
    { path: 'checklist.csv', body: 'item,note\n"passport","check, twice"\n', bytes: 34 },
  ],
};

test('a skill opens with its front matter set apart and every file a tab', async () => {
  const ctx = load({ '/skills/trip': TRIP });
  vm.runInContext("state.view = 'skills'; state.arg = 'trip'; state.arg2 = undefined;", ctx);
  await ctx.viewAuthored(ctx._id('view'), 'skills');
  const v = ctx._id('view');
  const fm = find(v, 'fm');
  assert.ok(fm, 'there is no front matter block');
  assert.match(find(fm, 'desc').innerHTML, /<code>packing<\/code>/, 'the description is not rendered');
  assert.match(textOf(fm), /off unless chosen/, 'the front matter does not say whether it is on by default');
  assert.match(textOf(fm), /files\s*3/, 'the front matter does not say how many files there are');

  const tabs = () => findAll(v, 'tab');
  assert.deepStrictEqual(tabs().map(t => t.textContent), ['SKILL.md', 'packing.md', 'checklist.csv']);
  assert.match(find(v, 'file').children.map(c => c.innerHTML).join(''), /<h2>Before anything<\/h2>/, 'SKILL.md is not rendered');

  tabs()[1].onclick();
  assert.match(find(find(v, 'file'), 'md').innerHTML, /<li>chargers<\/li>/, 'a markdown file is not rendered');

  tabs()[2].onclick();
  const cells = findAll(find(v, 'file'), 'md')[0].children[0].children[1].children[0].children.map(c => c.textContent);
  assert.deepStrictEqual(cells, ['passport', 'check, twice'], 'a CSV is not shown as its table');

  tabs()[0].onclick();
  find(v, 'seg').children.find(b => b.textContent === 'Source').onclick();
  const src = find(find(v, 'file'), 'src');
  assert.ok(src, 'there is no source view');
  assert.deepStrictEqual(findAll(src, 'fmline').map(l => l.textContent.trim()),
    ['name: trip', 'description: Use when a trip is planned.', 'default: off'], 'the front matter is not marked in the source');
});

test('a file is added to a skill, and saving goes back to the skill', async () => {
  const ctx = load({ '/skills/trip': TRIP });
  vm.runInContext("state.view = 'skills'; state.from = '#skills/trip';", ctx);
  let backs = 0;
  ctx.history.back = () => { backs++; };
  await ctx.editAuthored('skills', 'trip');
  const v = ctx._id('view');
  findAll(v, 'tab').find(t => t.textContent === '+ File').onclick();
  const path = find(v, 'pathrow').children[0];
  path.value = 'ref/flights.md';
  findAll(v, 'text').find(n => n.tagName === 'textarea').value = 'Book early.';
  // Moving to another tab keeps what was typed.
  findAll(v, 'tab')[0].onclick();
  assert.deepStrictEqual(findAll(v, 'tab').map(t => t.textContent).slice(0, 4), ['SKILL.md', 'packing.md', 'checklist.csv', 'ref/flights.md']);
  await findAll(v, 'btn').find(b => /Save/.test(b.textContent)).onclick();
  const sent = ctx._calls.filter(c => c.method === 'PUT' && c.path === '/skills/trip');
  assert.strictEqual(sent.length, 1, 'saving did not write the skill');
  assert.deepStrictEqual(JSON.parse(sent[0].body).files.map(f => f.path), ['packing.md', 'checklist.csv', 'ref/flights.md']);
  assert.strictEqual(JSON.parse(sent[0].body).files[2].body, 'Book early.');
  assert.strictEqual(backs, 1, 'saving an edit did not go back to the skill');
});

test('a file is removed from a skill', async () => {
  const ctx = load({ '/skills/trip': TRIP });
  vm.runInContext("state.view = 'skills';", ctx);
  await ctx.editAuthored('skills', 'trip');
  const v = ctx._id('view');
  findAll(v, 'tab').find(t => t.textContent === 'packing.md').onclick();
  findAll(v, 'btn').find(b => b.textContent === 'Remove file').onclick();
  await findAll(v, 'btn').find(b => /Save/.test(b.textContent)).onclick();
  const sent = ctx._calls.filter(c => c.method === 'PUT' && c.path === '/skills/trip');
  assert.deepStrictEqual(JSON.parse(sent[0].body).files.map(f => f.path), ['checklist.csv']);
  assert.strictEqual(ctx.location.hash, '#skills/trip', 'saving did not land on the skill');
});

test('the skills list says how many files a skill has', async () => {
  const ctx = load({ '/skills': { skills: [{ name: 'trip', description: 'Trips.', bytes: 2048, files: 3, editable: true }] } });
  const v = node('div');
  await ctx.viewAuthored(v, 'skills');
  const tags = findAll(v, 'tag').map(t => t.textContent);
  assert.ok(tags.includes('3 files'), 'the list does not say the skill has three files: ' + tags.join(', '));
});

test('a persona is written through the same screen, in its own words', async () => {
  const ctx = load({ '/personas': PERSONAS });
  vm.runInContext("state.view = 'personas';", ctx);
  const v = node('div');
  await ctx.viewAuthored(v, 'personas');
  const said = findAll(v, 'note').map(n => n.textContent).join(' ');
  assert.ok(/replaces the\s+built-in persona whole/.test(said.replace(/\s+/g, ' ')),
    'the personas panel does not say what choosing one does: ' + said);

  await ctx.editAuthored('personas', null);
  const e = ctx._id('view');
  // A persona has no default-enabled switch: it is chosen per conversation, not
  // indexed like a skill.
  assert.ok(!findAll(e, 'pill').some(p => /by default/.test(p.textContent)),
    'a persona offers a default-enabled switch, which means nothing for a persona');
  const name = findAll(e, 'text').find(n => n.tagName === 'input'), desc = find(e, 'desc-in');
  const body = findAll(e, 'text').find(n => n.tagName === 'textarea');
  name.value = 'terse';
  desc.value = 'Says little.';
  body.value = 'You are terse.';
  await findAll(e, 'btn').find(b => /Save/.test(b.textContent)).onclick();
  const sent = ctx._calls.filter(c => c.method === 'POST' && c.path === '/personas');
  assert.strictEqual(sent.length, 1);
  assert.deepStrictEqual(JSON.parse(sent[0].body),
    { name: 'terse', description: 'Says little.', body: 'You are terse.' });
});

// ---------- what comparing left behind ----------

// Comparing is gone (ADR-083), but a conversation one was started from keeps
// its record of it. The comparison's identifier names no screen any more, so
// it stays text; each candidate it names is a conversation, and still links.
test('an old record of a comparison links its candidates and not the comparison', () => {
  const ctx = load({});
  const group = '2C41F09B7DA35E86104B7', cand = '8E5D2A70CB1946F3D0A25';
  const n = ctx.renderEntry({
    type: 'event', event_kind: 'compare', created_at: '2026-09-23T10:00:00Z',
    text: 'comparison ' + group + ': "which sensor" put to 2 models — a/one in ' + cand,
  });
  const links = findAll(n, 'sid');
  assert.deepStrictEqual(links.map(l => l.href), ['#session/' + cand],
    'the record should link its candidate and nothing else');
  const texts = [];
  (function walk(x) { if (x.text) texts.push(x.text); for (const c of x.children || []) walk(c); })(n);
  assert.ok(texts.some(t => t.includes(group)), 'the comparison\'s identifier is gone from the record');
});

// ---------- screens that answer late ----------

// A screen is drawn from requests that answer in their own time. One opened
// and left before its answers came back must paint nothing over the screen
// that replaced it: not its sections, not its buttons, not its header. The
// configuration editor, the details screen, the More panel's version line,
// and a skill's editor each kept drawing into the pane after it had moved on,
// the last one with a Delete in the header for a skill nobody was looking at.
test('a screen still loading paints nothing over the one that replaced it', async () => {
  const sessions = [session({ id: 'S1', title: 'Kiln firing log' })];
  const routes = {
    '/sessions': sessions, '/sessions/S1': { session: sessions[0] }, '/preferences': { model: 'x/y' },
    '/models': [], '/tools': { tools: [{ name: 'bash' }] }, '/skills': { skills: [{ name: 'watering' }] },
    '/personas': { personas: [{ name: 'default' }] },
    '/skills/watering': { name: 'watering', description: 'When to water', body: 'Twice a week.', editable: true },
    '/version': { version: 'abc1234', changelog: '## 2026-10-15\n' },
    '/jobs': [],
  };
  // Each screen is left at the moment it is waiting on its late request:
  // after the answers that start drawing it, before the ones that finish it.
  const screens = [
    ['new', undefined, '/tools', /Start conversation/],
    ['fork', 'S1', '/tools', /Create fork/],
    ['settings', 'S1', '/tools', /Delete conversation/],
    ['skills', 'watering', '/skills/watering', /Twice a week/],
    ['panels', undefined, '/version', /abc1234/],
  ];
  for (const [view, arg, late, marker] of screens) {
    const ctx = load(routes);
    const held = [];
    const fetch = ctx.fetch;
    ctx.fetch = (p, o) => p === '/jobs' ? fetch(p, o) : new Promise(r => held.push({ p, go: () => r(fetch(p, o)) }));
    const tick = () => new Promise(r => setImmediate(r));
    vm.runInContext(`state.view = ${JSON.stringify(view)}; state.arg = ${JSON.stringify(arg)};`, ctx);
    const first = ctx.render();
    for (let i = 0; i < 20 && !held.some(h => h.p === late); i++) {
      held.splice(0).forEach(h => h.go());
      await tick();
    }
    assert.ok(held.some(h => h.p === late), `${view} never asked for ${late}`);
    vm.runInContext("state.view = 'jobs'; state.arg = undefined;", ctx);
    await ctx.render();
    for (let i = 0; i < 20; i++) {
      held.splice(0).forEach(h => h.go());
      await tick();
    }
    await first;
    const pane = textOf(ctx._id('view'));
    assert.match(pane, /No jobs scheduled/, `the jobs screen is not on screen after leaving ${view}`);
    assert.doesNotMatch(pane, marker, `leaving ${view} early still painted it over the jobs screen`);
    assert.strictEqual(ctx._id('title').textContent, 'Jobs', `leaving ${view} early took over the header`);
    const acts = headerActions(ctx).map(b => b.textContent);
    assert.ok(!acts.includes('Delete'), `leaving ${view} early left its Delete in the header`);
  }
});

// ---------- creating, once ----------

// A tap that lands twice — a double click, a phone registering one touch as
// two — used to create two conversations, or two forks, from one screen. The
// button stops offering while its request is out; a refusal says why and
// offers it again.
test('starting a conversation or a fork is one action, however often it is pressed', async () => {
  const there = session({ id: 'S1', title: 'Kiln firing log' });
  for (const [view, arg, label, path] of [
    ['new', undefined, 'Start conversation', '/sessions'],
    ['fork', 'S1', 'Create fork', '/sessions/S1/fork'],
  ]) {
    const routes = {
      '/sessions': [there], '/sessions/S1': { session: there }, '/preferences': { model: 'x/y' }, '/models': [],
      '/tools': { tools: [{ name: 'bash' }] }, '/skills': { skills: [] }, '/personas': { personas: [] },
    };
    routes['POST ' + path] = { id: 'S2' };
    const ctx = load(routes);
    vm.runInContext(`state.view = ${JSON.stringify(view)}; state.arg = ${JSON.stringify(arg)};`, ctx);
    await ctx.render();
    const button = findAll(ctx._id('view'), 'btn').find(b => b.textContent === label);
    assert.ok(button, `${view} offers no ${label}`);
    const presses = [button.onclick(), button.onclick()];
    await Promise.all(presses);
    const sent = ctx._calls.filter(c => c.method === 'POST' && c.path === path);
    assert.strictEqual(sent.length, 1, `two presses of ${label} sent ${sent.length} requests`);
    assert.strictEqual(ctx.location.hash, '#session/S2');
  }
});

// A fork used to copy the conversation's whole working directory before it
// answered, gigabytes and a minute for one holding a speech model, and the
// button sat there looking pressed-and-ignored. The files are a snapshot now
// (ADR-082) and the copy is quick, but the button still says what it is doing
// while it does, and the screen says before the press how much of the
// conversation a fork takes.
test('a fork says how much of the conversation it takes, and that it is under way', async () => {
  const there = session({ id: 'S1', title: 'Voiceover', disk_bytes: 2600000000 });
  const ctx = load({
    '/sessions': [there], '/sessions/S1': { session: there }, '/preferences': { model: 'x/y' }, '/models': [],
    '/tools': { tools: [{ name: 'bash' }] }, '/skills': { skills: [] }, '/personas': { personas: [] },
  });
  let answer;
  const fetch = ctx.fetch;
  ctx.fetch = (p, o) => (o && o.method === 'POST' && p === '/sessions/S1/fork')
    ? new Promise(r => { answer = () => r({ ok: true, status: 201, text: async () => '{"id":"S2"}' }); })
    : fetch(p, o);
  vm.runInContext("state.view = 'fork'; state.arg = 'S1';", ctx);
  await ctx.render();
  assert.match(textOf(ctx._id('view')), /whole conversation/, 'the screen does not say how much a fork copies');
  const button = findAll(ctx._id('view'), 'btn').find(b => b.textContent === 'Create fork');
  const pressed = button.onclick();
  await new Promise(r => setImmediate(r));
  assert.ok(button.disabled, 'the button still offers while the fork is under way');
  assert.match(button.textContent, /Forking/, 'the button does not say it is working: ' + button.textContent);
  answer();
  await pressed;
  assert.strictEqual(ctx.location.hash, '#session/S2');
});

test('a start says it is starting, and a refused one offers itself again as it was', async () => {
  const ctx = load({
    '/sessions': [], '/preferences': { model: 'x/y' }, '/models': [],
    '/tools': { tools: [{ name: 'bash' }] }, '/skills': { skills: [] }, '/personas': { personas: [] },
  });
  let refuse;
  const fetch = ctx.fetch;
  ctx.fetch = (p, o) => (o && o.method === 'POST' && p === '/sessions')
    ? new Promise(r => { refuse = () => r({ ok: false, status: 500, text: async () => '{"error":"disk full"}' }); })
    : fetch(p, o);
  vm.runInContext("state.view = 'new';", ctx);
  await ctx.render();
  const button = findAll(ctx._id('view'), 'btn').find(b => b.textContent === 'Start conversation');
  const pressed = button.onclick();
  await new Promise(r => setImmediate(r));
  assert.match(button.textContent, /Starting/, 'the button does not say it is working');
  refuse();
  await pressed;
  assert.strictEqual(button.textContent, 'Start conversation', 'a refused start kept saying it was working');
});

test('a refused start says why and can be pressed again', async () => {
  const ctx = load({
    '/sessions': [], '/preferences': { model: 'x/y' }, '/models': [],
    '/tools': { tools: [{ name: 'bash' }] }, '/skills': { skills: [] }, '/personas': { personas: [] },
  });
  const fetch = ctx.fetch;
  ctx.fetch = (p, o) => (o && o.method === 'POST' && p === '/sessions')
    ? Promise.resolve({ ok: false, status: 500, text: async () => '{"error":"disk full"}' })
    : fetch(p, o);
  vm.runInContext("state.view = 'new';", ctx);
  await ctx.render();
  const button = findAll(ctx._id('view'), 'btn').find(b => b.textContent === 'Start conversation');
  await button.onclick();
  const toast = ctx.document.body.children.find(c => c.className === 'toast');
  assert.ok(toast && /disk full/.test(textOf(toast)), 'a refused start did not say why');
  assert.ok(!button.disabled, 'a refused start cannot be pressed again');
});

// ---------- a model's facts ----------

// A model's facts — price in and out, context, the indices — are a wrapping
// row of small figures under its name. The class each figure carried was also
// the class of the dashed, full-width card a fixed configuration is drawn in,
// so every figure was drawn as a card of its own, one under another, on the
// new-conversation screen, the details screen, and in the model dialog.
test('a model fact is a figure in a row, not a card of its own', () => {
  const ctx = load({});
  const facts = ctx.factList({ id: 'x/y', name: 'X: Y', prompt_price: 0.000002, completion_price: 0.00001, context_length: 1000000 });
  assert.ok(facts.children.length >= 3, 'no facts were drawn');
  const v = node('div');
  const classes = new Set();
  for (const f of facts.children) for (const c of String(f.className).split(/\s+/).filter(Boolean)) classes.add(c);
  for (const c of classes) {
    const m = CSS.match(new RegExp('^\\.' + c + '\\s*\\{([^}]*)\\}', 'm'));
    if (!m) continue;
    assert.doesNotMatch(m[1], /width:\s*100%/, `.${c}, the class of a single fact, is drawn full width`);
    assert.doesNotMatch(m[1], /border:/, `.${c}, the class of a single fact, is drawn as a bordered card`);
  }
});

// ---------- the cache, made visible ----------

// Caching changes what a conversation costs, so it is shown rather than
// inferred (ADR-042): the status line carries the live cache's size and counts
// down to its expiry, says when it has expired, and says what the next call is
// expected to cost and whether it will read the cache; each answer says what
// its own call read from the cache, measured, and says so plainly when it read
// nothing.
const priced = [{ id: 'anthropic/claude-test', name: 'Claude Test', prompt_price: 0.000003, completion_price: 0.000015, cache_read_price: 0.0000003 }];
const prompted = [
  { seq: 0, type: 'prompt', sections: [{ name: 'persona', text: 'P', tokens: 4000 }], text: 'system prompt', created_at: '2026-10-15T10:00:00Z' },
  { seq: 1, type: 'message', role: 'user', text: 'Check the sensor.', created_at: '2026-10-15T10:00:00Z' },
  { seq: 2, type: 'message', role: 'assistant', text: 'It reads 41%.', created_at: '2026-10-15T10:00:02Z',
    usage: { prompt_tokens: 6000, cached_tokens: 5400, completion_tokens: 8, cost: 0.002, provider: 'Decart' } },
  { seq: 3, type: 'message', role: 'user', text: 'And now?', created_at: '2026-10-15T10:01:00Z' },
  { seq: 4, type: 'message', role: 'assistant', text: 'Still 41%.', created_at: '2026-10-15T10:01:02Z',
    usage: { prompt_tokens: 6100, cached_tokens: 0, completion_tokens: 6, cost: 0.004 } },
];

function cachedScreen(cache) {
  const sess = session({ id: 'S1', model: 'anthropic/claude-test', context_used: 2000, cache });
  const ctx = load({ '/sessions/S1': { session: sess }, '/sessions/S1/transcript': prompted, '/models': priced, '/sessions': [sess] });
  ctx.location.hash = '#session/S1';
  vm.runInContext("state.view = 'session'; state.arg = 'S1';", ctx);
  return ctx;
}

test('the status line counts down to the live cache, and says what the next call costs', async () => {
  const expires = new Date(Date.now() + (4 * 60 + 12) * 1000).toISOString();
  const ctx = cachedScreen({ tokens: 6716, expires_at: expires, kept_by: 'agent' });
  await ctx.viewSession(node('div'));
  await new Promise(r => setImmediate(r));
  const line = textOf(ctx._id('statusline'));
  assert.match(line, /cache/, 'the status line does not mention the cache');
  assert.match(line, /6,716 tok/, 'the status line does not say how large the cache is');
  assert.match(line, /4:1\d/, 'the status line does not count down to the cache expiring');
  // 6,000 tokens next: 6,000 of them, at most what the cache holds, read at
  // the cache's price.
  assert.match(line, /~\$0\.0018 · cached/, 'the status line does not price the next call from the cache, or say it will be cached');
});

test('an expired cache says so, and the next call is priced uncached', async () => {
  const ctx = cachedScreen({ tokens: 6716, expires_at: new Date(Date.now() - 1000).toISOString(), kept_by: 'agent' });
  await ctx.viewSession(node('div'));
  await new Promise(r => setImmediate(r));
  const line = textOf(ctx._id('statusline'));
  assert.match(line, /cache expired/, 'an expired cache is not shown as expired');
  assert.match(line, /~\$0\.0180 · not cached/, 'the next call is not priced in full, or not said to be uncached');
});

test('a provider that caches on its own is shown holding it, with no countdown invented', async () => {
  const ctx = cachedScreen({ tokens: 3000, kept_by: 'provider' });
  await ctx.viewSession(node('div'));
  await new Promise(r => setImmediate(r));
  const line = textOf(ctx._id('statusline'));
  assert.match(line, /3,000 tok/);
  assert.match(line, /provider/, 'a provider-kept cache does not say who keeps it');
  assert.doesNotMatch(line, /\d+:\d\d/, 'a countdown was invented for a lifetime nobody reported');
});

test('each answer says what its call read from the cache, and says so when it read nothing', async () => {
  const ctx = cachedScreen(null);
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const answers = t.children.filter(c => /It reads|Still 41/.test(textOf(c)));
  assert.strictEqual(answers.length, 2);
  assert.match(textOf(answers[0]), /90% cached/, 'an answer does not say what its call read from the cache');
  assert.match(textOf(answers[1]), /no cache hit/, 'an answer that read nothing from the cache does not say so');
  for (const a of answers) assert.doesNotMatch(find(a, 'cachehit').textContent, /\d+:\d\d|expire|left/, 'an answer shows a cache lifetime');
});

// One model is served by many providers, chosen call by call, and a broken
// deployment at one of them answers in garbage while the rest answer well. So
// each answer names the provider that produced it, beside what its call read
// from the cache; an answer recorded before providers were, names none.
test('each answer names the provider that served its call', async () => {
  const ctx = cachedScreen(null);
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const answers = t.children.filter(c => /It reads|Still 41/.test(textOf(c)));
  assert.strictEqual(answers.length, 2);
  assert.match(find(answers[0], 'cachehit').textContent, /90% cached.* · Decart$/, 'an answer does not name the provider that served it');
  assert.strictEqual(find(answers[1], 'cachehit').textContent, 'no cache hit', 'an answer with no recorded provider names one, or says it has none');
});

// The status line is one line: what moves while the operator watches, and a
// tap for the rest (webui.html, "Conversation view"). Four lines of figures
// under every conversation were read as none of them.
test('the status line is one line, with the rest a tap away', async () => {
  const expires = new Date(Date.now() + (4 * 60 + 12) * 1000).toISOString();
  const ctx = cachedScreen({ tokens: 6716, expires_at: expires, kept_by: 'agent' });
  await ctx.viewSession(node('div'));
  await new Promise(r => setImmediate(r));
  const line = ctx._id('statusline');
  const now = find(line, 'status-now');
  const more = find(line, 'status-more');
  assert.ok(now && more, 'the status line is not one line and its details');
  assert.match(textOf(now), /\$\d/, 'the line does not carry the cost');
  assert.match(textOf(now), /2,000 \/ /, 'the line does not carry the context against the threshold');
  assert.match(textOf(now), /cache 4:1\d/, 'the line does not count down to the cache');
  assert.doesNotMatch(textOf(now), /claude-test|~\$/, 'the line still carries what belongs in its details');
  assert.strictEqual(more.hidden, true, 'the details are open before they were asked for');
  for (const [what, re] of [['the model', /claude-test/], ['what the cache holds', /6,716 tok/], ['the next call', /~\$0\.0018 · cached/]]) {
    assert.match(textOf(more), re, 'the details do not say ' + what);
  }
  const toggle = find(line, 'status-toggle');
  toggle.onclick();
  assert.strictEqual(find(ctx._id('statusline'), 'status-more').hidden, false, 'a tap did not open the details');
  ctx.renderStatus();
  assert.strictEqual(find(ctx._id('statusline'), 'status-more').hidden, false, 'the details closed when the line was drawn again');
  find(ctx._id('statusline'), 'status-toggle').onclick();
  assert.strictEqual(find(ctx._id('statusline'), 'status-more').hidden, true, 'a second tap did not close them');
});

// What an answer's call read from the cache, and who served it, sits in the
// line above the answer with its time, rather than in a line of its own below.
test("an answer's cache hit sits with its time, above it", async () => {
  const ctx = cachedScreen(null);
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const answer = t.children.find(c => /It reads/.test(textOf(c)));
  const who = find(answer, 'who');
  assert.ok(who && find(who, 'cachehit'), 'the cache hit is not in the line above the answer');
  assert.match(textOf(find(who, 'cachehit')), /90% cached/);
});

// The prompt is the conversation's first entry and the largest; it opens
// folded into one line saying how large it is, so a short conversation does
// not open on tool schemas.
test('the prompt opens folded into one line, and a tap opens its sections', async () => {
  const ctx = cachedScreen(null);
  await ctx.viewSession(node('div'));
  const p = find(ctx._id('transcript'), 'prompt');
  assert.ok(p, 'no prompt entry');
  const head = find(p, 'prompt-line');
  assert.match(textOf(head), /Prompt/);
  assert.match(textOf(head), /\d tokens/, 'the folded prompt does not say how large it is');
  assert.strictEqual(find(p, 'secs').hidden, true, 'the prompt opens unfolded');
  head.onclick();
  assert.strictEqual(find(p, 'secs').hidden, false, 'a tap did not open the prompt');
  ctx.renderTranscript();
  assert.strictEqual(find(find(ctx._id('transcript'), 'prompt'), 'secs').hidden, false, 'the opened prompt folded when drawn again');
});

// ---------- files a conversation names ----------

// filesThere answers the page's questions about which paths are files, from
// the set given, and records what was asked.
function filesThere(ctx, there) {
  const asked = [];
  const fetch = ctx.fetch;
  ctx.fetch = async (p, opts) => {
    const [base, query] = p.split('?');
    if (base !== '/sessions/S1/files' || !query) return fetch(p, opts);
    const paths = new URLSearchParams(query).getAll('path');
    asked.push(...paths);
    const found = paths.filter(x => there.has(x)).map(x => ({ path: x, bytes: 1 }));
    return { ok: true, status: 200, text: async () => JSON.stringify(found) };
  };
  return asked;
}

// links returns the hrefs of the file links under a node, drawn as anchors or
// as markup.
function fileLinks(n) {
  const out = findAll(n, 'file').map(a => a.href);
  const walk = x => {
    for (const m of String(x._html || '').matchAll(/<a class="file" href="([^"]+)"/g)) out.push(m[1]);
    for (const c of x.children || []) walk(c);
  };
  walk(n);
  return out.sort();
}

const tick = () => new Promise(r => setImmediate(r));

// "A file the conversation names opens from where it is named": the agent says
// where it put something, a tool says what it wrote, the operator attaches a
// clip, and each name is a link to the file — once the page knows the file is
// there, so no link points at nothing.
test('a file the conversation names opens from where it is named', async () => {
  const at = new Date().toISOString();
  const ctx = conversationScreen(session({ id: 'S1' }), [
    { seq: 0, type: 'message', role: 'user', text: 'Make a voiceover for this clip\n\nAttached: clip.mov', created_at: at },
    { seq: 1, type: 'message', role: 'assistant', text: 'Here it is: `voiceover.mp4`. The draft.mp4 is gone.', created_at: at,
      tool_calls: [{ id: 'c1', name: 'bash', arguments: '{"command":"ffmpeg -i clip.mov voiceover.mp4"}' }] },
    { seq: 2, type: 'message', role: 'tool', tool_name: 'bash', tool_call_id: 'c1', created_at: at,
      tool_result: { ok: true, content: 'wrote /app/workspace/S1/audio/clean.wav' } }
  ]);
  const asked = filesThere(ctx, new Set(['clip.mov', 'voiceover.mp4', 'audio/clean.wav']));
  await ctx.viewSession(node('div'));
  await tick();

  assert.deepStrictEqual(fileLinks(ctx._id('transcript')), [
    '/sessions/S1/files/audio/clean.wav', '/sessions/S1/files/clip.mov', '/sessions/S1/files/clip.mov',
    '/sessions/S1/files/voiceover.mp4', '/sessions/S1/files/voiceover.mp4'
  ], 'each file is a link wherever it is named: the attachment, the answer, the call, and the result');
  assert.ok(asked.includes('draft.mp4'), 'a name was linked without asking whether it is a file: ' + asked);
});

// A file the agent writes while the conversation is open is a link from the
// message that names it, as soon as that message arrives.
test('a file named by a message that arrives is linked when it is there', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }), []);
  filesThere(ctx, new Set(['out/final.mp4']));
  await ctx.viewSession(node('div'));
  ctx.handle({ kind: 'entry', session_id: 'S1', entry: {
    seq: 0, type: 'message', role: 'assistant', text: 'Done: out/final.mp4', created_at: new Date().toISOString() } });
  await tick();
  assert.deepStrictEqual(fileLinks(ctx._id('transcript')), ['/sessions/S1/files/out/final.mp4']);
});

// ---------- a tool's question ----------

const askedAt = '2026-11-26T10:00:00Z';
const greetCall = { seq: 1, type: 'message', role: 'assistant', created_at: askedAt,
  tool_calls: [{ id: 'c1', name: 'greet', arguments: '{}' }] };
const greetAsked = (requests) => ({ seq: 2, type: 'message', role: 'tool', tool_name: 'greet', tool_call_id: 'c1', created_at: askedAt,
  tool_result: { ok: true, content: 'greet is waiting for the operator' },
  question: { bundle: 'ask', arguments: {}, requests } });
const nameForm = { name: { mode: 'form', message: 'What is your name?', requestedSchema: { type: 'object', required: ['name'], properties: {
  name: { type: 'string', title: 'Name' },
  times: { type: 'integer', title: 'How often', minimum: 1, default: 1 },
  formal: { type: 'boolean', title: 'Formal' },
  tone: { type: 'string', title: 'Tone', enum: ['warm', 'dry'] } } } } };

// A server that needs the operator before its tool can answer shows its
// question under the call, as a form drawn from what it asked, and what is
// filled in is the answer.
test('a tool’s question is a form under its call, and what is filled in is the answer', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }), [greetCall, greetAsked(nameForm)]);
  await ctx.viewSession(node('div'));
  const card = find(ctx._id('transcript'), 'question');
  assert.ok(card, 'the question is not on screen');
  const text = textOf(card);
  for (const want of ['ask', 'What is your name?', 'Name', 'How often', 'Never enter a password']) {
    assert.match(text, new RegExp(want), `the card does not say ${want}`);
  }
  const fields = findAll(card, 'qinput');
  const by = name => fields.find(f => f.name === 'name/' + name);
  by('name').value = 'Jonas';
  by('formal').checked = true;
  by('tone').value = 'dry';
  await find(card, 'qsend').onclick();
  const sent = ctx._calls.find(c => c.method === 'POST' && c.path === '/sessions/S1/questions/c1');
  assert.ok(sent, 'nothing was sent: ' + JSON.stringify(ctx._calls));
  assert.deepStrictEqual(JSON.parse(sent.body), { action: 'accept',
    content: { name: { name: 'Jonas', times: 1, formal: true, tone: 'dry' } } });
});

// A sign-in somewhere else says where before it is opened, opens in a tab of
// its own, and is answered when the operator says they are done there.
test('a question that sends the operator elsewhere says where, and is done from the card', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }), [greetCall, greetAsked({ login: { mode: 'url',
    message: 'Sign in to the example service.', url: 'https://example.com/authorize?client=agent' } })]);
  await ctx.viewSession(node('div'));
  const card = find(ctx._id('transcript'), 'question');
  assert.match(textOf(card), /example\.com/, 'the card does not say where the operator is sent');
  const go = find(card, 'qopen');
  assert.strictEqual(go.href, 'https://example.com/authorize?client=agent');
  assert.strictEqual(go.target, '_blank');
  assert.match(String(go.rel), /noopener/);
  await find(card, 'qsend').onclick();
  const sent = ctx._calls.find(c => c.method === 'POST' && c.path === '/sessions/S1/questions/c1');
  assert.deepStrictEqual(JSON.parse(sent.body), { action: 'accept', content: {} });
});

// Once answered, the card says how, and offers nothing more to send.
test('an answered question says how it was answered, and asks nothing more', async () => {
  const ctx = conversationScreen(session({ id: 'S1' }), [greetCall, greetAsked(nameForm),
    { seq: 3, type: 'event', event_kind: 'question_answered', tool_call_id: 'c1', tool_name: 'greet', text: 'decline', created_at: askedAt }]);
  await ctx.viewSession(node('div'));
  const card = find(ctx._id('transcript'), 'question');
  assert.match(textOf(card), /Declined/, 'the card does not say it was declined');
  assert.ok(!find(card, 'qsend'), 'an answered question can be answered again');
});

// ---------- old panel links ----------

// ask_operator is gone (ADR-092), and no tool brings a script into the
// interface. A link to its panel in an old conversation loads nothing: it says
// asks of that kind are no longer shown, and leads back to the conversation.
test('an old panel link says such asks are no longer shown, and leads back to its conversation', async () => {
  const ctx = load({});
  vm.runInContext("state.view = 'toolpanel'; state.arg = 'ask_operator'; location.hash = '#toolpanel/ask_operator/S1/20261031-1200-ab';", ctx);
  const v = ctx._id('view');
  await ctx.viewToolPanel(v);
  const said = textOf(v);
  assert.ok(/no longer shown/.test(said), 'the screen does not say asks are no longer shown: ' + said);
  const links = [];
  (function walk(n) { if (n.href) links.push(n.href); for (const c of n.children || []) walk(c); })(v);
  assert.ok(links.includes('#session/S1'), 'no link back to the conversation: ' + JSON.stringify(links));
});

// ---------- a threshold too far into the model's room ----------

// A conversation should fold while the model has most of its room left: about a
// fifth of it. A new conversation says so when its threshold is past that.
test('a new conversation warns when it would compact too late for its model', async () => {
  const ctx = newScreen({ '/models': [SMALL, FABLE], '/preferences': { model: SMALL.id, compact_at_tokens: 200000, keep_verbatim_tokens: 10000 } });
  const v = node('div');
  await ctx.viewNew(v);
  const warn = find(v, 'ctx-warn');
  assert.ok(warn && !warn.hidden, 'a model of 32,000 tokens is offered a threshold of 200,000 without a word');
  assert.match(textOf(warn), /32,000/);
  assert.match(textOf(warn), /200,000/);
  // The way out is one tap, to the fifth.
  findAll(warn, 'act')[0].onclick();
  assert.strictEqual(find(v, 'compact-at').value, '6000');
  assert.ok(warn.hidden, 'the warning stays after the number is brought inside the model');
});

test('the warning follows the model that is chosen and the number that is typed', async () => {
  const ctx = newScreen({ '/models': [SMALL, FABLE], '/preferences': { model: FABLE.id, compact_at_tokens: 200000, keep_verbatim_tokens: 10000 } });
  const v = node('div');
  await ctx.viewNew(v);
  const warn = find(v, 'ctx-warn');
  assert.ok(warn.hidden, 'a model of a million tokens is warned about 200,000');
  find(v, 'compact-at').value = '300000';
  find(v, 'compact-at').oninput();
  assert.ok(!warn.hidden, 'typing a number past a fifth of the model says nothing');
});

test('a model whose size is not known is not warned about', () => {
  const { contextWarning } = require('./models.js');
  assert.strictEqual(contextWarning({ id: 'x/y' }, 200000), null);
  assert.strictEqual(contextWarning({ id: 'x/y', context_length: 1000000 }, 200000), null);
  assert.ok(contextWarning({ id: 'x/y', context_length: 128000 }, 200000), 'a threshold past the whole model is not warned about');
});
