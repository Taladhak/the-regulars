// Crashes and restarts, on both sides, and the key staying private.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { alive, childrenOf, connected, files, real, scene, waitFor } from './helpers.mjs';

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
    await s.stop(m.child);
    await waitFor('the note', async () => /Can't reach mentischat at .* Is it running/.test((await a.state()).error || ''));
    m = await s.mentischat({ port: m.port });
    await connected(a);
    await alpha.say('lab', 'after the restart');
    await waitFor('a live message after the restart', () => a.has('after the restart'), 10000);
  });

  test('when mentischat lost its data and counts its messages from 1 again: shows the new ones', async t => {
    const s = await scene(t), m = await s.mentischat(), alpha = await s.agent(m, 'Alpha');
    await alpha.tool('create_room', { room: 'lab' });
    for (const text of ['one', 'two', 'three']) await alpha.say('lab', text);
    const a = await s.app(m);
    await waitFor('the messages', () => a.has('three'));
    await s.stop(m.child);
    await s.stop(alpha.child);
    const n = await s.mentischat({ port: m.port, data: 'empty' }), beta = await s.agent(n, 'Beta');
    await beta.tool('create_room', { room: 'lab' });
    for (const text of ['new one', 'new two']) await beta.say('lab', text);
    await waitFor('the new messages', async () => await a.has('new one') && await a.has('new two'), 40000);
    assert.equal(await a.has('one'), undefined, 'and not the old ones between them');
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
