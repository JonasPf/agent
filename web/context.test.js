'use strict';

// How a conversation's context is shown and managed: what a compaction leaves
// on screen, how one is asked for, where its thresholds are set, and how a
// person finds what it folded away. The pure layout is checked on its own; the
// rest drives the real functions in app.js against a DOM small enough to read.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const { transcriptRows, snippetParts, conversationText } = require('./transcript.js');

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
        else { if (typeof x === 'object') x.parent = this; this.children.push(x); }
      }
    },
    appendChild(k) { k.parent = this; this.children.push(k); return k; },
    querySelector(sel) { return find(this, sel.replace(/^\./, '')); },
    insertAdjacentHTML(where, html) { this._html = (this._html == null ? '' : this._html) + String(html); },
    setAttribute() {}, focus(o) { this._focused = o || {}; }, addEventListener() {},
    scrollIntoView(o) { this._scrolledInto = o || {}; },
    replaceWith(x) {
      if (!this.parent) return;
      const kids = this.parent.children;
      kids[kids.indexOf(this)] = x;
      x.parent = this.parent;
    },
    remove() {
      if (!this.parent) return;
      this.parent.children = this.parent.children.filter(c => c !== this);
      this.parent = null;
    },
    scrollHeight: 0, scrollTop: 0, clientHeight: 0
  };
  return n;
}

const classes = n => String(n.className || '').split(/\s+/);

function find(n, cls) {
  for (const c of n.children || []) {
    if (classes(c).includes(cls)) return c;
    const deeper = find(c, cls);
    if (deeper) return deeper;
  }
  return null;
}

function findAll(n, cls, out) {
  out = out || [];
  for (const c of n.children || []) {
    if (classes(c).includes(cls)) out.push(c);
    findAll(c, cls, out);
  }
  return out;
}

function textOf(n) {
  let out = String(n._text || n.text || '') + ' ' + String(n._html == null ? '' : n._html);
  for (const c of n.children || []) out += ' ' + textOf(c);
  return out;
}

// buttons returns every button under a node, by its label.
// The header's one button for a view's actions, pressed: the menu it opens
// holds them at every width.
function actionsMenu(ctx) {
  ctx.closeMenu();
  ctx._id('more').onclick({ stopPropagation() {} });
  return ctx._id('more-wrap');
}

function button(n, label) {
  const all = [];
  (function walk(x) {
    for (const c of x.children || []) {
      if (c.tagName === 'button') all.push(c);
      walk(c);
    }
  })(n);
  return all.find(b => b.textContent === label);
}

const session = over => Object.assign({
  id: 'S1', title: 'Boiler', model: 'x/y', entry_count: 3,
  context_used: 30000, compact_at_tokens: 40000, keep_verbatim_tokens: 10000, cost: 0, disk_bytes: 0,
  last_active_at: new Date().toISOString(), unread: 0
}, over);

// load boots app.js with GETs served from `routes`. A write answers from
// `routes[method + ' ' + path]`; one carrying `status` answers with that status.
function load(routes) {
  const ids = {};
  const ctx = {
    console, clearTimeout, requestAnimationFrame: f => f(),
    setTimeout: (f, ms) => { const h = setTimeout(f, ms); if (h && h.unref) h.unref(); return h; },
    setInterval: () => 0, clearInterval: () => {},
    document: {
      createElement: node, createTextNode: t => ({ text: t, textContent: t }),
      createDocumentFragment: () => node('#fragment'),
      getElementById: id => ids[id] || (ids[id] = node('div')),
      body: node('body'), addEventListener() {}, hidden: false
    },
    location: { hash: '', protocol: 'http:', host: 'x', replace(h) { this.hash = h; }, reload() {} },
    history: { length: 1 },
    navigator: {},
    fetch: async (p, opts) => {
      const method = (opts || {}).method || 'GET';
      (ctx._calls = ctx._calls || []).push({ path: p, method, body: (opts || {}).body });
      if (method !== 'GET') {
        const reply = (routes || {})[method + ' ' + p];
        if (reply == null) return { ok: true, status: 204, text: async () => '' };
        const status = reply.status || 200;
        return { ok: status < 300, status, text: async () => JSON.stringify(reply.body || reply) };
      }
      const body = (routes || {})[p];
      return { ok: true, status: 200, text: async () => JSON.stringify(body == null ? [] : body) };
    },
    confirm: () => ctx._confirm !== false,
    WebSocket: function () { return {}; }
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

const at = '2026-10-15T10:00:00Z';
const m = (seq, role, text) => ({ seq, type: 'message', role, text, created_at: at });

// A compacted conversation as it lies on disk: the prompt, the turns folded
// away, an older compaction among them, the turns kept word for word, the
// compaction written after those, and what was said since.
const compacted = [
  { seq: 0, type: 'prompt', sections: [{ name: 'persona', text: 'PERSONA', tokens: 1 }], text: 'system prompt', created_at: at },
  m(1, 'user', 'FOLDED question'),
  m(2, 'assistant', 'FOLDED answer'),
  { seq: 3, type: 'compaction', covers_through: 0, text: 'OLDER SUMMARY', created_at: at },
  m(4, 'user', 'KEPT question'),
  m(5, 'assistant', 'KEPT answer'),
  { seq: 6, type: 'compaction', covers_through: 3, text: 'NEWEST SUMMARY', folded_turns: 1,
    tokens_before: 41000, tokens_after: 9000, created_at: at },
  m(7, 'user', 'NEW question'),
];

// ---- the layout, pure ----

test('a conversation that never compacted is shown whole, in order', () => {
  const entries = [compacted[0], m(1, 'user', 'a'), m(2, 'assistant', 'b')];
  const rows = transcriptRows(entries);
  assert.deepStrictEqual(rows.map(r => [r.entry.seq, r.part]), [[0, 'live'], [1, 'live'], [2, 'live']]);
});

// What is on screen is what the agent reads, in the order it reads it: the
// prompt, the summary, the turns carried over, and what came since.
test('a compacted conversation is shown the way the agent reads it', () => {
  const rows = transcriptRows(compacted);
  assert.deepStrictEqual(rows.map(r => [r.entry.seq, r.part]),
    [[0, 'live'], [6, 'summary'], [4, 'carried'], [5, 'carried'], [7, 'live']]);
});

// A fork says once where it came from, in the event that seeded it. That event
// is the fork's own, written before the copy, so a compaction the copy carries
// covers it by position without standing for it: it is drawn after the prompt
// whatever the compaction covers, and never more than once.
test('a compacted fork still says where it was copied from', () => {
  const fork = [
    compacted[0],
    { seq: 1, type: 'event', event_kind: 'forked_from', carried_from: 'ORIGIN', text: 'copied from ORIGIN (fork): 8 entries', created_at: at },
    m(2, 'user', 'FOLDED question'),
    m(3, 'assistant', 'FOLDED answer'),
    m(4, 'user', 'KEPT question'),
    m(5, 'assistant', 'KEPT answer'),
    { seq: 6, type: 'compaction', covers_through: 3, text: 'SUMMARY', created_at: at },
  ];
  const rows = transcriptRows(fork);
  assert.deepStrictEqual(rows.map(r => [r.entry.seq, r.part]),
    [[0, 'live'], [1, 'live'], [6, 'summary'], [4, 'carried'], [5, 'carried']]);
});

// ---- the search box ----

test('a snippet marks what matched and nothing else', () => {
  assert.deepStrictEqual(snippetParts('…the [boiler] was [low]'), [
    { text: '…the ', hit: false }, { text: 'boiler', hit: true }, { text: ' was ', hit: false }, { text: 'low', hit: true }]);
});

// ---- the conversation ----

function conversation(sess, entries, extra) {
  const ctx = load(Object.assign({ '/sessions/S1': { session: sess }, '/sessions/S1/transcript': entries }, extra));
  ctx.location.hash = '#session/S1';
  vm.runInContext("state.view = 'session'; state.arg = 'S1';", ctx);
  return ctx;
}

test('what a compaction folded is not on screen, and nothing offers to reveal it', async () => {
  const ctx = conversation(session(), compacted);
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const text = textOf(t);
  assert.doesNotMatch(text, /FOLDED/, 'a folded turn is still drawn');
  assert.doesNotMatch(text, /OLDER SUMMARY/, 'a superseded summary is still drawn');
  assert.doesNotMatch(text, /hidden turns|Show \d+/i, 'the conversation still offers to reveal folded turns');
});

test('the summary stands ahead of the turns it carried over, and those are marked', async () => {
  const ctx = conversation(session(), compacted);
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const kids = t.children;
  const banner = kids.findIndex(k => classes(k).includes('compaction'));
  const kept = kids.findIndex(k => classes(k).includes('verbatim'));
  const fresh = kids.findIndex(k => /NEW question/.test(textOf(k)));
  assert.ok(banner >= 0, 'no compaction banner');
  assert.ok(kept > banner, 'the carried-over turns are not after the summary');
  assert.ok(fresh > kept, 'what came since is not after the carried-over turns');
  const group = kids[kept];
  assert.match(textOf(group), /KEPT question/);
  assert.match(textOf(group), /KEPT answer/);
  assert.match(textOf(group), /word for word/i, 'the carried-over turns do not say what they are');
  assert.match(textOf(kids[banner]), /NEWEST SUMMARY/);
  assert.match(textOf(kids[banner]), /41,000 → 9,000/);
  assert.match(textOf(kids[0]), /prompt[\s\S]*persona/i, 'the prompt is no longer at the top');
});

test('the summary offers a search of what it folded away', async () => {
  const ctx = conversation(session(), compacted);
  await ctx.viewSession(node('div'));
  const banner = find(ctx._id('transcript'), 'compaction');
  const search = button(banner, 'Search earlier messages');
  assert.ok(search, 'the banner offers no search');
  search.onclick();
  assert.strictEqual(ctx.location.hash, '#search/S1');
});

// The banner says what happened; a ? beside its heading says what compacting
// is, on hover and on tap, for whoever meets one for the first time.
test('the compaction banner explains compacting behind a ?', async () => {
  const ctx = conversation(session(), compacted);
  await ctx.viewSession(node('div'));
  const banner = find(ctx._id('transcript'), 'compaction');
  const q = find(banner, 'help-q');
  assert.ok(q, 'the banner has no ? to explain compacting');
  const tip = textOf(find(banner, 'tip'));
  for (const [what, re] of [
    ['when it happens', /threshold/], ['who folds it', /summar/], ['what is kept', /word for word/],
    ['that nothing is deleted', /search/i], ['that files are untouched', /working directory/],
  ]) assert.match(tip, re, `the explanation does not say ${what}`);
  q.onclick({ preventDefault() {}, stopPropagation() {} });
  assert.match(find(banner, 'help').className, /\bopen\b/, 'tapping the ? does not open it');
});

test('the conversation header compacts now', async () => {
  const ctx = conversation(session(), compacted, { 'POST /sessions/S1/compact': { session: session() } });
  await ctx.viewSession(node('div'));
  const compact = button(actionsMenu(ctx), 'Compact');
  assert.ok(compact, 'the header offers no compaction');
  ctx._confirm = true;
  await compact.onclick();
  assert.ok(ctx._calls.some(c => c.method === 'POST' && c.path === '/sessions/S1/compact'),
    'compacting asked nothing of the agent: ' + JSON.stringify(ctx._calls));
});

test('the status line offers no compaction of its own', async () => {
  const ctx = conversation(session(), compacted);
  await ctx.viewSession(node('div'));
  assert.ok(!button(ctx._id('statusline'), 'compact'), 'the status line repeats the header\'s Compact');
});

test('a compaction refused says why', async () => {
  const ctx = conversation(session(), compacted, {
    'POST /sessions/S1/compact': { status: 409, body: { error: 'nothing to compact: the whole conversation fits' } } });
  await ctx.viewSession(node('div'));
  await button(actionsMenu(ctx), 'Compact').onclick();
  assert.match(textOf(ctx.document.body), /nothing to compact/);
});

// ---- the details screen ----

test('the details screen sets when this conversation compacts', async () => {
  const ctx = load({ '/sessions/S1': { session: session() } });
  vm.runInContext("state.view = 'settings'; state.arg = 'S1';", ctx);
  const v = node('div');
  await ctx.viewSettings(v);
  const at = find(v, 'compact-at');
  const keep = find(v, 'keep-verbatim');
  assert.ok(at && keep, 'the details screen has no thresholds');
  assert.strictEqual(String(at.value), '40000');
  assert.strictEqual(String(keep.value), '10000');
  at.value = '80000';
  keep.value = '16000';
  await button(v, 'Save').onclick();
  const call = ctx._calls.find(c => c.method === 'PATCH' && c.path === '/sessions/S1');
  assert.ok(call, 'saving sent nothing');
  assert.deepStrictEqual(JSON.parse(call.body), { compact_at_tokens: 80000, keep_verbatim_tokens: 16000 });
});

// ---- search and history ----

const hits = [
  { session_id: 'S1', title: 'Boiler', seq: 1, snippet: 'the [boiler] pressure', role: 'user', created_at: at, compacted: true },
  { session_id: 'S1', title: 'Boiler', seq: 7, snippet: '[boiler] fixed', role: 'assistant', created_at: at, compacted: false },
];

test('search from a conversation looks in that conversation, and opens a hit where it was said', async () => {
  // What was typed is what is asked for: the agent reads it as words, so the
  // page does not translate it into the index's own syntax first.
  const q = '/search?q=' + encodeURIComponent('boiler') + '&session=S1';
  const ctx = load({ '/sessions/S1': { session: session() }, [q]: hits });
  vm.runInContext("state.view = 'search'; state.arg = 'S1';", ctx);
  const v = node('div');
  await ctx.viewSearch(v);
  const input = find(v, 'text');
  input.value = 'boiler';
  await input.onchange();
  assert.ok(ctx._calls.some(c => c.path === q), 'the search did not ask for this conversation: ' + JSON.stringify(ctx._calls));
  const rows = findAll(v, 'hit-row');
  assert.strictEqual(rows.length, 2);
  assert.match(textOf(rows[0]), /compacted/, 'a folded hit does not say the agent no longer sees it');
  assert.doesNotMatch(textOf(rows[1]), /compacted/);
  assert.strictEqual(findAll(rows[0], 'match')[0].textContent, 'boiler');
  rows[0].onclick();
  assert.strictEqual(ctx.location.hash, '#history/S1/1');
});

test('the history shows everything stored, folded turns marked, and the hit picked out', async () => {
  const ctx = load({ '/sessions/S1': { session: session() }, '/sessions/S1/transcript': compacted });
  vm.runInContext("state.view = 'history'; state.arg = 'S1'; state.arg2 = '1';", ctx);
  const v = node('div');
  await ctx.viewHistory(v);
  const text = textOf(v);
  for (const said of ['FOLDED question', 'KEPT question', 'NEW question']) assert.match(text, new RegExp(said));
  const folded = findAll(v, 'folded').map(textOf).join(' ');
  assert.match(folded, /FOLDED question/, 'a folded turn is not marked as folded');
  assert.doesNotMatch(folded, /KEPT question|NEW question/, 'a turn the agent still sees is marked folded');
  const hit = find(v, 'hit');
  assert.ok(hit, 'the hit is not picked out');
  assert.match(textOf(hit), /FOLDED question/);
  assert.ok(hit._scrolledInto, 'the history did not open at the hit');
  assert.ok(!button(v, 'Edit'), 'the history offers to edit a summary');
});

// ---- reverting ----

// A conversation taken back to before KEPT question: that turn, the compaction
// written after it, and the line about it all go; the revert itself is a line
// at the end, and the older compaction is the one in force again.
const reverted = compacted.concat([
  m(8, 'assistant', 'NEW answer'),
  { seq: 9, type: 'event', event_kind: 'revert', reverts_from: 4, text: 'reverted to before your message', created_at: at },
]);

test('what a revert took back is not laid out, and the summary before it is in force again', () => {
  const rows = transcriptRows(reverted);
  assert.deepStrictEqual(rows.map(r => [r.entry.seq, r.part]),
    [[0, 'live'], [3, 'summary'], [1, 'carried'], [2, 'carried'], [9, 'live']]);
});

test('what a revert took back is not copied with the conversation', () => {
  const text = conversationText(reverted, 'Boiler');
  assert.match(text, /FOLDED question/);
  for (const gone of ['KEPT question', 'KEPT answer', 'NEWEST SUMMARY', 'NEW question', 'NEW answer']) {
    assert.doesNotMatch(text, new RegExp(gone), gone + ' was taken back and still copied');
  }
});

// A conversation the operator can take back: two turns of theirs, a wake, and
// what each produced.
const plain = [
  compacted[0],
  m(1, 'user', 'first question'),
  { seq: 2, type: 'message', role: 'assistant', text: 'Looking.', tool_calls: [{ id: 'c', name: 'bash', arguments: '{}' }], created_at: at },
  { seq: 3, type: 'message', role: 'tool', tool_name: 'bash', tool_call_id: 'c', tool_result: { ok: true, content: 'x' }, created_at: at },
  m(4, 'assistant', 'first answer'),
  { seq: 5, type: 'event', event_kind: 'job_check', status: 'not_fired', text: 'check', created_at: at },
  m(6, 'user', 'second question'),
  m(7, 'assistant', 'second answer'),
  { seq: 8, type: 'message', role: 'user', job_id: 'JOB123456', text: 'a wake', created_at: at },
  m(9, 'assistant', 'wake answer'),
];

function composer(ctx) {
  let ta = null;
  (function walk(x) {
    for (const c of x.children || []) { if (c.tagName === 'textarea') ta = ta || c; walk(c); }
  })(ctx._id('foot'));
  return ta;
}

const dialogOf = ctx => find(ctx.document.body, 'dialog');

async function revertDialog(ctx, seq) {
  const t = ctx._id('transcript');
  const row = t.children.find(k => findAll(k, 'revert').length && textOf(k).includes(plain.find(e => e.seq === seq).text));
  assert.ok(row, 'entry ' + seq + ' offers no revert');
  await find(row, 'revert').onclick();
  const d = dialogOf(ctx);
  assert.ok(d, 'reverting asked nothing first');
  return d;
}

test('every message that started a turn offers to revert to before it, and nothing else does', async () => {
  const ctx = conversation(session(), plain);
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const offering = t.children.filter(k => findAll(k, 'revert').length).map(textOf);
  assert.strictEqual(offering.length, 3, 'revert offered on ' + offering.length + ' entries');
  assert.match(offering[0], /first question/);
  assert.match(offering[1], /second question/);
  assert.match(offering[2], /a wake/);
});

// The way back was a grey ↶ at reduced strength, which an operator looking for
// it could not find. It is the undo emoji now, in colour, on a button with an
// edge, and still says what it does to a reader that cannot see it.
test('the revert control is the undo emoji, and says what it does', async () => {
  const ctx = conversation(session(), plain);
  await ctx.viewSession(node('div'));
  const row = ctx._id('transcript').children.find(k => findAll(k, 'revert').length);
  const b = find(row, 'revert');
  assert.strictEqual(b.textContent, '↩️');
  assert.strictEqual(b.title, 'Revert to before this message');
});

test('the history offers no revert', async () => {
  const ctx = load({ '/sessions/S1': { session: session() }, '/sessions/S1/transcript': plain });
  vm.runInContext("state.view = 'history'; state.arg = 'S1';", ctx);
  const v = node('div');
  await ctx.viewHistory(v);
  assert.strictEqual(findAll(v, 'revert').length, 0, 'the history offers to revert');
});

test('reverting warns what goes and what stays, and dismissing it changes nothing', async () => {
  const ctx = conversation(session(), plain);
  await ctx.viewSession(node('div'));
  const d = await revertDialog(ctx, 6);
  const text = textOf(d);
  assert.match(text, /3 entries/, 'the warning does not say how many entries go: ' + text);
  assert.match(text, /no longer see/i, 'the warning does not say the agent will no longer see them');
  assert.match(text, /files/i, 'the warning does not say files stay');
  assert.match(text, /jobs/i, 'the warning does not say jobs stay');
  assert.doesNotMatch(text, /compaction/i, 'a revert that undoes no compaction warns of one');
  find(d, 'dialog-close').onclick();
  assert.ok(!ctx._calls.some(c => c.method === 'POST' && /revert/.test(c.path)), 'dismissing the warning reverted');
  assert.strictEqual(composer(ctx).value, '', 'dismissing the warning filled the composer');
});

test('a revert that would undo a compaction says so', async () => {
  const withCompaction = plain.slice(0, 7).concat([
    m(7, 'assistant', 'second answer'),
    { seq: 8, type: 'compaction', covers_through: 5, text: 'SUMMARY', created_at: at },
  ]);
  const ctx = conversation(session(), withCompaction);
  await ctx.viewSession(node('div'));
  const row = ctx._id('transcript').children.find(k => /second question/.test(textOf(k)) && findAll(k, 'revert').length)
    || findAll(ctx._id('transcript'), 'msg').find(k => /second question/.test(textOf(k)));
  await find(row, 'revert').onclick();
  assert.match(textOf(dialogOf(ctx)), /compaction/i, 'the warning does not say a compaction is undone');
});

test('a confirmed revert names the message, and puts what was typed back in the composer', async () => {
  const ctx = conversation(session(), plain, { 'POST /sessions/S1/revert': { session: session() } });
  await ctx.viewSession(node('div'));
  const d = await revertDialog(ctx, 6);
  await button(d, 'Revert').onclick();
  const sent = ctx._calls.filter(c => c.method === 'POST' && c.path === '/sessions/S1/revert');
  assert.strictEqual(sent.length, 1, 'reverting made ' + sent.length + ' requests');
  assert.deepStrictEqual(JSON.parse(sent[0].body), { seq: 6 });
  assert.strictEqual(composer(ctx).value, 'second question');
});

test('a revert keeps what is already being typed', async () => {
  const ctx = conversation(session(), plain, { 'POST /sessions/S1/revert': { session: session() } });
  await ctx.viewSession(node('div'));
  composer(ctx).value = 'half a thought';
  const d = await revertDialog(ctx, 6);
  await button(d, 'Revert').onclick();
  assert.strictEqual(composer(ctx).value, 'half a thought');
});

test('reverting a wake puts nothing in the composer', async () => {
  const ctx = conversation(session(), plain, { 'POST /sessions/S1/revert': { session: session() } });
  await ctx.viewSession(node('div'));
  const d = await revertDialog(ctx, 8);
  await button(d, 'Revert').onclick();
  assert.deepStrictEqual(JSON.parse(ctx._calls.find(c => /revert/.test(c.path)).body), { seq: 8 });
  assert.strictEqual(composer(ctx).value, '', 'a job\'s prompt was put in the composer');
});

test('while the conversation is working the warning says to stop first, and offers no revert', async () => {
  const ctx = conversation(session({ working_seconds: 4 }), plain);
  await ctx.viewSession(node('div'));
  const d = await revertDialog(ctx, 6);
  assert.match(textOf(d), /stop/i, 'the warning does not say to stop the turn first');
  assert.ok(!button(d, 'Revert'), 'a working conversation still offers to revert');
});

test('a revert refused says why and changes nothing on screen', async () => {
  const ctx = conversation(session(), plain, {
    'POST /sessions/S1/revert': { status: 409, body: { error: 'the conversation is working; stop the turn first' } } });
  await ctx.viewSession(node('div'));
  const d = await revertDialog(ctx, 6);
  await button(d, 'Revert').onclick();
  assert.match(textOf(ctx.document.body), /stop the turn first/);
  assert.strictEqual(composer(ctx).value, '', 'a refused revert filled the composer');
  assert.match(textOf(ctx._id('transcript')), /second answer/, 'a refused revert took something off the screen');
});

test('a revert arriving is drawn: what it took back goes, and the line recording it is last', async () => {
  const ctx = conversation(session(), plain);
  await ctx.viewSession(node('div'));
  ctx.handle({ kind: 'entry', session_id: 'S1',
    entry: { seq: 10, type: 'event', event_kind: 'revert', reverts_from: 6, text: 'reverted to before your message', created_at: at } });
  const t = ctx._id('transcript');
  const text = textOf(t);
  for (const gone of ['second question', 'second answer', 'a wake', 'wake answer']) {
    assert.doesNotMatch(text, new RegExp(gone), gone + ' is still drawn');
  }
  assert.match(text, /first answer/);
  const last = t.children.filter(k => !classes(k).includes('thinking')).pop();
  assert.match(textOf(last), /REVERT/, 'the conversation does not end with the revert');
});

// ---- forking from an earlier point (ADR-082) ----

const forkOf = row => find(row, 'forkfrom');

test('a message whose files are kept offers to fork from before it, and one whose files are gone does not', async () => {
  const ctx = conversation(session({ snapshots: [1, 8] }), plain);
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const row = text => t.children.find(k => textOf(k).includes(text) && findAll(k, 'revert').length);
  for (const [text, kept] of [['first question', true], ['second question', false], ['a wake', true]]) {
    const b = forkOf(row(text));
    assert.ok(b, text + ' has no fork control');
    assert.strictEqual(!b.hidden, kept, text + (kept ? ' does not offer' : ' offers') + ' to fork');
  }
  assert.strictEqual(forkOf(row('first question')).title, 'Fork from before this message');
  const offering = t.children.filter(k => findAll(k, 'forkfrom').length).length;
  assert.strictEqual(offering, 3, 'fork controls on ' + offering + ' entries, want the three that started turns');
});

test('a snapshot kept or let go since shows or hides the fork, without drawing the conversation again', async () => {
  const ctx = conversation(session({ snapshots: [1] }), plain);
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const first = forkOf(t.children.find(k => textOf(k).includes('first question') && findAll(k, 'forkfrom').length));
  const second = forkOf(t.children.find(k => textOf(k).includes('second question') && findAll(k, 'forkfrom').length));
  ctx.showSession(session({ snapshots: [6] }));
  assert.ok(first.hidden, 'a snapshot let go still offers to fork');
  assert.ok(!second.hidden, 'a snapshot taken does not offer to fork');
});

test('the line recording a revert offers to fork from before it, which undoes it', async () => {
  const withRevert = plain.slice(0, 5).concat([
    { seq: 10, type: 'event', event_kind: 'revert', reverts_from: 6, text: 'reverted to before your message', created_at: at },
  ]);
  const ctx = conversation(session({ snapshots: [10] }), withRevert);
  await ctx.viewSession(node('div'));
  const line = ctx._id('transcript').children.find(k => /REVERT/i.test(textOf(k)) && findAll(k, 'forkfrom').length);
  assert.ok(line, 'the revert line offers no fork');
  const b = forkOf(line);
  assert.ok(!b.hidden, 'the revert line hides its fork though its files are kept');
  assert.strictEqual(b.title, 'Fork from before this revert');
  b.onclick();
  assert.strictEqual(ctx.location.hash, '#fork/S1/10');
});

test('reverting says the files go back when they are kept, and stay when they are not', async () => {
  const kept = conversation(session({ snapshots: [6] }), plain);
  await kept.viewSession(node('div'));
  assert.match(textOf(await revertDialog(kept, 6)), /files go back to how they were before this message/i);
  const gone = conversation(session({ snapshots: [] }), plain);
  await gone.viewSession(node('div'));
  assert.match(textOf(await revertDialog(gone, 6)), /files stay as they are.*no longer kept/i);
});

test('a fork from before a message copies only what came before it, and the message waits in the fork', async () => {
  const ctx = conversation(session({ snapshots: [6] }), plain, {
    '/preferences': { model: 'x/y' }, '/models': [], '/tools': { tools: [{ name: 'bash' }] },
    '/skills': { skills: [] }, '/personas': { personas: [] },
    'POST /sessions/S1/fork': { id: 'S2' },
    '/sessions/S2': { session: session({ id: 'S2' }) }, '/sessions/S2/transcript': plain.slice(0, 6),
  });
  await ctx.viewSession(node('div'));
  vm.runInContext("state.view = 'fork'; state.arg = 'S1'; state.arg2 = '6';", ctx);
  await ctx.render();
  assert.match(textOf(ctx._id('view')), /before your message/, 'the fork screen does not say where it forks from');
  await findAll(ctx._id('view'), 'btn').find(b => b.textContent === 'Create fork').onclick();
  const sent = ctx._calls.filter(c => c.method === 'POST' && c.path === '/sessions/S1/fork');
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(JSON.parse(sent[0].body).before, 6, 'the fork does not name the point it forks from');
  assert.strictEqual(ctx.location.hash, '#session/S2');
  vm.runInContext("state.view = 'session'; state.arg = 'S2';", ctx);
  await ctx.render();
  assert.strictEqual(composer(ctx).value, 'second question', 'the message forked from is not in the fork\'s composer');
});

test('the history dims what a revert took back, and a search hit on it says the agent no longer sees it', async () => {
  const ctx = load({ '/sessions/S1': { session: session() }, '/sessions/S1/transcript': reverted });
  vm.runInContext("state.view = 'history'; state.arg = 'S1';", ctx);
  const v = node('div');
  await ctx.viewHistory(v);
  const dim = findAll(v, 'folded').map(textOf).join(' ');
  for (const gone of ['KEPT question', 'NEWEST SUMMARY', 'NEW answer']) assert.match(dim, new RegExp(gone), gone + ' is not dimmed');
  assert.match(textOf(v), /revert/i, 'the history does not say what the dimming means');

  const row = ctx.hitRow({ session_id: 'S1', seq: 8, snippet: 'NEW [answer]', role: 'assistant', created_at: at, reverted: true });
  assert.match(textOf(row), /reverted/, 'a hit on a reverted entry does not say so');
  assert.match(textOf(row), /no longer sees/);
});

// ---- a turn's tool work ----

// A turn's tool calls and their results are folded into one line, which opens
// on a tap to show each call as before (webui.html, "Conversation view").
const turn = [
  m(1, 'user', 'list the files'),
  { seq: 2, type: 'message', role: 'assistant', text: '', tool_calls: [{ id: 'c1', name: 'bash', arguments: '{"command":"ls"}' }], created_at: at },
  { seq: 3, type: 'message', role: 'tool', tool_name: 'bash', tool_call_id: 'c1', tool_result: { ok: true, content: 'notes.md' }, created_at: at },
  { seq: 4, type: 'message', role: 'assistant', text: '', tool_calls: [{ id: 'c2', name: 'read', arguments: '{"path":"notes.md"}' }], created_at: at },
  { seq: 5, type: 'message', role: 'tool', tool_name: 'read', tool_call_id: 'c2', tool_result: { ok: true, content: '# Plan' }, created_at: at },
  m(6, 'assistant', 'There is one file, notes.md.'),
];

const sumOf = w => textOf(find(w, 'sum')).trim();

test("a turn's tool calls are folded into one line that opens", async () => {
  const ctx = conversation(session(), turn);
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const works = findAll(t, 'work');
  assert.strictEqual(works.length, 1, 'one turn\'s calls are ' + works.length + ' lines');
  const w = works[0];
  assert.strictEqual(sumOf(w), 'Ran bash, read');
  const steps = find(w, 'steps');
  assert.strictEqual(steps.hidden, true, 'the run is open before it was asked for');
  assert.match(textOf(steps), /→ bash/);
  assert.match(textOf(steps), /← read/);
  find(w, 'work-line').onclick();
  assert.strictEqual(steps.hidden, false, 'tapping the line did not open it');
  const at = s => t.children.findIndex(k => textOf(k).includes(s));
  const here = t.children.indexOf(w);
  assert.ok(at('list the files') < here && here < at('one file'), 'the line is not between the question and the answer');
});

test('a run with a failed call is open, marked, and says what failed', async () => {
  const failing = turn.slice(0, 2).concat([
    { seq: 3, type: 'message', role: 'tool', tool_name: 'bash', tool_call_id: 'c1', tool_result: { ok: false, error: 'ls: x: No such file or directory' }, created_at: at },
    m(4, 'assistant', 'It is not there.'),
  ]);
  const ctx = conversation(session(), failing);
  await ctx.viewSession(node('div'));
  const w = find(ctx._id('transcript'), 'work');
  assert.match(w.className, /\bfailed\b/, 'a run with a failure is not marked');
  assert.strictEqual(find(w, 'steps').hidden, false, 'a run with a failure is folded away');
  assert.strictEqual(sumOf(w), 'bash failed: ls: x: No such file or directory');
});

test('what the agent said before its calls stays prose, with the calls folded after it', async () => {
  const ctx = conversation(session(), plain);
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const said = t.children.findIndex(k => classes(k).includes('msg') && textOf(k).includes('Looking.'));
  const w = t.children.findIndex(k => classes(k).includes('work'));
  assert.ok(said >= 0, 'what the agent said before calling is gone');
  assert.strictEqual(w, said + 1, 'the calls are not folded right after it');
  assert.doesNotMatch(textOf(t.children[said]), /→ bash/, 'the call is still drawn with the words');
});

test('a call arriving joins the run on screen, which stays as it was left', async () => {
  const ctx = conversation(session(), turn.slice(0, 3));
  await ctx.viewSession(node('div'));
  const t = ctx._id('transcript');
  const w = find(t, 'work');
  find(w, 'work-line').onclick();
  ctx.appendEntry(turn[3]);
  ctx.appendEntry(turn[4]);
  assert.strictEqual(findAll(t, 'work').length, 1, 'the arriving call started a line of its own');
  assert.strictEqual(find(t, 'work'), w, 'the run was drawn again');
  assert.strictEqual(sumOf(w), 'Ran bash, read');
  assert.strictEqual(find(w, 'steps').hidden, false, 'the run the reader opened closed');
  ctx.appendEntry(turn[5]);
  assert.match(textOf(t.children[t.children.length - 1]), /one file/, 'the answer did not follow the run');
});

test('a run the reader opened stays open when the conversation is drawn again', async () => {
  const ctx = conversation(session(), turn);
  await ctx.viewSession(node('div'));
  find(find(ctx._id('transcript'), 'work'), 'work-line').onclick();
  ctx.renderTranscript();
  assert.strictEqual(find(find(ctx._id('transcript'), 'work'), 'steps').hidden, false);
});


// A result whose tool brings a page keeps its Open button in sight however
// the run it is in is folded (webui.html, "A bundle's page").
test("a page's Open button stays in sight with its run folded", async () => {
  const shown = turn.slice(0, 2).concat([
    { seq: 3, type: 'message', role: 'tool', tool_name: 'bash', tool_call_id: 'c1', tool_app: true, tool_result: { ok: true, content: 'shown' }, created_at: at },
    m(4, 'assistant', 'It is up.'),
  ]);
  const ctx = conversation(session(), shown);
  await ctx.viewSession(node('div'));
  const w = find(ctx._id('transcript'), 'work');
  assert.strictEqual(find(w, 'steps').hidden, true);
  const links = find(w, 'work-links');
  assert.ok(links, 'the folded run offers nothing to open');
  const open = findAll(links, 'btn')[0];
  assert.ok(open && open.href === '#app/S1/3', 'the Open button left with the folded result: ' + (open && open.href));
});

// ---- just compacted, and thinking ----

const SUMMARY = { seq: 6, type: 'compaction', covers_through: 3, text: 'NEWEST SUMMARY', folded_turns: 4,
  tokens_before: 41000, tokens_after: 9000, created_at: at };

test('the line above the composer says the conversation was just compacted, until you write', async () => {
  const { justCompacted } = require('./transcript.js');
  const base = compacted.slice(0, 7);
  assert.strictEqual(justCompacted(base).kind, 'compaction');
  assert.strictEqual(justCompacted(compacted), null, 'still said after a message was sent');

  const ctx = conversation(session(), base);
  await ctx.viewSession(node('div'));
  const note = ctx._id('compactnote');
  assert.ok(!note.hidden, 'nothing above the composer says it was compacted');
  assert.match(textOf(note), /compacted/i);
  assert.match(textOf(note), /41,000 → 9,000/);
});

test('clearing old tool results is said above the composer as well', () => {
  const { justCompacted } = require('./transcript.js');
  const trim = { seq: 9, type: 'event', event_kind: 'trim', covers_through: 5, tokens_before: 90, tokens_after: 40, text: 'x', created_at: at };
  assert.strictEqual(justCompacted([m(1, 'user', 'a'), m(2, 'assistant', 'b'), trim]).kind, 'trim');
});

// The red rule beside a compaction was a distraction: the line above the
// composer says it now, and nothing is drawn down the side.
test('a compaction and the turns it carried are drawn without a coloured rule', () => {
  const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');
  for (const sel of ['.compaction', '.verbatim']) {
    const rule = new RegExp('(^|\\n)' + sel.replace('.', '\\.') + ' \\{[^}]*\\}').exec(css);
    assert.ok(rule, sel + ' has no rule');
    assert.doesNotMatch(rule[0], /border-left/, sel + ' still has a rule down its side');
  }
});

test('the model\'s thinking is folded by default and kept out of the way', async () => {
  const think = { seq: 1, type: 'message', role: 'assistant', text: 'The answer.', reasoning: 'Hmm, let me weigh it.', created_at: at };
  const ctx = conversation(session(), [m(0, 'user', 'q'), think]);
  await ctx.viewSession(node('div'));
  const d = find(ctx._id('transcript'), 'thought');
  assert.ok(d, 'the thinking is not shown at all');
  assert.strictEqual(d.tagName, 'details');
  assert.ok(!d.open, 'the thinking is open');
  assert.match(textOf(d), /let me weigh it/);
});

test('thinking with no answer and no calls is drawn once', async () => {
  const think = { seq: 1, type: 'message', role: 'assistant', reasoning: 'Only thoughts.', created_at: at };
  const ctx = conversation(session(), [m(0, 'user', 'q'), think]);
  await ctx.viewSession(node('div'));
  assert.strictEqual(findAll(ctx._id('transcript'), 'thought').length, 1);
});

test('a trim is named for what it did', () => {
  const { eventLabel } = require('./transcript.js');
  assert.match(eventLabel({ event_kind: 'trim' }), /CLEARED/);
});
