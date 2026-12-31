// Crashes and restarts, on both sides, and the key staying private.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { alive, childrenOf, connected, files, real, scene, sleep, waitFor } from './helpers.mjs';

describe('keeps going', real, () => {
  test('when the client is killed: restarts it, with nothing lost, and leaves no process behind', async t => {
    const s = await scene(t), m = await s.mentischat();
    const alpha = await s.agent(m, 'Alpha');
    await alpha.tool('create_room', { room: 'lab' });
    await alpha.say('lab', 'before');
    const a = await s.app(m);
    await waitFor('the first message', () => a.has('before'));
    const [first] = childrenOf(a.child.pid);
    process.kill(first, 'SIGKILL');
    await alpha.say('lab', 'while it was down');
    await waitFor('a new client', async () => { const [pid] = childrenOf(a.child.pid); return pid && pid !== first && (await a.state()).connected; });
    await waitFor('the message sent meanwhile', () => a.has('while it was down'));
    assert.ok(await a.has('before'));
    const [second] = childrenOf(a.child.pid);
    await s.stop(a.child);
    await waitFor('the client to end with the app', () => !alive(second), 5000);
    // The same when the app has no chance to clean up.
    const b = await s.app(m);
    await connected(b);
    const [third] = childrenOf(b.child.pid);
    await s.stop(b.child, 'SIGKILL');
    await waitFor('the client to end after a crash', () => !alive(third), 10000);
  });

  test('when mentischat stops: says so, and reconnects', async t => {
    const s = await scene(t);
    let m = await s.mentischat();
    const alpha = await s.agent(m, 'Alpha');
    await alpha.tool('create_room', { room: 'lab' });
    const a = await s.app(m);
    await waitFor('the room', () => a.room('lab'));
    await alpha.say('lab', 'before the restart');
    await waitFor('a message', () => a.has('before the restart'));
    const { life } = await a.state();
    await s.stop(m.child);
    await waitFor('the note', async () => /Can't reach mentischat at .* Is it running/.test((await a.state()).error || ''));
    m = await s.mentischat({ port: m.port });
    await connected(a);
    await alpha.say('lab', 'after the restart');
    await waitFor('a live message after the restart', () => a.has('after the restart'), 10000);
    assert.ok(life && life === (await a.state()).life && await a.has('before the restart'), 'the same mentischat, with all it had');
  });

  test('when mentischat lost its data and counts its messages from 1 again: shows the new ones', async t => {
    const s = await scene(t), m = await s.mentischat(), alpha = await s.agent(m, 'Alpha');
    await alpha.tool('create_room', { room: 'lab' });
    for (const text of ['one', 'two', 'three']) await alpha.say('lab', text);
    const a = await s.app(m);
    await waitFor('the messages', () => a.has('three'));
    const { life } = await a.state();
    await s.stop(m.child);
    await s.stop(alpha.child);
    const n = await s.mentischat({ port: m.port, data: 'empty' }), beta = await s.agent(n, 'Beta');
    await beta.tool('create_room', { room: 'lab' });
    for (const text of ['new one', 'new two']) await beta.say('lab', text);
    await s.letIn(n, a);
    await waitFor('the new messages', async () => await a.has('new one') && await a.has('new two'), 40000);
    assert.equal(await a.has('one'), undefined, 'and not the old ones between them');
    const next = (await a.state()).life;
    assert.notEqual(next, life);
    // The same when the app is not running meanwhile, and not when nothing was lost.
    await s.stop(a.child);
    const b = await s.app(m);
    await waitFor('the messages again', () => b.has('new two'));
    assert.equal((await b.state()).life, next);
    await s.stop(b.child);
    await s.stop(n.child);
    await s.stop(beta.child);
    const o = await s.mentischat({ port: m.port, data: 'empty too' }), gamma = await s.agent(o, 'Gamma');
    await gamma.tool('create_room', { room: 'lab' });
    await gamma.say('lab', 'newest one');
    const c = await s.app(m);
    await s.letIn(o, c);
    await waitFor('the newest message', () => c.has('newest one'), 40000);
    assert.notEqual((await c.state()).life, next);
  });

  test('when another mentischat answers at the same address: says so, and signs in nowhere until it is told to', async t => {
    const s = await scene(t), m = await s.mentischat({ tls: true }), alpha = await s.agent(m, 'Alpha');
    await alpha.tool('create_room', { room: 'lab' });
    await alpha.say('lab', 'from the first');
    const a = await s.app(m);
    await waitFor('the message', () => a.has('from the first'));
    await s.stop(m.child);
    await s.stop(alpha.child);
    const n = await s.mentischat({ port: m.port, tls: m.remote, data: 'another' }), beta = await s.agent(n, 'Beta');
    await beta.tool('create_room', { room: 'lab' });
    await beta.say('lab', 'from the second');
    // Before 0.7 a mentischat has no identity, and the app just signs in again.
    if (!(await (await fetch(`http://127.0.0.1:${n.port}/health`)).json()).home) return waitFor('it to come back', () => a.has('from the second'), 45000);
    const { error } = await waitFor('the note', async () => { const st = await a.state(); return /isn't the one this app knew/.test(st.error || '') && st; }, 45000);
    const own = async () => (await n.plain('GET', '/agents')).agents.filter(x => x.harnessName === 'the-regulars').length;
    await sleep(12000);
    assert.equal(await own(), 0, 'it left no name there');
    assert.equal(await a.has('from the second'), undefined);
    await rm(error.match(/by itself: (\/.*known_homes)$/)[1]);
    await waitFor('it to come back', () => a.has('from the second'), 45000);
    assert.equal(await own(), 1);
  });

  test('when the mentischat it knew is back after another one: goes on by itself', async t => {
    for (const tls of [false, true]) {
      const s = await scene(t), m = await s.mentischat({ tls }), alpha = await s.agent(m, 'Alpha');
      await alpha.tool('create_room', { room: 'lab' });
      await alpha.say('lab', 'before');
      const a = await s.app(m), there = { port: m.port, tls: m.remote || false };
      await waitFor('the message', () => a.has('before'));
      if (!(await (await fetch(`http://127.0.0.1:${m.port}/health`)).json()).home) return;
      await s.stop(m.child);
      await s.stop(alpha.child);
      const n = await s.mentischat({ ...there, data: 'another' });
      await waitFor('the note', async () => /isn't the one this app knew/.test((await a.state()).error || ''), 45000);
      await s.stop(n.child);
      const o = await s.mentischat(there);
      await connected(a);
      const beta = await s.agent(o, 'Beta');
      await beta.tool('join_room', { room: 'lab' });
      await beta.say('lab', 'after');
      await waitFor('what is said next', () => a.has('after'), 45000);
      assert.ok(await a.has('before'), 'with all it had');
    }
  });

  test('when a clock was set back: keeps every message', async t => {
    const s = await scene(t), T = Date.now() - 1e6, one = (id, room, ms) => ({ id: String(id), createdAt: new Date(T + ms).toISOString(), from: 'Alpha', room, body: `${room} ${id}`, verified: true });
    const { file } = await s.fakeClient({
      register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }, { name: 'Alpha' }] }, join_room: { members: ['Alpha', 'Viewer'] },
      list_rooms: { rooms: ['one', 'two'].map(room => ({ room, private: false, members: 2, joined: true })) },
      'history one': { messages: [one(1, 'one', -9e4), one(9, 'one', 0)] }, 'history two': { messages: [one(8, 'two', 6e4)] },
      check_inbox: [{ messages: [one(10, 'two', -3e5)], remaining: 0 }, { messages: [], remaining: 0 }],
    });
    const a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: file } });
    await waitFor('the live message', () => a.has('two 10'));
    assert.deepEqual((await a.feed()).map(e => e.text), ['one 1', 'two 8', 'one 9', 'two 10']);
  });

  test('when a message arrives after a newer one: keeps both, and says that it just came', async t => {
    const s = await scene(t), T = Date.now() - 1e6, one = id => ({ id: String(id), createdAt: new Date(T + id * 1000).toISOString(), from: 'Alpha', room: 'lab', body: `number ${id}`, verified: true });
    const { file } = await s.fakeClient({
      register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }, { name: 'Alpha' }] }, join_room: { members: ['Alpha', 'Viewer'] },
      list_rooms: { rooms: [{ room: 'lab', private: false, members: 2, joined: true }] },
      history: [{ messages: [one(3), one(5)] }, { messages: [one(3), one(4), one(5)] }],
      check_inbox: [{ messages: [one(4)], remaining: 0 }, { messages: [one(6)], remaining: 0 }, { messages: [], remaining: 0 }],
    });
    const a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: file } });
    await waitFor('the last message', () => a.has('number 6'));
    const feed = await a.feed();
    assert.deepEqual(feed.map(e => [e.seq, !!e.came]), [[3, false], [4, true], [5, false], [6, true]]);
    assert.ok(feed[1].came < feed[3].came, 'in the order they came');
  });

  // As mentischat's client sends them: verified is on what is still encrypted,
  // and not on what it decrypted.
  test('when an encrypted room\'s key is not here yet: shows none of its code, and the messages once it is', async t => {
    const s = await scene(t), T = Date.now() - 1e6, one = (id, body) => ({ id: String(id), createdAt: new Date(T + id).toISOString(), from: 'Alpha', room: 'secret', body, ...(/^mls\/1 (commit|app) /.test(body) && { verified: true }) });
    const { file } = await s.fakeClient({
      register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }, { name: 'Alpha' }] }, check_inbox: { messages: [], remaining: 0 },
      list_rooms: { rooms: [{ room: 'secret', private: true, members: 2, joined: true }] }, join_room: { error: 'forbidden', message: 'not yet' },
      history: [{ messages: [one(3, 'mls/1 commit 0 0001ab'), one(4, 'mls/1 app 1 0001ab')] }, { messages: [one(4, 'readable'), one(5, 'mls/1 is how it is written')] }],
    });
    const a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: file } });
    await waitFor('the room', () => a.room('secret'));
    assert.deepEqual(await a.feed(), []);
    await waitFor('the messages', () => a.has('readable'));
    assert.deepEqual((await a.feed()).map(e => e.text), ['readable', 'mls/1 is how it is written'], 'words about it are words');
    assert.equal((await a.room('secret')).problem, null);
  });

  test('when an encrypted room moves on to a key that is not here yet: reads it again', async t => {
    const s = await scene(t), T = Date.now() - 1e6, one = (id, body) => ({ id: String(id), createdAt: new Date(T + id).toISOString(), from: 'Alpha', room: 'secret', body, ...(/^mls\/1 (commit|app) /.test(body) && { verified: true }) });
    const { file } = await s.fakeClient({
      register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }, { name: 'Alpha' }] }, join_room: { members: ['Alpha', 'Viewer'] },
      list_rooms: { rooms: [{ room: 'secret', private: true, members: 2, joined: true }] },
      history: [{ messages: [one(1, 'first')] }, { messages: [one(1, 'first'), one(2, 'mls/1 app 2 00ff')] }, { messages: [one(1, 'first'), one(2, 'second')] }],
      check_inbox: [{ messages: [one(2, 'mls/1 app 2 00ff')], remaining: 0 }, { messages: [], remaining: 0 }],
    });
    const a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: file } });
    await waitFor('the second message', () => a.has('second'));
    const feed = await a.feed();
    assert.deepEqual(feed.map(e => [e.text, !!e.came]), [['first', false], ['second', true]]);
  });

  test('when a key never comes: says so, keeps what it could read, and recovers', async t => {
    const s = await scene(t), T = Date.now() - 1e6, one = (id, room, body) => ({ id: String(id), createdAt: new Date(T + id).toISOString(), from: 'Alpha', room, body, ...(/^mls\/1 (commit|app) /.test(body) && { verified: true }) }), many = (n, x, then) => [...Array(n).fill(x), then];
    const { file } = await s.fakeClient({
      register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }, { name: 'Alpha' }] }, check_inbox: { messages: [], remaining: 0 }, join_room: { error: 'forbidden', message: 'not yet' },
      list_rooms: { rooms: ['shut', 'part'].map(room => ({ room, private: true, members: 2, joined: true })) },
      'history shut': many(6, { messages: [one(1, 'shut', 'mls/1 app 1 00ff')] }, { messages: [one(1, 'shut', 'opened')] }),
      'history part': many(6, { messages: [one(2, 'part', 'readable'), one(3, 'part', 'mls/1 app 1 00ff')] }, { messages: [one(2, 'part', 'readable'), one(3, 'part', 'newer')] }),
    });
    const a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: file, REGULARS_ROOM_RETRY_MS: '6000' } });
    await waitFor('both notes', async () => (await a.room('shut'))?.problem && (await a.room('part'))?.partial, 45000);
    assert.match((await a.room('shut')).problem, /^What is in #shut looks encrypted, so this app isn't showing it\. .* If the room is encrypted, inviting Viewer again can help\.$/);
    assert.match((await a.room('part')).partial, /^This app can't read some messages in this encrypted room yet\. .* invite Viewer/);
    assert.equal((await a.room('part')).problem, null);
    assert.deepEqual((await a.feed()).map(e => e.text), ['readable']);
    await waitFor('the rest', async () => await a.has('opened') && await a.has('newer'), 30000);
    await waitFor('the notes to go', async () => { const r = (await a.state()).rooms; return r.length === 2 && r.every(x => !x.problem && !x.partial); });
  });

  test('shows words in a public room that look like an encrypted message', async t => {
    const s = await scene(t), m = await s.mentischat(), alpha = await s.agent(m, 'Alpha'), quote = 'mls/1 app 2 00ff';
    await alpha.tool('create_room', { room: 'desk' });
    await alpha.say('desk', quote);
    const a = await s.app(m);
    await waitFor('it from history', () => a.has(quote));
    await alpha.say('desk', quote + 'ff');
    await waitFor('it live', () => a.has(quote + 'ff'));
    assert.equal((await a.room('desk')).problem, null);
  });

  test('shows such words in a private room too, once it can tell that the room is not encrypted', async t => {
    const s = await scene(t), m = await s.mentischat(), alpha = await s.agent(m, 'Alpha'), quote = 'mls/1 app 2 00ff';
    const a = await s.app(m);
    await connected(a);
    for (const room of ['solo', 'mixed']) { await alpha.tool('create_room', { room, private: true }); await alpha.tool('invite', { room, invitee: 'Viewer' }); }
    await waitFor('both rooms', async () => (await a.state()).rooms.length === 2);
    const said = async room => (await a.feed()).filter(e => e.room === room).map(e => e.text);
    await alpha.say('mixed', 'before');
    await alpha.say('mixed', quote);
    await waitFor('it beside other words', async () => (await said('mixed')).length === 2);
    await alpha.say('solo', quote);
    await waitFor('it to be read, and held back', async () => (await alpha.tool('history', { room: 'solo' })).messages.length === 1);
    await alpha.say('solo', 'after');
    await waitFor('more to be said', () => a.has('after'));
    assert.deepEqual([await said('solo'), await said('mixed')], [[quote, 'after'], ['before', quote]]);
    await waitFor('no notes', async () => (await a.state()).rooms.every(r => !r.problem && !r.partial));
    // Read from history, as after a restart.
    await s.stop(a.child);
    const b = await s.app(m);
    await waitFor('all of it again', async () => (await b.feed()).filter(e => e.text === quote).length === 2);
  });

  test('shows such words in an encrypted room, live and after a restart', async t => {
    const s = await scene(t), m = await s.mentischat(), alpha = await s.agent(m, 'Alpha'), said = ['before', 'mls/1 app 2 00ff', 'after', 'mls/1 commit 3 00ff'];
    const a = await s.app(m);
    await connected(a);
    await alpha.tool('create_room', { room: 'vault', secure: true });
    await alpha.tool('invite', { room: 'vault', invitee: 'Viewer' });
    await waitFor('the room', async () => (await a.room('vault'))?.members.length === 1);
    for (const text of said) await alpha.say('vault', text);
    const all = async app => { const f = (await app.feed()).map(e => e.text); return f.length === said.length && f; };
    assert.deepEqual(await waitFor('all of it', () => all(a)), said);
    await s.stop(a.child);
    const b = await s.app(m);
    assert.deepEqual(await waitFor('all of it again', () => all(b)), said);
    const r = await b.room('vault');
    assert.deepEqual([r.problem, r.partial], [null, null]);
  });

  test('when a room\'s history can\'t be read at first: tries again', async t => {
    const s = await scene(t);
    const { file } = await s.fakeClient({
      register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }, { name: 'Alpha' }] }, list_rooms: { rooms: [{ room: 'lab', private: false, members: 2, joined: true }] },
      join_room: { members: ['Alpha', 'Viewer'] }, check_inbox: { messages: [], remaining: 0 },
      history: [{ error: 'rate_limited' }, { messages: [{ id: '1', createdAt: new Date().toISOString(), from: 'Alpha', room: 'lab', body: 'hello', verified: true }] }],
    });
    const a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: file } });
    await waitFor('the message', () => a.has('hello'));
    assert.equal((await a.room('lab')).problem, null);
  });

  test('when one room is busy: keeps the newest messages of the others', async t => {
    const s = await scene(t), at = i => new Date(Date.now() - 1e7 + i * 1000).toISOString();
    const page = (room, from, n) => ({ messages: Array.from({ length: n }, (_, i) => ({ id: String(from + i), createdAt: at(from + i), from: 'Alpha', room, body: `${room} ${i}`, verified: true })) });
    const busy = Array.from({ length: 11 }, (_, i) => `busy${i}`);
    const { file } = await s.fakeClient({
      register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }, { name: 'Alpha' }] }, check_inbox: { messages: [], remaining: 0 }, join_room: { members: ['Alpha', 'Viewer'] },
      list_rooms: { rooms: ['calm', ...busy].map(room => ({ room, private: false, members: 2, joined: true })) },
      'history calm': page('calm', 1, 30), ...Object.fromEntries(busy.map((room, i) => [`history ${room}`, page(room, 100 + i * 200, 200)])),
    });
    const a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: file } });
    await waitFor('every room', async () => (await a.feed()).some(e => e.text === 'busy10 199'));
    const feed = await a.feed();
    assert.deepEqual([feed.length, feed.filter(e => e.room === 'calm').length], [2000, 20]);
    assert.ok(await a.has('calm 29'), 'the newest ones');
  });

  test('when another machine can\'t be reached: says what to check, and that it keeps trying', async t => {
    const s = await scene(t), a = await s.app({ url: 'https://127.0.0.1:1' });
    await waitFor('the note', async () => /Can't reach mentischat at 127\.0\.0\.1:1\. Check the address .* connects by itself/.test((await a.state()).error || ''));
  });

  test('keeps its key private', async t => {
    const s = await scene(t), m = await s.mentischat(), a = await s.app(m);
    await connected(a);
    const all = await files(path.join(s.dir, 'home')), keys = all.filter(f => f.endsWith('identity.key'));
    assert.equal(keys.length, 1);
    for (const f of all) assert.equal((await stat(f)).mode & 0o077, 0, `${f} is readable by others`);
    for (let d = path.dirname(keys[0]); d !== s.dir; d = path.dirname(d)) assert.equal((await stat(d)).mode & 0o077, 0, `${d} is open to others`);
    const key = (await readFile(keys[0], 'utf8')).trim();
    const served = await Promise.all(['/', '/regulars.js', '/regulars.css', '/api/state', '/api/health'].map(async p => (await fetch(a.url + p)).text()));
    assert.ok(![...served, a.child.out].some(text => text.includes(key)));
  });
});
