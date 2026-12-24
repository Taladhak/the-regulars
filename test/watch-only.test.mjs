// Watch only: the app cannot send, and its page cannot make it do anything.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { MentisClient, TOOLS } from '../lib/client.mjs';
import { ROOT, connected, files, real, scene } from './helpers.mjs';

describe('watch only', () => {
  test('the client wrapper refuses to send or leave before the client hears of it', async t => {
    const s = await scene(t);
    const { file, asked } = await s.fakeClient({ list_agents: { agents: [] } });
    const c = new MentisClient({ bin: file, serverArgs: [], keyDir: s.dir });
    await c.start();
    t.after(() => c.stop());
    for (const tool of ['send_message', 'deregister', 'invite', 'create_room', 'leave_room', 'tools/list', '', 'constructor']) {
      await assert.rejects(c.ask(tool, { agent: 'Viewer' }), { code: 'not_allowed' }, tool);
    }
    await assert.rejects(c.ask('register', { agent: 'Alpha', reclaim: true }), { code: 'not_allowed' });
    await c.ask('list_agents');
    assert.equal(await readFile(asked, 'utf8'), 'list_agents {}\n', 'only the allowed question arrived');
    assert.deepEqual([...TOOLS], ['register', 'list_agents', 'list_rooms', 'join_room', 'history', 'check_inbox']);
  });

  test('the code has one way to the client and one plain request, a room join', async () => {
    const src = await readFile(path.join(ROOT, 'server.mjs'), 'utf8');
    const lib = (await Promise.all((await files(path.join(ROOT, 'lib'))).map(f => readFile(f, 'utf8')))).join('\n');
    const all = src + lib;
    assert.equal((lib.match(/spawn\(/g) || []).length, 1, 'only the wrapper starts mentischat');
    assert.equal((all.match(/fetch\(/g) || []).length, 2, 'one join, one check of this app\'s own page');
    assert.match(src, /fetch\(`\$\{watched\.url\}\/rooms\/\$\{encodeURIComponent\(room\)\}\/members`, \{\s*method: 'POST'/);
    assert.match(src, /fetch\(`\$\{url\}\/api\/health`/);
    for (const bad of ['send_message', "'deregister'", '/messages`', '/signed/', 'new WebSocket', 'shell: true', 'exec(']) assert.ok(!all.includes(bad), `the code mentions ${bad}`);
  });

  test('the page offers no way to make the app do anything', real, async t => {
    const s = await scene(t), m = await s.mentischat(), a = await s.app(m);
    await connected(a);
    for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await fetch(`${a.url}/api/state`, { method })).status, 405);
    for (const p of ['/send_message', '/api/send_message', '/api/call?tool=deregister', '/lib/client.mjs', '/keys', '/..%2fserver.mjs', '/name.json']) {
      assert.equal((await fetch(a.url + p)).status, 404, p);
    }
    // Nor to stop it: an address that is none is refused.
    const odd = await new Promise((ok, no) => http.get({ port: a.port, host: '127.0.0.1', path: '//' }, r => { r.resume(); ok(r.statusCode); }).on('error', no));
    assert.deepEqual([odd, (await fetch(`${a.url}/api/health`)).status], [400, 200]);
    // A website that points its own name at this machine gets nothing.
    const [status, text] = await new Promise((ok, no) => http.get({ port: a.port, host: '127.0.0.1', path: '/api/state', headers: { host: 'evil.example' } }, r => {
      let body = '';
      r.on('data', d => { body += d; }).on('end', () => ok([r.statusCode, body]));
    }).on('error', no));
    assert.equal(status, 403);
    assert.equal(text, `This page only answers at its own address. Open ${a.url} instead.\n`, 'says where to go, and nothing else');
  });
});
