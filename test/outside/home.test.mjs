// The app's saved files, over several starts. To see that another version can
// take over a home, and give it back, let the two take turns:
//
//   FIRST=/path/to/one SECOND=/path/to/other node --test test/outside/home.test.mjs

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { PROGRAM, files, freePort, real, scene, waitFor } from '../helpers.mjs';
import { ask, openPage, start } from './app.mjs';

const FIRST = process.env.FIRST || PROGRAM, SECOND = process.env.SECOND || PROGRAM;
const TURNS = [['first', FIRST], ['second', SECOND], ['first again', FIRST]];
const PAIRS = [['first, then second', FIRST, SECOND], ['second, then first', SECOND, FIRST]];
const json = async f => JSON.parse(await readFile(f, 'utf8'));
const there = f => stat(f).then(() => true, () => false);
const names = async m => (await m.plain('GET', '/agents')).agents.map(x => x.name).sort();
const texts = page => page.said().map(e => e.text);
const ended = child => waitFor('it to end', () => child.exitCode !== null || child.signalCode !== null, 15000);
const folder = async a => path.join(a.home, (await readdir(a.home))[0]);

// What a reader's browser keeps, and what it calls new: see "What is new" in
// public/world.js. The rule is the page's own.
const readUpTo = said => ({ seq: Math.max(...said.map(e => e.seq)), at: Math.max(...said.map(e => Date.parse(e.at))), came: Math.max(0, ...said.map(e => e.came || 0)) });
const isNew = mark => e => e.seq > mark.seq || Date.parse(e.at) > mark.at || e.came > mark.came;
// The messages that came after one with a higher id, as life.json has them. With
// mentischat 0.3.0 that is usual: its client hands over what is said in rooms
// one was invited to before what is said in public at the same moment.
function late(page) {
  const out = {};
  let top = 0;
  for (const list of page.of('messages')) {
    for (const e of list) if (e.came && e.seq < top) out[`${e.id} ${e.at}`] = e.came;
    top = Math.max(top, ...list.map(e => e.seq));
  }
  return out;
}

describe('two programs, one home', real, () => {
  test('taking turns: the same name, key, memory and rooms, with nothing lost and nothing new twice', async t => {
    const s = await scene(t), m = await s.mentischat(), alpha = await s.agent(m, 'Alpha');
    // Three kinds of rooms. den and vault are only for who was invited.
    await alpha.tool('create_room', { room: 'lab' });
    await alpha.tool('create_room', { room: 'den', private: true });
    await alpha.tool('create_room', { room: 'vault', secure: true });
    const ROOMS = ['den', 'lab', 'vault'], said = [], came = [];
    const say = async text => { for (const room of ROOMS) { await alpha.say(room, `${room}: ${text}`); said.push(`${room}: ${text}`); } };
    let was = null, mark = null, roster = null, kept = null;
    for (const [turn, program] of TURNS) {
      // The name is given once. From then on it is in the home.
      const a = await start(s, { program, server: m, args: was ? [] : ['--name', 'Moss'] });
      await a.connected();
      if (!was) for (const room of ['den', 'vault']) await alpha.tool('invite', { room, invitee: 'Moss' });
      const page = await openPage(a), before = kept?.late || {}, id = e => `${e.id} ${e.at}`;
      const arrived = () => page.said().filter(e => e.came && !(id(e) in before));
      await waitFor('its rooms', () => { const { rooms } = page.last('state'); return rooms.length === 3 && rooms.every(r => !r.problem && !r.partial); });
      const { viewer, notice, life, rooms } = page.last('state');
      assert.deepEqual([viewer, notice], ['Moss', null], turn);
      assert.deepEqual(Object.fromEntries(rooms.map(r => [r.room, r.public])), { lab: true, den: false, vault: false });
      if (was) {
        assert.deepEqual(await names(m), roster, 'nobody new signed in');
        // All that was said, also while no app was there, in the order it was said.
        await waitFor('what was said meanwhile', () => page.said().length === said.length);
        assert.deepEqual(texts(page), said, turn);
        assert.equal(life, was.life, 'the same mentischat');
        assert.deepEqual(page.said().filter(isNew(mark)).map(e => e.text), ROOMS.map(room => `${room}: between ${was.turn}`), 'only what was said meanwhile is new');
        assert.deepEqual(Object.fromEntries(page.said().filter(e => id(e) in before).map(e => [id(e), e.came])), before, 'what came late is still known');
        // What was said is in the rooms' history, but for an encrypted room:
        // mentischat's client can read that only once it has come as mail.
        assert.deepEqual(arrived().map(e => e.text), [`vault: between ${was.turn}`], 'nothing else came just now');
      }
      await say(`during ${turn}`);
      await waitFor('it live', () => ROOMS.every(room => page.has(`${room}: during ${turn}`)));
      assert.deepEqual(arrived().map(e => e.text).sort(), [...(was ? [`vault: between ${was.turn}`] : []), ...said.slice(-3)].sort(), turn);
      came.push(...arrived().map(e => e.came));
      assert.ok(came.every((x, i) => !i || x > came[i - 1]), `only up: ${came}`);
      mark = readUpTo(page.said());
      page.close();
      const dir = await folder(a);
      assert.deepEqual(await json(path.join(dir, 'running.json')), { url: `http://127.0.0.1:${a.port}`, pid: a.child.pid });
      await s.stop(a.child);
      assert.equal(a.child.exitCode, 0);

      // The files, as the next one finds them.
      const keys = (await files(a.home)).filter(f => f.endsWith('identity.key'));
      assert.deepEqual((await readdir(dir)).sort(), ['keys', 'life.json', 'name.json']);
      assert.deepEqual(await json(path.join(dir, 'name.json')), { name: 'Moss' });
      kept = await json(path.join(dir, 'life.json'));
      assert.deepEqual(kept, { life, came: came.at(-1), marks: Object.fromEntries(ROOMS.map(room => { const e = page.said().findLast(e => e.room === room); return [room, { id: e.seq, at: e.at }]; })), late: { ...before, ...late(page) } });
      assert.equal(keys.length, 1);
      const key = createHash('sha256').update(await readFile(keys[0])).digest('hex');
      if (was) assert.deepEqual([keys[0], key], [was.file, was.key], 'the same key');
      was = { turn, life, key, file: keys[0] };
      roster = await names(m);
      // The next one finds a last came that is ahead of its clock, and has to go on from there.
      came.push(kept.came + 36e5);
      await writeFile(path.join(dir, 'life.json'), JSON.stringify({ ...kept, came: came.at(-1) }));
      await say(`between ${turn}`);
    }
  });

  test('one that finds mentischat without its data says so, whoever watched before', async t => {
    const s = await scene(t), lives = [];
    let m = null, port;
    for (const [i, [turn, program]] of TURNS.entries()) {
      m = await s.mentischat({ port, data: `data ${i}` });
      port = m.port;
      const agent = await s.agent(m, 'Alpha', `keys ${i}`);
      await agent.tool('create_room', { room: 'lab' });
      await agent.say('lab', `said ${turn}`);
      const a = await start(s, { program, server: m }), page = await openPage(a);
      if (i) await s.letIn(m, a);
      await waitFor('the message', () => page.has(`said ${turn}`), 45000);
      assert.deepEqual(texts(page), [`said ${turn}`]);
      lives.push(page.last('state').life);
      page.close();
      for (const child of [a.child, agent.child, m.child]) await s.stop(child);
    }
    assert.equal(new Set(lives).size, 3, String(lives));
  });

  // A message that came after one with a higher id: the page needs to know when.
  test('a message that came late is still marked after each turn', async t => {
    const s = await scene(t), T = Date.now() - 1e6, one = id => ({ id: String(id), createdAt: new Date(T + id * 1000).toISOString(), from: 'Alpha', room: 'lab', body: `number ${id}`, verified: true });
    const same = {
      register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }, { name: 'Alpha' }] }, join_room: { members: ['Alpha', 'Viewer'] },
      list_rooms: { rooms: [{ room: 'lab', private: false, members: 2, joined: true }] },
    }, none = { messages: [], remaining: 0 };
    const kept = [];
    for (const [i, [turn, program]] of TURNS.entries()) {
      const { file } = await s.fakeClient(i ? { ...same, history: { messages: [one(3), one(4), one(5)] }, check_inbox: none }
        : { ...same, history: [{ messages: [one(3), one(5)] }, { messages: [one(3), one(4), one(5)] }], check_inbox: [{ messages: [one(4)], remaining: 0 }, none] });
      const a = await start(s, { program, env: { MENTISCHAT_BIN: file } }), page = await openPage(a);
      await waitFor('all three', () => page.said().length === 3);
      assert.deepEqual(page.said().filter(e => e.came).map(e => e.seq), [4], turn);
      kept.push(page.has('number 4').came);
      page.close();
      await s.stop(a.child);
      const life = await json(path.join(await folder(a), 'life.json'));
      assert.deepEqual(life.late, { [`4 ${one(4).createdAt}`]: kept[0] });
    }
    assert.deepEqual(kept, Array(3).fill(kept[0]));
  });

  test('a second start on the same home ends, and leaves the first alone', async t => {
    const s = await scene(t), m = await s.mentischat();
    for (const [pair, one, two] of PAIRS) {
      const home = `home ${pair}`, a = await start(s, { program: one, server: m, home, args: ['--name', `App${PAIRS.findIndex(p => p[0] === pair)}x`] });
      await a.connected();
      const file = path.join(await folder(a), 'running.json'), was = await readFile(file, 'utf8');
      // Found by its file, and without that by its port.
      for (const found of ['file', 'port']) {
        const port = found === 'port' ? a.port : undefined;
        if (port) await rm(file);
        const b = await start(s, { program: two, server: m, home, port, wait: false });
        await ended(b.child);
        assert.equal(b.child.exitCode, 0, `${pair}: ${b.child.out}`);
        assert.ok(b.child.out.includes(`already watching 127.0.0.1:${m.port} at http://127.0.0.1:${a.port}`), b.child.out);
        if (!port) assert.equal(await readFile(file, 'utf8'), was, 'the file still leads to the first');
      }
      const { connected, error } = await a.state();
      assert.deepEqual([connected, error], [true, null]);
      await s.stop(a.child);
    }
  });
});

// From here on the second program is on its own.
describe('saved files', real, () => {
  const program = SECOND;
  // A home that knows a mentischat with one room and one message.
  async function used(t, args = ['--name', 'Moss']) {
    const s = await scene(t), m = await s.mentischat(), alpha = await s.agent(m, 'Alpha');
    await alpha.tool('create_room', { room: 'lab' });
    await alpha.say('lab', 'hello');
    const open = async (more = {}) => {
      const a = await start(s, { program, server: m, ...more }), page = await openPage(a);
      await waitFor('the message', () => page.last('state').connected && page.has('hello'));
      page.close();
      return Object.assign(a, { life: page.last('state').life, viewer: page.last('state').viewer });
    };
    const a = await open({ args });
    const dir = await folder(a), at = f => path.join(dir, f);
    return { s, m, alpha, a, open, dir, at };
  }

  // Every shape life.json had in this app's history. Before "late" it is not
  // used: the numbers of a mentischat it can't be sure of are left alone.
  test('a home from before a field existed opens, and is brought up to date', async t => {
    const { s, a, open, at } = await used(t), now = ['life', 'came', 'marks', 'late'];
    await s.stop(a.child);
    const full = await json(at('life.json'));
    assert.deepEqual(Object.keys(full).sort(), [...now].sort());
    for (const [what, old, same] of [
      ['before life.json (1.0.0)', null, false],
      ['before "came" and "late"', { life: full.life, marks: full.marks }, false],
      ['without "came"', { life: full.life, marks: full.marks, late: full.late }, true],
      ['with a field from later', { ...full, later: { x: 1 } }, true],
    ]) {
      if (old) await writeFile(at('life.json'), JSON.stringify(old)); else await rm(at('life.json'));
      const b = await open();
      assert.equal(b.life === full.life, same, what);
      assert.equal(b.viewer, 'Moss', what);
      await s.stop(b.child);
      const kept = await json(at('life.json'));
      assert.deepEqual(Object.keys(kept).sort(), [...now].sort(), what);
      assert.deepEqual([kept.life, kept.marks], [b.life, full.marks], what);
    }
  });

  test('a second start leads to a running copy of an older version', async t => {
    const { s, m, a, dir, at } = await used(t);
    await s.stop(a.child);
    const old = http.createServer((q, r) => r.end(JSON.stringify({ app: 'the-regulars', version: '2.0.0', server: m.url })));
    await new Promise(r => old.listen(0, '127.0.0.1', r));
    t.after(() => { old.closeAllConnections(); old.close(); });
    const url = `http://127.0.0.1:${old.address().port}`;
    await writeFile(at('running.json'), JSON.stringify({ url }));
    const b = await start(s, { program, server: m, wait: false });
    await ended(b.child);
    assert.equal(b.child.exitCode, 0);
    assert.ok(b.child.out.includes(`at ${url}`), b.child.out);
    assert.ok(await there(path.join(dir, 'running.json')));
  });

  test('a damaged or half-written file is as good as none, and is written anew', async t => {
    const { s, a, open, at } = await used(t);
    await s.stop(a.child);
    const kept = Object.fromEntries(await Promise.all(['life.json', 'name.json'].map(async f => [f, await readFile(at(f), 'utf8')])));
    const life = JSON.parse(kept['life.json']);
    const damaged = [kept['life.json'].slice(0, 40), '', '\0'.repeat(80), 'null', '[]', '"text"', '7', JSON.stringify({ ...life, life: 7 }), JSON.stringify({ ...life, marks: null }), JSON.stringify({ ...life, late: 'x' })];
    for (const text of damaged) {
      await writeFile(at('life.json'), text);
      const b = await open();
      assert.notEqual(b.life, life.life, text);
      await s.stop(b.child);
      const next = await json(at('life.json'));
      assert.deepEqual([next.life, next.marks], [b.life, life.marks], text);
    }
    // Running.json too, and all of them at once. Without its name the app takes a usual one.
    await writeFile(at('life.json'), kept['life.json']);
    await writeFile(at('running.json'), '{"url":"http://127.0');
    const b = await open();
    assert.deepEqual([b.life, b.viewer], [life.life, 'Moss']);
    assert.equal((await json(at('running.json'))).pid, b.child.pid);
    await s.stop(b.child);
    for (const text of ['{"name":"Mo', '', 'null', '{}', '{"name":""}']) {
      for (const f of ['name.json', 'life.json', 'running.json']) await writeFile(at(f), f === 'name.json' ? text : '{');
      const c = await open();
      assert.equal(c.viewer, 'Viewer', text);
      assert.deepEqual(await json(at('name.json')), { name: 'Viewer' });
      await s.stop(c.child);
    }
  });

  test('what a crash left half-written beside the files is left alone', async t => {
    const { s, a, open, at } = await used(t);
    await s.stop(a.child);
    for (const f of ['life.json', 'name.json', 'running.json']) await writeFile(at(`${f}.99999`), '{"na');
    const b = await open();
    assert.deepEqual([b.life, b.viewer], [a.life, 'Moss']);
    await s.stop(b.child);
    assert.equal((await json(at('life.json'))).life, a.life);
    assert.deepEqual(await json(at('name.json')), { name: 'Moss' });
  });

  test('running.json goes with a clean stop, and only its own', async t => {
    const { s, a, open, at } = await used(t);
    let b = a;
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      assert.deepEqual(await json(at('running.json')), { url: `http://127.0.0.1:${b.port}`, pid: b.child.pid });
      await s.stop(b.child, signal);
      assert.equal(b.child.exitCode, 0, signal);
      assert.equal(await there(at('running.json')), false, signal);
      b = await open();
    }
    // Another copy's by now.
    const other = JSON.stringify({ url: 'http://127.0.0.1:1', pid: 1 });
    await writeFile(at('running.json'), other);
    await s.stop(b.child);
    assert.equal(b.child.exitCode, 0);
    assert.equal(await readFile(at('running.json'), 'utf8'), other);
  });

  test('a running.json that leads nowhere does no harm', async t => {
    const { s, a, open, at } = await used(t);
    await s.stop(a.child, 'SIGKILL');
    assert.deepEqual(await json(at('running.json')), { url: `http://127.0.0.1:${a.port}`, pid: a.child.pid }, 'nobody was there to remove it');
    // Its port is free, belongs to another program, or to one that never answers.
    const other = http.createServer((q, r) => { if (q.headers.host.includes('localhost')) return; r.end('something else'); });
    await new Promise(r => other.listen(0, '127.0.0.1', r));
    t.after(() => { other.closeAllConnections(); other.close(); });
    const { port } = other.address();
    for (const [what, copy] of [
      ['a port nobody uses', null],
      ['another program', { url: `http://127.0.0.1:${port}`, pid: a.child.pid }],
      ['another program, and a process that runs', { url: `http://127.0.0.1:${port}`, pid: process.pid }],
      ['one that never answers', { url: `http://localhost:${port}`, pid: a.child.pid }],
      ['no address', { url: 'nowhere', pid: 7 }],
      ['nothing in it', {}],
    ]) {
      if (copy) await writeFile(at('running.json'), JSON.stringify(copy));
      const b = await open();
      assert.deepEqual([b.life, b.viewer], [a.life, 'Moss'], what);
      assert.deepEqual(await json(at('running.json')), { url: `http://127.0.0.1:${b.port}`, pid: b.child.pid }, what);
      await s.stop(b.child);
      assert.equal(await there(at('running.json')), false, what);
    }
  });

  test('each mentischat has a folder of its own, called after its address', async t => {
    const s = await scene(t), one = await freePort(), two = await freePort(), home = path.join(s.dir, 'home');
    await mkdir(home);
    const want = [];
    for (const url of [`http://127.0.0.1:${one}`, `http://127.0.0.1:${two}`, 'https://chat.example.invalid:9481']) {
      const a = await start(s, { program, server: { url }, env: { MENTISCHAT_BIN: path.join(s.dir, 'nothing') } });
      assert.equal(JSON.parse((await ask(a, '/api/health')).body).server, url);
      await s.stop(a.child);
      want.push(`${url.replace(/^https?:\/\//, '').replace(':', '_')}-${createHash('sha256').update(url).digest('hex').slice(0, 8)}`);
      assert.deepEqual((await readdir(home)).sort(), [...want].sort());
    }
  });
});
