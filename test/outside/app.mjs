// Shared by the tests that see the app only from outside: how it is started,
// and everything that comes out of it.

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { BIN, PROGRAM, files, freePort, waitFor } from '../helpers.mjs';

// For tests with a stand-in for mentischat's client: nothing listens there.
export const NOWHERE = { url: 'http://127.0.0.1:1' };

// The one way these tests start the app.
// HOME is the test's own folder, so that nothing real is ever looked at.
export async function start(s, { program = PROGRAM, server = NOWHERE, home = 'home', port, args = [], env = {}, wait = true, browser = null } = {}) {
  port ??= await freePort();
  const host = env.REGULARS_HOST || '127.0.0.1';
  const child = s.run(program, [...(browser ? [] : ['--no-open']), ...args], {
    HOME: s.dir, MENTISCHAT_BIN: BIN || '', MENTISCHAT_URL: server.url, REGULARS_HOME: path.join(s.dir, home), REGULARS_PORT: String(port), ...env, ...browser?.env,
  });
  const a = { child, host, port, home: path.join(s.dir, home) };
  a.state = async () => JSON.parse((await ask(a, '/api/state')).body);
  a.room = async name => (await a.state()).rooms.find(r => r.room === name);
  a.connected = () => waitFor('the app to connect', async () => (await a.state()).connected, 30000);
  if (wait) {
    // Where it says it is: the port asked for may have been taken meanwhile.
    a.port = Number(await waitFor('the app to say where it is', () => (child.out.match(/ at http:\/\/\S+:(\d+), watching/) || [])[1]));
    await waitFor('the app to serve its page', async () => (await ask(a, '/api/state')).status === 200);
  }
  return a;
}

// A stand-in for the program that opens the browser, which only writes down
// what it was asked for. It's alone in the PATH, so the real one can't be found.
let browsers = 0;
export async function fakeBrowser(s) {
  const dir = path.join(s.dir, `only-browser-${++browsers}`), log = path.join(dir, 'log');
  await mkdir(dir, { recursive: true });
  for (const name of ['open', 'xdg-open']) {
    await writeFile(path.join(dir, name), `#!/bin/sh\necho "$*" >> '${log}'\n`);
    await chmod(path.join(dir, name), 0o755);
  }
  return { env: { PATH: dir }, asked: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean) };
}

// One request, down to its headers. It says it came to localhost, which the
// app answers wherever it listens.
export function ask(a, path, { method = 'GET', host = 'localhost' } = {}) {
  return new Promise((ok, no) => {
    http.request({ host: a.host, port: a.port, path, method, headers: { host }, agent: false }, r => {
      let body = '';
      r.setEncoding('utf8').on('data', d => { body += d; }).on('end', () => ok({ status: r.statusCode, head: r.rawHeaders.join('\n'), body })).on('error', no);
    }).on('error', no).end();
  });
}

// An open page: what it was sent so far, and when.
export async function openPage(a) {
  const page = { head: '', text: '', events: [] };
  const request = http.request({ host: a.host, port: a.port, path: '/events', headers: { host: 'localhost' }, agent: false });
  let rest = '';
  await new Promise((ok, no) => request.on('error', no).on('response', r => {
    page.head = r.rawHeaders.join('\n');
    r.setEncoding('utf8').on('error', () => {}).on('data', d => {
      page.text += d;
      rest += d;
      for (let i; (i = rest.indexOf('\n\n')) >= 0; rest = rest.slice(i + 2)) {
        const [, event, data] = rest.slice(0, i).match(/^event: (\w+)\ndata: (.*)$/) || [];
        if (event) page.events.push({ event, data: JSON.parse(data), at: Date.now() });
      }
    });
    ok();
  }).end());
  page.of = event => page.events.filter(e => e.event === event).map(e => e.data);
  page.last = event => page.of(event).at(-1);
  page.said = () => page.of('messages').flat();
  page.has = text => page.said().find(e => e.text === text);
  page.close = () => request.destroy();
  return page;
}

const PAGES = ['/', '/regulars.css', '/icon.svg', ...['words', 'people', 'companions', 'places', 'world', 'rooms', 'talk', 'regulars'].map(n => `/${n}.js`), '/api/health', '/api/state'];
const REFUSED = [
  ['//', {}, 400],
  ...['/', '/events', '/api/state', '/api/health', '/nothing'].map(p => [p, { host: 'evil.example' }, 403]),
  ...['/nothing', '/api', '/api/', '/events/', '/keys', '/name.json', '/life.json', '/running.json', '/claude.js', '/Cargo.toml', '/..%2fCargo.toml'].map(p => [p, {}, 404]),
  ...['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS'].flatMap(method => ['/', '/events', '/api/state'].map(p => [p, { method }, 405])),
];

// Everything but the event stream that leaves the app: { where: text }.
export async function outside(a) {
  const out = { printed: a.child.out };
  for (const [p, options, want] of [...PAGES.map(p => [p, {}, 200]), ...REFUSED]) {
    const { status, head, body } = await ask(a, p, options), where = `${options.method || 'GET'} ${p}${options.host ? ` for ${options.host}` : ''}`;
    if (status !== want) throw new Error(`${where}: ${status}, not ${want}`);
    out[where] = `${head}\n${body}`;
  }
  return { ...out, ...await saved(a.home) };
}
// The files in a home and their names, but for the keys, which are mentischat's.
export async function saved(home) {
  const out = {};
  for (const f of await files(home)) if (!/\/keys\//.test(f)) out[`file ${path.relative(home, f)}`] = `${path.relative(home, f)}\n${await readFile(f, 'utf8').catch(() => '')}`;
  return out;
}
// Where any of these words is, in upper or lower case.
export const found = (all, words) => Object.entries(all).flatMap(([where, text]) => words.filter(w => text.toLowerCase().includes(w.toLowerCase())).map(w => `${w} in ${where}`));
