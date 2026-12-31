// A page in a real browser: Chrome or Chromium (CHROME_BIN, or the usual
// places) without a window. Tests are skipped, and say so, when there is none.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NEEDS_BIN, sleep, waitFor } from './helpers.mjs';

const CHROME = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(f => f && existsSync(f));
export const real = { skip: NEEDS_BIN || (CHROME ? false : 'no Chrome found (set CHROME_BIN)'), concurrency: 3, timeout: 240000 };

// A browser tab. js runs code in the page and returns its value.
export async function open(s, url) {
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

export const SIZES = [[1440, 900], [1280, 720], [1060, 768], [1920, 1080], [2560, 1440], [375, 812], [720, 450], [1440, 900]];
// Everything drawn is inside its room, and nothing covers a name, the words or a sign.
export const FITS = `(() => {
  const seen = e => !e.closest('[hidden]') && e.offsetWidth > 0, r = e => e.getBoundingClientRect(), hit = (p, q) => p.left < q.right - 1 && q.left < p.right - 1 && p.top < q.bottom - 1 && q.top < p.bottom - 1;
  const inside = (q, f) => q.left >= f.left - 1 && q.right <= f.right + 1 && q.top >= f.top - 1 && q.bottom <= f.bottom + 1;
  const rooms = $$('.room').filter(seen).map(r), names = $$('.one .name span').filter(seen), tables = $$('.table').filter(seen), bodies = $$('.one canvas').filter(seen);
  const clash = (a, b) => a.flatMap(x => b.filter(y => x !== y && hit(r(x), r(y)))).length;
  return { sideways: floor.scrollWidth > floor.clientWidth || document.documentElement.scrollWidth > innerWidth, outside: [...names, ...tables, ...bodies].filter(e => !rooms.some(f => inside(r(e), f))).length,
    names: clash(names, names), words: clash(names, tables), signs: $$('.sign').filter(seen).filter(e => hit(r(e.querySelector('h2 > *')), r(e.querySelector('.facts')))).length };
})()`;
export const FINE = { sideways: false, outside: 0, names: 0, words: 0, signs: 0 };
