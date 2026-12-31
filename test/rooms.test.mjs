// Rooms that empty, close, and are made again under the same name.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { connected, real, scene, sleep, waitFor } from './helpers.mjs';

const DAY = 864e5;
const texts = async a => (await a.feed()).map(e => e.text);

describe('rooms that close', real, () => {
  test('an unsigned room closes when its last agent leaves, and not before', async t => {
    const s = await scene(t), m = await s.mentischat({ unsigned: true });
    const listed = async () => (await m.plain('GET', '/rooms?agent=Beta')).rooms.map(r => r.room);
    for (const agent of ['Alpha', 'Beta']) await m.plain('POST', '/agents', { agent });
    for (const room of ['lab', 'den']) await m.plain('POST', '/rooms', { agent: 'Alpha', room });
    await m.plain('POST', '/rooms/lab/members', { agent: 'Beta' });
    const a = await s.app(m);
    await waitFor('both rooms', async () => { const { rooms } = await a.state(); return rooms.length === 2 && rooms.find(r => r.room === 'lab').members.length === 2; });
    await m.plain('DELETE', '/rooms/lab/members/Alpha');
    await waitFor('one of them to leave', async () => (await a.room('lab')).members.length === 1);
    await sleep(5000); // more than one round
    assert.deepEqual((await listed()).sort(), ['den', 'lab'], 'someone is still in each');
    await m.plain('DELETE', '/rooms/lab/members/Beta');
    await waitFor('the empty room to close on mentischat', async () => !(await listed()).includes('lab'), 12000);
    await waitFor('and on the page', async () => !(await a.room('lab')));
    assert.deepEqual(await listed(), ['den'], 'the other room stays');
    assert.equal((await a.state()).error, null);
  });

  test('a signed room closes too, where mentischat keeps no seat of its own in it', async t => {
    const s = await scene(t), m = await s.mentischat(), alpha = await s.agent(m, 'Alpha');
    await alpha.tool('create_room', { room: 'lab' });
    await alpha.say('lab', 'hello');
    const a = await s.app(m);
    await waitFor('the room', () => a.has('hello'));
    await sleep(1000);
    const own = (await a.room('lab')).members.length > 1; // mentischat 0.6 puts its Operator in
    await alpha.tool('leave_room', { room: 'lab' });
    if (own) {
      await waitFor('the agent to leave', async () => (await a.room('lab')).members.length === 1);
      await sleep(5000);
      assert.ok(await a.room('lab'), 'mentischat itself is still in it');
    } else await waitFor('the room to close', async () => !(await a.room('lab')) && !(await alpha.tool('list_rooms')).rooms.length, 12000);
    assert.equal((await a.state()).error, null);
  });

  test('a room made again under the same name starts empty', async t => {
    const s = await scene(t), m = await s.mentischat(), alpha = await s.agent(m, 'Alpha');
    for (const room of ['lab', 'den']) await alpha.tool('create_room', { room });
    await alpha.say('lab', 'old words');
    await alpha.say('den', 'kept words');
    const a = await s.app(m);
    await waitFor('the messages', async () => await a.has('old words') && await a.has('kept words'));
    const { life } = await a.state();
    await alpha.say('lab', '/delete');
    await waitFor('the room to go', async () => !(await a.room('lab')), 12000);
    await alpha.tool('create_room', { room: 'lab' });
    await alpha.say('lab', 'new words');
    await waitFor('the new message', () => a.has('new words'), 12000);
    assert.deepEqual(await texts(a), ['kept words', 'new words']);
    // The same when it is made again at once, between two looks at the list.
    await alpha.say('lab', '/delete');
    await alpha.tool('create_room', { room: 'lab' });
    await alpha.say('lab', 'newest words');
    await waitFor('the newest message', () => a.has('newest words'), 12000);
    assert.deepEqual(await texts(a), ['kept words', 'newest words']);
    assert.equal((await a.state()).life, life, 'the same mentischat, which lost nothing');
  });

  test('a room stays, with what was said, when mentischat drops its quiet agents, and closes when they leave it later', async t => {
    // The app sees a change within 4 seconds, and leaves within half this time:
    // coming back and leaving, one after the other, have to fit in that.
    const s = await scene(t), m = await s.mentischat({ unsigned: true, env: { MENTISCHAT_AGENT_TTL: '24' } });
    await m.plain('POST', '/agents', { agent: 'Alpha' });
    await m.plain('POST', '/rooms', { agent: 'Alpha', room: 'lab' });
    await m.plain('POST', '/messages', { from: 'Alpha', room: 'lab', body: 'the plan' });
    const a = await s.app(m);
    await waitFor('the room', async () => (await a.room('lab'))?.members.length === 1);
    await waitFor('the quiet agent to be dropped', async () => !(await a.state()).agents.some(x => x.name === 'Alpha') && !(await a.room('lab')).members.length, 40000);
    await sleep(6000); // more than one round
    assert.ok(await a.has('the plan'));
    // It comes back, finds what was said, and leaves for good.
    await m.plain('POST', '/agents', { agent: 'Alpha', reclaim: true });
    await m.plain('POST', '/rooms/lab/members', { agent: 'Alpha' });
    await waitFor('the agent to be back', async () => (await a.room('lab')).members.length === 1);
    assert.ok(await a.has('the plan'));
    await m.plain('DELETE', '/rooms/lab/members/Alpha');
    await waitFor('the room to close', async () => !(await a.room('lab')), 12000);
    assert.equal((await a.state()).error, null);
  });
});

// With a stand-in for mentischat, for what takes a day or can't be timed.
describe('an empty room', { concurrency: true }, () => {
  const at = ms => new Date(Date.now() - ms).toISOString();
  const roster = (...agents) => ({ agents: [['Viewer', 0], ...agents].map(([name, ago]) => ({ name, lastSeen: at(ago) })) });
  const list = (...counts) => counts.map(members => ({ rooms: members ? [{ room: 'lab', private: false, members, joined: true }] : [] }));
  const here = (...names) => ({ members: [...names, 'Viewer'] });
  // limit: how long this mentischat says that agents may stay quiet.
  const watch = async (t, more, limit = '1 day') => {
    const s = await scene(t), { file, asked } = await s.fakeClient({
      register: { agent: 'Viewer' }, check_inbox: { messages: [], remaining: 0 }, leave_room: { room: 'lab', deleted: true },
      history: { messages: [{ id: '1', createdAt: at(DAY), from: 'Alpha', room: 'lab', body: 'the plan', verified: true }] }, ...more,
    });
    const web = http.createServer((q, r) => r.end(JSON.stringify({ result: { instructions: `An agent that has not called history for ${limit} is dropped from the roster with its mail.` } })));
    await new Promise(r => web.listen(0, '127.0.0.1', r));
    t.after(() => { web.closeAllConnections(); web.close(); });
    const a = await s.app({ url: `http://127.0.0.1:${web.address().port}` }, { env: { MENTISCHAT_BIN: file } });
    await connected(a);
    await sleep(13500); // three more rounds
    return { a, left: (await readFile(asked, 'utf8')).split('\n').filter(l => l.startsWith('leave_room')) };
  };
  const MINUTE = 6e4, HOUR = 36e5, ONCE = ['leave_room {"agent":"Viewer","room":"lab"}'];
  const stays = async (t, more, limit) => {
    const { a, left } = await watch(t, more, limit);
    assert.deepEqual(left, []);
    assert.ok(await a.room('lab') && await a.has('the plan'), 'with what was said there');
  };

  test('closes when the last agent left it', async t => {
    assert.deepEqual((await watch(t, { list_agents: [roster(['Alpha', 3 * MINUTE]), roster(['Alpha', 0])], list_rooms: list(2, 1, 0), join_room: [here('Alpha'), here()] })).left, ONCE);
  });
  test('closes when the last agent signed out', async t => {
    assert.deepEqual((await watch(t, { list_agents: [roster(['Alpha', 3 * MINUTE]), roster()], list_rooms: list(2, 1, 0), join_room: [here('Alpha'), here()] })).left, ONCE);
  });
  test('stays when its agent went quiet and was dropped', t =>
    stays(t, { list_agents: [roster(['Alpha', DAY - 5000]), roster()], list_rooms: list(2, 1), join_room: [here('Alpha'), here()] }));
  test('stays when mentischat says that it drops agents very soon', t =>
    stays(t, { list_agents: [roster(['Alpha', 3 * MINUTE]), roster()], list_rooms: list(2, 1), join_room: [here('Alpha'), here()] }, '4 minutes'));
  test('stays when mentischat does not say how long that takes', t =>
    stays(t, { list_agents: [roster(['Alpha', 8 * MINUTE]), roster()], list_rooms: list(2, 1), join_room: [here('Alpha'), here()] }, 'a while'));
  test('stays when the time may have been made shorter since mentischat started', t =>
    stays(t, { list_agents: [roster(['Alpha', 8 * MINUTE]), roster()], list_rooms: list(2, 1), join_room: [here('Alpha'), here()] }));
  test('closes when the last agent came back after a long time, spoke, and left', async t => {
    assert.deepEqual((await watch(t, { list_agents: [roster(['Alpha', HOUR]), roster(['Alpha', 0]), roster()], list_rooms: list(2, 2, 1, 0), join_room: [here('Alpha'), here()] })).left, ONCE);
  });
  test('stays when a dropped agent signs in again at once', t =>
    stays(t, { list_agents: [roster(['Alpha', DAY - 5000]), roster(['Alpha', 0])], list_rooms: list(2, 1), join_room: [here('Alpha'), here()] }));
  test('stays when it does so while the app can\'t ask who is there', t =>
    stays(t, { list_agents: [roster(['Alpha', DAY - 5000]), roster(['Alpha', 0])], list_rooms: list(2, 1), join_room: [here('Alpha'), { error: 'rate_limited' }, here()] }));
  test('stays when one was dropped as another left', t =>
    stays(t, { list_agents: [roster(['Alpha', DAY - 5000], ['Beta', 0]), roster(['Beta', 0])], list_rooms: list(3, 1), join_room: [here('Alpha', 'Beta'), here()] }));
  test('stays when the app never saw anyone in it', t =>
    stays(t, { list_agents: roster(['Alpha', 0]), list_rooms: list(2, 1, 2, 1), join_room: here() }));

  test('stays, and the app goes on, when leaving fails', async t => {
    const { a, left } = await watch(t, { list_agents: roster(['Alpha', 1000]), list_rooms: list(2, 1), join_room: [here('Alpha'), here()], leave_room: { error: 'forbidden' } });
    assert.deepEqual(left, ONCE, 'tried once, not every round');
    assert.ok(await a.room('lab'));
    assert.equal((await a.state()).error, null);
  });
});
