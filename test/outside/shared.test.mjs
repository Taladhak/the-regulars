// What a page tells about this computer's folders when mentischat's program or
// the app's key is broken. The person at this computer needs the whole path to
// put it right. Someone who looks from elsewhere gets the name of the thing and
// never where it is.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { access, chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { files, real, scene, sleep, waitFor } from '../helpers.mjs';
import { found, openPage, outside, start } from './app.mjs';

const there = f => access(f).then(() => true, () => false);

// 127.1 reaches only this computer, and isn't one of the names the app knows for it.
const SHARED = { REGULARS_HOST: '127.1' };

// Each breaks one thing in a folder called zq-parent, and says what a page must still name.
const BROKEN = [
  ['no program there', /MENTISCHAT_BIN/, async dir => ({ env: { MENTISCHAT_BIN: path.join(dir, 'zq-nothing') } })],
  ['a file that may not be run', /MENTISCHAT_BIN|mentischat/, async dir => { const f = path.join(dir, 'zq-closed'); await writeFile(f, 'x'); await chmod(f, 0o644); return { env: { MENTISCHAT_BIN: f } }; }],
  ['a file that is no program', /mentischat/, async dir => { const f = path.join(dir, 'zq-text'); await writeFile(f, '\0\x01 nothing to run'); await chmod(f, 0o755); return { env: { MENTISCHAT_BIN: f } }; }],
  ['a damaged key', /identity\.key/, async (dir, s) => {
    const server = await s.mentischat(), a = await start(s, { server, home: 'zq-parent/home' });
    await a.connected();
    await s.stop(a.child);
    const key = (await files(a.home)).find(f => f.endsWith('identity.key'));
    await writeFile(key, (await readFile(key, 'utf8')).slice(0, 40));
    return { server, home: 'zq-parent/home' };
  }],
];

async function broken(t, make) {
  const s = await scene(t), dir = path.join(s.dir, 'zq-parent');
  await mkdir(dir);
  return { s, options: await make(dir, s) };
}
const trouble = a => waitFor('the page to say what is wrong', async () => (await a.state()).error, 15000);

describe('a broken program or key', real, () => {
  for (const [what, names, make] of BROKEN) {
    test(`${what}: a shared page never says where`, async t => {
      const { s, options } = await broken(t, make), a = await start(s, { ...options, env: { ...options.env, ...SHARED } }), page = await openPage(a);
      assert.match(await trouble(a), names, 'it still says what to look at');
      await waitFor('the page to be told', () => page.last('state')?.error, 15000);
      const { printed, ...all } = await outside(a);
      assert.deepEqual(found({ ...all, 'the event stream': page.head + page.text }, [s.dir, 'zq-']), []);
      page.close();
    });

    test(`${what}: the person at this computer is told where`, async t => {
      const { s, options } = await broken(t, make), a = await start(s, options), said = await trouble(a);
      assert.match(said, names);
      await waitFor('the log to say where', () => a.child.out.includes('zq-parent'), 5000);
      assert.ok(said.includes('zq-parent'), said);
    });
  }

  // Asked to run a file that the system refuses, some ways of starting a
  // program hand it to a shell instead, which then does what is in it.
  test('a file without a program in it is never given to a shell', async t => {
    const s = await scene(t), file = path.join(s.dir, 'text'), proof = path.join(s.dir, 'it-ran');
    await writeFile(file, `echo ran > '${proof}'\n`);
    await chmod(file, 0o755);
    await trouble(await start(s, { env: { MENTISCHAT_BIN: file } }));
    await sleep(500);
    assert.equal(await there(proof), false, 'a shell ran what is in the file');
  });
});
