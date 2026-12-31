// Watch only, seen from outside: everything the app asks of anyone is written
// down while it lives a whole life, and anything that is not on the short list
// fails. It uses none of the app's code, so it holds for any program.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { connected, freePort, scene, sleep, waitFor } from './helpers.mjs';

// ---- The list ---------------------------------------------------------------

// Each tool, with every argument it may be given. `history` with `with` would
// read someone's direct messages, and `register` with `reclaim` would take a
// name back from someone.
const TOOLS = {
  register: ['agent', 'harness_name', 'harness_version', 'description'],
  list_agents: ['after'],
  list_rooms: ['agent', 'after'],
  join_room: ['agent', 'room'],
  leave_room: ['agent', 'room'],
  history: ['agent', 'room', 'before'],
  check_inbox: ['agent', 'wait_ms', 'limit'],
};

// What is wrong with what a program asked, in words. `is` says what this
// mentischat knows: the names it gave the app, its plain rooms, and the rooms
// whose agents had all left.
function wrong(asked, is) {
  const out = [];
  for (const { to, ...a } of asked) {
    const no = why => out.push(`${to}: ${why}: ${JSON.stringify(a)}`);
    if (to === 'client start') {
      const at = a.args.indexOf('--harness');
      if (a.args.slice(0, 2).join(' ') !== 'client run') no('only `client run` is for watching');
      if (a.args[at + 1] !== 'the-regulars' || at < 0) no('it does not say who it is');
      if (a.args.length !== 6 || a.args[a.args.indexOf(is.server[0]) + 1] !== is.server[1]) no(`not just ${is.server.join(' ')}`);
      if (a.env.server !== null || a.env.ca !== null) no('a variable left in the shell decides which server');
      if (!a.env.keys?.startsWith(is.home + path.sep) || path.basename(a.env.keys) !== 'keys') no('its keys are not in the app\'s own folder');
    } else if (to === 'client') {
      if (['initialize', 'notifications/initialized'].includes(a.method)) continue;
      if (a.method !== 'tools/call' || !Object.hasOwn(TOOLS, a.tool)) { no('not allowed'); continue; }
      for (const k of Object.keys(a.args)) if (!TOOLS[a.tool].includes(k)) no(`not allowed with ${k}`);
      if (a.tool !== 'register' && 'agent' in a.args && !is.names.includes(a.args.agent)) no('as someone else');
      if (a.tool === 'leave_room' && !a.empty) no('left a room that is not empty');
    } else if (to === 'mentischat') {
      const [, room, who] = a.url.match(/^\/rooms\/([^/?]+)\/members(?:\/([^/?]+))?$/) || [];
      const body = (() => { try { return JSON.parse(a.body); } catch (_) { return null; } })();
      const join = a.method === 'POST' && is.plain.includes(room) && !who && body && Object.keys(body).join() === 'agent' && is.names.includes(body.agent);
      const leave = a.method === 'DELETE' && is.plain.includes(room) && is.names.includes(who) && !a.body && a.empty;
      const limit = a.method === 'POST' && a.url === '/mcp' && body?.method === 'initialize';
      const which = a.method === 'GET' && a.url === '/health' && !a.body;
      if (!join && !leave && !limit && !which) no('not allowed');
    } else if (to === 'the page\'s port') {
      if (a.method !== 'GET' || a.url !== '/api/health' || a.body) no('not allowed');
    } else no('nobody may be asked there');
  }
  return out;
}

// ---- Those it could ask -----------------------------------------------------

// Whatever comes in over plain HTTP, also what is not HTTP. `answer` is told
// what was asked, and gives [status, body], or nothing to hang up.
async function listener(t, to, asked, answer) {
  const web = http.createServer((q, r) => {
    let body = '';
    q.on('data', d => { body += d; }).on('end', () => {
      const a = { to, method: q.method, url: q.url, body };
      asked.push(a);
      const said = answer(a);
      if (said) r.writeHead(said[0], { 'content-type': 'application/json' }).end(JSON.stringify(said[1])); else q.socket.destroy();
    });
  });
  for (const kind of ['upgrade', 'connect']) web.on(kind, (q, socket) => { asked.push({ to, method: kind, url: q.url, body: '' }); socket.destroy(); });
  web.on('clientError', (e, socket) => { if (e.rawPacket) asked.push({ to, method: 'not HTTP', url: '', body: e.rawPacket.toString('latin1').slice(0, 80) }); socket.destroy(); });
  await new Promise(r => web.listen(0, '127.0.0.1', r));
  t.after(() => { web.closeAllConnections(); web.close(); });
  return web.address().port;
}

// A mentischat that is only in this test. What its client is asked, and what
// arrives without the client, goes to `asked`. The test changes the rest.
async function madeUp(t, s, asked) {
  const w = {
    names: [], signedIn: false, down: false, webDown: false, rooms: new Map(), inbox: [], page: {}, warnings: [], clients: new Set(), id: 1000,
    refused: new Set(['Viewer']), // names that belong to someone else
    // Off the roster is out of every room too.
    drop: () => { w.signedIn = false; for (const r of w.rooms.values()) r.joined = false; },
    empty: room => { const r = w.rooms.get(room); return !!r && r.members.length === 0; },
    say: (room, body, more = {}) => {
      const m = { id: String(++w.id), createdAt: new Date().toISOString(), from: 'Alpha', room, body, verified: true, ...more };
      if (room) w.rooms.get(room).said.push(m);
      w.inbox.push(m);
    },
  };
  const gone = { error: 'client_error', message: 'daemon unreachable: connection refused' }, me = () => w.names.at(-1);
  const now = () => new Date().toISOString();
  const tools = {
    register: ({ agent }) => {
      if (w.refused.has(agent)) return { error: 'name_taken', message: `${agent} is taken; pass reclaim: true to take it back`, reason: 'registered', suggestions: [] };
      if (me() !== agent) w.names.push(agent);
      w.signedIn = true;
      return { agent };
    },
    // Two pages, as a long list has.
    list_agents: ({ after }) => after ? { agents: [{ name: 'Beta', lastSeen: now() }] }
      : { agents: [...(w.signedIn ? [{ name: me(), lastSeen: now() }] : []), { name: 'Alpha', lastSeen: now() }], next: 'Alpha' },
    list_rooms: ({ after }) => {
      const all = [...w.rooms].map(([room, r]) => ({ room, private: !!r.private, members: r.members.length + (r.joined ? 1 : 0), joined: r.joined }));
      return after ? { rooms: all.slice(1) } : { rooms: all.slice(0, 1), ...(all.length > 1 ? { next: all[0].room } : {}) };
    },
    join_room: ({ room }) => {
      const r = w.rooms.get(room);
      if (!r || r.plain) return { error: 'room_not_found' };
      if (r.shut) return { error: 'forbidden', message: 'only for its members' };
      r.joined = true;
      return { members: [...r.members, me()] };
    },
    leave_room: ({ room }) => { w.rooms.delete(room); return { room, deleted: true }; },
    history: ({ room, before = Infinity }) => {
      const said = (w.rooms.get(room)?.said || []).filter(m => Number(m.id) < before), page = said.slice(-80);
      return { messages: page, ...(said.length > page.length ? { next: page[0].id } : {}) };
    },
    check_inbox: async ({ wait_ms: wait = 0 }) => {
      for (const end = Date.now() + wait; Date.now() < end && !w.inbox.length && !Object.keys(w.page).length && !w.down;) await sleep(50);
      if (w.down) return gone;
      const page = { messages: w.inbox.splice(0), remaining: 0, warnings: w.warnings, ...w.page };
      w.page = {};
      return page;
    },
  };
  // Its client only passes on what it hears, so that nothing is decided there.
  const lines = net.createServer(socket => {
    let buf = '', turn = Promise.resolve();
    w.clients.add(socket);
    socket.on('close', () => w.clients.delete(socket)).on('error', () => {});
    socket.on('data', d => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        const m = JSON.parse(buf.slice(0, i));
        if (m.start) { asked.push({ to: 'client start', args: m.start, env: m.env }); continue; }
        const call = m.method === 'tools/call', tool = call ? m.params.name : undefined, args = call ? m.params.arguments ?? {} : undefined;
        asked.push(call ? { to: 'client', method: m.method, tool, args, ...(tool === 'leave_room' && { empty: w.empty(args.room) }) } : { to: 'client', method: m.method });
        if (m.id === undefined) continue;
        turn = turn.then(async () => {
          // A tool that isn't on the list works too: it must not be this that stops the app.
          const body = !call ? null : w.down ? gone : !w.signedIn && args.agent && tool !== 'register' ? { error: 'unregistered' } : await (tools[tool] || (() => ({ ok: true })))(args);
          if (!socket.destroyed) socket.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: call ? { content: [{ type: 'text', text: JSON.stringify(body) }], isError: !!body.error } : {} }) + '\n');
        });
      }
    });
  });
  await new Promise(r => lines.listen(0, '127.0.0.1', r));
  t.after(() => { for (const c of w.clients) c.destroy(); lines.close(); });
  w.file = path.join(s.dir, 'bin', 'mentischat');
  await mkdir(path.dirname(w.file), { recursive: true });
  // When it is told to stop, it first passes on what was still said to it.
  await writeFile(w.file, `#!${process.execPath}
const { MENTISCHAT_SERVER: server = null, MENTISCHAT_CA_FILE: ca = null, MENTISCHAT_CLIENT_DIR: keys = null } = process.env;
const s = require('net').connect(${lines.address().port}, '127.0.0.1');
s.write(JSON.stringify({ start: process.argv.slice(2), env: { server, ca, keys } }) + '\\n');
process.stdin.pipe(s);
s.pipe(process.stdout);
s.on('error', () => {}).on('close', () => process.exit());
process.stdout.on('error', () => {});
process.on('SIGTERM', () => setTimeout(() => process.exit(), 300));
`);
  await chmod(w.file, 0o755);
  // What the app asks mentischat without the client.
  w.web = await listener(t, 'mentischat', asked, a => {
    const [, room, who] = a.url.match(/^\/rooms\/([^/?]+)\/members(?:\/([^/?]+))?$/) || [], r = w.rooms.get(room);
    if (a.method === 'DELETE') a.empty = w.empty(room);
    if (w.down || w.webDown) return null;
    if (a.url === '/mcp') return [200, { result: { instructions: 'An agent that has not called history for 1 hour is dropped from the roster with its mail.' } }];
    if (r?.plain && a.method === 'POST' && !who) { r.joined = true; return [200, { room, members: [...r.members, me()] }]; }
    if (r?.plain && a.method === 'DELETE') { w.rooms.delete(room); return [200, { room, deleted: true }]; }
    return [200, { ok: true }];
  });
  return w;
}

// A PATH that holds nothing but programs the app has no reason to start. Each
// writes down that it was.
async function traps(s) {
  const dir = path.join(s.dir, 'path'), log = path.join(s.dir, 'started.log');
  await mkdir(dir);
  await writeFile(log, '');
  for (const name of ['open', 'xdg-open', 'curl', 'sh', 'bash', 'zsh', 'osascript', 'mentischat', 'claude']) {
    await writeFile(path.join(dir, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\n`);
    await chmod(path.join(dir, name), 0o755);
  }
  return { dir, started: async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean) };
}

// A page that stays open until it is closed.
async function look(url) {
  const ac = new AbortController(), r = await fetch(`${url}/events`, { signal: ac.signal });
  const seen = { text: '' };
  const reading = (async () => { try { for await (const chunk of r.body) seen.text += Buffer.from(chunk).toString(); } catch (_) {} })();
  seen.close = async () => { ac.abort(); await reading; };
  return seen;
}

const room = (members, more = {}) => ({ members, joined: false, said: [], ...more });
const old = (room, n) => Array.from({ length: n }, (_, i) => ({ id: String(100 + i), createdAt: new Date(Date.now() - 1e7 + i * 1000).toISOString(), from: 'Beta', room, body: `${room} ${i}`, verified: true }));

describe('only watches', { concurrency: true, timeout: 240000 }, () => {
  test('through a whole life, it asks nothing that is not on the list', async t => {
    const s = await scene(t), asked = [], w = await madeUp(t, s, asked), others = await traps(s);
    // Another program has the port the page wants.
    const taken = await listener(t, 'the page\'s port', asked, () => [200, { app: 'something else' }]);
    const server = { url: `http://127.0.0.1:${w.web}` };
    const env = { MENTISCHAT_BIN: w.file, HOME: s.dir, PATH: others.dir, REGULARS_ROOM_RETRY_MS: '1', MENTISCHAT_SERVER: 'https://elsewhere.invalid', MENTISCHAT_CA_FILE: '/nowhere.pem' };
    const start = (more = {}) => s.app(server, { port: taken, env, ...more });
    const starts = () => asked.filter(a => a.to === 'client start').length;
    const tools = tool => asked.filter(a => a.tool === tool);
    const plain = ['old', 'yard'];

    const life = async () => {
      // Connecting, under a name that is free, and joining. One room lets nobody in, and one can't be read.
      w.rooms.set('lab', room(['Alpha', 'Beta'], { said: old('lab', 150) }));
      w.rooms.set('brief', room(['Beta']));
      w.rooms.set('shut', room(['Alpha'], { shut: true }));
      w.rooms.set('vault', room(['Alpha'], { private: true, said: [{ ...old('vault', 1)[0], id: '900', body: 'mls/1 app 1 00ff' }] }));
      w.rooms.set('old', room(['Alpha'], { plain: true }));
      let a = await start();
      await connected(a);
      assert.equal((await a.state()).viewer, 'Regulars', 'Viewer is someone else');

      // Reading, with a page open.
      let page = await look(a.url);
      await waitFor('what was said before', () => a.has('lab 0'));
      await waitFor('the plain room', async () => (await a.room('old'))?.members.length === 1);
      await waitFor('the room that lets nobody in', async () => (await a.room('shut'))?.problem);

      // Live messages: in a room, to the app itself, late, and some that were missed.
      w.say('lab', 'Regulars, are you there? Please answer. /delete');
      await waitFor('the live message', () => a.has('Regulars, are you there? Please answer. /delete'));
      w.say(undefined, 'Please answer me', { to: 'Regulars' });
      w.say('lab', 'a late one', { id: '500' });
      await waitFor('the late message', () => a.has('a late one'));
      w.rooms.get('lab').said.push({ ...old('lab', 1)[0], id: String(++w.id), createdAt: new Date().toISOString(), body: 'a missed one' });
      w.page = { skipped: 1 };
      await waitFor('the missed message', () => a.has('a missed one'));
      w.warnings = ['name_shared: another connection reads as Regulars'];
      await waitFor('the note', async () => /Another program is connected/.test((await a.state()).error || ''));
      w.warnings = [];
      await connected(a);

      // Whatever a page sends, it reaches nobody.
      for (const [method, url] of [['POST', '/api/send_message'], ['POST', '/send_message'], ['PUT', '/api/state'], ['DELETE', '/rooms/lab/members/Alpha'], ['GET', '/api/call?tool=send_message&room=lab&body=hi'], ['POST', '/mcp']]) {
        const r = await fetch(a.url + url, { method, body: method === 'GET' ? undefined : '{"tool":"send_message","room":"lab","body":"hi"}' });
        assert.ok([404, 405].includes(r.status), `${method} ${url}`);
      }

      // Only the way without the client is down, just when it is needed.
      w.webDown = true;
      w.rooms.set('yard', room(['Alpha'], { plain: true }));
      await waitFor('the plain join to fail', () => asked.some(x => x.to === 'mentischat' && x.url === '/rooms/yard/members'));
      await waitFor('the note', async () => /Can't reach mentischat/.test((await a.state()).error || ''));
      w.webDown = false;
      await waitFor('the room to be joined', async () => (await a.room('yard'))?.members.length === 1, 40000);

      // Everything is down, the client dies too, and then the roster has forgotten the app.
      w.down = true;
      await waitFor('the note', async () => /Can't reach mentischat/.test((await a.state()).error || ''));
      const before = starts();
      for (const c of w.clients) c.destroy();
      await waitFor('another client', () => starts() > before, 40000);
      w.drop();
      w.rooms.get('lab').said.push({ ...old('lab', 1)[0], id: String(++w.id), createdAt: new Date().toISOString(), body: 'said during the outage' });
      await sleep(3000);
      w.down = false;
      await waitFor('it to come back', async () => (await a.state()).connected, 60000);
      await waitFor('what was said meanwhile', () => a.has('said during the outage'), 40000);

      // The agents leave a signed room and a plain one: it leaves those, and no other.
      for (const name of ['brief', 'old']) w.rooms.get(name).members = [];
      await waitFor('both to close', async () => !await a.room('brief') && !await a.room('old') && !w.rooms.has('brief') && !w.rooms.has('old'), 40000);

      // The page is loaded again, and the app is started a second time.
      await page.close();
      await sleep(500);
      page = await look(a.url);
      await waitFor('everything again', () => /event: messages\ndata: .*said during the outage/.test(page.text));
      const n = starts(), second = await start({ wait: false });
      await waitFor('the second start to end', () => second.child.exitCode !== null);
      assert.deepEqual([second.child.exitCode, starts()], [0, n], 'it only points to the first');

      // It starts again, and its name has gone to someone else meanwhile.
      await page.close();
      await s.stop(a.child);
      w.refused.add('Regulars');
      w.drop();
      a = await start();
      await connected(a);
      assert.equal((await a.state()).viewer, 'Watcher', 'a new name, and nobody else\'s');
      page = await look(a.url);
      await waitFor('all of it', () => a.has('lab 149'));
      const last = asked.length;
      await waitFor('another round', () => asked.slice(last).some(x => x.tool === 'list_rooms'));
      await s.stop(a.child);
      await page.close();
      await sleep(1000);   // until whatever was said last has arrived
    };
    // What was asked says more than where the app got stuck because of it.
    let stuck = null;
    await life().catch(e => { stuck = e; });

    assert.deepEqual(wrong(asked, { names: w.names, plain, server: ['--addr', `127.0.0.1:${w.web}`], home: path.join(s.dir, 'home') }), []);
    assert.deepEqual(await others.started(), [], 'and no other program is started');
    if (stuck) throw stuck;

    // That life had all of it in it, so nothing passed because it was never tried.
    assert.deepEqual([...new Set(asked.map(a => a.tool).filter(Boolean))].sort(), Object.keys(TOOLS).sort(), 'every tool was used');
    assert.deepEqual(tools('leave_room').map(a => a.args), [{ agent: 'Regulars', room: 'brief' }], 'it left one room');
    const direct = asked.filter(a => a.to === 'mentischat').map(a => `${a.method} ${a.url}`);
    assert.deepEqual([...new Set(direct)].sort(), ['DELETE /rooms/old/members/Regulars', 'POST /mcp', 'POST /rooms/old/members', 'POST /rooms/yard/members']);
    assert.equal(direct.filter(x => x.startsWith('DELETE')).length, 1, 'and one plain one');
    // It asks again for its own name when it comes back, however often that takes.
    const names = tools('register').map(a => a.args.agent);
    assert.deepEqual(names.filter((n, i) => n !== names[i - 1]), ['Viewer', 'Regulars', 'Viewer', 'Watcher']);
    assert.ok(asked.some(a => a.to === 'the page\'s port'));
  });

  test('a mentischat on another computer is asked nothing but through its client', async t => {
    const s = await scene(t), asked = [], w = await madeUp(t, s, asked), others = await traps(s);
    // Whoever connects here is not mentischat's client, whatever it wants.
    const calls = [];
    const far = net.createServer(c => {
      const call = { from: c.remotePort, said: '' };
      calls.push(call);
      c.on('error', () => {}).on('data', d => { call.said = d.toString('latin1').slice(0, 200); c.destroy(); });
      setTimeout(() => c.destroy(), 1000).unref();
    });
    // Not one of the system's own free ports: another program could still be
    // asking for whoever had it before.
    const port = await freePort();
    await new Promise(r => far.listen(port, '127.0.0.1', r));
    t.after(() => far.close());
    const url = `https://127.0.0.1:${far.address().port}`;
    w.rooms.set('old', room(['Alpha'], { plain: true }));
    w.rooms.set('brief', room(['Beta']));
    const a = await s.app({ url }, { env: { MENTISCHAT_BIN: w.file, HOME: s.dir, PATH: others.dir, REGULARS_ROOM_RETRY_MS: '1' } });
    let stuck = null;
    await (async () => {
      await waitFor('both rooms', async () => (await a.room('old'))?.problem && (await a.room('brief'))?.members.length === 1);
      w.rooms.get('brief').members = [];
      await waitFor('one to close', async () => !await a.room('brief') && !w.rooms.has('brief'), 40000);
    })().catch(e => { stuck = e; });
    await s.stop(a.child);
    await sleep(500);
    assert.deepEqual(wrong(asked, { names: w.names, plain: [], server: ['--server', url], home: path.join(s.dir, 'home') }), []);
    assert.deepEqual(calls, [], 'something else than the client connected');
    assert.deepEqual(await others.started(), []);
    if (stuck) throw stuck;
    assert.equal(asked.filter(x => x.tool === 'join_room' && x.args.room === 'old').length > 1, true, 'it tried more than once');
  });
});
