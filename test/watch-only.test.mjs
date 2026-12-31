// Watch only: the app cannot send, and its page cannot make it do anything.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { connected, real, scene } from './helpers.mjs';

describe('watch only', () => {
  test('the page offers no way to make the app do anything', real, async t => {
    const s = await scene(t), m = await s.mentischat(), a = await s.app(m);
    await connected(a);
    for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await fetch(`${a.url}/api/state`, { method })).status, 405);
    for (const p of ['/send_message', '/api/send_message', '/api/call?tool=deregister', '/src/client.rs', '/keys', '/..%2fCargo.toml', '/name.json']) {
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
