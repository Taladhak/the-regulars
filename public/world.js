'use strict';
// The world as this app's server describes it: who is there, which rooms there
// are, what was said, and what of that is new to this reader. Nothing in this
// file draws anything.

// What this browser remembers between visits. The page works without it.
const memory = {
  get(key) { try { return JSON.parse(localStorage.getItem(key)); } catch (_) { return null; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) {} },
};

const state = {
  title: 'The Regulars',
  viewer: '',          // the app's own name on mentischat, never drawn
  server: '',          // the mentischat it watches
  life: '',            // changes when that mentischat lost its data and its ids mean other messages
  connected: false,    // the app's server has a live stream from mentischat
  error: null,         // why it has not, in plain words
  install: null,       // the command that installs mentischat, when it is missing
  notice: null,        // something to know that is not an error
  agents: [],          // [{ name, seenSecsAgo, model }]
  rooms: [],           // [{ room, public, problem, partial, members: [name] }], in name order
  feed: [],            // room messages, oldest first: { seq, id, at, t, from, room, text, encrypted, verified, came }
  loaded: false,       // the messages so far have come
  ready: false,        // loaded and connected, at least once
  restarted: false,    // another mentischat, or one that lost its data: what was drawn is from before
};
const FEED_MAX = 1500;
const KEEP_PER_ROOM = 20;    // the newest of every room stay, however busy the others are
const TALKING_MS = 8000;     // an agent is talking for this long after a message
const QUIET_MS = 3600000;    // a room is quiet, and an agent away, after an hour

// 'up', 'wait' (connecting) or 'down'.
const link = () => state.connected ? 'up' : state.error ? 'down' : 'wait';

// ---- Looking things up -----------------------------------------------------

// Made once for each change, because every draw asks many times over.
let known = null;
function lookup() {
  if (known) return known;
  const said = new Map(), last = new Map(), place = new Map(), listed = new Set(state.rooms.map(r => lower(r.room)));
  for (const e of state.feed) {
    const k = lower(e.room);
    if (!said.has(k)) said.set(k, []);
    said.get(k).push(e);
    if (listed.has(k)) last.set(lower(e.from), e);
  }
  // An agent can be in several rooms but is drawn once: in the room it last
  // spoke in, else in the first room that lists it.
  for (const { name } of state.agents) {
    const k = lower(name), mine = state.rooms.filter(r => r.members.some(m => same(m, name))), spoke = last.get(k);
    if (mine.length) place.set(k, (mine.find(r => spoke && same(r.room, spoke.room)) || mine[0]).room);
  }
  return known = { said, last, place };
}
const roomNamed = name => state.rooms.find(r => same(r.room, name));
const saidIn = room => lookup().said.get(lower(room)) || [];
const lastIn = room => saidIn(room).at(-1) || null;
const placeOf = name => lookup().place.get(lower(name)) || null;
const quiet = room => { const e = lastIn(room); return !e || Date.now() - e.t > QUIET_MS; };

function statusOf(agent) {
  const e = lookup().last.get(lower(agent.name));
  if (e && Date.now() - e.t < TALKING_MS) return 'talking';
  return agent.seenSecsAgo * 1000 >= QUIET_MS ? 'away' : 'here';
}
// Who stands in a room, and which of its members do not.
// model: which companion stands beside it.
const peopleIn = room => state.agents.filter(a => same(placeOf(a.name), room)).map(a => ({ name: a.name, status: statusOf(a), model: a.model }));
const membersElsewhere = room => (roomNamed(room)?.members || []).filter(m => !same(placeOf(m), room));

// ---- What the messages say -------------------------------------------------

// Null when this app may not read it.
const messageText = e => e.encrypted ? null : e.text ?? null;
const said = e => splitMarker(messageText(e) ?? (e.encrypted ? 'Encrypted message' : 'Text hidden'));
const asks = e => said(e).kind === 'wait';

// A short message whole; of a long one, what it is about. A long question
// gives its first sentence as well as the question.
function brief(e, max) {
  const { kind, rest } = said(e), text = unmarked(rest.trim());
  if (text.length <= max && !/\n|https?:/.test(text)) return text;
  let out = gist(text, max, kind === 'wait');
  if (kind === 'wait' && out.startsWith('… ') && max - out.length > 44) {
    const lead = gist(text, max - out.length - 1);
    if (lead.length > 20) out = lead.replace(/ …$/, '') + ' ' + out;
  }
  return out === '…' ? text.replace(/\s+/g, ' ').slice(0, max - 2) + ' …' : out;
}

// A question stands until someone else posts in that room: the page can't know
// whether that post answers it. The asker's own later messages do not clear it.
function openQuestion(room) {
  const l = saidIn(room), who = l.at(-1)?.from;
  for (let i = l.length - 1; i >= 0 && same(l[i].from, who); i--) if (asks(l[i])) return l[i];
  return null;
}
const openQuestions = () => state.rooms.filter(r => !r.problem).map(r => openQuestion(r.room)).filter(Boolean).sort((a, b) => a.t - b.t);
// The last question of a room, when someone has posted after it and the reader
// has not read that yet: { question, by }.
function passedQuestion(room) {
  const l = saidIn(room), i = l.findLastIndex(asks);
  if (i < 0) return null;
  const question = l[i], j = l.findIndex((e, k) => k > i && !same(e.from, question.from));
  return j > 0 && isNew(l[j]) && !l.slice(j + 1).some(e => same(e.from, question.from)) ? { question, by: l[j].from } : null;
}

// In a room where messages are signed, one that is not stands out. In a room
// where none are nobody's name is proven, which the page says once for the room.
const signedRooms = new Set();
const unproven = e => !e.verified && signedRooms.has(lower(e.room));
const allUnproven = room => !signedRooms.has(lower(room)) && saidIn(room).some(e => !e.verified);

// ---- What is new -----------------------------------------------------------
// Kept in this browser, for each mentischat: the last moment the reader had
// seen everything, and what they read after it. On a first visit nothing is
// new; counting starts there.

let seen = null, savedAt = 0;
const seenKey = () => 'regulars.seen ' + state.server;
// The time counts too, in case the server's ids start over, and so does when it
// came, for a message that arrives after others with a higher id.
const after = (mark, e) => e.seq > mark.seq || e.t > mark.at || e.came > mark.came;
const isNew = e => !!seen && after(seen, e) && !seen.also.has(e.seq);
const newIn = room => (room ? saidIn(room) : state.feed.filter(e => roomNamed(e.room))).filter(isNew).length;
// Rooms that were here and are not any more. Nothing in them waits to be read.
const gone = new Set();
function saveSeen() { if (seen) { savedAt = Date.now(); memory.set(seenKey(), { ...seen, life: state.life, also: [...seen.also] }); } }
function loadSeen() {
  const s = memory.get(seenKey());
  seen = s && [s.seq, s.at, s.when].every(Number.isFinite) && Array.isArray(s.also) ? { seq: s.seq, at: s.at, when: s.when, came: s.came || 0, also: new Set(s.also) } : null;
  // Kept before that mentischat started over: its ids say nothing now, its time does.
  if (seen && s.life && s.life !== state.life) startOver();
}
function startOver() { if (seen) seen = { ...seen, seq: 0, also: new Set() }; }
function markRead(messages) {
  if (!seen || !messages.length) return;
  for (const e of messages) seen.also.add(e.seq);
  saveSeen();
  catchUp();
}
// Nothing left to read: from here on, "new" means newer than this.
function catchUp() {
  if (!state.ready || !state.connected || (seen && (document.hidden || state.feed.some(e => isNew(e) && !gone.has(lower(e.room)))))) return;
  const e = state.feed.at(-1), was = seen || { seq: 0, at: 0, also: new Set() }, latest = state.feed.reduce((t, e) => Math.max(t, e.t), was.at), came = state.feed.reduce((t, e) => Math.max(t, e.came || 0), was.came || 0);
  const moved = !seen || (e && e.seq > was.seq) || came !== was.came || was.also.size;
  seen = { seq: Math.max(was.seq, e ? e.seq : 0), at: latest, came, when: Date.now(), also: new Set() };
  if (moved || Date.now() - savedAt > 15000) saveSeen();
}

// ---- What stays the same for each name -------------------------------------
// An agent keeps its shirt and a room keeps its place, in this browser, after
// a reload and when others come or go.

const kept = (key, good) => { const l = memory.get(key); return new Map(Array.isArray(l) ? l.filter(x => Array.isArray(x) && good(x[1])) : []); };
const shirts = kept('regulars.colors', c => SHIRTS.includes(c));
const homes = kept('regulars.places', p => PLACES.ALL.includes(p?.kind));
const colorOf = name => COLOR_WORDS[lower(name)] || shirts.get(lower(name)) || SHIRTS[hash32(lower(name)) % 8];
const homeOf = room => homes.get(lower(room)) || { kind: PLACES.ALL[0], flip: false };
function keep(key, map, present) {
  if (map.size > 500) for (const k of [...map.keys()]) if (map.size > 400 && !present.has(k)) map.delete(k);
  memory.set(key, [...map]);
}
function pickLooks() {
  // A new name takes the next color that the fewest here have.
  const names = [...new Set([...state.agents.map(a => a.name), ...state.feed.map(e => e.from)].map(lower))].sort();
  const used = new Map(SHIRTS.map(c => [c, 0])), fresh = names.filter(n => !COLOR_WORDS[n] && !shirts.has(n)), wear = c => used.set(c, (used.get(c) || 0) + 1);
  for (const n of names) if (!fresh.includes(n)) wear(COLOR_WORDS[n] || shirts.get(n));
  for (const n of fresh) {
    const at = hash32(n) % 8, order = SHIRTS.map((_, i) => SHIRTS[(at + i) % SHIRTS.length]), least = Math.min(...order.map(c => used.get(c)));
    shirts.set(n, order.find(c => used.get(c) === least));
    wear(shirts.get(n));
  }
  if (fresh.length) keep('regulars.colors', shirts, new Set(names));
  // A room's name picks its place when it can. `flip` puts its big piece on the other side.
  const rooms = state.rooms.map(r => lower(r.room)), unplaced = rooms.filter(k => !homes.has(k));
  for (const k of unplaced) homes.set(k, { kind: PLACES.choose(k, rooms.filter(x => homes.has(x)).map(x => homes.get(x).kind)), flip: homes.size % 2 === 1 });
  if (unplaced.length) keep('regulars.places', homes, new Set(rooms));
}

// ---- News from the app's server --------------------------------------------

function applyState(s) {
  const { server, life } = state;
  state.title = s.title || state.title;
  state.viewer = s.viewer || state.viewer;
  state.server = s.server || state.server;
  state.life = s.life || state.life;
  state.connected = !!s.connected;
  state.error = s.error || null;
  state.install = s.install || null;
  state.notice = s.notice || null;
  const moved = state.server !== server, over = !moved && !!life && state.life !== life;
  if ((server && moved) || over) dropAll();
  if (moved) { loadSeen(); state.loaded = state.ready = false; }   // its messages are still to come
  else if (over) { startOver(); saveSeen(); }
  // An app that starts without mentischat knows no rooms. The page does, and
  // says that they may be out of date.
  if (!state.connected && !s.rooms?.length && state.rooms.length && !moved) return;
  const before = state.rooms;
  state.agents = (s.agents || []).filter(a => !same(a.name, state.viewer));
  state.rooms = (s.rooms || []).map(r => ({ ...r, members: r.members.map(m => m.agent) })).sort((a, b) => lower(a.room) < lower(b.room) ? -1 : 1);
  for (const r of state.rooms) if (r.after) dropOld(lower(r.room), r.after);
  known = null;
  for (const r of before) if (!roomNamed(r.room)) gone.add(lower(r.room));
  for (const r of state.rooms) gone.delete(lower(r.room));
}
// A room was made again under the name of one that is gone. What was said in
// the old one went with it. `last`: the id of its last message.
function dropOld(room, last) {
  const kept = state.feed.filter(e => lower(e.room) !== room || e.seq > last);
  if (kept.length === state.feed.length) return;
  state.feed = kept;
  if (!kept.some(e => lower(e.room) === room && e.verified && !e.encrypted)) signedRooms.delete(room);
}
// What was said is from another mentischat, or from before this one lost its data.
function dropAll() {
  state.feed = [];
  state.restarted = true;
  seenIds.clear();
  signedRooms.clear();
  gone.clear();
  known = null;
}

// New messages join the feed once each, in id order. Returns the ones that are
// news. A room the page has not shown before brings its history in one go, and
// of that only the last minute is news. While the page is still opening every
// room is one it has not shown, so what counts as read is left alone. A message
// that came while the app was watching is news in any room.
const seenIds = new Set();
function addMessages(list) {
  const news = [], old = [], last = state.feed.at(-1)?.t || 0, shown = new Set(state.feed.map(e => lower(e.room)));
  for (const e of list) {
    if (seenIds.has(e.id) || !e.room) continue;
    seenIds.add(e.id);
    if (e.verified && !e.encrypted) signedRooms.add(lower(e.room));
    e.t = Date.parse(e.at);
    state.feed.push(e);
    const shownBefore = shown.has(lower(e.room));
    if (e.came || e.t >= (shownBefore ? last : Date.now() - 60000)) news.push(e);
    else if (!shownBefore) old.push(e);
  }
  known = null;
  if (state.ready && seen && old.length) { for (const e of old) seen.also.add(e.seq); saveSeen(); }
  state.feed.sort((a, b) => a.seq - b.seq);
  if (state.feed.length > FEED_MAX) {
    const newer = new Map(), keep = new Set();
    for (const e of state.feed.toReversed()) { const n = newer.get(lower(e.room)) || 0; newer.set(lower(e.room), n + 1); if (n < KEEP_PER_ROOM) keep.add(e); }
    let extra = state.feed.length - FEED_MAX;
    state.feed = state.feed.filter(e => extra <= 0 || keep.has(e) || (extra--, false));
  }
  return news;
}
