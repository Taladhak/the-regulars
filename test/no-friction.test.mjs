// Starting without help: names, second copies, busy ports, a missing program.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { rm, stat, symlink } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { BIN, connected, files, real, scene, sleep, waitFor } from './helpers.mjs';

// Since 0.5.0 the server registers its own agent, Operator.
const names = agents => agents.map(x => x.name).filter(n => n !== 'Operator').sort();

describe('without help', real, () => {
  test('picks a free name when Viewer is another agent, and leaves that agent alone', async t => {
    const s = await scene(t), m = await s.mentischat({ unsigned: true });
    const before = await m.plain('POST', '/agents', { agent: 'Viewer', description: 'somebody else' });
    assert.ok(before.created);
    const a = await s.app(m);
    await connected(a);
    assert.equal((await a.state()).viewer, 'Regulars');
    await s.stop(a.child);
    const b = await s.app(m);
    await connected(b);
    assert.equal((await b.state()).viewer, 'Regulars', 'keeps its name after a restart');
    const { agents } = await m.plain('GET', '/agents');
    assert.deepEqual(names(agents), ['Regulars', 'Viewer']);
    assert.equal(agents.find(x => x.name === 'Viewer').description, 'somebody else');
  });

  test('takes one new name when its key is lost, says so, and keeps it', async t => {
    const s = await scene(t), m = await s.mentischat();
    let a = await s.app(m);
    await connected(a);
    await s.stop(a.child);
    for (const f of await files(path.join(s.dir, 'home'))) if (f.endsWith('identity.key')) await rm(path.dirname(f), { recursive: true });
    a = await s.app(m);
    await connected(a);
    const st = await a.state();
    assert.equal(st.viewer, 'Regulars');
    assert.match(st.notice, /Private rooms that let Viewer in need to invite Regulars/);
    for (let i = 0; i < 2; i++) { await s.stop(a.child); a = await s.app(m); await connected(a); }
    assert.equal((await a.state()).notice, null);
    assert.deepEqual(names((await m.plain('GET', '/agents')).agents), ['Regulars', 'Viewer'], 'no more names pile up');
  });

  test('started twice: the second start points to the running page and ends', async t => {
    const s = await scene(t), m = await s.mentischat(), a = await s.app(m);
    await connected(a);
    const b = await s.app(m, { wait: false });
    await waitFor('the second start to end', () => b.child.exitCode !== null);
    assert.equal(b.child.exitCode, 0);
    assert.ok(b.child.out.includes(`already watching 127.0.0.1:${m.port} at ${a.url}`), b.child.out);
    assert.equal((await a.state()).connected, true);
    // Another mentischat is another page, on the next port.
    const m2 = await s.mentischat({ data: 'daemon2' }), c = await s.app(m2, { port: a.port, wait: false });
    const url = await waitFor('the other page', () => (c.child.out.match(/The Regulars at (\S+),/) || [])[1]);
    assert.notEqual(url, a.url);
    assert.equal((await (await fetch(`${url}/api/health`)).json()).server, m2.url);
  });

  test('started twice: a page that hides folder paths is never one that shows them', async t => {
    const s = await scene(t), m = await s.mentischat(), missing = path.join(s.dir, 'zq-parent', 'nothing');
    const again = async (home, port, env) => {
      const b = await s.app(m, { home, port, env, wait: false });
      await waitFor('the second start to end', () => b.child.exitCode !== null);
      return [b.child.exitCode, b.child.out];
    };
    // 127.1 reaches only this computer, and isn't one of the names the app knows for it.
    const shows = async a => (await (await fetch(`${a.url}/api/state`)).text()).includes('zq-parent');
    const own = { MENTISCHAT_BIN: missing }, shared = { ...own, REGULARS_HOST: '127.1' };
    const a = await s.app(m, { home: 'own', env: own });
    await waitFor('the trouble', async () => (await a.state()).error);
    assert.equal(await shows(a), true);
    const [code, out] = await again('own', undefined, shared);
    assert.equal(code, 1, out);
    assert.ok(out.includes('already running at ') && out.includes('but its page may show where files are on this computer') && out.includes('Stop that one first'), out);
    // The same as the first: found by its file, and on another home by its port.
    for (const [home, port] of [['own', undefined], ['other', a.port]]) {
      const [same, said] = await again(home, port, own);
      assert.equal(same, 0, said);
      assert.ok(said.includes('already watching'), said);
    }
    // One from before it could say.
    const old = http.createServer((q, r) => r.end(JSON.stringify({ app: 'the-regulars', version: '2.0.0', server: m.url })));
    await new Promise(r => old.listen(0, '127.0.0.1', r));
    t.after(() => { old.closeAllConnections(); old.close(); });
    assert.equal((await again('old', old.address().port, own))[0], 0);
  });

  test('uses the next port when another program has the usual one', async t => {
    const s = await scene(t), m = await s.mentischat();
    const other = http.createServer((q, r) => r.end('something else'));
    await new Promise(r => other.listen(0, '127.0.0.1', r));
    t.after(() => other.close());
    const a = await s.app(m, { port: other.address().port, wait: false });
    const url = await waitFor('the page', () => (a.child.out.match(/The Regulars at (\S+),/) || [])[1]);
    await waitFor('it to connect', async () => (await (await fetch(`${url}/api/state`)).json()).connected);
  });

  test('says how to install mentischat when it is missing, and connects once it is there', async t => {
    const s = await scene(t), m = await s.mentischat(), place = path.join(s.dir, '.local/bin/mentischat');
    // A home and PATH without mentischat. /opt/homebrew and /usr/local are looked at too.
    const env = { HOME: s.dir, PATH: '/usr/bin:/bin', MENTISCHAT_BIN: '' };
    const a = await s.app(m, { env });
    const st = await waitFor('the note', async () => { const x = await a.state(); return x.error && x; });
    if (st.install === null) return t.skip('mentischat is installed in a system folder');
    assert.match(st.error, /isn't installed on this machine/);
    assert.equal(st.install, 'cargo install mentischat');
    await s.run('mkdir', ['-p', path.dirname(place)]);
    await waitFor('the folder', () => stat(path.dirname(place)));
    await symlink(path.resolve(BIN), place);
    await connected(a);
    assert.equal((await a.state()).error, null);
  });

  test('explains a room nobody can join, on the page and on the room, after one plain try', async t => {
    const s = await scene(t);
    let m = await s.mentischat({ unsigned: true });
    await m.plain('POST', '/agents', { agent: 'Alpha' });
    await m.plain('POST', '/rooms', { agent: 'Alpha', room: 'old' });
    await sleep(500);
    await s.stop(m.child);
    m = await s.mentischat({ port: m.port });
    // Count the plain joins on the way to mentischat.
    let joins = 0;
    const { file } = await s.fakeClient({
      register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }] }, check_inbox: { messages: [], remaining: 0 },
      list_rooms: { rooms: [{ room: 'old', private: false, members: 1, joined: false }] }, join_room: { error: 'room_not_found' },
    });
    const counter = http.createServer((q, r) => { joins++; q.resume(); r.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"signature_required"}'); });
    await new Promise(r => counter.listen(0, '127.0.0.1', r));
    t.after(() => counter.close());
    const [a, b] = [await s.app(m), await s.app({ url: `http://127.0.0.1:${counter.address().port}` }, { home: 'home2', env: { MENTISCHAT_BIN: file, REGULARS_ROOM_RETRY_MS: '1' } })];
    for (const x of [a, b]) {
      const old = await waitFor('the room\'s problem', async () => { const r = await x.room('old'); return r && r.problem && r; });
      assert.match(old.problem, /before this mentischat required signatures.*signature_required/);
    }
    await sleep(9000); // two more rounds
    assert.equal(joins, 1);
    assert.match((await b.room('old')).problem, /signature_required/, 'the reason stays');
  });

  test('shows when another program reads as the same name, and recovers', async t => {
    const s = await scene(t), m = await s.mentischat({ unsigned: true });
    let a = await s.app(m);
    await m.plain('POST', '/agents', { agent: 'Alpha' });
    await m.plain('POST', '/rooms', { agent: 'Alpha', room: 'lab' });
    await waitFor('the room', () => a.room('lab'));
    await connected(a);
    const open = () => new Promise(ok => {
      const w = new WebSocket(`ws://127.0.0.1:${m.port}/ws?agent=Viewer&session=another-program`);
      w.onopen = () => ok(w);
      w.onerror = () => ok(null);
    });
    let ws = await open();
    if (!ws) {
      // Newer servers refuse a newcomer for a few seconds, so nothing is missed.
      await m.plain('POST', '/messages', { from: 'Alpha', room: 'lab', body: 'sent while refused' });
      await waitFor('the message', () => a.has('sent while refused'), 5000);
      assert.equal((await a.state()).error, null);
      // The other program can still be there first.
      await s.stop(a.child);
      ws = await waitFor('the other program to get in', open, 30000);
      a = await s.app(m);
    }
    // On a slow computer the app can come after those seconds and take the name
    // over. Then the other program connects again, as a real one would.
    const st = await waitFor('the note', async () => {
      if (ws.readyState > 1) ws = await open() || ws;
      const x = await a.state();
      return x.error && x;
    });
    assert.match(st.error, /Another program is connected to mentischat as Viewer/);
    assert.equal(st.connected, false);
    await m.plain('POST', '/messages', { from: 'Alpha', room: 'lab', body: 'sent while shared' });
    await sleep(500);
    ws.close();
    await waitFor('the app to recover', async () => (await a.state()).connected, 75000);
    await waitFor('the message sent meanwhile', () => a.has('sent while shared'), 5000);
  });
});
