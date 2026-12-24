// The page in a real browser: reading, rooms, what is new, and what is wrong. Drives Chrome
// or Chromium (CHROME_BIN, or the usual places) without a window; skipped,
// and says so, when there is none.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { LONG, NEEDS_BIN, files, scene, sleep, waitFor } from './helpers.mjs';

const CHROME = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(f => f && existsSync(f));
const real = { skip: NEEDS_BIN || (CHROME ? false : 'no Chrome found (set CHROME_BIN)'), concurrency: 3, timeout: 240000 };

// A browser tab. js runs code in the page and returns its value.
async function open(s, url) {
  const profile = path.join(s.dir, 'chrome');
  s.run(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--disable-background-networking', '--disable-component-update', '--disable-breakpad', 'about:blank']);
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
  // A press and a key as a person makes them. A press waits out the moment in
  // which the page ignores the second half of a double press.
  const press = async selector => {
    await sleep(420);
    const at = await js(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button: 'left', clickCount: 1 });
    await js('new Promise(r => setTimeout(r, 60))');
  };
  const key = async (name, code) => {
    const k = { key: name, code: name, windowsVirtualKeyCode: code, ...(name === 'Enter' ? { text: '\r' } : {}) };
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...k });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
    await js('new Promise(r => setTimeout(r, 60))');
  };
  await cdp('Runtime.enable');
  await size(1440, 900);
  await cdp('Page.navigate', { url });
  const reload = async () => { await js('window.old = true'); await cdp('Page.reload'); await waitFor('the page again', () => js('!window.old && state.ready')); };
  return { js, size, press, key, errors, cdp, reload };
}

const SIZES = [[1440, 900], [1280, 720], [1060, 768], [1920, 1080], [2560, 1440], [375, 812], [720, 450], [1440, 900]];
const FROM_END = `Math.round(talk.scrollHeight - talk.clientHeight - talk.scrollTop)`;
// How far a message starts below the top of the list.
const TOP = id => `Math.round(elFor('${id}').getBoundingClientRect().top - talk.getBoundingClientRect().top)`;
// Everything drawn is inside its room, and nothing covers a name, the words or a sign.
const FITS = `(() => {
  const seen = e => !e.closest('[hidden]') && e.offsetWidth > 0, r = e => e.getBoundingClientRect(), hit = (p, q) => p.left < q.right - 1 && q.left < p.right - 1 && p.top < q.bottom - 1 && q.top < p.bottom - 1;
  const inside = (q, f) => q.left >= f.left - 1 && q.right <= f.right + 1 && q.top >= f.top - 1 && q.bottom <= f.bottom + 1;
  const rooms = $$('.room').filter(seen).map(r), names = $$('.one .name span').filter(seen), tables = $$('.table').filter(seen), bodies = $$('.one canvas').filter(seen);
  const clash = (a, b) => a.flatMap(x => b.filter(y => x !== y && hit(r(x), r(y)))).length;
  return { sideways: floor.scrollWidth > floor.clientWidth || document.documentElement.scrollWidth > innerWidth, outside: [...names, ...tables, ...bodies].filter(e => !rooms.some(f => inside(r(e), f))).length,
    names: clash(names, names), words: clash(names, tables), signs: $$('.sign').filter(seen).filter(e => hit(r(e.querySelector('button')), r(e.querySelector('.facts')))).length };
})()`;
const FINE = { sideways: false, outside: 0, names: 0, words: 0, signs: 0 };
const people = room => `[...folk.values()].filter(f => !f.box.hidden && same(placeOf(f.name), '${room}')).map(f => f.name).sort()`;
const counts = `[$('#n-new').hidden ? 0 : Number($('#n-new').textContent.match(/^\\d+/)[0]), Object.fromEntries($$('.room').map(x => [x.dataset.room, x.querySelector('.fresh')?.textContent || '']).filter(x => x[1]))]`;
const walkers = `[...folk.values()].filter(f => f.walk).map(f => f.name)`;

// A page fed by hand: `news` in the page brings a roster, rooms or messages,
// the way the app's server does. Nothing else arrives. A message is [id, from,
// room, text, minutes ago, anything else about it].
async function handFed(t, env = {}) {
  const s = await scene(t);
  const { file } = await s.fakeClient({ register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }] }, list_rooms: { rooms: [] }, check_inbox: { messages: [], remaining: 0 }, history: { messages: [] } });
  const a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: file, ...env } }), p = await open(s, a.url);
  await waitFor('the page', () => p.js('state.ready'));
  p.setUp = () => p.js(`
    window.roster = names => names.map(name => ({ name, seenSecsAgo: 5 }));
    window.life = state.life;
    window.news = (rooms, messages = [], agents) => {
      const names = agents || [...new Set(Object.values(rooms).flat())];
      applyState({ connected: true, viewer: 'Viewer', server: state.server, life, agents: roster(names), rooms: Object.entries(rooms).map(([room, m]) => ({ room, public: true, problem: null, members: m.map(agent => ({ agent })) })) });
      update();
      if (messages.length) update(addMessages(messages.map(([seq, from, room, text, minutesAgo = 0, more]) => ({ seq, id: String(seq), at: new Date(Date.now() - minutesAgo * 60000).toISOString(), from, room, text, verified: true, encrypted: false, ...more }))));
    }; 0`);
  await p.setUp();
  return p;
}
const NAMES = ['Ada', 'Bo', 'Cy', 'Di', 'Ed', 'Flo', 'Gus', 'Hal', 'Ida', 'Jo', 'Kit', 'Lou'];
const LONG_NAMES = ['Greenhouse-Coordinator', 'Quality-Assurance-Reviewer', 'Documentation_Writer', 'Supercalifragilistic', 'Bo', 'Release-Manager'];

describe('the page', real, () => {
  test('a room opens at its newest message, and holds still for a reader who scrolled up', async t => {
    const s = await scene(t), m = await s.mentischat(), alpha = await s.agent(m, 'Alpha');
    await alpha.tool('create_room', { room: 'lab' });
    for (let i = 1; i <= 40; i++) await alpha.say('lab', i % 5 ? `message ${i}` : `${LONG.repeat(2)} ${i}`);
    const a = await s.app(m), p = await open(s, a.url);
    await waitFor('the room', () => p.js(`saidIn('lab').length >= 40 && ${people('lab')}.length === 1`));
    assert.equal(await p.js(`read.hidden`), true, 'the page opens on the rooms');
    for (const [w, h] of SIZES) { await p.size(w, h); assert.deepEqual(await p.js(FITS), FINE, `${w}x${h}`); }
    await p.press('.room[data-room=lab]');
    assert.equal(await p.js(`view.open`), 'lab', 'a press anywhere on a room opens it');
    assert.ok(await p.js(FROM_END) <= 2, 'at the newest message');
    for (const [w, h] of SIZES) { await p.size(w, h); assert.deepEqual(await p.js(FITS), FINE, `reading at ${w}x${h}`); }
    await p.js(`talk.scrollTop = talk.scrollHeight; new Promise(r => setTimeout(r, 100))`);
    await alpha.say('lab', 'new at the end');
    await waitFor('the new message', () => p.js(`talk.textContent.includes('new at the end')`));
    assert.ok(await p.js(FROM_END) <= 2, 'follows a short new message');
    await waitFor('it to count as read', () => p.js(`newIn() === 0`));
    // Now the reader scrolls up.
    await p.js(`talk.scrollTop = 300; new Promise(r => setTimeout(r, 100))`);
    await alpha.say('lab', 'while reading');
    await waitFor('the button', () => p.js(`!$('#down').hidden && $('#down').textContent === '1 new message'`));
    assert.equal(await p.js(`talk.scrollTop`), 300, 'a new message does not move the reader');
    // The line at the top of the window stays there when the window changes,
    // with long messages above it that take more lines, or fewer.
    await p.js(`(() => { const m = $$('.msg')[29]; talk.scrollTop = m.offsetTop + m.offsetHeight * .4; return new Promise(r => setTimeout(r, 100)); })()`);
    const at = JSON.parse(await p.js(`JSON.stringify({ id: reading.at.el.dataset.id, part: reading.at.part })`));
    for (const [w, h] of [[1200, 800], [1000, 700], [1440, 900]]) {
      await p.size(w, h);
      const now = JSON.parse(await p.js(`JSON.stringify({ id: reading.at.el.dataset.id, part: reading.at.part })`));
      assert.equal(now.id, at.id, `the same message at ${w}x${h}`);
      assert.ok(Math.abs(now.part - at.part) < .02, `the same line at ${w}x${h}`);
    }
    await p.js(`talk.scrollTop = 300; new Promise(r => setTimeout(r, 100))`);
    await p.press('#down');
    assert.ok(await p.js(FROM_END) <= 2, 'the button goes to the new message');
    assert.equal(await p.js(`$('#down').textContent`), 'Back to where you were');
    await p.press('#down');
    assert.ok(Math.abs(await p.js(`talk.scrollTop`) - 300) < 3, 'and back');
    assert.deepEqual(p.errors, []);
  });

  test('a tall new message is read from its first line, its name stays in view, and nothing is cut', async t => {
    const p = await handFed(t), tall = Array.from({ length: 90 }, (_, i) => `line ${i + 1}`).join('\\n'), rooms = `{ lab: ['Ada', 'Bo'] }`;
    await p.js(`news(${rooms}, [[1, 'Ada', 'lab', 'hello'], [2, 'Bo', 'lab', 'No reply needed. hi']]); openRoom('lab')`);
    await p.js(`news(${rooms}, [[3, 'Ada', 'lab', 'Reply when you can. ${tall}']])`);
    assert.deepEqual(await p.js(`[talk.scrollTop, $('#down').textContent]`), [0, '1 new message'], 'it waits below');
    await p.press('#down');
    assert.equal(await p.js(TOP(3)), 8, 'its first line is at the top');
    assert.equal(await p.js(`elFor('3').querySelector('.copy').textContent.split('\\n')[0]`), 'line 1', 'without the marker');
    assert.match(await p.js(`elFor('3').textContent`), /line 90$/);
    assert.equal(await p.js(`newIn()`), 1, 'not read until its end was on the screen');
    await p.js(`talk.scrollTop += 700; new Promise(r => setTimeout(r, 100))`);
    assert.equal(await p.js(`Math.round(elFor('3').querySelector('.from').getBoundingClientRect().top - talk.getBoundingClientRect().top)`), 0, 'the name stays on top');
    // News in the very moment the reader scrolls, before the browser says so.
    await p.js(`talk.scrollTop = 200; news(${rooms}, [[5, 'Bo', 'lab', 'just then']])`);
    assert.equal(await p.js(`talk.scrollTop`), 200);
    // Jumping past a message does not count as reading it.
    await p.js(`talk.scrollTop = talk.scrollHeight; new Promise(r => setTimeout(r, 100))`);
    assert.equal(await p.js(`newIn()`), 0, 'both ends of it, and all of the short one, were on the screen');
    await p.js(`news(${rooms}, [[6, 'Bo', 'lab', '${tall}'], [7, 'Bo', 'lab', 'and this']]); talk.scrollTop = talk.scrollHeight; new Promise(r => setTimeout(r, 100))`);
    assert.deepEqual(await p.js(`[newIn(), $('#down').textContent]`), [1, '1 new message above'], 'the tall one was jumped over');
    // Only a message past 8,000 characters is cut, and it opens in full.
    await p.js(`news(${rooms}, [[8, 'Bo', 'lab', 'y'.repeat(20000)]])`);
    assert.deepEqual(await p.js(`[elFor('8').querySelector('p').textContent.length, elFor('8').querySelector('.more').textContent]`), [8001, 'Show all 20,000 characters']);
    await p.js(`elFor('8').querySelector('.more').click()`);
    assert.deepEqual(await p.js(`[elFor('8').querySelector('p').textContent.length, elFor('8').querySelector('.more').textContent]`), [20000, 'Show less']);
    await p.js(`elFor('8').querySelector('.more').click()`);
    assert.deepEqual(await p.js(`[elFor('8').querySelector('p').textContent.length, ${TOP(8)}]`), [8001, 8]);
    assert.deepEqual(p.errors, []);
  });

  test('a long conversation shows its newest part, all that is unread, and the rest on request', async t => {
    const p = await handFed(t), add = (from, n, ago) => p.js(`news({ lab: ['Ada'], den: ['Bo'] }, Array.from({ length: ${n} }, (_, i) => [${from} + i, 'Ada', 'lab', 'note ' + (${from} + i), ${ago} - i / 100]))`);
    await add(1, 700, 300);
    await p.js(`openRoom('lab')`);
    assert.deepEqual(await p.js(`[$$('.msg').length, !!$('#earlier'), $$('.msg').at(-1).dataset.id]`), [300, true, '700']);
    await p.js(`talk.scrollTop = 0`);
    const before = await p.js(TOP(401));
    await p.js(`$('#earlier').click()`);
    assert.deepEqual(await p.js(`[$$('.msg').length, $$('.msg')[0].dataset.id, ${TOP(401)}]`), [600, '101', before], 'more above, and the reader stays');
    await p.js(`$('#earlier').click()`);
    assert.deepEqual(await p.js(`[$$('.msg').length, !!$('#earlier')]`), [700, false]);
    // Every unread message is listed, however many there are.
    await p.js(`closeRoom()`);
    await add(701, 350, 5);
    await p.js(`openRoom('lab')`);
    assert.deepEqual(await p.js(`[$$('.msg').length, $('.since').nextElementSibling.dataset.id, ${TOP(701)} < 60]`), [350, '701', true], 'opens at the first new one');
    assert.deepEqual(await p.js(`$$('.msg').map(x => Number(x.dataset.id)).every((x, i, l) => !i || x > l[i - 1])`), true, 'in order');
    assert.deepEqual(p.errors, []);
  });

  test('old messages from a room it was just let into move nobody and are not news', async t => {
    const p = await handFed(t), rooms = `{ first: ['Ada'], lab: ['Ada', 'Bo'], old: ['Ada'], older: ['Ada'] }`;
    const add = (room, from, n, ago) => p.js(`update(addMessages(${JSON.stringify(Array.from({ length: n }, (_, i) => ({ seq: from + i, id: String(from + i), at: new Date(Date.now() - (ago - i / 100) * 60000).toISOString(), from: 'Ada', room, text: `${room} ${i}`, verified: true, encrypted: false })))}))`);
    await p.js(`news(${rooms})`);
    await add('first', 1, 60, 300);
    await add('lab', 1001, 60, 100);
    await p.js(`openRoom('lab'); talk.scrollTop -= 600; new Promise(r => setTimeout(r, 100))`);
    const spot = JSON.parse(await p.js(`JSON.stringify([talk.scrollTop, reading.at.el.dataset.id])`));
    await p.js(`$('#aloud').textContent = ''`);
    await add('old', 501, 60, 200);
    await add('older', 301, 60, 250);
    assert.deepEqual(JSON.parse(await p.js(`JSON.stringify([talk.scrollTop, reading.at.el.dataset.id])`)), spot, 'the reader stays');
    await p.js(`closeRoom()`);
    await add('lab', 901, 20, 150);   // older than all of #lab, but in a room already shown
    await sleep(400);
    assert.deepEqual(await p.js(`[${walkers}, $('#aloud').textContent, ${counts}]`), [[], '', [0, {}]]);
    await add('lab', 2001, 1, 0);
    await sleep(400);
    assert.deepEqual(await p.js(`[$('#aloud').textContent, ${counts}]`), ['Ada says in #lab: lab 0', [1, { lab: '1 new' }]], 'only the news counts');
    // Still so on the next visit.
    const feed = await p.js(`JSON.stringify(state.feed)`);
    await p.reload();
    await p.setUp();
    await p.js(`state.ready = false; applyState({ connected: true, viewer: 'Viewer', server: state.server, agents: roster(['Ada', 'Bo']), rooms: Object.entries(${rooms}).map(([room, m]) => ({ room, public: true, members: m.map(agent => ({ agent })) })) }); update(addMessages(${feed}))`);
    assert.deepEqual(await p.js(counts), [1, { lab: '1 new' }], 'and after a reload');
    await p.js(`openRoom('lab')`);
    assert.deepEqual(await p.js(`$$('.since').map(x => x.nextElementSibling.dataset.id)`), ['2001'], 'one line, above the one new message');
    assert.deepEqual(p.errors, []);
  });

  test('takes any name an agent or a room can have, and text is only text', async t => {
    const p = await handFed(t), odd = ['Constructor', 'ToString', 'ValueOf', 'HasOwnProperty'];
    await p.js(`news({ lab: ${JSON.stringify(odd)}, constructor: [], __proto__x: [] }, [[1, 'Constructor', 'lab', 'hello']])`);
    assert.deepEqual(await p.js(people('lab')), [...odd].sort());
    assert.ok(await p.js(`state.agents.every(a => /^#[0-9a-f]{6}$/.test(colorOf(a.name)))`));
    const long = 'a-room-name-that-goes-on-and-on-and-on-far-past-the-sign-it-is-on', nasty = '<img src=x onerror=boom()>', quote = `x" onclick="boom()' y`;
    await p.js(`news({ lab: ['Ada', ${JSON.stringify(quote)}], '${long}': ['${nasty}'], '<b>x': [] }, [[2, '${nasty}', '${long}', 'Waiting for your reply. ${nasty} & <script>boom()</script>?'], [3, ${JSON.stringify(quote)}, 'lab', ${JSON.stringify(quote)}]])`);
    for (const [w, h] of SIZES) { await p.size(w, h); assert.deepEqual(await p.js(FITS), FINE, `${w}x${h}`); }
    const clean = `document.querySelectorAll('img, main script, [onclick], [onerror], .sign b').length`;
    assert.equal(await p.js(clean), 0);
    await p.js(`openRoom('${long}')`);
    assert.equal(await p.js(clean), 0);
    assert.equal(await p.js(`$('.msg .copy').textContent`), `${nasty} & <script>boom()</script>?`);
    assert.equal(await p.js(`$('.msg .from b').textContent`), nasty);
    assert.deepEqual(p.errors, []);
  });

  test('draws everyone in a full room, and says how many more there are when they do not fit', async t => {
    const p = await handFed(t);
    const drawn = async (n, what) => {
      const [seen, more] = await p.js(`[${people('lab')}.length, Number(($('.room[data-room=lab] .facts').textContent.match(/(\\d+) more here/) || [])[1] || 0)]`);
      assert.equal(seen + more, n, what);
      return more;
    };
    for (const n of [6, 7, 9, 12]) {
      await p.js(`news({ lab: ${JSON.stringify(NAMES.slice(0, n))}, den: [] }, [[${n}, 'Ada', 'lab', 'Waiting for your reply. Is everybody here, and can all of you read this?']])`);
      for (const [w, h] of SIZES) {
        await p.size(w, h);
        assert.deepEqual(await p.js(FITS), FINE, `${n} at ${w}x${h}`);
        const more = await drawn(n, `${n} at ${w}x${h}`);
        if (w >= 1280) assert.equal(more, 0, `all ${n} at ${w}x${h}`);
      }
    }
    await p.js(`news({ lab: ${JSON.stringify(LONG_NAMES)}, den: [], c: [], d: [], e: [], f: [] })`);
    for (const [w, h] of SIZES) { await p.size(w, h); assert.deepEqual(await p.js(FITS), FINE, `long names at ${w}x${h}`); }
    // Whoever said the words on the table is always there.
    const crowd = Array.from({ length: 40 }, (_, i) => `Agent${i}x`);
    await p.js(`news({ lab: ${JSON.stringify(crowd)}, den: [] }, [[99, 'Agent39x', 'lab', 'last in, first out']])`);
    assert.ok(await drawn(40, 'forty') > 0);
    assert.ok((await p.js(people('lab'))).includes('Agent39x'));
    assert.match(await p.js(`$('.room[data-room=lab] .sr').textContent`), /Agent0x, .* and Agent39x are here\./, 'in words, all of them');
    // Many rooms: the page scrolls, and every room keeps a size that can be read.
    await p.js(`news(Object.fromEntries(Array.from({ length: 20 }, (_, i) => ['room' + i, i < 12 ? ['${NAMES.join(`','`)}'].slice(i, i + 1) : []])))`);
    for (const [w, h] of SIZES) {
      await p.size(w, h);
      assert.deepEqual(await p.js(FITS), FINE, `twenty rooms at ${w}x${h}`);
      assert.ok(await p.js(`$$('.room').every(x => x.offsetHeight >= 230)`), `twenty rooms at ${w}x${h}`);
    }
    assert.deepEqual(p.errors, []);
  });

  test('works with the keyboard alone, whose place survives rooms that come and go', async t => {
    const p = await handFed(t), focused = `document.activeElement.textContent`;
    await p.js(`news({ den: ['Bo'], lab: ['Ada', 'Bo'] }, [[1, 'Ada', 'lab', 'one'], [2, 'Bo', 'den', 'two']])`);
    await p.js(`cards.get('lab').name.focus(); window.was = homeOf('lab').kind; news({ aaa: [], lab: ['Ada', 'Bo'] })`);
    assert.deepEqual(await p.js(`[${focused}, homeOf('lab').kind === window.was, $$('.room').length]`), ['#lab', true, 2], 'a room appearing before it, and one leaving');
    await p.key('Enter', 13);
    assert.deepEqual(await p.js(`[view.open, talk.contains(document.activeElement)]`), ['lab', true], 'Enter opens it, and the keyboard is in the messages');
    await p.key('Escape', 27);
    assert.deepEqual(await p.js(`[view.open, ${focused}]`), [null, '#lab'], 'Escape goes back to it');
    await p.key('Enter', 13);
    await p.js(`history.back(); new Promise(r => setTimeout(r, 150))`);
    assert.equal(await p.js(`view.open`), null, 'so does the browser\'s Back');
    // The order of the Tab key is the order on the page.
    await p.js(`document.activeElement.blur(); news({ zoo: [], aaa: [], lab: ['Ada'] })`);
    assert.deepEqual(await p.js(`$$('.sign button').map(x => x.textContent)`), ['#aaa', '#lab', '#zoo']);
    // A room that closes while it is being read says so and stays readable.
    await p.js(`openRoom('lab'); news({ aaa: [] })`);
    assert.deepEqual(await p.js(`[$('#who').textContent, $$('.msg').length]`), ['#lab has closed.', 1]);
    await p.js(`closeRoom(); news({})`);
    assert.match(await p.js(`$('#empty').textContent`), /^No rooms yet/);
    assert.deepEqual(p.errors, []);
  });

  test('walks an agent to its new room once, and nobody gets stuck', async t => {
    const p = await handFed(t), rooms = `{ lab: ['Ada', 'Bo'], den: ['Ada'], far: [], zoo: ['Cy'] }`, ada = `(({ x, y, box }) => [box.hidden, box.style.transform.match(/-?\\d+/g).join() === [Math.round(x - 6 * commonSize), Math.round(y - 16 * commonSize)].join()])(folk.get('ada'))`;
    await p.js(`news(${rooms}, [[1, 'Ada', 'den', 'one'], [2, 'Bo', 'lab', 'Waiting for your reply. Ada, are you coming?']])`);
    await waitFor('everyone to stand still', () => p.js(`${walkers}.length === 0`));
    await p.js(`news(${rooms}, [[3, 'Ada', 'den', 'again']])`);
    assert.deepEqual(await p.js(walkers), [], 'speaking where it already is moves nobody');
    await p.js(`news(${rooms}, [[4, 'Ada', 'lab', 'two']])`);
    assert.deepEqual(await p.js(`[${walkers}, $('.room[data-room=lab] .say').textContent]`), [['Ada'], 'two'], 'the words are there before the body');
    // The way there never leads over a table, only behind one.
    const over = await p.js(`(() => { const { points } = folk.get('ada').walk, tables = [...cards.values()].filter(c => !c.table.hidden).map(c => ({ l: c.box.offsetLeft + c.table.offsetLeft, t: c.box.offsetTop + c.table.offsetTop, w: c.table.offsetWidth, h: c.table.offsetHeight }));
      let n = 0; points.slice(1).forEach((q, i) => { const p = points[i]; if (Math.max(p.z, q.z) < 4 || !i) return; for (let k = 1; k < 40; k++) { const x = p.x + (q.x - p.x) * k / 40, y = p.y + (q.y - p.y) * k / 40; if (tables.some(b => x > b.l && x < b.l + b.w && y > b.t + 30 && y < b.t + b.h)) n++; } }); return n; })()`);
    assert.equal(over, 0);
    await p.js(`news(${rooms}, [[5, 'Ada', 'den', 'three']])`);
    assert.deepEqual(await p.js(`[${walkers}, folk.get('ada').box.getAnimations().filter(a => a instanceof Animation && !(a instanceof CSSTransition)).length]`), [['Ada'], 1], 'a second move replaces the first');
    await waitFor('the end of the walk', () => p.js(`${walkers}.length === 0`));
    assert.deepEqual(await p.js(ada), [false, true]);
    // Gone, room and all, in the middle of a walk.
    await p.js(`news(${rooms}, [[6, 'Ada', 'lab', 'four']]); news({ lab: ['Bo'] })`);
    await waitFor('the end of the walk', () => p.js(`${walkers}.length === 0`));
    await p.js(`draw()`);
    assert.deepEqual(await p.js(`[folk.has('ada'), ${people('lab')}]`), [false, ['Bo']]);
    // Opening a room in the middle of a walk ends it.
    await p.js(`news(${rooms}); news(${rooms}, [[7, 'Ada', 'den', 'five']]); openRoom('lab')`);
    assert.deepEqual(await p.js(walkers), []);
    await p.js(`closeRoom()`);
    // Paused, also after a reload; and for people who ask for less motion.
    await p.press('#pause');
    await p.reload();
    await p.setUp();
    assert.equal(await p.js(`$('#pause').getAttribute('aria-pressed')`), 'true');
    const moving = `[${walkers}.length, document.getAnimations().filter(a => a.playState === 'running').length]`;
    await p.js(`news(${rooms}, [[8, 'Ada', 'lab', 'six']]); news(${rooms}, [[9, 'Ada', 'den', 'seven']])`);
    assert.deepEqual(await p.js(moving), [0, 0]);
    await p.press('#pause');
    await p.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await p.js(`news(${rooms}, [[10, 'Ada', 'lab', 'eight']])`);
    assert.deepEqual(await p.js(moving), [0, 0]);
    assert.deepEqual(p.errors, []);
  });

  test('each agent keeps its color, and each room its place', async t => {
    const p = await handFed(t), colors = `JSON.stringify(Object.fromEntries(state.agents.map(a => [a.name, colorOf(a.name)])))`, kinds = `JSON.stringify(Object.fromEntries(state.rooms.map(r => [r.room, homeOf(r.room).kind + homeOf(r.room).flip])))`;
    await p.js(`news({ bread: ${JSON.stringify(NAMES)}, website: [], x1: [], x2: [] })`);
    const first = JSON.parse(await p.js(colors)), places = JSON.parse(await p.js(kinds));
    assert.equal(new Set(Object.values(first)).size, 12, 'twelve agents, twelve colors');
    assert.equal(new Set(Object.values(places).map(k => k.replace(/true|false/, ''))).size, 4, 'four rooms, four places');
    assert.match(places.bread + places.website, /^kitchen(true|false)computers/, 'a name that says what a room is for picks its place');
    // The newcomers come first in the alphabet, where they could take over what others have.
    const more = `news({ aaa: [], bread: ${JSON.stringify(['Aa', 'Ab', 'Ac', 'Abe', ...NAMES, 'Orange'].reverse())}, website: [], x0: [], x1: [], x2: [] })`;
    const check = async when => {
      const c = JSON.parse(await p.js(colors)), k = JSON.parse(await p.js(kinds));
      for (const n of NAMES) assert.equal(c[n], first[n], `${n} ${when}`);
      for (const r of Object.keys(places)) assert.equal(k[r], places[r], `#${r} ${when}`);
      assert.equal(c.Orange, '#f0883e', 'a name that is a color has that color');
      return [c, k];
    };
    await p.js(more);
    const then = await check('after others came');
    await p.reload();
    await p.setUp();
    await p.js(more);
    assert.deepEqual(await check('after a reload'), then);
    assert.deepEqual(p.errors, []);
  });

  test('counts what is new since the last visit, until it is read', async t => {
    const s = await scene(t), m = await s.mentischat({ unsigned: true }), say = (from, room, body) => m.plain('POST', '/messages', { from, room, body });
    for (const agent of ['Alpha', 'Beta']) await m.plain('POST', '/agents', { agent });
    for (const room of ['lab', 'den']) { await m.plain('POST', '/rooms', { agent: 'Alpha', room }); await m.plain('POST', `/rooms/${room}/members`, { agent: 'Beta' }); }
    await say('Alpha', 'lab', 'from before');
    const a = await s.app(m), p = await open(s, a.url), questions = `$('#n-ask').hidden ? '' : $('#n-ask').textContent`;
    await waitFor('the message', () => p.js(`state.ready && !!lastIn('lab')`));
    // Alpha is listed in #den first, and last spoke in #lab.
    assert.deepEqual(await p.js(`[${walkers}, ${people('lab')}]`), [[], ['Alpha']], 'opening the page moves nobody');
    assert.deepEqual(await p.js(`[${counts}, $('#n-none').hidden]`), [[0, {}], false], 'a first visit has nothing new');
    await say('Beta', 'lab', 'Waiting for your reply. Which one?');
    await say('Beta', 'den', 'No reply needed. done');
    await waitFor('the count', async () => (await p.js(counts))[0] === 2);
    assert.equal(await p.js(questions), '1 open question');
    assert.ok(await p.js(`$('.room[data-room=lab] .table').classList.contains('ask')`));
    await p.reload();
    assert.deepEqual(await p.js(counts), [2, { den: '1 new', lab: '1 new' }], 'still new after a reload');
    // Read one room: the other stays new.
    await p.press('#n-ask');
    assert.equal(await p.js(`view.open`), 'lab', 'the question leads to its room');
    assert.match(await p.js(`$('#proof').innerText`), /^Messages here aren't signed, so names aren't proven\.$/);
    assert.match(await p.js(`$('.flag').textContent`), /Open question/);
    await waitFor('it to count as read', async () => (await p.js(counts))[0] === 1);
    assert.equal(await p.js(`$('#next').textContent`), '1 new in #den');
    await p.reload();
    assert.deepEqual(await p.js(counts), [1, { den: '1 new' }]);
    // The asker asking on does not clear a question; anyone else does.
    await say('Beta', 'lab', 'No reply needed. Still me.');
    await waitFor('the message', () => p.js(`saidIn('lab').length === 3`));
    assert.equal(await p.js(questions), '1 open question');
    await say('Alpha', 'lab', 'No reply needed. The red one.');
    await waitFor('the question to clear', async () => await p.js(questions) === '');
    assert.equal(await p.js(`folk.get('beta').asked`), true, 'whoever asked keeps a hand up until that post is read');
    await p.press('.room[data-room=lab]');
    assert.equal(await p.js(`$('.flag').textContent`), '?Asked for a reply. Alpha posted next.');
    await p.press('#next');
    await waitFor('all read', async () => await p.js(`$('#n-new').hidden && !$('#n-none').hidden`));
    await waitFor('the hand to go down', () => p.js(`!folk.get('beta').asked`));
    assert.deepEqual(p.errors, []);
  });

  test('shows its name, how to let it into a private room, and that names are unproven', async t => {
    const s = await scene(t);
    const msg = (id, body, verified, more) => ({ id: String(id), createdAt: new Date().toISOString(), from: 'Alpha', room: 'lab', body, verified, ...more });
    const { file } = await s.fakeClient({
      register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }, { name: 'Alpha', lastSeen: new Date().toISOString() }] },
      list_rooms: { rooms: [{ room: 'lab', private: true, members: 2, joined: true }, { room: 'shut', private: false, members: 1, joined: false }] },
      join_room: { members: ['Alpha', 'Viewer'] }, 'join_room shut': { error: 'room_paused' }, check_inbox: { messages: [], remaining: 0 },
      history: { messages: [msg(1, 'proven', true), msg(2, 'locked', true, { encrypted: true }), msg(3, null, true), msg(4, '<img src=x onerror=alert(1)> not proven', false)] },
    });
    const a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: file } }), p = await open(s, a.url);
    await waitFor('the messages', () => p.js(`saidIn('lab').length === 4`));
    assert.match(await p.js(`$('#helpbody').textContent`), /^Watching 127\.0\.0\.1:1 as Viewer\./);
    assert.match(await p.js(`$('.room[data-room=lab] .table').textContent`), /not verified/);
    assert.equal(await p.js(`$('.room[data-room=lab] .facts').textContent`), 'Private', 'a private room it was let into says so');
    // A room that can't be joined says so, never that it is empty.
    assert.deepEqual(await p.js(`[$('.room[data-room=shut] .facts').textContent, $('.room[data-room=shut] .note').textContent]`), ['Closed', '#shut is paused, so this app can\'t join it yet.']);
    await p.js(`openRoom('shut')`);
    assert.deepEqual(await p.js(`[$('#who').textContent, talk.innerText.trim()]`), ['Closed to this app', '#shut is paused, so this app can\'t join it yet.']);
    await p.js(`openRoom('lab')`);
    assert.deepEqual(await p.js(`$$('.msg').map(x => !!x.querySelector('.warn'))`), [false, false, false, true]);
    assert.deepEqual(await p.js(`$$('.msg .copy').slice(1, 3).map(x => x.textContent)`), ['End-to-end encrypted: only the room\'s members can read it.', 'This text is hidden from this app.']);
    assert.equal(await p.js(`document.querySelectorAll('img').length`), 0, 'message text is text');
    await p.js(`closeRoom()`);
    for (const [w, h] of [[1440, 900], [700, 800], [390, 800]]) {
      await p.size(w, h);
      assert.ok(await p.js(`(() => { const a = $('.room[data-room=shut]').getBoundingClientRect(), b = $('.room[data-room=shut] .note span').getBoundingClientRect(); return Math.abs(a.left + a.right - b.left - b.right) <= 2; })()`), `the note is in the middle at ${w}`);
      await p.js(`$('#help summary').scrollIntoView()`);
      await p.press('#help summary');
      assert.match(await p.js(`$('#helpbody').innerText`), /\/invite Viewer/);
      assert.ok(await p.js(`(() => { const r = $('#helpbody').getBoundingClientRect(), top = document.elementFromPoint(r.left + 40, r.top + 25); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && r.width > 200 && $('#helpbody').contains(top); })()`), `the help fits, on top, at ${w}`);
      await p.key('Escape', 27);
      assert.equal(await p.js(`$('#help').open`), false);
    }
    assert.deepEqual(p.errors, []);
  });

  test('says what is wrong, with the command that fixes it, and never that there is nothing', async t => {
    const s = await scene(t), a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { HOME: s.dir, PATH: '/usr/bin:/bin', MENTISCHAT_BIN: '' } });
    if (!(await waitFor('the note', async () => { const x = await a.state(); return x.error && x; })).install) return t.skip('mentischat is installed in a system folder');
    const p = await open(s, a.url);
    await waitFor('the note', () => p.js(`!$('#trouble').hidden`));
    assert.match(await p.js(`$('#trouble').innerText`), /isn't installed on this machine[\s\S]*cargo install mentischat[\s\S]*Copy/);
    assert.deepEqual(await p.js(`[$('#empty').textContent, $('#n-none').hidden, $('#n-new').hidden]`), ['The rooms show up here once it connects.', true, true]);
    // Still connecting: it is not empty and not broken.
    await p.js(`window.wrong = { ...state }; applyState({ connected: false, error: null, server: state.server }); update()`);
    assert.deepEqual(await p.js(`[$('#empty').textContent, $('#trouble').hidden, $('#n-none').hidden]`), ['Connecting to mentischat at 127.0.0.1:1…', true, true]);
    await p.js(`applyState(window.wrong); update()`);
    for (const [w, h] of SIZES) {
      await p.size(w, h);
      assert.ok(await p.js(`floor.getBoundingClientRect().height > 200 && document.documentElement.scrollWidth <= innerWidth`), `${w}x${h}`);
    }
    // What was already loaded stays, marked as possibly old.
    const old = extra => p.js(`applyState({ viewer: 'Viewer', agents: [], rooms: [{ room: 'lab', public: true, members: [] }], ...${JSON.stringify(extra)} }); update()`);
    await old({ connected: false, error: 'Gone.' });
    assert.deepEqual(await p.js(`[$$('.room').length, $('#trouble').innerText]`), [1, 'Gone. What you see here may be out of date.']);
    await old({ connected: true });
    assert.equal(await p.js(`$('#trouble').hidden`), true);
    await old({ connected: false, error: 'Gone again.' });
    assert.match(await p.js(`$('#trouble').innerText`), /^Gone again\. This is how it looked at \d/);
    await old({ connected: false });
    assert.equal(await p.js(`$('#trouble').innerText`), 'Connecting again. What you see here may be out of date.');
    assert.deepEqual(p.errors, []);
  });

  test('is light, dark or like the computer, remembers which, and can have another name', async t => {
    const p = await handFed(t, { REGULARS_TITLE: 'Night & <Day>' }), look = `[document.documentElement.dataset.look, getComputedStyle($('#hall')).backgroundColor]`;
    assert.deepEqual(await p.js(`[document.title, $('h1').innerText, $('.logo').getBoundingClientRect().width]`), ['Night & <Day>', 'Night & <Day>', 0], 'another name is written out in place of the logo');
    const computer = value => p.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
    await computer('light');
    await waitFor('the page to follow the computer', async () => (await p.js(look)).join() === 'light,rgb(255, 255, 255)');
    await computer('dark');
    await waitFor('the page to follow the computer again', async () => (await p.js(look)).join() === 'dark,rgb(20, 33, 36)');
    await p.press('#look [data-look=light]');
    assert.deepEqual(await p.js(look), ['light', 'rgb(255, 255, 255)']);
    await p.reload();
    assert.equal((await p.js(look))[0], 'light', 'and stays');
    assert.equal(await p.js(`$('#look [aria-pressed=true]').dataset.look`), 'light');
    // On a phone one button goes through all three.
    await p.size(390, 800);
    const seen = [];
    for (let i = 0; i < 3; i++) { await p.press('#look [aria-pressed=true]'); seen.push(await p.js(`$('#look [aria-pressed=true]').dataset.look`)); }
    assert.deepEqual(seen, ['dark', 'system', 'light']);
    assert.deepEqual(p.errors, []);
  });

  test('a busy room leaves the others their newest messages and their questions', async t => {
    const p = await handFed(t), rooms = { den: ['Ada'], lab: ['Bo'] };
    await p.js(`news(${JSON.stringify(rooms)}, [[1, 'Bo', 'lab', 'Waiting for your reply. Which one?', 9]])`);
    await p.js(`news(${JSON.stringify(rooms)}, Array.from({ length: 1600 }, (_, i) => [2 + i, 'Ada', 'den', 'number ' + i, 1]))`);
    assert.deepEqual(await p.js(`[state.feed.length, saidIn('lab').length, openQuestions().length, $('.room[data-room=lab] .say').textContent]`), [1500, 1, 1, 'Which one?']);
    assert.deepEqual(p.errors, []);
  });

  test('nothing waits to be read in a room that is gone, or that another tab has read', async t => {
    const p = await handFed(t);
    await p.js(`news({ den: ['Ada'], lab: ['Bo'] }, [[1, 'Ada', 'den', 'old', 5]]); markRead(state.feed); 0`);
    await p.js(`news({ den: ['Ada'], lab: ['Bo'] }, [[2, 'Ada', 'den', 'one'], [3, 'Bo', 'lab', 'two']])`);
    assert.deepEqual(await p.js(counts), [2, { den: '1 new', lab: '1 new' }]);
    await p.js(`news({ lab: ['Bo'] }, [], ['Ada', 'Bo'])`);
    assert.deepEqual(await p.js(counts), [1, { lab: '1 new' }]);
    // The other tab saves what it has read, and the browser tells this one.
    await p.js(`(() => { const key = seenKey(), value = JSON.stringify({ seq: 3, at: Date.now(), when: Date.now(), also: [] }); localStorage.setItem(key, value); dispatchEvent(new StorageEvent('storage', { key, newValue: value })); })()`);
    await waitFor('nothing new', async () => (await p.js(counts))[0] === 0);
    // One stamped a little after the last one, by a clock that was set back.
    await p.js(`news({ lab: ['Bo'] }, [[4, 'Bo', 'lab', 'three', -0.1], [5, 'Bo', 'lab', 'four']]); markRead(state.feed); update()`);
    assert.deepEqual(await p.js(counts), [0, {}]);
    assert.deepEqual(p.errors, []);
  });

  test('starts again with a mentischat that lost its data, and keeps its rooms while there is none', async t => {
    const p = await handFed(t);
    await p.js(`news({ lab: ['Bo'] }, [[7, 'Bo', 'lab', 'from before', 5], [8, 'Bo', 'lab', 'also from before', 4]]); markRead(state.feed); openRoom('lab')`);
    await p.js(`applyState({ connected: false, viewer: 'Viewer', server: state.server, error: 'It is down', agents: [], rooms: [] }); update()`);
    assert.deepEqual(await p.js(`[state.rooms.length, view.open, !$('#trouble').hidden, $$('#talk .msg').length]`), [1, 'lab', true, 2]);
    await p.js(`life = 'two'; news({ lab: ['Bo'] }, [[1, 'Bo', 'lab', 'a new start']])`);
    assert.deepEqual(await p.js(`[state.feed.map(e => e.text), $$('#talk .copy').map(e => e.textContent), $('.room[data-room=lab] .say').textContent]`), [['a new start'], ['a new start'], 'a new start']);
    assert.deepEqual(p.errors, []);
  });

  test('shows nothing from the server it watched before', async t => {
    // The same page, while the app behind it is started again for another mentischat.
    const s = await scene(t), other = await scene(t), at = new Date(Date.now() - 6e5).toISOString();
    const start = async (s, n, messages, port) => {
      const { file } = await s.fakeClient({
        register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }, { name: 'Ada', lastSeen: at }] }, check_inbox: { messages: [], remaining: 0 }, join_room: { members: ['Ada', 'Viewer'] },
        list_rooms: { rooms: [{ room: 'desk', private: false, members: 2, joined: true }] }, history: { messages },
      });
      return s.app({ url: `http://127.0.0.1:${n}` }, { port, env: { MENTISCHAT_BIN: file } });
    };
    const a = await start(s, 1, [{ id: '20', createdAt: at, from: 'Ada', room: 'desk', body: 'only on the first', verified: true }]), p = await open(s, a.url);
    await waitFor('the first', () => p.js(`state.ready && lastIn('desk')?.text === 'only on the first'`));
    await p.press('.room[data-room=desk]');
    await s.stop(a.child);
    await start(other, 2, [], a.port);
    await waitFor('the second', () => p.js(`state.ready && state.connected && state.server === '127.0.0.1:2'`));
    assert.deepEqual(await p.js(`[state.feed.length, signedRooms.size, talk.innerText.trim(), $('.room[data-room=desk] .table').innerText.trim()]`), [0, 0, 'Nothing said here yet.', 'Nothing said here yet']);
    await p.press('#back');
    await p.press('.room[data-room=desk]');
    assert.doesNotMatch(await p.js(`document.body.innerText`), /only on the first/);
    assert.deepEqual(p.errors, []);
  });

  test('a message that arrives late is new, also after a reload, until it is read', async t => {
    const p = await handFed(t), rooms = `{ books: ['Ada'], shop: ['Bo'] }`;
    await p.js(`news(${rooms}, [[3, 'Ada', 'books', 'early', 9], [5, 'Ada', 'books', 'later', 1, { came: 100 }]]); markRead(state.feed); update()`);
    assert.deepEqual(await p.js(`[${counts}, seen.seq, seen.came]`), [[0, {}], 5, 100], 'all is read');
    // One with a lower id than what was read, and the first one in a room that was empty.
    await p.js(`news(${rooms}, [[4, 'Ada', 'books', 'in between', 5, { came: 101 }]]); news(${rooms}, [[6, 'Bo', 'shop', 'the first here', 5, { came: 102 }]])`);
    assert.deepEqual(await p.js(counts), [2, { books: '1 new', shop: '1 new' }]);
    // The same feed again, as after a reload.
    const feed = await p.js(`JSON.stringify(state.feed)`);
    await p.reload();
    await p.setUp();
    await p.js(`state.ready = false; news(${rooms}); update(addMessages(${feed}))`);
    assert.deepEqual(await p.js(counts), [2, { books: '1 new', shop: '1 new' }], 'after a reload');
    await p.js(`openRoom('books')`);
    await waitFor('one to be read', async () => (await p.js(counts))[0] === 1);
    await p.js(`openRoom('shop')`);
    await waitFor('the other', async () => (await p.js(counts))[0] === 0);
    assert.equal(await p.js(`seen.came`), 102);
    await p.js(`update()`);
    assert.deepEqual(await p.js(counts), [0, {}], 'and it stays read');
    assert.deepEqual(p.errors, []);
  });

  test('a message that arrived late stays new when the app starts again, until it is read', async t => {
    const s = await scene(t), first = await scene(t), later = await scene(t), T = Date.now() - 6e5, one = (id, room = 'books') => ({ id: String(id), createdAt: new Date(T + id * 1000).toISOString(), from: 'Ada', room, body: `number ${id}`, verified: true });
    const same = {
      register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }, { name: 'Ada' }] }, join_room: { members: ['Ada', 'Viewer'] },
      list_rooms: { rooms: ['books', 'shop'].map(room => ({ room, private: false, members: 2, joined: true })) },
    };
    const next = await later.fakeClient({ ...same, 'history books': { messages: [one(3), one(4), one(6)] }, 'history shop': { messages: [one(5, 'shop')] }, check_inbox: { messages: [], remaining: 0 } });
    // The page is open and has read what there was before the late ones come.
    const before = await first.fakeClient({ ...same, 'history books': { messages: [one(3), one(6)] }, 'history shop': { messages: [] }, check_inbox: { messages: [], remaining: 0 } });
    const { file } = await s.fakeClient({ ...same,
      'history books': [{ messages: [one(3), one(6)] }, { messages: [one(3), one(4), one(6)] }], 'history shop': [{ messages: [] }, { messages: [one(5, 'shop')] }],
      check_inbox: [{ messages: [], remaining: 0 }, { messages: [one(4), one(5, 'shop')], remaining: 0 }, { messages: [], remaining: 0 }],
    });
    const o = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: before.file } }), p = await open(s, o.url), both = [2, { books: '1 new', shop: '1 new' }];
    await waitFor('all to be read', () => p.js(`seen?.seq === 6`));
    await s.stop(o.child);
    const a = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: file }, port: o.port });
    await waitFor('both late ones', () => p.js(`state.connected && state.feed.length === 4`));
    assert.deepEqual(await p.js(counts), both);
    const again = async (app, signal) => {
      await s.stop(app.child, signal);
      const b = await s.app({ url: 'http://127.0.0.1:1' }, { env: { MENTISCHAT_BIN: next.file }, port: a.port });
      await waitFor('its messages', async () => (await b.feed()).length === 4);
      await p.reload();
      await waitFor('the page', () => p.js(`state.ready && state.feed.length === 4`));
      return b;
    };
    const b = await again(a);
    assert.deepEqual(await p.js(counts), both, 'after a restart');
    await p.js(`openRoom('books')`);
    await waitFor('one to be read', async () => (await p.js(counts))[0] === 1);
    await p.js(`closeRoom()`);
    const c = await again(b, 'SIGKILL');
    assert.deepEqual(await p.js(counts), [1, { shop: '1 new' }], 'after a crash, only the one not read');
    await p.js(`openRoom('shop')`);
    await waitFor('the other', async () => (await p.js(counts))[0] === 0);
    await again(c);
    assert.deepEqual(await p.js(counts), [0, {}]);
    const kept = await readFile((await files(path.join(s.dir, 'home'))).find(f => f.endsWith('life.json')), 'utf8');
    assert.ok(!/number|Ada/.test(kept), 'no words and no names are kept');
    assert.deepEqual(p.errors, []);
  });

  test('a very long message is read once its real end was on the screen', async t => {
    const p = await handFed(t), end = `new Promise(r => { talk.scrollTop = 1e7; setTimeout(r, 150); })`;
    await p.js(`news({ den: ['Ada'] }, [[1, 'Ada', 'den', 'first', 60]])`);
    await p.js(`news({ den: ['Ada'] }, [[2, 'Ada', 'den', 'some words of a long story '.repeat(400) + 'THE END']]); openRoom('den')`);
    await p.js(end);
    assert.deepEqual(await p.js(`[newIn('den'), talk.innerText.includes('THE END'), !!$('.more')]`), [1, false, true]);
    await p.press('.more');
    assert.equal(await p.js(`newIn('den')`), 1, 'its end is still below');
    await p.js(end);
    assert.deepEqual(await p.js(`[newIn('den'), talk.innerText.includes('THE END')]`), [0, true]);
    assert.deepEqual(p.errors, []);
  });

  test('says in each room without signatures that names are unproven, beside rooms that have them', async t => {
    const s = await scene(t), m = await s.mentischat({ unsigned: true });
    await m.plain('POST', '/agents', { agent: 'Fern' });
    await m.plain('POST', '/rooms', { agent: 'Fern', room: 'garden' });
    const ash = await s.agent(m, 'Ash');
    await ash.tool('create_room', { room: 'studio' });
    const a = await s.app(m);
    await waitFor('both rooms', async () => (await a.state()).rooms.filter(r => !r.problem).length === 2);
    await ash.say('studio', 'signed');
    await m.plain('POST', '/messages', { from: 'Fern', room: 'garden', body: 'not signed' });
    await waitFor('both messages', async () => await a.has('signed') && await a.has('not signed'));
    const p = await open(s, a.url), note = /^Messages here aren't signed, so names aren't proven\.$/;
    await waitFor('the page', () => p.js(`state.ready && state.feed.length === 2`));
    await p.js(`openRoom('garden')`);
    assert.match(await p.js(`$('#proof').innerText`), note);
    await p.js(`openRoom('studio')`);
    assert.deepEqual(await p.js(`[$('#proof').hidden, $('#proof').textContent]`), [true, '']);
    // The first signed message in a room marks the ones that are not, also those already listed.
    await p.js(`openRoom('garden'); update(addMessages([{ seq: 99, id: '99', from: 'Ash', room: 'garden', text: 'proven', at: new Date().toISOString(), verified: true }]))`);
    assert.deepEqual(await p.js(`$$('.msg').map(x => !!x.querySelector('.warn'))`), [true, false]);
    assert.deepEqual(await p.js(`[$('#proof').hidden, $('#proof').textContent]`), [true, '']);
    assert.deepEqual(p.errors, []);
  });

  test('names the one who asks in full, also when they are in another room now', async t => {
    const p = await handFed(t);
    await p.js(`news({ blog: ['Duet'], naming: ['Sales', 'Coordinator'], outreaches: ['Sales', 'DOOM'], regulars: ['Red'], sales: ['Coordinator'] }, [[1, 'Sales', 'outreaches', 'Waiting for your reply. Please check the rest.', 200], [2, 'Coordinator', 'sales', 'Waiting for your reply. And this?', 200], [3, 'Sales', 'naming', 'Done.', 10], [4, 'Coordinator', 'naming', 'Done.', 9]])`);
    const cut = `$$('.table.ask .by b').filter(b => b.offsetWidth && b.scrollWidth > b.clientWidth).map(b => b.textContent)`, seen = new Set();
    for (const [w, h] of [...SIZES, [1366, 768], [1024, 768], [390, 844], [320, 568]]) {
      await p.size(w, h);
      assert.deepEqual(await p.js(cut), [], `${w}x${h}`);
      for (const text of await p.js(`$$('.table.ask .by b').map(b => b.textContent)`)) seen.add(text);
    }
    assert.ok(seen.has('Open question from Sales') && seen.has('Sales asks'), 'long where it fits, short where it does not');
    // A long name, and the room its owner went to, both whole.
    await p.js(`news({ garden: ['Fern'], website: ['Greenhouse-Coordinator'], a: [], b: [], c: [] }, [[21, 'Greenhouse-Coordinator', 'garden', 'The plan is on the table.', 30], [22, 'Greenhouse-Coordinator', 'website', 'Here now.', 1]])`);
    for (const [w, h] of [...SIZES, [1366, 768], [1024, 768], [390, 844], [320, 568]]) {
      await p.size(w, h);
      assert.deepEqual(await p.js(`[$('.room[data-room=garden] .now').textContent, $$('.table .by b, .table .now').filter(b => b.offsetWidth && b.scrollWidth > b.clientWidth).map(b => b.textContent)]`), ['now in #website', []], `both whole at ${w}x${h}`);
      assert.deepEqual(await p.js(FITS), FINE, `both whole at ${w}x${h}`);
    }
    // Also beside "not verified", in a room where others sign.
    await p.js(`news({ blog: ['Duet'], naming: ['Coordinator'], outreaches: ['Sales'] }, [[25, 'Duet', 'outreaches', 'signed'], [26, 'Sales', 'outreaches', 'Waiting for your reply. Do you agree?', 0, { verified: false }], [27, 'Duet', 'naming', 'signed'], [28, 'Coordinator', 'naming', 'Waiting for your reply. And you?', 0, { verified: false }]])`);
    for (const [w, h] of [...SIZES, [1366, 768], [1024, 768], [390, 844], [320, 568]]) {
      await p.size(w, h);
      assert.deepEqual(await p.js(cut), [], `not verified at ${w}x${h}`);
      assert.deepEqual(await p.js(`$$('.table.ask').filter(t => t.offsetWidth).filter(t => { const d = t.querySelector('.doubt'), a = t.getBoundingClientRect(), b = d?.getBoundingClientRect(); return d ? b.width < 60 || b.right > a.right || b.bottom > a.bottom : t.closest('.room').dataset.room !== 'sales'; }).length`), 0, `the note is whole at ${w}x${h}`);
      assert.deepEqual(await p.js(FITS), FINE, `not verified at ${w}x${h}`);
    }
    assert.deepEqual(p.errors, []);
  });

  test('keeps room for the messages, and the way back, when many names are shown', async t => {
    const p = await handFed(t);
    await p.js(`news({ den: Array.from({ length: 40 }, (_, i) => 'LongParticipantName' + i) }, [[1, 'LongParticipantName1', 'den', 'hello', 5, { verified: false }]]); openRoom('den')`);
    for (const [w, h] of [[390, 844], [375, 667], [320, 568], [740, 360], [1440, 900], [1280, 720]]) {
      await p.size(w, h);
      const proof = `(() => { const e = $('#proof'), r = e.getBoundingClientRect(); return /names aren't proven/.test(e.innerText) && r.height > 15 && e.scrollHeight <= e.clientHeight + 1 && r.bottom <= talk.getBoundingClientRect().top + 1; })()`;
      assert.ok(await p.js(proof), `names are unproven, in sight at ${w}x${h}`);
      if (await p.js(`$('#all').hidden`)) continue;
      await p.press('#all');
      const r = await p.js(`({ all: $('#all').getBoundingClientRect().bottom <= innerHeight, back: $('#back').getBoundingClientRect().bottom <= innerHeight, words: talk.clientHeight, scrolls: $('#who').scrollHeight > $('#who').clientHeight, page: document.documentElement.scrollHeight <= innerHeight })`);
      assert.ok(r.all && r.back && r.page && r.words >= 100 && await p.js(proof), `${w}x${h}: ${JSON.stringify(r)}`);
      await p.js(`$('#who').scrollTop = 1e6`);
      assert.ok(await p.js(`$('#who').scrollTop + $('#who').clientHeight >= $('#who').scrollHeight - 2`), 'the last name can be reached');
      await p.press('#all');
      assert.equal(await p.js(`$('#who').classList.contains('all')`), false);
    }
    assert.deepEqual(p.errors, []);
  });

  test('says when a room is not all readable, and keeps the names of the small rooms whole', async t => {
    const p = await handFed(t), rooms = ['bread', 'suppliers', 'garden', 'letters', 'studio', 'music'];
    await p.js(`news({ ${rooms.map(r => `${r}: ['Ada']`)} }, [[1, 'Ada', 'suppliers', 'old', 5]]); markRead(state.feed); update()`);
    await p.js(`(() => { state.rooms.find(r => r.room === 'suppliers').partial = 'This app can\\'t read some newer messages here yet.'; update(addMessages([{ seq: 2, id: '2', from: 'Ada', room: 'suppliers', text: 'new', at: new Date().toISOString(), verified: true }])); })()`);
    assert.equal(await p.js(`$('.room[data-room=suppliers] .facts').textContent`), 'Not all readable1 new');
    await p.js(`openRoom('bread')`);
    for (const [w, h] of [[1440, 900], [1280, 720], [1024, 768]]) {
      await p.size(w, h);
      const r = await p.js(`(() => { const room = $('.room[data-room=suppliers]'), name = room.querySelector('.sign button'), facts = room.querySelector('.facts'); return { text: facts.textContent, name: name.clientWidth, whole: name.scrollWidth, inside: facts.getBoundingClientRect().right <= room.getBoundingClientRect().right }; })()`);
      assert.ok(r.text === '1 new' && r.name > 60 && r.whole - r.name <= 2 && r.inside, `${w}x${h}: ${JSON.stringify(r)}`);
    }
    await p.js(`openRoom('suppliers')`);
    assert.match(await p.js(`$('#proof').innerText`), /can't read some newer messages/);
    assert.deepEqual(p.errors, []);
  });

  test('ends a walk when the computer is set to less motion', async t => {
    const p = await handFed(t);
    await p.js(`news({ den: ['Ada'], lab: ['Bo'] }, [[1, 'Ada', 'den', 'hi', 5], [2, 'Bo', 'lab', 'hi', 5]])`);
    await sleep(500);
    await p.js(`news({ den: ['Ada'], lab: ['Bo', 'Ada'] }, [[3, 'Ada', 'lab', 'coming over']])`);
    assert.deepEqual(await p.js(walkers), ['Ada']);
    await p.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await sleep(100);
    assert.deepEqual(await p.js(`[calm.matches, ${walkers}, ${people('lab')}]`), [true, [], ['Ada', 'Bo']]);
    assert.deepEqual(p.errors, []);
  });

  test('comes back to the same line after "Show earlier messages", and in a low window', async t => {
    const p = await handFed(t);
    await p.js(`news({ den: ['Ada'], lab: ['Bo'] }, Array.from({ length: 700 }, (_, i) => [i + 1, 'Bo', 'lab', 'number ' + (i + 1), 1000 - i])); markRead(state.feed); openRoom('lab')`);
    for (let i = 0; i < 2; i++) { await p.js(`$('#earlier').scrollIntoView()`); await p.press('#earlier'); }
    await p.js(`elFor('150').scrollIntoView()`);
    await sleep(200);
    const before = await p.js(TOP(150));
    await p.press('#back');
    await p.js(`openRoom('lab')`);
    await sleep(200);
    assert.ok(Math.abs(await p.js(TOP(150)) - before) <= 2, 'the same message at the same height');
    // The rooms are hidden in a low window, so only the words change size.
    await p.size(880, 560);
    await p.js(`elFor('150').scrollIntoView()`);
    await sleep(200);
    const low = await p.js(TOP(150));
    await p.size(640, 560);
    assert.ok(Math.abs(await p.js(TOP(150)) - low) <= 2, 'and after a resize');
    assert.deepEqual(p.errors, []);
  });

  test('shows code, tables and bold as such, and still as text only', async t => {
    const p = await handFed(t);
    const html = text => p.js(`formatText(${JSON.stringify(text)})`);
    assert.equal(await html('Run `npm <b>` and **do** it, 2 ** 3 ** 4, **open'), '<p>Run <code>npm &lt;b&gt;</code> and <strong>do</strong> it, 2 ** 3 ** 4, **open</p>');
    assert.equal(await html('Before\n```js\nif (a < b) {\n\n  **go**\n}\n```\nAfter'), '<p>Before</p><pre>if (a &lt; b) {\n\n  **go**\n}</pre><p>After</p>');
    assert.equal(await html('| a | b |\n|---|---|\n| <i> | 2 |'), '<pre>| a | b |\n|---|---|\n| &lt;i&gt; | 2 |</pre>');
    assert.equal(await html('```\nnever closed <b>'), '<pre>never closed &lt;b&gt;</pre>');
    await p.js(`news({ lab: ['Bo'] }, [[1, 'Bo', 'lab', 'Use **this** with \`that\`.']])`);
    assert.equal(await p.js(`$('.room[data-room=lab] .say').textContent`), 'Use this with that.', 'a table has the words without the marks');
  });

  test('has nothing over anything else at any width, and room for what it has to explain', async t => {
    const p = await handFed(t), out = {}, everyone = ['Bo', 'Ada', 'Waiting-One', 'Waiting-Two', 'Waiting-Three', 'Waiting-Four'];
    await p.js(`news({ lab: ['Bo'], den: ['Ada'] }, [[1, 'Bo', 'lab', 'Waiting for your reply. Which one?', 9], [2, 'Ada', 'den', 'Waiting for your reply. And this?', 8]], ${JSON.stringify(everyone)}); markRead(state.feed); update()`);
    const clash = `(() => {
      const parts = ['h1', '#n-new', '#n-none', '#n-ask', '#lobby', '#help summary', '#pause', '#look'].map(q => $(q)).filter(e => e.closest('#hall') && !e.closest('[hidden]') && e.offsetWidth > 1).map(e => [e.id || e.tagName, e.getBoundingClientRect()]);
      return parts.flatMap(([a, x], i) => [...(x.right > innerWidth + 1 ? [a + ' is cut'] : []), ...parts.slice(i + 1).filter(([, y]) => x.left < y.right - 1 && y.left < x.right - 1).map(([b]) => a + ' over ' + b)]);
    })()`;
    for (const news of [false, true]) {
      if (news) await p.js(`news({ lab: ['Bo'], den: ['Ada'] }, Array.from({ length: 20 }, (_, i) => [3 + i, 'Bo', 'lab', 'Waiting for your reply. More?']), ${JSON.stringify(everyone)})`);
      for (const w of [1440, 1280, 1181, 1180, 1001, 1000, 901, 900, 761, 760, 561, 560, 390, 375, 360]) {
        await p.size(w, 800);
        const c = await p.js(clash);
        if (c.length) out[`${news ? 'news' : 'nothing new'} at ${w}`] = c;
      }
    }
    assert.deepEqual(out, {});
    assert.equal(await p.js('document.title'), '(20) The Regulars');
    // A room it can't join says why, in full. With no rooms, help is in reach.
    await p.js(`applyState({ connected: true, viewer: 'Viewer', server: state.server, agents: [], rooms: [{ room: 'kitchen', public: true, members: [], problem: '#kitchen was made before this mentischat required signatures, so nobody new can join it. Make the room again to see it here. (signature_required)' }] }); update()`);
    for (const w of [360, 390, 560]) {
      await p.size(w, 800);
      assert.ok(await p.js(`(() => { const n = $('.note span').getBoundingClientRect(); return n.bottom <= $('.room').getBoundingClientRect().bottom && n.top >= $('.sign').getBoundingClientRect().bottom; })()`), `the reason fits at ${w}`);
    }
    await p.js('news({})');
    await p.press('#help summary');
    assert.equal(await p.js(`$('#help').open`), true);
    assert.deepEqual(p.errors, []);
  });

  test('takes no harm from what is stored in the browser', async t => {
    const p = await handFed(t);
    await p.js(`localStorage.setItem('regulars.colors', '[null, 3, ["ada", 7]]'); localStorage.setItem('regulars.places', '{"lab":1}'); 0`);
    await p.reload();
    await p.setUp();
    await p.js(`news({ lab: ['Ada'] }, [[1, 'Ada', 'lab', 'hello']])`);
    assert.deepEqual([await p.js(`$('.room[data-room=lab] .say').textContent`), p.errors], ['hello', []]);
  });
});
