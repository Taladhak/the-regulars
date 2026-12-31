// Starting the app when a copy is already there. The second start may lead to
// the first one's page only if that page is as private as what was asked for.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { real, scene, sleep, waitFor } from '../helpers.mjs';
import { NOWHERE, ask, fakeBrowser, start } from './app.mjs';

const MARK = 'zq-private';
const missing = s => ({ MENTISCHAT_BIN: path.join(s.dir, MARK, 'nothing') });
// 127.1 reaches only this computer, and isn't one of the names the app knows for it.
const SHARED = { REGULARS_HOST: '127.1' };
const says = async a => { await waitFor('the page to say what is wrong', async () => (await a.state()).error, 15000); return (await ask(a, '/api/state')).body; };

// The second start: how it ended, or that it runs, and what the page it leads to
// shows. It leads to a page when it ends well or serves one of its own. One that
// refuses may name the copy in the way: its reader has to know which one to stop.
async function again(s, options) {
  const browser = await fakeBrowser(s), { child } = await start(s, { ...options, wait: false, browser });
  const url = () => [...child.out.matchAll(/http:\/\/([\d.]+):(\d+)/g)].map(m => ({ host: m[1], port: Number(m[2]) })).filter(u => u.port !== 1).at(-1);
  await waitFor('the second start to end or to serve', () => child.exitCode !== null || / at http:\/\/\S+:\d+, watching/.test(child.out), 20000);
  const refused = child.exitCode !== null && child.exitCode !== 0, at = refused ? null : url(), shown = at ? (await ask(at, '/api/state').catch(() => ({ body: '' }))).body : '';
  // The browser may still be on its way when the app has ended. One that was
  // asked for shows up in time; that none was can only be seen by waiting.
  if (child.exitCode === 0) await waitFor('the browser to be asked', async () => (await browser.asked()).length, 10000);
  await sleep(300);
  return { code: child.exitCode, out: child.out, shown, refused, opened: await browser.asked(), url: at && `http://${at.host}:${at.port}` };
}
// Not led to the page that shows more. If it refuses, then for this reason and
// not by breaking down, and without telling the path itself.
function keptAway(second) {
  assert.ok(!second.shown.includes(MARK), `it leads to a page that says where: code ${second.code}, ${second.out}`);
  if (!second.refused) return;
  assert.equal(second.code, 1);
  assert.deepEqual(second.opened, [], 'no browser is asked for');
  assert.doesNotMatch(second.out, /already watching/);
  assert.match(second.out, /already running at http:\/\/127\.[\d.]*1:\d+.*Stop that one first/);
  assert.ok(!second.out.includes(MARK), second.out);
}

describe('a copy that is already there', real, () => {
  test('is for this computer only, and a page for others is asked for: never led to its page', async t => {
    const s = await scene(t), env = missing(s), first = await start(s, { env });
    assert.ok((await says(first)).includes(MARK));
    keptAway(await again(s, { env: { ...env, ...SHARED }, port: first.port }));
  });

  test('is for others, and a page for this computer only is asked for: refused, and its page goes on hiding where', async t => {
    const s = await scene(t), env = missing(s), first = await start(s, { env: { ...env, ...SHARED } });
    assert.ok(!(await says(first)).includes(MARK));
    const second = await again(s, { env, port: first.port });
    keptAway(second);
    assert.ok(second.refused, 'it does not pass for what was asked');
    assert.ok(!(await ask(first, '/api/state')).body.includes(MARK));
  });

  for (const [what, more] of [['for this computer', {}], ['for others', SHARED]]) test(`was started the same way (${what}): the second start leads to it and ends well`, async t => {
    const s = await scene(t), env = { ...missing(s), ...more }, first = await start(s, { env });
    await says(first);
    const second = await again(s, { env, port: first.port });
    assert.equal(second.code, 0, second.out);
    assert.match(second.out, /already watching/);
    assert.deepEqual(second.opened.map(u => u.replace(/\/$/, '')), [second.url], 'and the browser is asked for its page, once');
  });

  test('is an older one that doesn\'t say whether it hides: never taken for one that does', async t => {
    const s = await scene(t), body = JSON.stringify({ app: 'the-regulars', version: '2.0.0', server: NOWHERE.url, error: MARK });
    const old = http.createServer((q, r) => r.setHeader('content-type', 'application/json').end(body));
    await new Promise(done => old.listen(0, '127.0.0.1', done));
    t.after(() => { old.closeAllConnections(); old.close(); });
    const plain = await again(s, { env: missing(s), port: old.address().port, home: 'plain' });
    assert.equal(plain.code, 0, `nothing has to be hidden, so the older one will do: ${plain.out}`);
    const second = await again(s, { env: { ...missing(s), ...SHARED }, port: old.address().port });
    keptAway(second);
  });
});
