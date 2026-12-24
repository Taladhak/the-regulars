// Which server the app watches, and what it remembers about it between runs:
// its name there, its key (written by mentischat's client), and where this
// app's page is served. Each server has its own folder, readable only by you:
//
//   ~/.the-regulars/<server>/name.json      the app's name on that server
//   ~/.the-regulars/<server>/keys/          the client's keys
//   ~/.the-regulars/<server>/life.json      which message is the newest in each room, and which came late
//   ~/.the-regulars/<server>/running.json   the page of a running copy

import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\])$/;

// '127.0.0.1:9480', 'chat.example.com:9481' or a full address.
export function parseServer(text, caFile) {
  const bare = !/^[a-z]+:\/\//i.test(text);
  let url;
  try {
    url = new URL(bare ? `https://${text}` : text);
    if (bare && LOOPBACK.test(url.hostname)) url = new URL(`http://${text}`);
  } catch (_) { throw new Error(`"${text}" is not a server address. Use one like https://chat.example.com:9481.`); }
  const local = LOOPBACK.test(url.hostname);
  if (url.protocol === 'http:') {
    if (!local) throw new Error(`A mentischat server on another machine needs a secure address. Use https://${url.host}.`);
    const host = url.hostname === 'localhost' ? '127.0.0.1' : url.hostname;
    const address = `${host}:${url.port || 9480}`;
    return { url: `http://${address}`, label: address, plainJoins: true, args: ['--addr', address] };
  }
  if (url.protocol !== 'https:') throw new Error(`"${text}" is not a server address. Use one like https://chat.example.com:9481.`);
  return { url: url.origin, label: url.host, plainJoins: false, args: ['--server', url.origin, ...(caFile ? ['--ca-file', path.resolve(caFile)] : [])] };
}

export class Home {
  constructor(serverUrl, root = process.env.REGULARS_HOME || path.join(os.homedir(), '.the-regulars')) {
    const readable = serverUrl.replace(/^https?:\/\//, '').replace(/[^a-z0-9.-]+/gi, '_');
    this.dir = path.join(root, `${readable}-${createHash('sha256').update(serverUrl).digest('hex').slice(0, 8)}`);
    this.keyDir = path.join(this.dir, 'keys');
    for (const dir of [root, this.dir, this.keyDir]) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
  }
  #read(file) { try { return JSON.parse(readFileSync(path.join(this.dir, file), 'utf8')); } catch (_) { return null; } }
  #write(file, value) {
    const to = path.join(this.dir, file), part = `${to}.${process.pid}`;
    writeFileSync(part, JSON.stringify(value) + '\n', { mode: 0o600 });
    renameSync(part, to);
  }
  get name() { const saved = this.#read('name.json'); return (saved && saved.name) || null; }
  set name(name) { this.#write('name.json', { name }); }
  get life() { const l = this.#read('life.json'); return l && typeof l.life === 'string' && [l.marks, l.late].every(x => x && typeof x === 'object') ? l : {}; }
  set life(life) { this.#write('life.json', life); }
  get running() { return this.#read('running.json'); }
  set running(url) { this.#write('running.json', { url, pid: process.pid }); }
  forgetRunning() {
    const copy = this.running;
    if (copy && copy.pid === process.pid) rmSync(path.join(this.dir, 'running.json'), { force: true });
  }
}
