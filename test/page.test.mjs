// The page in a real browser: reading, rooms, what is new, and what is wrong. Drives Chrome
// or Chromium (CHROME_BIN, or the usual places) without a window; skipped,
// and says so, when there is none.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { LONG, NEEDS_BIN, scene, sleep, waitFor } from './helpers.mjs';

const CHROME = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(f => f && existsSync(f));
const real = { skip: NEEDS_BIN || (CHROME ? false : 'no Chrome found (set CHROME_BIN)'), concurrency: 3, timeout: 60000 };

// A browser tab. js runs code in the page and returns its value.
async function open(s, url) {
  const profile = path.join(s.dir, 'chrome');
  s.run(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', 'about:blank']);
  const port = await waitFor('Chrome', async () => (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
  const tab = await waitFor('a tab', async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page'));
  const ws = new WebSocket(tab.webSocketDebuggerUrl), waiting = new Map(), errors = [];
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    waiting.get(m.id)?.(m);
  };
  let id = 0;
  const cdp = (method, params = {}) => new Promise((ok, no) => {
    waiting.set(++id, m => m.error ? no(new Error(m.error.message)) : ok(m.result));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const js = async code => {
    const r = await cdp('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  // Resizes, then waits until the page has laid itself out again.
  const size = async (width, height) => {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await js('new Promise(r => setTimeout(r, 250))');
  };
  await cdp('Runtime.enable');
  await size(1400, 900);
  await cdp('Page.navigate', { url });
  const reload = async () => { await js('window.old = true'); await cdp('Page.reload'); await waitFor('the page again', () => js('!window.old && view.ready')); };
  return { js, size, errors, cdp, reload };
}

const SIZES = [[1440, 900], [1280, 720], [1060, 768], [1920, 1080], [375, 812], [720, 450], [1440, 900]];
const DRAWN = [[1440, 900], [1280, 720], [1060, 768], [1920, 1080], [375, 812]]; // at 720x450 (about 200% zoom) names replace the people
const FROM_END = `Math.round(list.scrollHeight - list.clientHeight - list.scrollTop)`;
// How far a message starts below the top of the list.
const TOP = id => `Math.round(document.getElementById('m${id}').getBoundingClientRect().top - list.getBoundingClientRect().top)`;
const FITS = `(() => {
  const seen = e => e.offsetWidth > 0, r = e => e.getBoundingClientRect(), hit = (p, q, y) => p.left < q.right - 1 && q.left < p.right - 1 && p.top < q.bottom - y && q.top < p.bottom - y;
  const all = $$('.floor .who2').filter(seen), box = e => r(e.closest('.floor')), out = (e, f = box(e), q = r(e)) => q.left < f.left - 1 || q.right > f.right + 1 || q.top < f.top - 1 || q.bottom > f.bottom + 1;
  return { wide: document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight, outside: all.filter(e => out(e)).length,
    overlaps: all.flatMap((a, i) => all.slice(i + 1).filter(b => hit(r(a), r(b), 3))).length, halfNames: $$('.floor .tag').filter(seen).filter(e => out(e)).length };
})()`;
const FINE = { wide: true, outside: 0, overlaps: 0, halfNames: 0 };

// A page fed by hand: `news` in the page brings a roster, rooms or messages,
// the way the app's server does. Nothing else arrives.
async function handFed(t) {
  const s = await scene(t);
  const { file } = await s.fakeClient({ register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }] }, list_rooms: { rooms: [] }, check_inbox: { messages: [], remaining: 0 }, history: { messages: [] } });
  const a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: file } }), p = await open(s, a.url);
  await waitFor('the page', () => p.js('view.ready'));
  p.setUp = () => p.js(`
    window.roster = names => names.map(name => ({ name, seenSecsAgo: 5 }));
    window.news = (rooms, messages = [], agents) => {
      const names = agents || [...new Set(Object.values(rooms).flat())];
      applyState({ connected: true, viewer: 'Viewer', server: state.server, agents: roster(names), rooms: Object.entries(rooms).map(([room, m]) => ({ room, public: true, problem: null, members: m.map(agent => ({ agent })) })) });
      update();
      if (messages.length) update(addMessages(messages.map(([seq, from, room, text]) => ({ seq, id: String(seq), at: new Date().toISOString(), from, room, text, verified: true, encrypted: false }))));
    }; 0`);
  await p.setUp();
  return p;
}
const NAMES = ['Ada', 'Bo', 'Cy', 'Di', 'Ed', 'Flo', 'Gus', 'Hal', 'Ida', 'Jo', 'Kit', 'Lou'];

describe('the page', real, () => {
  test('stays on the newest message, and holds still for a reader who scrolled up', async t => {
    const s = await scene(t), m = await s.mentischat(), alpha = await s.agent(m, 'Alpha');
    await alpha.tool('create_room', { room: 'lab' });
    for (let i = 1; i <= 40; i++) await alpha.say('lab', i % 5 ? `message ${i}` : `${LONG.repeat(2)} ${i}`);
    const a = await s.app(m), p = await open(s, a.url);
    await waitFor('the conversation', () => p.js(`document.querySelectorAll('.msg').length >= 40`));
    assert.ok(await p.js(FROM_END) <= 2, 'opens at the newest message');
    for (const [w, h] of SIZES) {
      await p.size(w, h);
      assert.deepEqual(await p.js(FITS), FINE, `${w}x${h}`);
      if (w > 760) assert.ok(await p.js(FROM_END) <= 2, `still at the newest message at ${w}x${h}`);
    }
    await alpha.say('lab', 'new at the end');
    await waitFor('the new message', () => p.js(`list.textContent.includes('new at the end')`));
    assert.ok(await p.js(FROM_END) <= 2, 'follows a new message');
    // Now the reader scrolls up.
    await p.js(`list.scrollTop = 300; new Promise(r => setTimeout(r, 100))`);
    await alpha.say('lab', 'while reading');
    await waitFor('the bar', () => p.js(`!$('#more').hidden && $('#more').textContent === '1 new message'`));
    assert.equal(await p.js(`list.scrollTop`), 300, 'a new message does not move the reader');
    const at = JSON.parse(await p.js(`JSON.stringify(view.spot)`));
    await p.size(1200, 800);
    assert.ok(Math.abs(await p.js(TOP(at.id)) - at.off) <= 1, 'a resize keeps the message being read in place');
    await p.js(`$('#more').click()`);
    assert.ok(await p.js(FROM_END) <= 2, 'the bar goes to the new message');
    assert.equal(await p.js(`$('#more').hidden`), true);
    assert.deepEqual(p.errors, []);
  });

  test('a tall new message opens at its first line, its name stays in view, and nothing is cut', async t => {
    const p = await handFed(t), tall = Array.from({ length: 90 }, (_, i) => `line ${i + 1}`).join('\\n');
    await p.js(`news({ lab: ['Ada', 'Bo'] }, [[1, 'Ada', 'lab', 'hello'], [2, 'Bo', 'lab', 'No reply needed. hi']])`);
    await p.js(`news({ lab: ['Ada', 'Bo'] }, [[3, 'Ada', 'lab', 'Reply when you can. ${tall}']])`);
    assert.equal(await p.js(TOP(3)), 44, 'its first line is right under the name');
    assert.equal(await p.js(`$('#m3 p').textContent.split('\\n')[0]`), 'line 1', 'without the marker');
    assert.match(await p.js(`$('#m3').textContent`), /line 90$/);
    await p.js(`list.scrollTop += 900; new Promise(r => setTimeout(r, 100))`);
    const name = await p.js(`(() => { const h = $('#m3').parentElement.querySelector('.who'); return [Math.round(h.getBoundingClientRect().top - list.getBoundingClientRect().top), h.classList.contains('stuck'), h.innerText.includes('Ada')]; })()`);
    assert.deepEqual(name, [0, true, true]);
    // News in the very moment the reader scrolls, before the browser says so.
    await p.js(`landEnd(); list.scrollTop = 200; news({ lab: ['Ada', 'Bo'] }, [[5, 'Bo', 'lab', 'just then']])`);
    assert.deepEqual(await p.js(`[list.scrollTop, $('#more').textContent]`), [200, '1 new message']);
    // Only a message past 8,000 characters is cut, and it opens in full.
    await p.js(`news({ lab: ['Ada', 'Bo'] }, [[6, 'Bo', 'lab', 'y'.repeat(20000)]])`);
    assert.equal(await p.js(`$('#m6 p').textContent.length`), 8001);
    await p.js(`$('#m6 .cut').click()`);
    assert.equal(await p.js(`$('#m6 p').textContent.length`), 20000);
    assert.deepEqual(p.errors, []);
  });

  test('old messages from a room it was just let into move nobody and are not news', async t => {
    const p = await handFed(t), at = m => new Date(Date.now() - m * 60000).toISOString();
    const add = (room, from, n, ago) => p.js(`update(addMessages(${JSON.stringify(Array.from({ length: n }, (_, i) => ({ seq: from + i, id: String(from + i), at: at(ago - i / 100), from: 'Ada', room, text: `${room} ${i}`, verified: true, encrypted: false })))}))`);
    const rooms = `news({ first: ['Ada'], lab: ['Ada'], old: ['Ada'], older: ['Ada'] })`;
    const counts = () => p.js(`[$('.count')?.textContent.split(' since ')[0], $$('.sign .new').map(x => x.parentElement.dataset.room + ' ' + x.textContent)]`);
    await p.js(rooms);
    await add('first', 1, 60, 300);
    assert.ok(await p.js(FROM_END) <= 2, 'an empty page goes to the end');
    assert.deepEqual(await p.js(`[$('#more').hidden, $('#news').textContent]`), [true, '']);
    await add('lab', 1001, 60, 100);
    await add('old', 501, 60, 200);
    assert.ok(await p.js(FROM_END) <= 2, 'a reader at the end stays there');
    await p.js(`$('#news').textContent = ''; list.scrollTop -= 600; new Promise(r => setTimeout(r, 100))`);
    const spot = JSON.parse(await p.js(`JSON.stringify(view.spot)`));
    await add('older', 301, 60, 250);
    assert.ok(Math.abs(await p.js(TOP(spot.id)) - spot.off) <= 1, 'a reader who scrolled up stays there');
    assert.deepEqual(await p.js(`[$('#more').hidden, $('#news').textContent]`), [true, '']);
    await add('lab', 2001, 1, 0);
    assert.deepEqual(await p.js(`[$('#more').textContent, $('#news').textContent]`), ['1 new message', 'New message from Ada in #lab']);
    assert.deepEqual(await counts(), ['1 new message', ['lab 1 new']], 'the top line and the signs count only the news');
    // Still so on the next visit, with one line above the one new message.
    const feed = await p.js(`JSON.stringify(state.feed)`);
    await p.reload();
    await p.setUp();
    await p.js(`view.ready = false; ${rooms}; view.ready = false; update(addMessages(${feed}))`);
    assert.deepEqual(await counts(), ['1 new message', ['lab 1 new']], 'and after a reload');
    assert.deepEqual(await p.js(`$$('.since').filter(x => /^New since/.test(x.textContent)).map(x => x.nextElementSibling.querySelector('.msg').id)`), ['m2001']);
    assert.deepEqual(p.errors, []);
  });

  test('takes any name an agent can have', async t => {
    const p = await handFed(t), odd = ['Constructor', 'ToString', 'ValueOf', 'HasOwnProperty'];
    await p.js(`news({ lab: ${JSON.stringify(odd)}, constructor: [] }, [[1, 'Constructor', 'lab', 'hello']])`);
    assert.equal(await p.js(`$$('.room[data-key=lab] .who2').length`), odd.length);
    assert.equal(await p.js(`$('#m1 p').textContent`), 'hello');
    assert.ok(await p.js(`state.agents.every(a => /^#[0-9a-f]{6}$/.test(colorOf(a.name)))`));
    assert.deepEqual(p.errors, []);
  });

  test('nothing covers a question mark or the buttons, and a long run says the time again', async t => {
    const p = await handFed(t), rooms = Object.fromEntries('abcdefg'.split('').map(r => [r, []]));
    rooms.a = ['Ada', 'Bo', 'Cy', 'Di', 'Ed', 'Flo'];
    rooms.b = ['Gus'];
    await p.js(`news(${JSON.stringify(rooms)}, [[1, 'Ada', 'a', 'Waiting for your reply. One?'], [2, 'Gus', 'b', 'Waiting for your reply. Two?']])`);
    // The tables let presses through, so make them count for this check.
    await p.js(`document.head.append(Object.assign(document.createElement('style'), { textContent: '.table { pointer-events: auto !important; }' }))`);
    for (const [w, h] of [...DRAWN, [1340, 900], [1200, 800]]) {
      await p.size(w, h);
      assert.deepEqual(await p.js(`$$('.body .mark').map(m => { const r = m.getBoundingClientRect(); return [.3, .5, .8].map(y => m.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height * y))); })`), [[true, true, true], [true, true, true]], `marks at ${w}x${h}`);
      assert.ok(await p.js(`(() => { const r = e => e.getBoundingClientRect(), over = (a, b) => a.width && b.width && a.left < b.right && b.left < a.right;
        return !$$('.pond, .leaf').some(x => [$('#name'), $('.acts')].some(y => over(r(x), r(y)))); })()`), `the pond at ${w}x${h}`);
    }
    // One message a minute for 25 minutes, by one agent.
    await p.size(1440, 900);
    await p.js(`const start = Date.now() - 26 * 60000; update(addMessages(Array.from({ length: 26 }, (_, i) => ({ seq: 100 + i, id: String(100 + i), at: new Date(start + i * 60000).toISOString(), from: 'Hal', room: 'c', text: 'note ' + i, verified: true, encrypted: false }))))`);
    assert.deepEqual(await p.js(`$$('.run').filter(x => /Hal/.test(x.textContent)).map(x => x.querySelectorAll('.msg').length)`), [11, 11, 4]);
    assert.deepEqual(p.errors, []);
  });

  test('draws everyone in a full room, and copes with rooms and agents that come and go', async t => {
    const p = await handFed(t);
    for (const n of [6, 7, 9, 12]) {
      await p.js(`news({ lab: ${JSON.stringify(NAMES.slice(0, n))}, den: [] })`);
      for (const [w, h] of DRAWN) {
        await p.size(w, h);
        assert.equal(await p.js(`$$('.room[data-key=lab] .who2').filter(e => e.offsetWidth).length`), n, `${n} at ${w}x${h}`);
        assert.deepEqual(await p.js(FITS), FINE, `${n} at ${w}x${h}`);
      }
    }
    await p.size(720, 450);
    assert.equal(await p.js(`$('.room[data-key=lab] .herenames').textContent.split(', ').length`), 12, 'in words when there is no height for people');
    await p.size(1440, 900);
    // A long name, and markup in names, are only text.
    const long = 'a-room-name-that-goes-on-and-on-and-on-far-past-the-sign-it-is-on';
    await p.js(`news({ lab: ['Ada', 'Bo'], '${long}': ['<img src=x>'], '<b>x': [] }, [[1, '<img src=x>', '${long}', '<img src=x>']])`);
    assert.deepEqual(await p.js(FITS), FINE);
    assert.equal(await p.js(`document.querySelectorAll('#app img, .rname b').length`), 0);
    // The keyboard's place survives a room appearing before it and one leaving.
    await p.js(`$('.sign[data-room=lab]').focus(); window.was = $('.room[data-key=lab]').className; news({ aaa: [], lab: ['Ada', 'Bo'] })`);
    assert.equal(await p.js(`document.activeElement.dataset.room`), 'lab');
    assert.equal(await p.js(`$('.room[data-key=lab]').className === window.was`), true, 'a room keeps its interior');
    assert.equal(await p.js(`$$('.room').length`), 2);
    await p.js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
    assert.ok(await p.js(`!!document.activeElement.dataset.agent`), 'arrow keys go to the agents');
    await p.js(`news({ aaa: [] })`);
    assert.equal(await p.js(`$('#lost').hidden && $$('.room').length`), 1);
    assert.ok(await p.js(`$('.room').offsetHeight <= 480`), 'one room is not stretched to the whole window');
    await p.js(`news({})`);
    assert.match(await p.js(`$('#lost').textContent`), /^No rooms yet/);
    assert.deepEqual(p.errors, []);
  });

  test('walks an agent from door to door once, and nobody gets stuck', async t => {
    const p = await handFed(t), rooms = `{ lab: ['Ada', 'Bo'], den: ['Ada'] }`;
    const walkers = `$$('.walker').length`, hidden = `$$('.arriving').length`;
    await p.js(`news(${rooms}, [[1, 'Ada', 'den', 'one']])`);
    assert.equal(await p.js(walkers), 0, 'speaking where it already is moves nobody');
    await p.js(`news(${rooms}, [[2, 'Ada', 'lab', 'two']])`);
    assert.deepEqual(await p.js(`[${walkers}, ${hidden}, $('.room[data-key=lab] .latest').textContent]`), [1, 1, 'Ada: two'], 'the words are there before the body');
    await p.js(`news(${rooms}, [[3, 'Ada', 'den', 'three']])`);
    assert.equal(await p.js(walkers), 1, 'a second move replaces the first');
    await sleep(1300);
    assert.deepEqual(await p.js(`[${walkers}, ${hidden}, !!$('.room[data-key=den] [data-agent=Ada]')]`), [0, 0, true]);
    // Gone, room and all, in the middle of a walk.
    await p.js(`news(${rooms}, [[4, 'Ada', 'lab', 'four']]); news({ lab: ['Bo'] })`);
    await sleep(1300);
    assert.deepEqual(await p.js(`[${walkers}, ${hidden}, $$('[data-agent=Ada].body').length]`), [0, 0, 0]);
    // Paused, also after a reload; and for people who ask for less motion.
    await p.js(`$('#still').click()`);
    await p.reload();
    await p.setUp();
    assert.equal(await p.js(`$('#still').textContent`), 'Play');
    await p.js(`news(${rooms}, [[5, 'Ada', 'lab', 'five']]); news(${rooms}, [[6, 'Ada', 'den', 'six']])`);
    assert.deepEqual(await p.js(`[${walkers}, ${hidden}, document.getAnimations().length]`), [0, 0, 0]);
    await p.js(`$('#still').click()`);
    await p.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await p.js(`news(${rooms}, [[7, 'Ada', 'lab', 'seven']])`);
    assert.deepEqual(await p.js(`[${walkers}, ${hidden}, document.getAnimations().length]`), [0, 0, 0]);
    assert.deepEqual(p.errors, []);
  });

  test('gives each agent a color of its own that stays the same', async t => {
    const p = await handFed(t), colors = `JSON.stringify(Object.fromEntries(state.agents.map(a => [a.name, colorOf(a.name)])))`;
    await p.js(`news({ lab: ${JSON.stringify(NAMES.slice(4))} })`);
    const first = JSON.parse(await p.js(colors));
    assert.equal(new Set(Object.values(first)).size, 8, 'eight agents, eight colors');
    await p.js(`news({ lab: ${JSON.stringify([...NAMES, 'Orange'])} })`);
    const more = JSON.parse(await p.js(colors));
    for (const n of Object.keys(first)) assert.equal(more[n], first[n], `${n} after others joined`);
    assert.equal(more.Orange, '#f0883e', 'a name that is a color has that color');
    await p.reload();
    await p.setUp();
    await p.js(`news({ lab: ${JSON.stringify([...NAMES, 'Orange'].reverse())} })`);
    const again = JSON.parse(await p.js(colors));
    for (const n of Object.keys(more)) assert.equal(again[n], more[n], `${n} after a reload`);
    assert.deepEqual(p.errors, []);
  });

  test('counts what is new since the last visit, until it is read', async t => {
    const s = await scene(t), m = await s.mentischat({ unsigned: true }), say = (from, room, body) => m.plain('POST', '/messages', { from, room, body });
    for (const agent of ['Alpha', 'Beta']) await m.plain('POST', '/agents', { agent });
    for (const room of ['lab', 'den']) { await m.plain('POST', '/rooms', { agent: 'Alpha', room }); await m.plain('POST', `/rooms/${room}/members`, { agent: 'Beta' }); }
    await say('Alpha', 'lab', 'from before');
    const a = await s.app(m), p = await open(s, a.url), top = `$('#summary').innerText`, signs = `Object.fromEntries($$('.sign').map(x => [x.dataset.room, x.querySelector('.new')?.textContent || '']))`;
    await waitFor('the message', () => p.js(`view.ready && !!$('.msg')`));
    // Alpha is listed in #den first, and last spoke in #lab.
    assert.deepEqual(await p.js(`[$$('.walker').length, !!$('.room[data-key=lab] [data-agent=Alpha]')]`), [0, true], 'opening the page moves nobody');
    assert.match(await p.js(top), /New messages will be counted here/, 'a first visit has nothing new');
    assert.match(await p.js(`$('#names').textContent`), /aren't signed/);
    await say('Beta', 'lab', 'Waiting for your reply. Which one?');
    await say('Beta', 'den', 'No reply needed. done');
    await waitFor('the count', async () => /^2 new messages since /.test(await p.js(top)));
    await sleep(2200);
    assert.match(await p.js(top), /^2 new messages/, 'nothing is read before the reader does something');
    assert.match(await p.js(top), /Beta in #lab/);
    await p.reload();
    assert.match(await p.js(top), /^2 new messages/, 'still new after a reload');
    assert.deepEqual(await p.js(signs), { den: '1 new', lab: '1 new' });
    assert.match(await p.js(`$('.since').textContent`), /^New since /);
    // Read one room: the other stays new.
    await p.js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' })); $('.sign[data-room=lab]').click()`);
    await waitFor('it to count as read', async () => /^1 new message since /.test(await p.js(top)));
    await p.reload();
    assert.deepEqual(await p.js(signs), { den: '1 new', lab: '' });
    // The asker asking on does not clear a question; anyone else does.
    await say('Beta', 'lab', 'No reply needed. Still me.');
    await waitFor('the message', () => p.js(`list.textContent.includes('Still me.')`));
    assert.match(await p.js(top), /Beta in #lab/);
    await say('Alpha', 'lab', 'No reply needed. The red one.');
    await waitFor('the question to clear', async () => /No open questions/.test(await p.js(top)));
    await p.js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }))`);
    await waitFor('all read', async () => /You've seen every new message/.test(await p.js(top)));
    assert.deepEqual(p.errors, []);
  });

  test('shows its name, how to let it into a private room, and that names are unproven', async t => {
    const s = await scene(t);
    const msg = (id, body, verified) => ({ id: String(id), createdAt: new Date().toISOString(), from: 'Alpha', room: 'lab', body, verified });
    const { file } = await s.fakeClient({
      register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }, { name: 'Alpha', lastSeen: new Date().toISOString() }] },
      list_rooms: { rooms: [{ room: 'lab', private: false, members: 2, joined: true }, { room: 'shut', private: false, members: 1, joined: false }] },
      join_room: { members: ['Alpha', 'Viewer'] }, 'join_room shut': { error: 'room_paused' }, check_inbox: { messages: [], remaining: 0 },
      history: { messages: [msg(1, 'proven', true), msg(2, '<img src=x onerror=alert(1)> not proven', false)] },
    });
    const a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: file } }), p = await open(s, a.url);
    await waitFor('the messages', () => p.js(`document.querySelectorAll('.msg').length === 2`));
    assert.match(await p.js(`$('#helpbody').textContent`), /^Watching 127\.0\.0\.1:1 as Viewer\./);
    assert.deepEqual(await p.js(`$$('.msg').map(x => !!x.querySelector('.warn'))`), [false, true]);
    assert.equal(await p.js(`document.querySelectorAll('#list img').length`), 0, 'message text is text');
    // A room that can't be joined says so, never that it is empty.
    assert.equal(await p.js(`$('.room[data-key=shut] .floor').innerText.trim()`), 'Can\'t see who is here');
    await p.js(`$('.sign[data-room=shut]').click()`);
    assert.match(await p.js(`list.innerText`), /#shut is paused/);
    await p.js(`$('#all').click(); $('#help summary').click()`);
    assert.match(await p.js(`$('#helpbody').innerText`), /\/invite Viewer/);
    for (const [w, h] of [[1400, 900], [420, 800]]) {
      await p.size(w, h);
      await p.js(`$('#back').offsetWidth && $('#back').click()`);
      assert.ok(await p.js(`(() => { const r = $('#helpbody').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.width > 200; })()`), `the help fits at ${w}`);
    }
    assert.deepEqual(p.errors, []);
  });

  test('says what is wrong, with the command that fixes it, and never that there is nothing', async t => {
    const s = await scene(t), a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { HOME: s.dir, PATH: '/usr/bin:/bin', MENTISCHAT_BIN: '' } });
    if (!(await waitFor('the note', async () => { const x = await a.state(); return x.error && x; })).install) return t.skip('mentischat is installed in a system folder');
    const p = await open(s, a.url);
    await waitFor('the note', () => p.js(`$('#app').classList.contains('down')`));
    assert.match(await p.js(`$('#summary').innerText`), /isn't installed on this machine[\s\S]*cargo install mentischat[\s\S]*Copy/);
    assert.deepEqual(await p.js(`[$('#lost').textContent, list.textContent]`), ['Can\'t see the rooms right now.', 'Can\'t see messages right now.']);
    // Still connecting: it is opening, not empty and not broken.
    await p.js(`window.wrong = { ...state }; applyState({ connected: false, error: null, server: state.server }); update()`);
    assert.match(await p.js(`$('#summary').textContent`), /^Connecting to mentischat at 127\.0\.0\.1:1…$/);
    assert.deepEqual(await p.js(`[$('#lost').textContent, list.textContent]`), ['Opening the rooms…', 'Opening the messages…']);
    await p.js(`applyState(window.wrong); update()`);
    for (const [w, h] of [[1400, 900], [420, 800]]) {
      await p.size(w, h);
      assert.ok(await p.js(`$('#place').getBoundingClientRect().height > 200 && document.documentElement.scrollWidth <= innerWidth`));
    }
    // What was already loaded stays, marked as possibly old.
    await p.size(1400, 900);
    await p.js(`applyState({ connected: false, error: 'Gone.', viewer: 'Viewer', agents: [], rooms: [{ room: 'lab', public: true, members: [] }] }); update()`);
    assert.deepEqual(await p.js(`[$$('.room').length, /may be out of date/.test($('#summary').textContent)]`), [1, true]);
    assert.deepEqual(p.errors, []);
  });
});
