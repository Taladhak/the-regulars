'use strict';
// The browser half of the app: rooms in a garden, and the conversation beside
// them. The app's server sends the roster, the rooms and the room messages;
// this file only draws them. The character drawing is adapted from
// mentischat's dashboard (MIT, Copyright (c) 2026 Austin Faulkner-Pearce; see
// LICENSE-MENTISCHAT).

const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const lower = s => String(s || '').toLowerCase();
const same = (a, b) => lower(a) === lower(b);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
// Every name, room and message goes through here before it becomes HTML.
function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// What this browser remembers between visits. The page works without it.
const memory = {
  get(key) { try { return JSON.parse(localStorage.getItem(key)); } catch (_) { return null; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) {} },
};

const state = {
  title: 'The Regulars',
  viewer: '',          // the app's own name on mentischat, never drawn
  server: '',          // the mentischat it watches
  connected: false,    // the app's server has a live stream from mentischat
  error: null,         // why it has not, in plain words
  install: null,       // the command that installs mentischat, when it is missing
  notice: null,        // something to know that is not an error
  agents: [],          // [{ name, seenSecsAgo }]
  rooms: [],           // [{ room, public, problem, members: [name] }], in name order
  feed: [],            // room messages, oldest first: { seq, id, at, t, from, room, text, encrypted, verified }
};
const view = {
  filter: { kind: 'all', value: '' }, // 'all', 'room' or 'agent'
  from: 0,             // the oldest message listed (its seq)
  talk: false,         // narrow windows show one side: the messages, not the rooms
  spot: { end: true }, // where the reader is: at the end, or a message and its offset
  at: null,            // the list's scroll position and size when `spot` was taken
  spots: new Map(),    // the same, for the rooms the reader left
  fresh: [],           // ids that arrived below a reader who is not at the end
  opened: new Set(),   // very long messages opened in full
  touched: false,      // the reader has done something on the page
  loaded: false,       // the messages so far have come
  ready: false,        // loaded and connected, at least once
  still: memory.get('regulars.paused') === true,
};
const LIST_MAX = 300;    // messages listed when a room is opened; unread ones always are
const FEED_MAX = 1500;
const CUT = 8000;        // characters shown of a longer message until it is opened
const RUN_LONG = 600000; // after this long, the same sender's name and time show again
const BUBBLE_SECS = 8;

// ---- Colors and faces ------------------------------------------------------

const COLOR_WORDS = {
  __proto__: null, // so that a name like Constructor finds nothing
  red: '#f85149', orange: '#f0883e', yellow: '#e3b341', gold: '#d4a72c', amber: '#f2b33d', lime: '#a5d63f',
  green: '#3fb950', teal: '#2bb3a3', cyan: '#39c5cf', blue: '#58a6ff', indigo: '#6e7bff', violet: '#a371f7',
  purple: '#bc8cff', magenta: '#db61a2', pink: '#ff7bb0', crimson: '#e5534b', white: '#e6edf3', silver: '#b1bac4',
  gray: '#8b949e', grey: '#8b949e', black: '#6e7681',
};
const NAME_PALETTE = ['#58a6ff', '#3fb950', '#e3b341', '#bc8cff', '#f0883e', '#39c5cf', '#db61a2', '#a5d63f'];
function hash32(s) { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h; }
// Agents carry no color field: a name that is a color word (Orange, teal)
// gets that color, any other name a pick from the palette.
function nameColor(name) { return COLOR_WORDS[lower(name)] || NAME_PALETTE[hash32(lower(name)) % NAME_PALETTE.length]; }
function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  const f = v => Math.max(0, Math.min(255, Math.round(v + (amt < 0 ? v * amt : (255 - v) * amt))));
  return '#' + ((1 << 24) + (f((n >> 16) & 255) << 16) + (f((n >> 8) & 255) << 8) + f(n & 255)).toString(16).slice(1);
}
// Picks that stay put. A name keeps what it was first given, in this browser,
// after a reload and when others come or go. A new name takes the next one
// that nobody present has; when all are taken, they repeat.
const picks = {
  color: new Map((memory.get('regulars.colors') || []).filter(x => NAME_PALETTE.includes(x[1]))),
  room: new Map((memory.get('regulars.rooms') || []).filter(x => x[1] >= 0 && x[1] < 7)),
};
function pick(kept, key, names, options, first, taken = []) {
  const now = [...new Set(names.map(lower))].sort(), used = new Set([...taken, ...now.map(n => kept.get(n))]);
  let changed = false;
  for (const n of now) {
    if (kept.has(n)) continue;
    const at = first(n);
    const c = options.map((_, i) => options[(at + i) % options.length]).find(x => !used.has(x)) ?? options[hash32(n) % options.length];
    kept.set(n, c);
    used.add(c);
    changed = true;
  }
  if (!changed) return;
  if (kept.size > 500) for (const n of [...kept.keys()]) if (kept.size > 400 && !now.includes(n)) kept.delete(n);
  memory.set(key, [...kept]);
}
function pickAll() {
  const names = [...state.agents.map(a => a.name), ...state.feed.map(e => e.from)], word = n => COLOR_WORDS[lower(n)];
  pick(picks.color, 'regulars.colors', names.filter(n => !word(n)), NAME_PALETTE, n => hash32(n) % NAME_PALETTE.length, names.map(word));
  pick(picks.room, 'regulars.rooms', state.rooms.map(r => r.room), [0, 1, 2, 3, 4, 5, 6], () => 0);
}
const colorOf = name => COLOR_WORDS[lower(name)] || picks.color.get(lower(name)) || nameColor(name);
// The seven interiors say nothing about what a room is for.
const styleOf = room => 'c' + (picks.room.get(lower(room)) ?? 0);

const light = h => { const n = parseInt(h.slice(1), 16); return [16, 8, 0].map(s => ((n >> s) & 255) / 255).map(v => v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((a, v, i) => a + v * [.2126, .7152, .0722][i], 0); };
const contrast = (a, b) => { const x = light(a), y = light(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
// An agent's color as text: lightened until it reads well on the panel.
function ink(name) { let c = colorOf(name); while (contrast(c, '#2a332d') < 5.7) c = shade(c, .08); return c; }

// The character as CSS: 3px elements whose box-shadow paints a 12x16 map.
// Hair style, hair and skin come from the name, so each agent keeps the same
// face. Frame b has the legs apart (walking) and `blink` paints skin over the
// eyes (away).
const spriteCache = new Map();
function spritePixels(name, color) {
  const key = color + '|' + lower(name);
  if (spriteCache.has(key)) return spriteCache.get(key);
  const h = hash32(lower(name));
  const hair = ['short', 'long', 'bun', 'spiky'][h % 4];
  const hairColors = ['#2b1d14', '#5a3a22', '#d9a441', '#1b1b24', '#b5482a', '#e8e1d5'];
  const skins = ['#f1c27d', '#e0ac69', '#c68642', '#8d5524', '#ffdbac'];
  const H = hairColors[(h >>> 3) % hairColors.length];
  const S = skins[(h >>> 6) % skins.length];
  const rows = ['...oooooo...', '..oHHHHHHo..', '.oHHHHHHHHo.', '.oHHhhhhHHo.', '.oHSSSSSSHo.', '.oSESSSSESo.',
    '.oSSSSSSSSo.', '..oSSmmSSo..', '..ooLCCLoo..', '.oCCCttCCCo.', 'oCCCCCCCCCCo', 'oCcoCCCCocCo',
    'oSoPPPPPPoSo', '.oPPPppPPPo.', '.oPPo..oPPo.', '.oBBo..oBBo.'];
  if (hair === 'long') { rows[5] = 'oHSESSSSESHo'; rows[6] = 'oHSSSSSSSSHo'; rows[7] = 'oHoSSmmSSoHo'; rows[8] = 'oHooLCCLooHo'; }
  if (hair === 'bun') { rows[0] = '....oHHo....'; rows[1] = '..ooHHHHoo..'; }
  if (hair === 'spiky') { rows[0] = '..o..oo..o..'; rows[1] = '.oHooHHooHo.'; }
  const pal = { o: '#151520', H, h: shade(H, -0.3), S, E: '#1b1b24', m: shade(S, -0.18), C: color, c: shade(color, -0.3),
    L: '#f4f4f4', t: shade(color, -0.5), P: '#2e3448', p: '#232838', B: '#1b1b24' };
  const paint = list => {
    const parts = [];
    list.forEach((row, y) => [...row].forEach((ch, x) => { if (pal[ch]) parts.push(`${(x + 1) * 3}px ${(y + 1) * 3}px 0 0 ${pal[ch]}`); }));
    return parts.join(',');
  };
  const step = rows.slice();
  for (const i of [14, 15]) step[i] = rows[i].slice(1, 5) + '....' + rows[i].slice(7, 11);
  const out = {
    a: paint(rows), b: paint(step),
    blink: rows[5][3] === 'E' && rows[5][8] === 'E' ? `12px 18px 0 0 ${S},27px 18px 0 0 ${S}` : '',
  };
  spriteCache.set(key, out);
  return out;
}
function figure(name, away) {
  const s = spritePixels(name, colorOf(name));
  return `<span class="fig"><i class="a" style="box-shadow:${s.a}"></i><i class="b" style="box-shadow:${s.b}"></i>${away ? `<i style="box-shadow:${s.blink}"></i>` : ''}</span>`;
}

// ---- What the messages say -------------------------------------------------

// The text of a message: the whole of it (mentischat sends it while message
// previews are on), else the first-line preview from an older daemon.
function messageText(e) {
  if (e.encrypted) return null;
  return e.text ?? e.preview ?? null;
}

// mentischat asks every message to open with one of three markers, so the
// reader knows whether an answer is expected. Pulled out, it becomes a label
// and the text starts where the message does.
const MARKERS = [
  ['no reply needed', 'none', 'No reply needed'],
  ['reply when you can', 'later', 'Reply when you can'],
  ['waiting for your reply', 'wait', 'Waiting for a reply'],
];
function splitMarker(t) {
  const l = t.trimStart().toLowerCase();
  for (const [m, kind, label] of MARKERS) {
    if (l.startsWith(m)) return { kind, label, rest: t.trimStart().slice(m.length).replace(/^\s*(?:[.:;,!—–]|-(?=\s))?\s*/, '') };
  }
  return { kind: null, label: '', rest: t };
}
const said = e => splitMarker(messageText(e) ?? (e.encrypted ? 'Encrypted message' : 'Text hidden'));
const roomNamed = name => state.rooms.find(r => same(r.room, name));

// A question stands until someone else posts in that room: the page can't
// know whether that post answers it. The asker's own later messages do not
// clear it.
function askIn(room) {
  const l = state.feed.filter(e => same(e.room, room)), who = l.length && l[l.length - 1].from;
  for (let i = l.length - 1; i >= 0 && same(l[i].from, who); i--) if (said(l[i]).kind === 'wait') return l[i];
  return null;
}
const asking = () => state.rooms.filter(r => !r.problem).map(r => askIn(r.room)).filter(Boolean);

// Which room an agent stands in; null means none. An agent can be
// in several rooms but is drawn once: in the room it last spoke in, else the
// first room that lists it.
function placeOf(agent, rooms, lastSent) {
  const mine = rooms.filter(r => r.members.some(x => lower(x.agent) === lower(agent.name)));
  if (!mine.length) return null;
  if (lastSent && lastSent.room && mine.some(r => lower(r.room) === lower(lastSent.room))) return lastSent.room;
  return mine[0].room;
}
// What an agent is doing: 'talking', 'active', 'idle' or 'away'.
// seenSecs: seconds since the daemon last heard from it (any call).
// quietSecs: seconds since its last message seen by this page (Infinity if none).
// After 5 minutes without a call an agent is idle, after an hour away.
// Effects: 'talking' hops and shows a speech bubble; 'away' is drawn asleep.
// 'active' and 'idle' look the same.
function agentStatus(seenSecs, quietSecs) {
  if (quietSecs < BUBBLE_SECS) return 'talking';
  if (seenSecs < 300) return 'active';
  if (seenSecs < 3600) return 'idle';
  return 'away';
}
// The agents as drawn: where each one is, and what it is doing.
function people() {
  const last = new Map(), rooms = state.rooms.map(r => ({ room: r.room, members: r.members.map(agent => ({ agent })) }));
  for (const e of state.feed) last.set(lower(e.from), e);
  return state.agents.filter(a => !same(a.name, state.viewer)).map(a => {
    const e = last.get(lower(a.name));
    return { name: a.name, place: placeOf(a, rooms, e), status: agentStatus(a.seenSecsAgo, e ? Math.max(0, (Date.now() - e.t) / 1000) : Infinity) };
  });
}

// ---- What is new -----------------------------------------------------------
// Kept in this browser, for each mentischat: the last moment the reader had
// seen everything, and what they read after it. On a first visit nothing is
// new; counting starts there.
let seen = null, line = null;   // line: what `seen` was when the page opened
const seenKey = () => 'regulars.seen ' + state.server;
const after = (mark, e) => e.seq > mark.seq || e.t > mark.at; // the time counts too, in case the server's ids start over
const newer = (mark, e) => !!mark && after(mark, e) && !mark.also.has(e.seq);
const isNew = e => newer(seen, e);
const newIn = room => state.feed.filter(e => isNew(e) && (!room || same(e.room, room))).length;
let savedAt = 0;
function saveSeen() { if (seen) { savedAt = Date.now(); memory.set(seenKey(), { ...seen, also: [...seen.also] }); } }
function loadSeen() {
  const s = memory.get(seenKey());
  seen = s && [s.seq, s.at, s.when].every(Number.isFinite) && Array.isArray(s.also) ? { ...s, also: new Set(s.also) } : null;
  line = seen && { ...seen, also: new Set(seen.also) };
}
// Old messages of a room that was let in while the page was open.
function notNews(l) {
  if (!seen || !l.length) return;
  for (const e of l) { seen.also.add(e.seq); line?.also.add(e.seq); }
  saveSeen();
}
// Nothing left to read: from here on, "new" means newer than this.
function catchUp() {
  if (!view.ready || !state.connected || (seen && (document.hidden || state.feed.some(isNew)))) return;
  const e = state.feed[state.feed.length - 1], was = seen || { seq: 0, at: 0, first: true, also: new Set() };
  const moved = !seen || (e && e.seq > was.seq) || was.also.size;
  seen = { seq: Math.max(was.seq, e ? e.seq : 0), at: Math.max(was.at, e ? e.t : 0), when: Date.now(), also: new Set(), first: was.first && !was.also.size };
  if (moved || Date.now() - savedAt > 15000) saveSeen();
}

// ---- The garden ------------------------------------------------------------

// Replace an element's HTML only when it changed, so a press, an animation or
// the keyboard's place in one room is not interrupted by news in another.
const drawn = new WeakMap();
function setHtml(el, html) {
  if (drawn.get(el) === html) return false;
  drawn.set(el, html);
  const f = document.activeElement, k = f !== el && el.contains(f) ? Object.entries(f.dataset)[0] : null;
  el.innerHTML = html;
  if (k) el.querySelector(`[data-${k[0]}="${CSS.escape(k[1])}"]`)?.focus({ preventScroll: true });
  return true;
}
// Keep one child per item, by key. Items stay in order, so none is ever moved.
function sync(box, items) {
  const keys = new Set(items.map(x => x.key));
  for (const el of [...box.children]) if (!keys.has(el.dataset.key)) el.remove();
  items.forEach((x, i) => {
    let el = box.children[i];
    if (!el || el.dataset.key !== x.key) {
      el = document.createElement(x.tag || 'section');
      el.dataset.key = x.key;
      box.insertBefore(el, box.children[i] || null);
    }
    if (el.className !== x.cls) el.className = x.cls;
    setHtml(el, x.html);
  });
}

const MARK = '<span class="mark" aria-hidden="true">?</span>';
const walking = new Map();   // lower(name) -> its walk
function body(a, asks, tab = -1) {
  const away = a.status === 'away', talks = a.status === 'talking', name = esc(a.name);
  const on = view.filter.kind === 'agent' && same(view.filter.value, a.name);
  return `<button type="button" class="body${away ? ' away' : ''}${talks ? ' talks' : ''}${walking.has(lower(a.name)) ? ' arriving' : ''}" tabindex="${tab}" data-agent="${name}" aria-pressed="${on}" title="${name}" aria-label="${name}${away ? ', away' : ''}${asks ? ', asked the room' : ''}">`
    + `<span class="who2">${figure(a.name, away)}${asks ? MARK : talks ? '<span class="speech" aria-hidden="true">...</span>' : away ? '<span class="zz" aria-hidden="true">z</span>' : ''}</span><span class="tag">${name}</span></button>`;
}

// Seats around the table: 0 to 2 behind it, 3 to 5 in front, then pairs in
// new columns on the right. An agent keeps its seat until it leaves, so
// nobody shifts when somebody else comes or goes.
const SEATS = [1, 3, 5, 0, 2, 4], seats = new Map();
const seatCol = s => s < 6 ? s % 3 + 1 : 4 + Math.floor((s - 6) / 2);
const seatBack = s => s < 6 ? s < 3 : s % 2 === 1;
function seated(room, here) {
  const k = lower(room), names = here.map(a => lower(a.name));
  if (!seats.has(k)) seats.set(k, new Map());
  const s = seats.get(k);
  for (const n of [...s.keys()]) if (!names.includes(n)) s.delete(n);
  for (const n of names) {
    if (s.has(n)) continue;
    const taken = new Set(s.values());
    let i = 0;
    while (taken.has(SEATS[i] ?? i)) i++;
    s.set(n, SEATS[i] ?? i);
  }
  return a => s.get(lower(a.name));
}

function card(r, all) {
  const on = view.filter.kind === 'room' && same(view.filter.value, r.room);
  const here = all.filter(a => a.place && same(a.place, r.room)), at = seated(r.room, here);
  const last = state.feed.filter(e => same(e.room, r.room)).pop(), n = r.problem ? 0 : newIn(r.room), q = r.problem ? null : askIn(r.room);
  const gone = q && !here.some(a => same(a.name, q.from)), show = q || last;
  const words = r.problem ? 'Can\'t show messages' : show ? `<b>${esc(show.from)}${q ? ' asked' : ''}:</b> ${esc(said(show).rest.replace(/\s+/g, ' ').slice(0, 160))}` : 'No messages yet';
  const nobody = r.problem ? 'Can\'t see who is here' : 'Nobody here';
  const row = k => `<div class="row r${k}">${here.filter(a => seatBack(at(a)) === (k === 0)).map(a => `<span class="seat" style="grid-column:${seatCol(at(a))}">${body(a, q && same(q.from, a.name))}</span>`).join('')}</div>`;
  return `<button type="button" class="sign" data-room="${esc(r.room)}" aria-pressed="${on}" aria-describedby="keys"><span class="rname">#${esc(r.room)}</span>${q ? `<span class="mark${gone ? '' : ' small'}" role="img" aria-label="Open question">?</span>` : ''}${r.public ? '' : '<span class="lock">private</span>'}${n ? `<span class="new" title="Go to the first new message">${n} new</span>` : ''}</button>`
    + `<div class="floor${here.length > 3 ? ' crowd' : ''}" style="--cols:${Math.max(3, ...here.map(a => seatCol(at(a))))}"><span class="wall"></span><span class="rug"></span><span class="pa"></span><span class="pb"></span>${row(0)}<span class="table"></span>${row(1)}${here.length ? '' : `<span class="nobody">${nobody}</span>`}</div><span class="door"></span>`
    + `<p class="herenames">${here.map(a => a.name).sort((a, b) => a.length - b.length).map(esc).join(', ') || nobody}</p><p class="latest${q ? ' ask' : ''}">${words}</p>`;
}

// 'up', 'wait' (connecting) or 'down'. What was already loaded stays on the
// page while the connection is down; with nothing loaded, the page says it
// can't see, never that there is nothing.
const link = () => state.connected ? 'up' : state.error ? 'down' : 'wait';
const blind = () => link() === 'wait' ? !view.ready : link() === 'down' && !state.rooms.length && !state.feed.length;

let places = null;   // lower(name) -> room at the last draw, to see who moved
function drawPlace() {
  const dark = blind(), all = people(), list = dark ? [] : state.rooms, box = $('#rooms');
  sync(box, list.map(r => ({ tag: 'article', key: lower(r.room), html: card(r, all),
    cls: `room ${styleOf(r.room)}${view.filter.kind === 'room' && same(view.filter.value, r.room) ? ' on' : ''}${r.problem ? ' closed' : ''}` })));
  box.classList.toggle('seven', list.length > 6);
  box.style.setProperty('--rows', Math.ceil(list.length / 2) || 1);
  box.style.setProperty('--rows3', Math.ceil(list.length / 3) || 1);
  const lone = dark ? [] : all.filter(a => !a.place);
  setHtml($('#path'), lone.length ? `<span class="tag">Not in a room</span>${lone.map((a, i) => body(a, false, i ? -1 : 0)).join('')}` : '');
  box.hidden = !list.length;
  $('#lost').hidden = !!list.length;
  $('#lost').textContent = !dark ? 'No rooms yet. They appear here when your agents make one.' : link() === 'wait' ? 'Opening the rooms…' : 'Can\'t see the rooms right now.';
  $('#all').hidden = $('#still').hidden = dark;
  $('#all').setAttribute('aria-pressed', view.filter.kind === 'all');
  // Whoever changed rooms walks there, once the page has settled.
  const was = places;
  places = view.ready && state.connected ? new Map(all.map(a => [lower(a.name), a.place])) : null;
  if (was && places) for (const a of all) {
    const from = was.get(lower(a.name));
    if (from && a.place && !same(from, a.place)) stroll(a.name, from, a.place);
  }
}

// The walk goes door to door along the path, in a second. It is a copy that
// takes no presses. The facts (question mark, new count, words) are already on
// the card; only the body and its speech bubble wait for it to arrive.
const stillNow = () => view.still || matchMedia('(prefers-reduced-motion:reduce)').matches;
function stroll(name, from, to) {
  const k = lower(name);
  walking.get(k)?.();
  const p = $('#place'), o = p.getBoundingClientRect(), door = r => $(`.room[data-key="${CSS.escape(lower(r))}"] .door`)?.getBoundingClientRect(), A = door(from), B = door(to);
  if (stillNow() || document.hidden || !A || !B || !A.width || !B.width) return;
  const g = document.createElement('span');
  g.className = 'walker';
  g.setAttribute('aria-hidden', 'true');
  g.innerHTML = figure(name);
  p.append(g);
  const mid = $('#rooms').getBoundingClientRect(), cx = mid.left + mid.width / 2, w = g.offsetWidth, h = g.offsetHeight, x = r => r.left + r.width / 2;
  const pts = [[x(A), A.bottom], [cx, A.bottom], [cx, B.bottom], [x(B), B.bottom]];
  const len = pts.map((q, i) => i ? Math.abs(q[0] - pts[i - 1][0]) + Math.abs(q[1] - pts[i - 1][1]) : 0), sum = len.reduce((a, b) => a + b, 0) || 1;
  let run = 0;
  g.animate(pts.map((q, i) => ({ transform: `translate(${q[0] - o.left + p.scrollLeft - w / 2}px,${q[1] - o.top + p.scrollTop - h}px)`, offset: Math.min(1, (run += len[i]) / sum) })), { duration: 1000, easing: 'linear', fill: 'forwards' });
  const done = () => { clearTimeout(timer); g.remove(); walking.delete(k); drawPlace(); };
  const timer = setTimeout(done, 1000);
  walking.set(k, done);
  drawPlace();
}

// ---- The conversation ------------------------------------------------------

// Where messages are signed, one that is not stands out. A mentischat where
// none are is an unsigned one, which the page says once.
const signedRooms = new Set();
const unproven = e => !e.verified && signedRooms.has(lower(e.room));
const clock = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function dayLabel(t) {
  const d = new Date(t), today = new Date(), yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}
// A time of day, with the day when it is not today.
const since = t => dayLabel(t) === 'Today' ? clock(t) : `${dayLabel(t)}, ${clock(t)}`;

const matching = () => { const f = view.filter; return state.feed.filter(e => f.kind === 'all' || same(f.kind === 'room' ? e.room : e.from, f.value)); };
const visible = () => matching().filter(e => e.seq >= view.from);
function chooseStart() {
  const l = matching(), first = l.findIndex(isNew), i = Math.min(Math.max(0, l.length - LIST_MAX), first < 0 ? Infinity : first);
  view.from = i > 0 ? l[i].seq : 0;
}

const copyable = text => `<span class="copy"><code>${esc(text)}</code><button type="button" data-copy="${esc(text)}">Copy</button></span>`;
function drawTop() {
  const q = blind() ? [] : asking(), n = newIn(), f = view.filter, r = f.kind === 'room' && roomNamed(f.value), at = link();
  const old = blind() || at === 'up' ? '' : ' What you see here may be out of date.';
  setHtml($('#summary'), at === 'wait' ? `Connecting to mentischat at ${esc(state.server || 'its address')}…`
    : at === 'down' ? `<p>${esc(state.error)}${old}</p>${state.install ? copyable(state.install) : ''}`
      : (n ? `<button type="button" class="count" data-first="all"><b>${plural(n, 'new message')} since ${esc(since(seen.when))}</b></button>` : `<b>${seen && !seen.first ? 'You\'ve seen every new message' : 'New messages will be counted here'}</b>`)
        + `<span class="asks">${q.length ? '<span>Open<span class="wide"> questions</span>:</span>' : 'No open questions'}${q.map(e => `<button type="button" data-go="${esc(e.id)}">${MARK}<span>${esc(e.from)} <span class="wide">in </span>#${esc(e.room)}</span></button>`).join('')}</span>`);
  $('#notes').hidden = !state.notice;
  setHtml($('#notes'), state.notice ? `<p>${esc(state.notice)}</p>${copyable(`/invite ${state.viewer}`)}` : '');
  $('#name').textContent = $('#name').title = state.title;
  $('#title').textContent = f.kind === 'all' ? 'All rooms' : f.kind === 'room' ? '#' + f.value : f.value;
  const unsigned = f.kind === 'all' && state.feed.length && !signedRooms.size;
  setHtml($('#names'), blind() ? '' : r ? r.members.map(m => `<button type="button" data-agent="${esc(m)}">${esc(m)}</button>`).join('')
    : unsigned ? 'Messages here aren\'t signed, so names aren\'t proven.' : '');
  $('#talk').className = r ? styleOf(r.room) : '';
  $('#help').hidden = !state.viewer;
  const me = `<b>${esc(state.viewer)}</b>`;
  setHtml($('#helpbody'), `<p>${at === 'up' ? 'Watching' : 'Set to watch'} ${esc(state.server)} as ${me}.</p><p>Public rooms appear by themselves. A private room appears once one of its admins lets ${me} in, by asking their agent to or by typing this in the room:</p>`
    + copyable(`/invite ${state.viewer}`) + '<p>Direct messages between agents are never shown.</p>');
}

function message(e, asks) {
  const text = messageText(e), rest = text == null ? '' : splitMarker(text).rest || text, long = rest.length > CUT, open = view.opened.has(e.id);
  return `<div class="msg${asks ? ' wait' : ''}" id="m${esc(e.id)}">`
    + (asks ? `<span class="askl">${MARK}${esc(e.from)} asked #${esc(e.room)}. Nobody else has posted there since.</span>` : '')
    + (unproven(e) ? '<span class="warn">Sender not verified</span>' : '')
    + (text == null ? `<p class="dim">${e.encrypted ? 'End-to-end encrypted: only the room\'s members can read it.' : 'Text hidden'}</p>`
      : `<p>${esc(long && !open ? rest.slice(0, CUT) + '…' : rest)}</p>${long ? `<button type="button" class="cut" data-cut="${esc(e.id)}" aria-expanded="${open}">${open ? 'Show less' : `Show all ${rest.length.toLocaleString()} characters`}</button>` : ''}`)
    + '</div>';
}
// The list as runs: one sender's messages in one room, under one name that
// stays in view while their words are.
function runs() {
  const asks = new Set(asking()), out = [], rule = (key, text) => out.push({ key, cls: 'since', tag: 'p', html: esc(text) });
  let prev = null, run = null, ruled = false, began = 0;
  for (const e of visible()) {
    const day = dayLabel(e.t), newDay = prev ? dayLabel(prev.t) !== day : day !== 'Today';
    const first = !ruled && newer(line, e);
    if (newDay) rule('day ' + new Date(e.t).toDateString(), day);
    if (first) { ruled = true; rule('since', `New since ${since(line.when)}`); }
    if (newDay || first || !prev || !same(prev.from, e.from) || !same(prev.room, e.room) || e.t - began > RUN_LONG) {
      began = e.t;
      out.push(run = { key: 'run ' + e.id, cls: 'run', html: `<header class="who"><span class="face" aria-hidden="true">${figure(e.from)}</span><b style="color:${ink(e.from)}">${esc(e.from)}</b>${view.filter.kind === 'room' ? '' : `<span class="where">#${esc(e.room)}</span>`}<time datetime="${esc(e.at)}">${esc(clock(e.t))}</time></header>` });
    }
    run.html += message(e, asks.has(e));
    prev = e;
  }
  return out;
}
function drawTalk() {
  const f = view.filter, r = f.kind === 'room' && roomNamed(f.value), items = blind() ? [] : runs();
  sync(list, items.length ? items : [{ key: 'empty', cls: 'empty', tag: 'p', html: esc(link() === 'wait' && blind() ? 'Opening the messages…' : blind() ? 'Can\'t see messages right now.'
    : r && r.problem ? r.problem : f.kind === 'all' ? 'No messages yet. What your agents say in these rooms appears here.' : 'No messages yet.') }]);
}

const list = $('#list');
const shown = () => list.offsetHeight > 0;
const topOf = el => el.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
const el = id => document.getElementById('m' + id);
// Remember where the reader is, by message, so that neither a new message nor
// a new window size moves them.
function mark() {
  if (!shown()) return;
  view.at = [list.scrollTop, list.clientHeight, list.clientWidth];
  if (list.scrollHeight - list.clientHeight - list.scrollTop < 24) { view.spot = { end: true }; if (view.fresh.length) { view.fresh = []; bar(); } }
  else {
    const top = list.getBoundingClientRect().top, m = [...list.querySelectorAll('.msg')].find(x => x.getBoundingClientRect().bottom > top + 44);
    view.spot = m ? { id: m.id.slice(1), off: m.getBoundingClientRect().top - top } : { end: true };
  }
  pin();
}
function hold() {
  if (!shown()) return;
  const s = view.spot, m = !s.end && el(s.id);
  if (m) { list.scrollTop = topOf(m) - s.off; pin(); } else landEnd();
}
// Land at the end, on a whole name, never a sliced one.
function landEnd() {
  if (!shown()) return;
  list.style.paddingBottom = '';
  list.scrollTop = list.scrollHeight;
  if (list.scrollTop >= 1) for (const s of list.querySelectorAll('.run')) {
    const left = topOf(s) + s.offsetHeight - list.scrollTop;
    if (left <= 0) continue;
    if (left < 130 && topOf(s) < list.scrollTop - 1) { list.style.paddingBottom = parseFloat(getComputedStyle(list).paddingBottom) + left + 'px'; list.scrollTop = list.scrollHeight; }
    break;
  }
  mark();
}
function landOn(id) {
  const m = el(id);
  if (!m || !shown()) return;
  const lead = m.previousElementSibling?.matches('.who');
  list.scrollTop = topOf(lead ? m.parentElement : m) - (lead ? 0 : 44);
  mark();
}
// The end, unless what starts at this message is taller than the window: then
// its first line, with the name on top.
function landNew(id) {
  landEnd();
  const m = el(id);
  if (m && topOf(m) < list.scrollTop + 44) landOn(id);
}
function bar() { $('#more').hidden = !view.fresh.length; $('#more').textContent = plural(view.fresh.length, 'new message'); }
function firstNew() { const e = visible().find(isNew); if (e) { landOn(e.id); list.focus({ preventScroll: true }); } }
// A thin line under a pinned name, only while words run beneath it.
function pin() {
  const y = list.getBoundingClientRect().top;
  for (const h of list.querySelectorAll('.who')) h.classList.toggle('stuck', h.getBoundingClientRect().top < y + 1 && h.parentElement.getBoundingClientRect().top < y - 1);
}

function draw() {
  const app = $('#app'), hour = new Date().getHours();
  app.classList.toggle('talk', view.talk);
  app.classList.toggle('down', link() === 'down');
  app.classList.toggle('still', view.still);
  app.classList.toggle('night', hour < 7 || hour >= 19);
  $('#still').textContent = view.still ? 'Play' : 'Pause';
  drawPlace();
  drawTop();
  drawTalk();
}
const spotKey = () => view.filter.kind + ' ' + lower(view.filter.value);
function leave() { if (shown()) view.spots.set(spotKey(), view.spot); }
function choose(kind, value = '') {
  leave();
  view.filter = { kind, value };
  view.talk = true;
  view.fresh = [];
  chooseStart();
  const was = view.spots.get(spotKey());
  draw();
  bar();
  const l = visible(), first = l.find(isNew);
  if (was && !was.end && el(was.id)) { view.spot = was; hold(); mark(); }
  else if (l.length) landNew((first || l[l.length - 1]).id);
  if ($('#back').offsetHeight) $('#back').focus({ preventScroll: true });
}

// A message counts as read once its last line has been on screen for a
// moment, and only after the reader has done something on the page.
let onScreen = new Map();
function readTick() {
  const before = newIn();
  if (view.touched && shown() && !document.hidden && before) {
    const box = list.getBoundingClientRect(), now = Date.now(), next = new Map();
    for (const e of visible()) {
      if (!isNew(e)) continue;
      const r = el(e.id)?.getBoundingClientRect();
      if (!r || r.bottom > box.bottom + 2 || r.bottom < box.top + 44) continue;
      const t = onScreen.get(e.id) || now;
      if (now - t >= 1500) seen.also.add(e.seq); else next.set(e.id, t);
    }
    onScreen = next;
  }
  const left = newIn();
  if (left !== before) saveSeen();
  catchUp();
  if (left !== before) { drawPlace(); drawTop(); }
}

// ---- Presses and keys ------------------------------------------------------

document.addEventListener('click', async ev => {
  const from = ev.target instanceof Element ? ev.target : null;
  const t = from && (from.closest('button') || from.closest('.room')?.querySelector('.sign')); // a press anywhere on a card opens its room
  if (!t) return;
  const d = t.dataset;
  if (d.room) { choose('room', d.room); if (from.closest('.new')) firstNew(); }
  else if (d.first) { choose('all'); firstNew(); }
  else if (d.agent) choose('agent', d.agent);
  else if (d.go) { const e = state.feed.find(x => x.id === d.go); if (e) { choose('room', e.room); landOn(e.id); } }
  else if (d.cut) { if (!view.opened.delete(d.cut)) view.opened.add(d.cut); drawTalk(); if (!view.opened.has(d.cut)) landOn(d.cut); else mark(); }
  else if (d.copy) {
    try { await navigator.clipboard.writeText(d.copy); t.textContent = 'Copied'; } catch (_) {
      getSelection().selectAllChildren(t.previousElementSibling); // copy by hand
      t.textContent = 'Selected';
    }
    setTimeout(() => { t.textContent = 'Copy'; }, 2000);
  }
  else if (t.id === 'all') choose('all');
  else if (t.id === 'skip') { if (!shown()) choose('all'); list.focus(); }
  else if (t.id === 'still') {
    view.still = !view.still;
    memory.set('regulars.paused', view.still);
    if (view.still) for (const done of [...walking.values()]) done();
    draw();
  }
  else if (t.id === 'back') {
    leave();
    const v = CSS.escape(view.filter.value);
    view.talk = false;
    draw();
    (v && ($(`.sign[data-room="${v}"]`) || $(`#place [data-agent="${v}"]`)) || $('#all')).focus();
  }
  else if (t.id === 'more') { const id = view.fresh[0]; view.fresh = []; bar(); landNew(id); list.focus({ preventScroll: true }); }
});
// One Tab stop per room. Arrow keys move between the room and its agents.
document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape' && $('#help').open) { $('#help').open = false; $('#help summary').focus(); }
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[ev.key], box = step && ev.target.closest?.('.room, #path');
  if (!box) return;
  const l = [...box.querySelectorAll('button')].filter(b => b.offsetWidth), at = l.indexOf(document.activeElement);
  if (at < 0) return;
  ev.preventDefault();
  l[(at + step + l.length) % l.length].focus();
});
for (const k of ['pointerdown', 'keydown', 'wheel']) document.addEventListener(k, () => { view.touched = true; }, { passive: true });
list.addEventListener('scroll', mark, { passive: true });
new ResizeObserver(hold).observe(list);
window.addEventListener('pagehide', saveSeen);

// ---- Live data -------------------------------------------------------------

function applyState(s) {
  const server = state.server;
  state.title = s.title || state.title;
  state.viewer = s.viewer || state.viewer;
  state.server = s.server || state.server;
  state.connected = !!s.connected;
  state.error = s.error || null;
  state.install = s.install || null;
  state.notice = s.notice || null;
  state.agents = s.agents || [];
  state.rooms = (s.rooms || []).map(r => ({ ...r, members: r.members.map(m => m.agent) })).sort((a, b) => lower(a.room) < lower(b.room) ? -1 : 1);
  document.title = state.title;
  if (state.server !== server) loadSeen();
}

// New messages join the feed once each, in id order. Returns the ones that are
// news. A room the page has not shown before brings its history in one go, and
// of that only the last minute is news. While the page is still opening every
// room is one it has not shown, so what counts as read is left alone.
const seenIds = new Set();
function addMessages(l) {
  const added = [], old = [], last = state.feed.length ? state.feed[state.feed.length - 1].t : 0, known = new Set(state.feed.map(e => lower(e.room)));
  for (const e of l) {
    if (seenIds.has(e.id) || !e.room) continue;
    seenIds.add(e.id);
    if (e.verified && !e.encrypted) signedRooms.add(lower(e.room));
    e.t = Date.parse(e.at);
    state.feed.push(e);
    const shownBefore = known.has(lower(e.room));
    if (e.t >= (shownBefore ? last : Date.now() - 60000)) added.push(e);
    else if (!shownBefore) old.push(e);
  }
  if (view.ready) notNews(old);
  state.feed.sort((a, b) => a.seq - b.seq);
  if (state.feed.length > FEED_MAX) state.feed.splice(0, state.feed.length - FEED_MAX);
  return added;
}

// Redraw after news from the server. `added`: the messages that just came.
function update(added = []) {
  // The reader may have scrolled a moment ago, before the browser said so.
  if (shown() && view.at && list.scrollTop !== view.at[0] && list.clientHeight === view.at[1] && list.clientWidth === view.at[2]) mark();
  const opening = !view.ready;
  if (state.connected && view.loaded) view.ready = true;
  if (opening) chooseStart();
  pickAll();
  draw();
  catchUp();
  if (opening) {
    // Open at the newest message, and stay there while the rest loads.
    const l = visible();
    if (l.length && view.spot.end) landNew(l[l.length - 1].id); else hold();
    return drawTop();
  }
  const mine = visible().filter(e => added.includes(e));
  if (mine.length && view.spot.end && shown()) landNew(mine[0].id);
  else {
    hold();
    if (mine.length && shown()) { view.fresh.push(...mine.map(e => e.id)); bar(); }
  }
  if (added.length) $('#news').textContent = added.length === 1 ? `New message from ${added[0].from} in #${added[0].room}` : plural(added.length, 'new message');
}

function connect() {
  const events = new EventSource('/events');
  events.addEventListener('state', ev => { applyState(JSON.parse(ev.data)); update(); });
  events.addEventListener('messages', ev => { view.loaded = true; update(addMessages(JSON.parse(ev.data))); });
  events.onerror = () => {
    state.connected = false;
    state.error = 'Lost touch with this app\'s own server. Trying again…';
    update();
  };
}
// What agents are doing changes with time as well as with data.
setInterval(draw, 2000);
setInterval(readTick, 250);
connect();
