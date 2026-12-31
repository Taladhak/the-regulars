// What is private stays inside. Every private thing gets a word of its own,
// and then everything that leaves the app is searched for those words: every
// address, the event stream, refusals, headers, what is printed, every file.
// Mostly while something fails, because errors are where paths get out.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { files, real, scene, waitFor } from '../helpers.mjs';
import { found, openPage, outside, saved, start } from './app.mjs';

const mode = async f => ((await stat(f)).mode & 0o777).toString(8);
const answer = (messages = [], more = {}) => ({ register: { agent: 'Viewer' }, list_agents: { agents: [{ name: 'Viewer' }, { name: 'Alpha' }] }, check_inbox: { messages: [], remaining: 0 }, join_room: { members: ['Alpha', 'Viewer'] }, list_rooms: { rooms: [{ room: 'lab', private: false, members: 2, joined: true }] }, history: { messages }, ...more });

describe('private things of mentischat stay inside', real, () => {
  test('the key, in everything the app sends, prints and saves', async t => {
    const s = await scene(t);
    let m = await s.mentischat();
    const alpha = await s.agent(m, 'Alpha');
    let a = await start(s, { server: m });
    await a.connected();
    const page = await openPage(a);
    await alpha.tool('create_room', { room: 'den', private: true });
    await alpha.tool('invite', { room: 'den', invitee: 'Viewer' });
    await waitFor('the private room', () => a.room('den'));
    await alpha.say('den', 'only for the den');
    await waitFor('its message', () => page.has('only for the den'));
    const [file, ...more] = (await files(a.home)).filter(f => f.endsWith('identity.key'));
    assert.deepEqual(more, []);
    const key = (await readFile(file, 'utf8')).trim(), raw = Buffer.from(key, 'hex');
    assert.equal(raw.length, 32);
    const secret = [key, raw.toString('base64').replace(/=+$/, ''), raw.toString('base64url'), [...raw].join(',')];
    const check = async () => { const all = await outside(a); assert.deepEqual(found(all, secret), []); assert.deepEqual(found(all, ['only for the den']), [], 'what is said there is printed and saved nowhere'); };
    await check();
    await s.stop(m.child);
    await waitFor('the trouble', async () => (await a.state()).error);
    await check();
    m = await s.mentischat({ port: m.port });
    await a.connected();
    await check();
    assert.deepEqual(found({ head: page.head, stream: page.text }, secret), []);
    page.close();
    // A key that is damaged: mentischat's client says so, and the app passes that on.
    await s.stop(a.child);
    await writeFile(file, key.slice(0, 40));
    a = await start(s, { server: m });
    await waitFor('the trouble', async () => /^mentischat: storage: .*identity\.key: wrong length$/.test((await a.state()).error));
    assert.deepEqual(found(await outside(a), [key.slice(0, 40)]), []);
    // Also printed, because a shared page doesn't tell: see shared.test.mjs.
    await waitFor('the log to say where', () => a.child.out.includes(file), 5000);
  });

  // What mentischat's client says when it ends is shown, so that a person can
  // do something about it. That is one line: the last, and not all of a long one.
  test('of a client that ends with an error, only its last line', async t => {
    const s = await scene(t), file = path.join(s.dir, 'ends'), said = `the server said no ${'x'.repeat(281)}`;
    assert.equal(said.length, 300);
    await writeFile(file, `#!${process.execPath}
process.stdout.write('zq-output /zq-parent\\n{"zq-output": \\n');
process.stderr.write('zq-first /zq-parent/zq-folder\\n' + 'zq-many '.repeat(2000) + '\\nzq-before-last\\n${said}zq-end\\n\\n', () => process.exit(1));
`);
    await chmod(file, 0o755);
    const a = await start(s, { env: { MENTISCHAT_BIN: file } }), page = await openPage(a);
    await waitFor('the error', async () => (await a.state()).error);
    await waitFor('it to be tried again', () => a.child.out.split(said).length > 2, 15000);
    assert.equal((await a.state()).error, `mentischat: ${said}`);
    assert.deepEqual(found({ ...await outside(a), stream: page.text }, ['zq-']), []);
    assert.deepEqual(found(await saved(a.home), ['the server said no']), [], 'and it is not saved');
    page.close();
  });

  test('of a client that refuses, what it answers and nothing around it', async t => {
    const s = await scene(t), { file } = await s.fakeClient(answer([], { register: { error: 'forbidden', message: 'not today', path: '/zq-parent', key: 'zq-key' } }));
    const a = await start(s, { env: { MENTISCHAT_BIN: file } });
    await waitFor('the error', async () => (await a.state()).error);
    assert.equal((await a.state()).error, 'mentischat: not today');
    assert.deepEqual(found(await outside(a), ['zq-']), []);
    const other = await s.fakeClient(answer([], { join_room: { error: 'forbidden', message: 'not in there', path: '/zq-parent' }, list_rooms: { rooms: [{ room: 'lab', private: false, members: 1, joined: false, topic: 'zq-topic' }] } }));
    await s.stop(a.child);
    const b = await start(s, { home: 'home2', env: { MENTISCHAT_BIN: other.file } });
    await waitFor('the room\'s problem', async () => (await b.room('lab'))?.problem === 'This app can\'t join #lab: not in there');
    assert.deepEqual(found(await outside(b), ['zq-']), []);
  });

  // The path is the person's own setting, and says which one to correct.
  test('a program that isn\'t there is named only where the person set it', async t => {
    const s = await scene(t), bin = path.join(s.dir, 'zq-nothing');
    const a = await start(s, { env: { MENTISCHAT_BIN: bin } });
    await waitFor('the error', async () => (await a.state()).error === `There is no program at MENTISCHAT_BIN (${bin}).`);
    const { printed, 'GET /api/state': state, ...rest } = await outside(a);
    assert.equal(printed.split(bin).length, 2, 'said once');
    assert.deepEqual(found(rest, [s.dir]), []);
  });

  test('its folders and files are for this person only, also when they were not', async t => {
    const s = await scene(t), m = await s.mentischat(), modes = async home => {
      const [server, ...others] = await readdir(home);
      assert.deepEqual(others, []);
      const dir = path.join(home, server), kept = (await readdir(dir)).filter(f => f !== 'keys').sort();
      return [kept, await Promise.all([home, dir, path.join(dir, 'keys')].map(mode)), await Promise.all(kept.map(f => mode(path.join(dir, f))))];
    };
    const FOLDERS = ['700', '700', '700'], kept = ['life.json', 'name.json', 'running.json'];
    let a = await start(s, { server: m });
    await a.connected();
    assert.deepEqual(await modes(a.home), [kept, FOLDERS, ['600', '600', '600']]);
    const dir = path.join(a.home, (await readdir(a.home))[0]);
    await s.stop(a.child);
    assert.deepEqual(await modes(a.home), [kept.slice(0, 2), FOLDERS, ['600', '600']]);
    // Folders that others can look into are closed again, before anything is in them.
    for (const d of [a.home, dir, path.join(dir, 'keys')]) await chmod(d, 0o755);
    a = await start(s, { server: m });
    await a.connected();
    assert.deepEqual(await modes(a.home), [kept, FOLDERS, ['600', '600', '600']]);
    // The same where the folder was made by hand.
    await mkdir(path.join(s.dir, 'by hand'), { mode: 0o755 });
    const b = await start(s, { server: m, home: 'by hand', args: ['--name', 'Other'] });
    await b.connected();
    assert.deepEqual(await modes(b.home), [kept, FOLDERS, ['600', '600', '600']]);
  });
});
