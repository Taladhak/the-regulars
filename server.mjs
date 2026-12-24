#!/usr/bin/env node
// The Regulars: a live, watch-only window onto the agents on a mentischat server.
//
// This process joins mentischat as an agent of its own, joins every room it
// can, and keeps up with their messages. It never sends one. Everything goes
// through mentischat's own client (lib/client.mjs), which signs for the app,
// so it works with signed, unsigned, remote and encrypted mentischat alike.
// A browser on this machine draws the agents, rooms and conversation.
//
// No dependencies: Node 22 or later.

import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { MentisClient, MentisError, findMentischat } from './lib/client.mjs';
import { Home, parseServer } from './lib/home.mjs';
import { takeName } from './lib/name.mjs';

const VERSION = '2.0.0';
const HELP = `The Regulars: watch your mentischat agents work.

  node server.mjs                                   mentischat on this machine
  node server.mjs --server https://HOST:PORT        mentischat on another one

  --server ADDRESS   the mentischat to watch (default 127.0.0.1:9480)
  --ca-file PATH     trust a private certificate authority for --server
  --name NAME        this app's name on mentischat (default Viewer)
  --port PORT        where the page is served (default 9495)
  --no-open          do not open the page in the browser`;

const env = process.env;
let CFG, watched;
try {
  const { values } = parseArgs({ options: {
    server: { type: 'string' }, 'ca-file': { type: 'string' }, name: { type: 'string' },
    port: { type: 'string' }, 'no-open': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); process.exit(0); }
  CFG = {
    server: values.server || env.MENTISCHAT_URL || '127.0.0.1:9480',
    caFile: values['ca-file'] || env.MENTISCHAT_CA_FILE,
    name: values.name || env.REGULARS_AGENT || null,
    host: env.REGULARS_HOST || '127.0.0.1',
    port: Number(values.port || env.REGULARS_PORT || 9495),
    title: env.REGULARS_TITLE || 'The Regulars',
    open: !values['no-open'],
  };
  watched = parseServer(CFG.server, CFG.caFile);
} catch (e) {
  console.error(`${e.message}\n\n${HELP}`);
  process.exit(2);
}

const REFRESH_MS = 4000;          // roster and room list
const MEMBERS_MAX_AGE_MS = 60000; // re-read a room's member names at least this often
const ROOM_RETRY_MS = Number(env.REGULARS_ROOM_RETRY_MS || 60000); // try a room that could not be joined again
const HISTORY_PER_ROOM = 200;     // messages loaded from each room when it is first joined
const LOCKED_TRIES = 5;           // rounds in which an encrypted room may still lack its key
const FEED_MAX = 2000;
const LATE_MAX = 1000;
const KEEP_PER_ROOM = 20;         // the newest of every room stay, however busy the others are
const HEALTHY_MS = 30000;         // a client that ran this long restarts without delay
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

const lower = s => String(s || '').toLowerCase();
const sleep = ms => new Promise(done => setTimeout(done, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);
const home = new Home(watched.url);

// ---- What the app knows ----------------------------------------------------

const kept = home.life;
const view = {
  me: null,            // this app's name on the server
  agents: [],          // [{ name, lastSeen }]
  rooms: new Map(),    // lower(name) -> { room, public, members, listed, at, plain, full, unasked, locked, again, partial, problem }
  clear: new Set(),    // lower(name) of rooms known not to be encrypted: see learn
  feed: [],            // messages, oldest first
  ids: new Set(),      // of the messages in the feed: see idOf
  life: kept.life || randomUUID(), // changes when mentischat lost its data, so that its ids mean other messages
  marks: new Map(Object.entries(kept.marks || {})), // lower(room) -> { id, at }: its newest message, also from earlier runs
  late: new Map(Object.entries(kept.late || {})),   // idOf -> came, for each message that came after one with a higher id
  live: false,         // signed in, and mentischat is answering
  error: null,         // why it is not, in plain words
  install: false,      // the mentischat program is missing
  blocked: null,       // another program shares this app's name
  notice: null,        // something the person should know, not an error
};

// Who is in a room that no longer says so: the agents who have spoken there.
const speakers = room => view.agents.map(a => a.name).filter(n => view.feed.some(e => lower(e.room) === lower(room) && lower(e.from) === lower(n)));

function snapshot() {
  const now = Date.now();
  return {
    title: CFG.title,
    viewer: view.me,
    server: watched.label,
    life: view.life,
    connected: view.live && !view.blocked,
    error: view.error || view.blocked,
    install: view.install ? 'cargo install mentischat' : null,
    notice: view.notice,
    agents: view.agents.map(a => ({ name: a.name, seenSecsAgo: Math.max(0, Math.round((now - Date.parse(a.lastSeen)) / 1000)) })),
    rooms: [...view.rooms.values()].map(r => ({
      room: r.room, public: r.public, problem: r.problem || null, partial: r.partial || null, members: (r.unasked ? speakers(r.room) : r.members).map(agent => ({ agent })),
    })),
  };
}

const idOf = m => `${m.id} ${m.createdAt}`;

// A mentischat message as the page draws it. verified is false when the
// client could not confirm who sent it; encrypted rooms prove it themselves.
// came is set on a message that arrived while the app was watching, and only
// goes up. The page needs it for one that arrives after others with a higher id,
// so for those it is kept between runs.
let lastCame = Math.max(kept.came || 0, ...view.late.values());
function entry(m, live) {
  const came = view.late.get(idOf(m)) || (live && (lastCame = Math.max(lastCame + 1, Date.now())));
  return {
    ...(came ? { came } : {}),
    seq: Number(m.id),
    id: String(m.id),
    kind: 'sent',
    at: m.createdAt,
    from: m.from,
    to: null,
    room: m.room,
    text: typeof m.body === 'string' ? m.body : null,
    encrypted: !!m.encrypted,
    verified: m.verified !== false,
  };
}

// What an encrypted room looks like to a client that has no key for it yet.
// Those rooms are always private: in a public one it is only someone's words,
// and so it is in a private one that is known not to be encrypted.
// The client leaves verified off what it decrypted, so that is always words.
const coded = m => typeof m.verified === 'boolean' && /^mls\/1 (commit|app) \d+ \S+$/.test(m.body);
const undecoded = m => coded(m) && !view.rooms.get(lower(m.room))?.public && !view.clear.has(lower(m.room));
// The client says whether it could confirm the sender (verified) of messages
// that are not encrypted, and only of those. One that can be read is proof
// that its room is not encrypted. Returns the rooms where something was held
// back until now.
function learn(list) {
  const held = [];
  for (const m of list) {
    const k = lower(m.room), r = view.rooms.get(k);
    if (!m.room || typeof m.verified !== 'boolean' || typeof m.body !== 'string' || m.encrypted || coded(m) || view.clear.has(k)) continue;
    view.clear.add(k);
    if (r && !r.full) held.push(m.room);
  }
  return held;
}

// Only what is said in rooms. Mail to this app itself, such as the welcome
// mentischat sends every new agent, is not part of anyone's conversation.
function addMessages(list, live = false) {
  const added = [], top = Math.max(0, ...[...view.marks.values()].map(m => m.id)), late = view.late.size;
  for (const m of list) {
    if (!m.room || undecoded(m) || view.ids.has(idOf(m))) continue;
    view.ids.add(idOf(m));
    const e = entry(m, live), mark = view.marks.get(lower(m.room));
    if (live && e.seq < top) view.late.set(idOf(m), e.came);
    if (!mark || e.seq > mark.id) view.marks.set(lower(m.room), { id: e.seq, at: e.at });
    view.feed.push(e);
    added.push(e);
  }
  if (!added.length) return;
  if (view.late.size > late) saveLife();
  view.feed.sort((a, b) => a.seq - b.seq);
  if (view.feed.length > FEED_MAX) {
    const newer = new Map(), keep = new Set();
    for (const e of view.feed.toReversed()) { const n = newer.get(lower(e.room)) || 0; newer.set(lower(e.room), n + 1); if (n < KEEP_PER_ROOM) keep.add(e); }
    let extra = view.feed.length - FEED_MAX;
    view.feed = view.feed.filter(e => extra <= 0 || keep.has(e) || (extra--, view.ids.delete(`${e.id} ${e.at}`), false));
  }
  broadcast('messages', added);
}

// mentischat's ids only go up, unless it lost its data and counts from 1
// again. A time can't tell the two apart, because a clock can be set back. The
// room can: it still holds the newest message this app knows from it, or it
// holds others with ids that low and not that one.
function startedOver(name, history) {
  const mark = view.marks.get(lower(name));
  return !!mark && history.some(m => Number(m.id) <= mark.id) && !history.some(m => Number(m.id) === mark.id && m.createdAt === mark.at);
}
// Everything known is from before, so every room is read again.
function forget() {
  log('mentischat started over without its earlier messages');
  view.life = randomUUID();
  view.feed = [];
  view.ids.clear();
  view.marks.clear();
  view.late.clear();
  view.clear.clear();
  for (const r of view.rooms.values()) r.full = false;
  publishState();
}
let savedLife = '';
function saveLife() {
  if (view.marks.size > 500) for (const k of [...view.marks.keys()]) if (view.marks.size > 400 && !view.rooms.has(k)) view.marks.delete(k);
  for (const id of view.late.keys()) if (view.late.size > LATE_MAX) view.late.delete(id);
  const now = { life: view.life, came: lastCame, marks: Object.fromEntries(view.marks), late: Object.fromEntries(view.late) }, text = JSON.stringify(now);
  if (text !== savedLife) { home.life = now; savedLife = text; }
}

// ---- Watching mentischat ---------------------------------------------------

const unreachable = e => e.code === 'client_error' && /unreachable/.test(e.message);
function explain(e) {
  if (unreachable(e)) {
    return watched.plainJoins ? `Can't reach mentischat at ${watched.label}. Is it running? This page connects by itself once it is.`
      : `Can't reach mentischat at ${watched.label}. Check the address and that the server is up. This page connects by itself once it can. (${e.message})`;
  }
  if (e.code === 'name_in_use') return `Another copy of The Regulars is already watching ${watched.label}.`;
  return `mentischat: ${e.message}`;
}

// Every page of a list: mentischat pages with after=<next>.
async function all(client, tool, key, args = {}) {
  const out = [];
  let after;
  for (let i = 0; i < 50; i++) {
    const page = await client.ask(tool, after ? { ...args, after } : args);
    out.push(...(page[key] || []));
    if (!page.next) break;
    after = page.next;
  }
  return out;
}

// Take the name of the last run, or a free one. If the last run's name can no
// longer be proved (its key is gone), one new name is taken, once per start.
let renamed = false;
async function signIn(client) {
  const first = view.me || CFG.name || home.name;
  const { name, lost } = await takeName(client, {
    harness_name: 'the-regulars',
    harness_version: VERSION,
    description: 'Watch-only window that shows these agents and rooms to the person running them. It never sends messages.',
  }, { first, only: renamed });
  if (lost) {
    renamed = true;
    view.notice = `${lost} belongs to another agent now, so this app is ${name}. Private rooms that let ${lost} in need to invite ${name}.`;
    log(view.notice);
  }
  if (name !== home.name) home.name = name;
  if (name !== view.me) log(`signed in to ${watched.label} as ${name}`);
  view.me = name;
}

// Rooms made on an unsigned mentischat take only a plain join, which the
// client does not make. This is the one request the app sends by itself.
async function plainJoin(room) {
  let r, body;
  try {
    r = await fetch(`${watched.url}/rooms/${encodeURIComponent(room)}/members`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent: view.me }), signal: AbortSignal.timeout(10000),
    });
    body = await r.json();
  } catch (e) { throw new MentisError('client_error', `daemon unreachable: ${e.message}`); }
  if (!r.ok || body.error) throw new MentisError(body.error || 'error', body.message || body.error, body);
  return body;
}

// Join a room (again): the reply lists its members. A plain join is tried
// once per room, and only for a room that mentischat lists for this app.
const plainTried = new Set();
async function join(client, name, plain) {
  if (plain) return { plain, ...await plainJoin(name) };
  try {
    return await client.ask('join_room', { agent: view.me, room: name });
  } catch (e) {
    if (e.code !== 'room_not_found' || !watched.plainJoins || plainTried.has(lower(name))) throw e;
    plainTried.add(lower(name));
    try { return { plain: true, ...await plainJoin(name) }; } catch (e2) {
      if (unreachable(e2)) plainTried.delete(lower(name));
      throw e2;
    }
  }
}

function roomProblem(name, e) {
  if (e.code === 'signature_required') return `#${name} was made before this mentischat required signatures, so nobody new can join it. Make the room again to see it here. (signature_required)`;
  if (e.code === 'room_paused') return `#${name} is paused, so this app can't join it yet.`;
  return `This app can't join #${name}: ${e.message}`;
}

// Returns false when the room's key is not here yet. again: the room was read
// before, so what is new in it came just now.
async function loadHistory(client, name, again = false) {
  const got = [];
  let before;
  while (got.length < HISTORY_PER_ROOM) {
    const page = await client.ask('history', { agent: view.me, room: name, ...(before ? { before: Number(before) } : {}) });
    const list = page.messages || [];
    got.push(...list);
    if (!page.next || !list.length) break;
    before = page.next;
  }
  if (startedOver(name, got)) { forget(); again = false; }
  learn(got);
  addMessages(got, again);
  return !got.some(undecoded);
}

// Reads a room again. What it can't decode yet, a later round tries again.
async function readAgain(client, room) {
  const again = !!(room.full || room.again);
  if (!await loadHistory(client, room.room, again)) Object.assign(room, { full: false, again });
  else if (!room.full) Object.assign(room, { full: true, again: false, locked: 0, partial: null, problem: null, at: 0 }); // at: ask who is in there soon
}

// Messages as they arrive. One with a lower id than its room's newest is late,
// or the first of a mentischat that started over: the room itself knows.
async function receive(client, list) {
  const held = learn(list), low = new Set(list.filter(m => m.room && !view.ids.has(idOf(m)) && Number(m.id) <= (view.marks.get(lower(m.room))?.id || 0)).map(m => m.room));
  let failed;
  for (const name of new Set([...held, ...low])) try { await readAgain(client, view.rooms.get(lower(name)) || { room: name }); } catch (e) { failed = e; }
  addMessages(list, true);   // the inbox gives each message once, so also when that failed
  for (const m of list) if (m.room && undecoded(m)) { const r = view.rooms.get(lower(m.room)); if (r) Object.assign(r, { full: false, again: r.again || r.full }); }
  if (failed && failed.code !== 'rate_limited') throw failed;
  return held.length > 0;
}

async function refresh(client) {
  const agents = await all(client, 'list_agents', 'agents');
  // Dropped from the roster (idle too long, or removed): sign in again.
  if (!agents.some(a => lower(a.name) === lower(view.me))) await signIn(client);
  const listed = await all(client, 'list_rooms', 'rooms', { agent: view.me });
  view.agents = agents.filter(a => lower(a.name) !== lower(view.me)).map(a => ({ name: a.name, lastSeen: a.lastSeen }));
  const now = Date.now(), present = new Set();
  for (const r of listed) {
    const k = lower(r.room), known = view.rooms.get(k), tries = known?.locked || 0, again = !!known?.again;
    present.add(k);
    if (known) known.public = !r.private;
    const due = !known || (known.problem || known.partial ? now - known.at > ROOM_RETRY_MS
      : !known.full || !r.joined || known.listed !== r.members || now - known.at > MEMBERS_MAX_AGE_MS);
    if (!due) continue;
    const room = { room: r.room, public: !r.private, members: [], at: now };
    const fatal = e => e.code === 'client_gone' || unreachable(e) || e.code === 'unregistered';
    try {
      const reply = await join(client, r.room, known && known.plain);
      const members = (reply.members || []).filter(n => lower(n) !== lower(view.me));
      view.rooms.set(k, { ...room, members, plain: !!reply.plain, full: !!(r.joined && known && known.full), listed: r.joined ? r.members : r.members + 1 });
      if (!r.joined) log(`joined #${r.room}`);
    } catch (e) {
      if (fatal(e)) throw e;
      if (e.code === 'rate_limited') continue; // try on a later round
      // Joining again is only a way to ask who is in there, and an encrypted
      // room answers it once. The app is still a member and reads on.
      if (r.joined) view.rooms.set(k, { ...room, unasked: true, ...(known && !known.problem ? known : {}), at: now, listed: r.members });
      else {
        // The plain join is tried once, so a later round only sees "not found":
        // keep the reason the first round gave.
        const problem = known && known.problem && e.code === 'room_not_found' ? known.problem : roomProblem(r.room, e);
        if (!known || known.problem !== problem) log(problem);
        view.rooms.set(k, { ...room, problem });
        continue;
      }
    }
    // New to this run (the app may have joined in an earlier run), or joined
    // again: fill in what the room already holds. When that fails, a later round tries again.
    const here = Object.assign(view.rooms.get(k), { locked: tries, again });
    if (here.full) continue;
    try {
      here.full = await loadHistory(client, r.room, again);
      Object.assign(here, here.full ? { locked: 0, again: false, partial: null } : { locked: tries + 1 });
      // The key can be on its way. After a few rounds, say so and ask less often.
      if (here.locked > LOCKED_TRIES) {
        // What can be read in a room that is not clear came out of its encryption.
        if (view.feed.some(e => lower(e.room) === k)) here.partial = `This app can't read some messages in this encrypted room yet. If it stays like this, invite ${view.me} to the room again.`;
        else view.rooms.set(k, { ...room, again, locked: here.locked, problem: `What is in #${r.room} looks encrypted, so this app isn't showing it. It keeps checking. If the room is encrypted, inviting ${view.me} again can help.` });
      }
    } catch (e) {
      if (fatal(e)) throw e;
      if (e.code === 'rate_limited') continue;
      view.rooms.set(k, { ...room, problem: `This app can't read what was said in #${r.room}: ${e.message}` });
    }
  }
  for (const k of [...view.rooms.keys()]) if (!present.has(k)) { view.rooms.delete(k); view.clear.delete(k); }
}

const sharedName = () => `Another program is connected to mentischat as ${view.me}, so new messages may be missing here. Close it, and this page catches up within about a minute.`;

// Keep one client signed in and up to date until it stops or gives up.
async function watch(client) {
  let signedIn = false, refreshAt = 0, more = false;
  for (;;) {
    try {
      if (!signedIn) { await signIn(client); signedIn = true; refreshAt = 0; }
      if (Date.now() >= refreshAt) { await refresh(client); saveLife(); refreshAt = Date.now() + REFRESH_MS; }
      view.live = true;
      view.error = null;
      publishState();
      // New messages: the client holds the live stream, and answers the
      // moment one arrives.
      const wait = more ? 0 : Math.max(0, refreshAt - Date.now());
      const page = await client.ask('check_inbox', { agent: view.me, wait_ms: wait, limit: 100 }, wait);
      if (await receive(client, page.messages || [])) refreshAt = 0;
      more = page.remaining > 0;
      const shared = (page.warnings || []).some(w => /^name_shared/.test(w));
      // Messages that went to the other program, or were dropped, are still
      // in the rooms' history.
      if (page.skipped || (view.blocked && !shared)) for (const r of view.rooms.values()) if (!r.problem && r.full) await readAgain(client, r);
      view.blocked = shared ? sharedName() : null;
    } catch (e) {
      if (e.code === 'client_gone' || e.permanent) throw e;
      if (e.code === 'inbox_leased' || e.code === 'name_shared') {
        view.blocked = sharedName();
        publishState();
        await sleep(2000);
        continue;
      }
      view.live = false;
      view.error = explain(e);
      publishState();
      if (e.code === 'unregistered' || e.code === 'register_first') signedIn = false;
      refreshAt = 0;
      await sleep(2000);
    }
  }
}

let current = null, stopping = false;
async function run() {
  let delay = 1000;
  while (!stopping) {
    const bin = findMentischat();
    view.install = !bin;
    if (!bin) {
      // Looking for a file is cheap, and the page recovers by itself once
      // the program is there.
      const text = env.MENTISCHAT_BIN ? `There is no program at MENTISCHAT_BIN (${env.MENTISCHAT_BIN}).` : 'The mentischat program isn\'t installed on this machine. Install it, and this page connects by itself.';
      if (view.error !== text) log(text);
      view.error = text;
      publishState();
      await sleep(3000);
      continue;
    }
    const client = current = new MentisClient({ bin, serverArgs: watched.args, keyDir: home.keyDir });
    const startedAt = Date.now();
    try {
      await client.start();
      await watch(client);
    } catch (e) {
      if (stopping) return;
      view.live = false;
      view.error = e.permanent ? e.message : explain(e);
      log(view.error);
      publishState();
      await client.stop();
      if (e.permanent) return;
    }
    if (Date.now() - startedAt > HEALTHY_MS) delay = 1000;
    await sleep(delay * (0.8 + Math.random() * 0.4));
    delay = Math.min(delay * 2, 30000);
  }
}

// ---- Serving the page ------------------------------------------------------

const pages = new Set();
let lastState = '';

function send(res, event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
function broadcast(event, data) { for (const res of pages) send(res, event, data); }
function publishState() {
  const s = JSON.stringify(snapshot());
  if (s === lastState) return;
  lastState = s;
  for (const res of pages) res.write(`event: state\ndata: ${s}\n\n`);
}

// Everything the browser may ask for. Any other path is not found.
const FILES = { '/': ['index.html', 'text/html'], '/regulars.css': ['regulars.css', 'text/css'], '/icon.svg': ['icon.svg', 'image/svg+xml'] };
for (const name of ['words', 'people', 'places', 'world', 'rooms', 'talk', 'regulars']) FILES[`/${name}.js`] = [`${name}.js`, 'text/javascript'];

// The page has no login, so only this machine's own addresses may ask for it:
// a website that points its own name at 127.0.0.1 gets nothing.
const OPEN_TO_ALL = ['0.0.0.0', '::'].includes(CFG.host);
const HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', CFG.host]);
const allowedHost = req => OPEN_TO_ALL || HOSTS.has(String(req.headers.host || '').replace(/:\d+$/, ''));

const web = http.createServer(async (req, res) => {
  if (!allowedHost(req)) {
    const here = `http://${CFG.host}:${web.address().port}`;
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end(`This page only answers at its own address. Open ${here} instead.\n`);
    return;
  }
  if (req.method !== 'GET') { res.writeHead(405).end(); return; }
  if (!URL.canParse(req.url, 'http://x')) { res.writeHead(400).end(); return; }
  const { pathname } = new URL(req.url, 'http://x');
  const json = body => res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
  if (pathname === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    send(res, 'state', snapshot());
    send(res, 'messages', view.feed);
    pages.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); pages.delete(res); });
    return;
  }
  if (pathname === '/api/health') return json({ app: 'the-regulars', version: VERSION, server: watched.url });
  if (pathname === '/api/state') return json({ ...snapshot(), messages: view.feed.length });
  const f = FILES[pathname];
  if (!f) { res.writeHead(404).end('not found'); return; }
  try {
    const body = await readFile(path.join(PUBLIC, f[0]));
    res.writeHead(200, { 'content-type': f[1] + '; charset=utf-8', 'cache-control': 'no-store' }).end(body);
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
});

// Whether the page at `url` is this app, watching the same mentischat.
async function isThisApp(url) {
  try {
    const r = await (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) })).json();
    return r.app === 'the-regulars' && r.server === watched.url;
  } catch (_) { return false; }
}

function openPage(url) {
  if (!CFG.open) return;
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {}); // no browser here: the address is in the log
  child.unref();
}

const listen = port => new Promise((resolve, reject) => {
  web.once('error', reject);
  web.listen(port, CFG.host, () => { web.off('error', reject); resolve(web.address().port); });
});

function alreadyRunning(url) {
  log(`${CFG.title} is already watching ${watched.label} at ${url}`);
  openPage(url);
  process.exit(0);
}

async function start() {
  const pageHost = OPEN_TO_ALL ? '127.0.0.1' : CFG.host;
  // Started a second time for the same mentischat: show the page that is
  // already running.
  const copy = home.running;
  if (copy && await isThisApp(copy.url)) alreadyRunning(copy.url);
  let port = CFG.port;
  for (let tries = 0; ; tries++) {
    try { port = await listen(port); break; } catch (e) {
      if (e.code !== 'EADDRINUSE') { console.error(`Can't serve the page: ${e.message}`); process.exit(1); }
      if (await isThisApp(`http://${pageHost}:${port}`)) alreadyRunning(`http://${pageHost}:${port}`);
      port = tries < 20 ? port + 1 : 0; // another program has it: use the next one
    }
  }
  const url = `http://${pageHost}:${port}`;
  home.running = url;
  log(`${CFG.title} at ${url}, watching ${watched.label}`);
  openPage(url);
  await run();
}

async function shutDown() {
  if (stopping) return;
  stopping = true;
  saveLife();
  home.forgetRunning();
  if (current) await current.stop();
  process.exit(0);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, shutDown);
start();
