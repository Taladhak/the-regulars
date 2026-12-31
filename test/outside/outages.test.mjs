// mentischat goes away or starts over, and coming back loses nothing.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { files, real, scene, sleep, waitFor } from '../helpers.mjs';
import { openPage, start } from './app.mjs';

const GONE = /^Can't reach mentischat at .* Is it running\?/;
const rising = list => list.every((x, i) => Number.isInteger(x) && (!i || x > list[i - 1]));
const cames = page => page.said().filter(e => e.came).map(e => e.came);
const texts = page => page.said().map(e => e.text);

describe('mentischat in trouble', real, () => {
  // One page that stays open, and one message.
  async function watched(t) {
    const s = await scene(t), m = await s.mentischat(), alpha = await s.agent(m, 'Alpha');
    await alpha.tool('create_room', { room: 'lab' });
    await alpha.say('lab', 'earlier');
    const a = await start(s, { server: m }), page = await openPage(a);
    await waitFor('the message', () => page.last('state').connected && page.has('earlier'));
    // An agent's own client needs a moment too when mentischat was away.
    const say = text => waitFor(`"${text}" to be said`, async () => { await alpha.say('lab', text); return true; });
    return { s, m, a, page, say };
  }

  test('mentischat goes away and comes back', async t => {
    const { s, m, page, say } = await watched(t), { life } = page.last('state');
    await say('live one');
    await waitFor('it', () => page.has('live one'));
    await s.stop(m.child);
    await waitFor('the note', () => page.last('state').connected === false && GONE.test(page.last('state').error));
    assert.deepEqual(page.last('state').rooms.map(r => r.room), ['lab'], 'its rooms stay');
    assert.equal(texts(page).join(), 'earlier,live one');
    await s.mentischat({ port: m.port });
    await say('just after it came back');
    await waitFor('the app to be back', () => page.last('state').connected, 30000);
    await say('live again');
    await waitFor('both messages', () => page.has('just after it came back') && page.has('live again'));
    assert.deepEqual(texts(page), ['earlier', 'live one', 'just after it came back', 'live again'], 'each one once');
    assert.ok(rising(cames(page)), String(cames(page)));
    assert.deepEqual([page.last('state').life, page.last('state').error], [life, null]);
    page.close();
  });

  test('a page that opens during an outage hears of it, and gets what is known', async t => {
    const { s, m, a, page } = await watched(t);
    await s.stop(m.child);
    await waitFor('the trouble', () => page.last('state').error, 30000);
    const late = await openPage(a);
    await waitFor('the first two', () => late.events.length >= 2);
    assert.deepEqual(late.events.slice(0, 2).map(e => e.event), ['state', 'messages']);
    assert.match(late.last('state').error, GONE);
    assert.deepEqual(texts(late), ['earlier']);
    page.close(); late.close();
  });
});

describe('when each message came', real, () => {
  test('never goes down or repeats when mentischat loses its data, and the page hears of that first', async t => {
    const s = await scene(t), m = await s.mentischat(), alpha = await s.agent(m, 'Alpha');
    await alpha.tool('create_room', { room: 'lab' });
    const options = { server: m };
    let a = await start(s, options), page = await openPage(a);
    await waitFor('the room', () => page.last('state').rooms.length === 1);
    for (const text of ['one', 'two', 'three']) await alpha.say('lab', text);
    await waitFor('the messages', () => page.has('three'));
    const { life } = page.last('state'), high = Math.max(...page.said().map(e => e.seq));
    await s.stop(m.child);
    await s.stop(alpha.child);
    const n = await s.mentischat({ port: m.port, data: 'empty' }), beta = await s.agent(n, 'Beta');
    await beta.tool('create_room', { room: 'lab' });
    await beta.say('lab', 'new one');
    await s.letIn(n, a);
    await waitFor('the new message', () => page.has('new one'), 45000);
    assert.ok(page.has('new one').seq <= high, 'the numbers start again');
    const started = page.events.findIndex(e => e.event === 'state' && e.data.life !== life), came = page.events.findIndex(e => e.event === 'messages' && e.data.some(x => x.text === 'new one'));
    assert.ok(started >= 0 && started < came, 'first that it started over, then what is said');
    for (const text of ['new two', 'new three']) await beta.say('lab', text);
    await waitFor('more', () => page.has('new three'));
    assert.deepEqual(texts(page), ['one', 'two', 'three', 'new one', 'new two', 'new three']);
    const first = cames(page);
    assert.ok(first.length >= 5 && rising(first), String(first));
    const next = page.last('state').life;
    assert.equal(new Set(page.of('state').map(x => x.life)).size, 2, 'it started over once');
    page.close();
    // And after a restart, where only the new messages are left.
    await s.stop(a.child);
    a = await start(s, options);
    page = await openPage(a);
    await waitFor('the room', () => page.last('state').connected && page.has('new three'));
    assert.equal(page.last('state').life, next);
    await beta.say('lab', 'new four');
    await waitFor('the next', () => page.has('new four'));
    assert.deepEqual(texts(page), ['new one', 'new two', 'new three', 'new four']);
    assert.ok(rising([...first, ...cames(page)]) && cames(page).length === 1, 'only the last one came just now');
    page.close();
  });

  // Only what the app wrote down keeps them apart when the clock is behind.
  test('never goes down or repeats after a restart, also when the clock was set back', async t => {
    const s = await scene(t), m = await s.mentischat(), alpha = await s.agent(m, 'Alpha'), all = [];
    await alpha.tool('create_room', { room: 'lab' });
    const run = async (...said) => {
      const a = await start(s, { server: m }), page = await openPage(a);
      await waitFor('the room', () => page.last('state').connected && page.last('state').rooms.length === 1);
      for (const text of said) await alpha.say('lab', text);
      await waitFor('the messages', () => page.has(said.at(-1)));
      all.push(...said.map(text => page.has(text).came));
      page.close();
      return a;
    };
    let a = await run('a', 'b');
    await s.stop(a.child);
    const file = (await files(a.home)).find(f => f.endsWith('life.json')), kept = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(kept.came, all.at(-1), 'the last one is written down');
    // As if the app had run while the clock was a day ahead.
    const ahead = kept.came + 864e5;
    await writeFile(file, JSON.stringify({ ...kept, came: ahead }));
    a = await run('c', 'd');
    assert.deepEqual(all.slice(2), [ahead + 1, ahead + 2]);
    await s.stop(a.child);
    a = await run('e');
    // After a crash too, once it had a few seconds to write it down.
    await waitFor('it to be written down', async () => JSON.parse(await readFile(file, 'utf8')).came === ahead + 3);
    await s.stop(a.child, 'SIGKILL');
    a = await run('f');
    assert.deepEqual(all.slice(4), [ahead + 3, ahead + 4]);
    assert.ok(rising(all));
    await s.stop(a.child);
    assert.equal(path.basename(file), 'life.json');
  });
});
