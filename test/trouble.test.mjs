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
