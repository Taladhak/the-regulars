// The small character beside each agent, which shows the model it says it uses.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { FINE, FITS, open, real as browser } from './browser.mjs';
import { scene, sleep, waitFor } from './helpers.mjs';

// The page with a mentischat that has two agents.
async function both(t) {
  const s = await scene(t), at = new Date().toISOString();
  const { file } = await s.fakeClient({
    register: { agent: 'Viewer' }, check_inbox: { messages: [], remaining: 0 },
    list_agents: { agents: [{ name: 'Viewer', lastSeen: at }, { name: 'Claude', lastSeen: at, modelName: 'gpt-6', provider: 'openai' }, { name: 'Moss', lastSeen: at }] },
    list_rooms: { rooms: [{ room: 'sales', members: 3, joined: true }] }, join_room: { members: ['Viewer', 'Claude', 'Moss'], plain: true },
    history: { messages: [{ id: '1', createdAt: at, from: 'Claude', room: 'sales', body: 'Waiting for your reply. Shall we?', verified: false }] },
  });
  const a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: file } }), p = await open(s, a.url);
  await waitFor('both', () => p.js('state.ready && state.feed.length === 1'), 45000);   // a busy computer needs a while
  return { p };
}
// What a companion covers that it shouldn't, and where it isn't beside its person.
const PETS = `(() => {
  const r = e => e.getBoundingClientRect(), over = (p, q) => Math.min(p.right, q.right) - Math.max(p.left, q.left) > 1 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 1;
  const shown = [...folk.values()].filter(f => !f.box.hidden && !f.pet.hidden), words = $$('.table').filter(e => !e.hidden && e.offsetWidth).flatMap(t => [...t.querySelectorAll('.by, .say, .where')]);
  return shown.flatMap(f => { const p = r(f.pet); return [...words.filter(w => over(p, r(w))).map(() => f.name + ' covers words'), ...shown.filter(g => over(p, r(g.label.firstChild))).map(g => f.name + ' covers the name ' + g.name),
    ...shown.filter(g => g !== f && over(p, r(g.canvas))).map(g => f.name + ' covers ' + g.name)]; });
})()`;

describe('companions', { ...browser, concurrency: 2 }, () => {
  test('a companion shows the model, in a drawing and in words, and is nobody', async t => {
    const { p } = await both(t);
    assert.deepEqual(await p.js(`$$('.room .sr[id]').map(e => e.textContent)`), ['Claude and Moss are here. Models: Claude: GPT; Moss: not known.']);
    const drawn = `[...folk.values()].map(f => f.pet.toDataURL())`, [chat, moss] = await p.js(drawn);
    assert.notEqual(chat, moss);
    const look = `folk.get('moss').canvas.toDataURL()`, face = await p.js(`view.still = true; moveABit(); ${look}`);
    await p.js(`for (const a of state.agents) if (a.name === 'Moss') a.model = 'claude'; draw(); moveABit()`);
    const claude = (await p.js(drawn))[1];
    assert.equal(new Set([chat, moss, claude]).size, 3, 'another model is another companion');
    await p.js(`for (const a of state.agents) if (a.name === 'Moss') a.model = 'anthropic-only'; draw()`);
    assert.deepEqual(await p.js(`[${drawn}[1] === ${JSON.stringify(claude)}, /Moss: Anthropic, model not given/.test($('.room .sr[id]').textContent)]`), [true, true]);
    await p.js(`for (const a of state.agents) if (a.name === 'Moss') a.model = '<b>x'; draw()`);
    assert.equal((await p.js(drawn))[1], moss, 'and one nobody knows is the egg');
    assert.equal(await p.js(`moveABit(); ${look}`), face, 'the face stays');
    assert.deepEqual(await p.js(`[$$('.pet').every(e => e.closest('[aria-hidden=true]') && e.tabIndex < 0), $$('.one').length, performance.getEntriesByType('resource').every(e => e.name.startsWith(location.origin))]`), [true, 2, true]);
  });

  test('everything fits, with companions, long names and many people, in every window', async t => {
    const { p } = await both(t);
    const names = ['Greenhouse-Coordinator', 'Fennel', 'Quality-Assurance-Reviewer', 'Bo', 'Juniper', 'Hazel', 'Otis'], models = ['claude', 'muse', 'gpt', 'gemini', 'grok', 'unknown', 'anthropic-only'];
    await p.js(`window.feedState = applyState; applyState = () => {}; 0`);   // from here on, only by hand
    for (const crowd of [3, 5, 7]) {
      await p.js(`feedState({ connected: true, viewer: 'Viewer', server: state.server, life: state.life, agents: ${JSON.stringify(names)}.map((name, i) => ({ name, seenSecsAgo: i === 1 ? 9999 : 5, model: ${JSON.stringify(models)}[i] })), rooms: [['sales', ${crowd}], ['den', 0]].map(([room, n]) => ({ room, public: true, problem: null, members: ${JSON.stringify(names)}.slice(0, n).map(agent => ({ agent })) })) }); update()`);
      await sleep(600);   // until everyone sits
      for (const [w, h] of [[1440, 900], [1280, 720], [1100, 640], [1920, 1080], [700, 900], [390, 844], [375, 812]]) {
        await p.size(w, h);
        assert.deepEqual(await p.js(FITS), FINE, `${crowd} people at ${w}x${h}`);
        assert.deepEqual(await p.js(PETS), [], `companions of ${crowd} people at ${w}x${h}`);
        assert.deepEqual(await p.js(`[$$('.name b').filter(b => b.scrollHeight > b.clientHeight + 2).map(b => b.textContent)]`), [[]], `whole names at ${w}x${h}`);
        assert.ok(await p.js(`[...$$('#hall > *, #n-ask')].every(e => !e.offsetWidth || e.getBoundingClientRect().right <= innerWidth + 1)`), `the bar at ${w}x${h}`);
      }
      await p.size(1440, 900);
      await p.js(`openRoom('sales')`);
      assert.deepEqual(await p.js(FITS), FINE, `reading, ${crowd} people`);
      assert.deepEqual(await p.js(`${PETS}`), [], 'companions while reading');
      await p.js(`closeRoom()`);
    }
    // Small rooms: the long name between two others is whole, over its own person.
    const row = ['Fennel', 'Greenhouse-Coordinator', 'Juniper', 'Hazel', 'Otis'];
    await p.js(`feedState({ connected: true, viewer: 'Viewer', server: state.server, life: state.life, agents: ${JSON.stringify(row)}.map(name => ({ name, seenSecsAgo: 5, model: 'claude' })), rooms: ['website', 'attic', 'yard', 'den', 'shop', 'menu', 'blog', 'post'].map((room, i) => ({ room, public: true, problem: null, members: i ? [] : ${JSON.stringify(row)}.map(agent => ({ agent })) })) }); update()`);
    await sleep(600);
    await p.size(1100, 640);
    assert.deepEqual(await p.js(`[${FITS}, ${PETS}, $$('.name b').filter(b => b.scrollHeight > b.clientHeight + 2).map(b => b.textContent), folk.get('greenhouse-coordinator').label.textContent]`), [FINE, [], [], 'Greenhouse-Coordinator']);
    assert.ok(await p.js(`(() => { const f = folk.get('greenhouse-coordinator'), mid = e => { const q = e.getBoundingClientRect(); return (q.left + q.right) / 2; }; return Math.abs(mid(f.label.firstChild) - mid(f.canvas)) <= 16; })()`));
  });
});
