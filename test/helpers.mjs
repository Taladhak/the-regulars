// Shared by the tests: real mentischat servers, made-up agents and copies of
// this app, each in temporary folders on free ports.

import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { findMentischat } from '../lib/client.mjs';

// REGULARS_ROOT runs the same tests against another copy of the app.
export const ROOT = process.env.REGULARS_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BIN = findMentischat();
export const NEEDS_BIN = BIN ? false : 'no mentischat program found (set MENTISCHAT_BIN)';
export const sleep = ms => new Promise(r => setTimeout(r, ms));

export function freePort() {
  return new Promise(resolve => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

export async function waitFor(what, fn, ms = 20000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ''}`);
}

export const alive = pid => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };
export const childrenOf = pid => spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).map(Number);

export const real = { skip: NEEDS_BIN, concurrency: 6, timeout: 150000 };
export const LONG = 'Reply when you can. Beta, a long one:\n- first line\n- second line\n' + 'x'.repeat(300) + '\nlast line';
export const connected = a => waitFor('the app to connect', async () => (await a.state()).connected, 30000);

export async function files(dir) {
  const out = [];
  for (const f of await readdir(dir, { withFileTypes: true })) {
    if (f.isDirectory()) out.push(...await files(path.join(dir, f.name))); else out.push(path.join(dir, f.name));
  }
  return out;
}

// One test's folder and processes; everything is stopped and removed after.
export async function scene(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'regulars-'));
  const running = new Set();
  const run = (cmd, args, env, stdin = 'ignore') => {
    const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: [stdin, 'pipe', 'pipe'] });
    child.out = '';
    child.stdout.on('data', d => { child.out += d; });
    child.stderr.on('data', d => { child.out += d; });
    running.add(child);
    child.on('exit', () => running.delete(child));
    return child;
  };
  const stop = async (child, signal = 'SIGTERM') => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const gone = new Promise(r => child.once('exit', r));
    child.kill(signal);
    const force = setTimeout(() => child.kill('SIGKILL'), 6000);
    await gone;
    clearTimeout(force);
    // Chrome can leave its updater behind, which would hold these open and
    // keep the tests from ending.
    child.stdout.destroy();
    child.stderr.destroy();
  };
  t.after(async () => {
    await Promise.all([...running].map(c => stop(c)));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  // A mentischat server. unsigned: takes plain requests; tls: also listens
  // the way a server for other machines does, and the app must use that.
  async function mentischat({ unsigned = false, tls = false, port, data = 'daemon' } = {}) {
    port ??= await freePort();
    const env = { MENTISCHAT_DIR: path.join(dir, data), MENTISCHAT_LISTEN_PORT: String(port), MENTISCHAT_PLAIN: '1', MENTISCHAT_UNSIGNED: unsigned ? '1' : '0' };
    const server = { port, url: `http://127.0.0.1:${port}` };
    if (tls) {
      const cert = path.join(dir, 'cert.pem'), key = path.join(dir, 'key.pem'), remote = await freePort();
      const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', key, '-out', cert,
        '-subj', '/CN=mentischat', '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'extendedKeyUsage=serverAuth'], { encoding: 'utf8' });
      if (made.status !== 0) throw new Error(`openssl: ${made.stderr}`);
      Object.assign(env, { MENTISCHAT_REMOTE_ADDR: `127.0.0.1:${remote}`, MENTISCHAT_TLS_CERT: cert, MENTISCHAT_TLS_KEY: key });
      Object.assign(server, { url: `https://127.0.0.1:${remote}`, ca: cert });
    }
    if (!unsigned) delete env.MENTISCHAT_UNSIGNED;
    server.child = run(BIN, [], env);
    if (!unsigned && process.env.MENTISCHAT_UNSIGNED) throw new Error('unset MENTISCHAT_UNSIGNED to run the tests');
    await waitFor('mentischat to start', async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok);
    // A plain request, as an agent without a client makes it.
    server.plain = async (method, route, body) => {
      const r = await fetch(`http://127.0.0.1:${port}${route}`, {
        method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
      });
      const json = await r.json();
      if (json && json.error) throw new Error(`${method} ${route}: ${json.error}`);
      return json;
    };
    return server;
  }

  // An agent with a key, through mentischat's client. Calls any tool.
  async function agent(server, name, keys = `keys-${name}`) {
    const child = run(BIN, ['client', 'run', '--agent', name, '--addr', `127.0.0.1:${server.port}`], { MENTISCHAT_CLIENT_DIR: path.join(dir, keys) }, 'pipe');
    const waiting = new Map();
    let buf = '', id = 0;
    child.stdout.on('data', d => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) { const m = JSON.parse(buf.slice(0, i)); waiting.get(m.id)?.(m); }
    });
    const rpc = (method, params) => new Promise(r => { waiting.set(++id, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    const tool = async (tool, args = {}) => {
      const { result } = await rpc('tools/call', { name: tool, arguments: { agent: name, ...args } });
      const body = JSON.parse(result.content[0].text);
      if (body.error) throw new Error(`${name} ${tool}: ${body.error}`);
      return body;
    };
    await tool('register');
    return { tool, child, say: (room, body) => tool('send_message', { from: name, room, body }) };
  }

  // This app. home: its memory between runs. env: extra settings.
  async function app(server, { home = 'home', port, env = {}, wait = true } = {}) {
    port ??= await freePort();
    const child = run(process.execPath, [path.join(ROOT, 'server.mjs'), ...(process.env.REGULARS_ROOT ? [] : ['--no-open'])], {
      MENTISCHAT_BIN: BIN || '', MENTISCHAT_URL: server.url, ...(server.ca ? { MENTISCHAT_CA_FILE: server.ca } : {}),
      REGULARS_HOME: path.join(dir, home), REGULARS_PORT: String(port), ...env,
    });
    const a = { child, port, url: `http://127.0.0.1:${port}` };
    a.state = async () => (await fetch(`${a.url}/api/state`)).json();
    a.feed = () => firstMessages(a.url);
    a.room = async name => (await a.state()).rooms.find(r => r.room === name);
    a.has = async text => (await a.feed()).find(e => e.text === text);
    if (wait) {
      // Where it says it is: the port asked for may have been taken meanwhile.
      a.url = await waitFor('the app to say where it is', () => (child.out.match(/ at (http:\/\/127\.0\.0\.1:\d+)/) || [])[1]);
      a.port = Number(new URL(a.url).port);
      await waitFor('the app to serve its page', async () => (await fetch(`${a.url}/api/state`)).ok);
    }
    return a;
  }

  // A program that stands in for mentischat's client: answers each tool with
  // the reply given (or the one for a room: 'join_room lab'), and writes
  // every tool it is asked for to a file. An array is one reply for each time
  // it is asked, the last one from then on.
  async function fakeClient(replies) {
    const file = path.join(dir, 'bin', 'mentischat'), asked = path.join(dir, 'asked.log');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(asked, '');
    await writeFile(file, `#!${process.execPath}
const fs = require('fs'), replies = ${JSON.stringify(replies)};
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'tools/call') fs.appendFileSync(${JSON.stringify(asked)}, m.params.name + ' ' + JSON.stringify(m.params.arguments) + '\\n');
  if (m.id === undefined) return;
  const found = m.method === 'tools/call' ? replies[m.params.name + ' ' + m.params.arguments.room] ?? replies[m.params.name] ?? {} : {};
  const body = Array.isArray(found) ? found.length > 1 ? found.shift() : found[0] : found;
  const answer = () => console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: m.method === 'tools/call' ? { content: [{ type: 'text', text: JSON.stringify(body) }], isError: !!body.error } : {} }));
  setTimeout(answer, m.method === 'tools/call' && m.params.name === 'check_inbox' ? m.params.arguments.wait_ms : 0);
});
`);
    await chmod(file, 0o755);
    return { file, asked };
  }

  return { dir, run, stop, mentischat, agent, app, fakeClient };
}

// The messages a page gets when it opens: the first `messages` event.
async function firstMessages(url) {
  const ac = new AbortController();
  const r = await fetch(`${url}/events`, { signal: ac.signal });
  const reader = r.body.getReader();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error('event stream ended');
      buf += Buffer.from(value).toString();
      // Only whole events: the text after the last blank line may be cut.
      for (const block of buf.split('\n\n').slice(0, -1)) {
        if (block.startsWith('event: messages\n')) return JSON.parse(block.slice(block.indexOf('data: ') + 6));
      }
    }
  } finally { ac.abort(); }
}
