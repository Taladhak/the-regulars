// Every kind of mentischat: signed, unsigned, mixed, remote, encrypted, private.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { LONG, connected, real, scene, sleep, waitFor } from './helpers.mjs';

describe('works with', real, () => {
  test('a signed server: members, earlier and live messages, all verified', async t => {
    const s = await scene(t), m = await s.mentischat();
    const alpha = await s.agent(m, 'Alpha'), beta = await s.agent(m, 'Beta');
    await alpha.tool('create_room', { room: 'lab' });
    await beta.tool('join_room', { room: 'lab' });
    await alpha.say('lab', LONG);
    const a = await s.app(m);
    const lab = await waitFor('the room with its members', async () => { const r = await a.room('lab'); return r && r.members.length === 2 && r; });
    assert.deepEqual(lab.members.map(x => x.agent).sort(), ['Alpha', 'Beta']);
    const st = await a.state();
    assert.equal(st.viewer, 'Viewer');
    assert.ok(!st.agents.some(x => x.name === 'Viewer'), 'the app does not draw itself');
    assert.equal((await waitFor('the earlier message, whole', () => a.has(LONG))).verified, true);
    await beta.say('lab', 'live one');
    assert.equal((await waitFor('the live message', () => a.has('live one'), 3000)).from, 'Beta');
    // Mail to the app itself is not shown.
    await alpha.tool('send_message', { from: 'Alpha', to: 'Viewer', body: 'just for the app' });
    await beta.say('lab', 'after the direct one');
    await waitFor('the next room message', () => a.has('after the direct one'), 5000);
    assert.ok((await a.feed()).every(e => e.room), 'only room messages');
    // Nothing from the app, in the room or directly.
    const said = [...(await alpha.tool('history', { room: 'lab' })).messages, ...(await alpha.tool('history', { with: 'Viewer' })).messages];
    assert.ok(!said.some(x => x.from === 'Viewer'));
  });

  test('an unsigned server: joins plain rooms and says the messages are not verified', async t => {
    const s = await scene(t), m = await s.mentischat({ unsigned: true });
    await m.plain('POST', '/agents', { agent: 'Alpha' });
    await m.plain('POST', '/rooms', { agent: 'Alpha', room: 'lab' });
    await m.plain('POST', '/messages', { from: 'Alpha', room: 'lab', body: LONG });
    const a = await s.app(m);
    assert.equal((await waitFor('the earlier message', () => a.has(LONG))).verified, false);
    await m.plain('POST', '/messages', { from: 'Alpha', room: 'lab', body: 'live one' });
    await waitFor('the live message', () => a.has('live one'), 3000);
    await s.stop(a.child);
    const b = await s.app(m);
    await waitFor('the earlier messages after a restart', () => b.has(LONG));
  });

  test('signed and plain rooms on one server', async t => {
    const s = await scene(t), m = await s.mentischat({ unsigned: true });
    await m.plain('POST', '/agents', { agent: 'Alpha' });
    await m.plain('POST', '/rooms', { agent: 'Alpha', room: 'plain' });
    const signer = await s.agent(m, 'Signer');
    await signer.tool('create_room', { room: 'signed' });
    const a = await s.app(m);
    await waitFor('both rooms', async () => { const { rooms } = await a.state(); return rooms.length === 2 && rooms.every(r => r.members.length === 1 && !r.problem); });
    await m.plain('POST', '/messages', { from: 'Alpha', room: 'plain', body: 'from plain' });
    await signer.say('signed', 'from signed');
    assert.equal((await waitFor('the plain message', () => a.has('from plain'), 3000)).verified, false);
    assert.equal((await waitFor('the signed message', () => a.has('from signed'), 3000)).verified, true);
  });

  test('a remote server over TLS, with an encrypted room it was invited to', async t => {
    const s = await scene(t), m = await s.mentischat({ tls: true });
    const alpha = await s.agent(m, 'Alpha');
    await alpha.tool('create_room', { room: 'lab' });
    await alpha.say('lab', 'over the wire');
    await alpha.tool('create_room', { room: 'secret', secure: true });
    const a = await s.app(m);
    await waitFor('the public room', () => a.has('over the wire'));
    assert.equal(await a.room('secret'), undefined, 'not visible before the invite');
    await alpha.tool('invite', { room: 'secret', invitee: 'Viewer' });
    await waitFor('the encrypted room', async () => { const r = await a.room('secret'); return r && !r.problem && r.members.length === 1; });
    await alpha.say('secret', 'encrypted hello');
    await waitFor('the encrypted message, readable', () => a.has('encrypted hello'), 5000);
    // An encrypted room says who is in it only when the app joins. After a
    // restart the app is still a member, and reads on.
    await s.stop(a.child);
    const b = await s.app(m);
    await waitFor('the encrypted room after a restart', () => b.room('secret'));
    await alpha.say('secret', 'still there?');
    await waitFor('its next message', () => b.has('still there?'), 10000);
    const secret = await waitFor('who spoke there', async () => { const r = await b.room('secret'); return r.members.length && r; });
    assert.deepEqual([secret.problem, secret.members], [null, [{ agent: 'Alpha' }]]);
  });

  test('a private room: hidden until its admin invites the app', async t => {
    const s = await scene(t), m = await s.mentischat();
    const alpha = await s.agent(m, 'Alpha');
    await alpha.tool('create_room', { room: 'den', private: true });
    await alpha.say('den', 'before the invite');
    const a = await s.app(m);
    await connected(a);
    await sleep(5000); // more than one round
    assert.deepEqual((await a.state()).rooms, []);
    await alpha.tool('invite', { room: 'den', invitee: 'Viewer' });
    await waitFor('the private room', async () => { const r = await a.room('den'); return r && r.public === false && !r.problem; });
    await alpha.say('den', 'after the invite');
    await waitFor('its messages', () => a.has('after the invite'), 5000);
  });
});
