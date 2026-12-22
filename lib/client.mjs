// The app's only way to talk to mentischat: mentischat's own client
// (`mentischat client run`), started as a child process. The client keeps the
// app's key and signs for it; this file never sees the key.
//
// Watch-only is enforced here: ask() refuses every tool that is not on the
// list below before anything reaches the client. Sending, inviting and
// leaving the roster are not on it.

import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TOOLS = Object.freeze(['register', 'list_agents', 'list_rooms', 'join_room', 'history', 'check_inbox']);

const MAX_PENDING = 16;
const MAX_LINE = 32 * 1024 * 1024;
const MAX_STDERR = 4096;
const TIMEOUT_MS = 20000;

export class MentisError extends Error {
  constructor(code, message, body = {}) {
    super(message || code);
    this.code = code;
    this.body = body;
  }
}

// ---- Finding the program ---------------------------------------------------

// MENTISCHAT_BIN if set, else the PATH, else the places installers put it.
export function findMentischat(env = process.env) {
  const home = env.HOME || os.homedir();
  const onPath = (env.PATH || '').split(path.delimiter).filter(Boolean);
  const usual = [path.join(home, '.cargo/bin'), '/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local/bin')];
  const wanted = env.MENTISCHAT_BIN || 'mentischat';
  const places = wanted.includes(path.sep) ? [path.resolve(wanted)]
    : (env.MENTISCHAT_BIN ? onPath : [...onPath, ...usual]).map(dir => path.join(dir, wanted));
  return places.find(file => {
    try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch (_) { return false; }
  }) || null;
}

// ---- The client process ----------------------------------------------------

export class MentisClient {
  #child = null;
  #pending = new Map();
  #nextId = 0;
  #buffer = '';
  #stderr = '';
  #gone = null;

  // serverArgs: ['--addr', 'IP:PORT'] or ['--server', 'https://…', …].
  constructor({ bin, serverArgs, keyDir }) {
    this.bin = bin;
    this.args = ['client', 'run', '--harness', 'the-regulars', ...serverArgs];
    // The app decides which server to use, not a variable left in the shell.
    const { MENTISCHAT_SERVER, MENTISCHAT_CA_FILE, ...env } = process.env;
    this.env = { ...env, MENTISCHAT_CLIENT_DIR: keyDir };
  }

  get pid() { return this.#child && this.#child.pid; }

  async start() {
    const child = spawn(this.bin, this.args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false, env: this.env });
    this.#child = child;
    child.stdin.on('error', () => {}); // the exit handler reports it
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', text => this.#read(text));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', text => { this.#stderr = (this.#stderr + text).slice(-MAX_STDERR); });
    child.on('error', e => this.#end(`mentischat could not be started: ${e.message}`));
    child.on('close', () => this.#end(this.#lastWords() || 'the mentischat client stopped'));
    await this.#request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'the-regulars', version: '1' },
    }, TIMEOUT_MS);
    this.#write({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  // Ask mentischat something, as one of the tools above.
  async ask(tool, args = {}, waitMs = 0) {
    if (!TOOLS.includes(tool)) throw new MentisError('not_allowed', `The Regulars only watches: ${tool} is not allowed`);
    // The client takes back a name by itself when its key proves it. Asking
    // for any other name back would be taking it from someone.
    if (tool === 'register' && 'reclaim' in args) throw new MentisError('not_allowed', 'The Regulars never takes a name back from another agent');
    const reply = await this.#request('tools/call', { name: tool, arguments: args }, waitMs + TIMEOUT_MS);
    const text = reply && reply.content && reply.content[0] && reply.content[0].text;
    let body;
    try { body = JSON.parse(text); } catch (_) { throw new MentisError('bad_reply', text || 'mentischat sent an empty answer'); }
    if (reply.isError || (body && body.error)) throw new MentisError(body.error || 'error', body.message || body.error, body);
    return body;
  }

  // End the client: politely first, by force after three seconds.
  async stop() {
    const child = this.#child;
    if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    const closed = new Promise(done => child.once('exit', done));
    child.stdin.end();
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 3000);
    await closed;
    clearTimeout(force);
  }

  #lastWords() { return this.#stderr.trim().split('\n').pop().trim().slice(0, 300); }

  #write(message) { this.#child.stdin.write(JSON.stringify(message) + '\n'); }

  #request(method, params, timeoutMs) {
    if (this.#gone) return Promise.reject(this.#gone);
    if (this.#pending.size >= MAX_PENDING) return Promise.reject(new MentisError('busy', 'too many questions waiting for mentischat'));
    return new Promise((resolve, reject) => {
      const id = ++this.#nextId;
      const timer = setTimeout(() => {
        // Answers come in order, so after a missed one the client is stuck.
        this.#end('mentischat did not answer in time');
        this.stop();
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#write({ jsonrpc: '2.0', id, method, params });
    });
  }

  #read(text) {
    this.#buffer += text;
    if (this.#buffer.length > MAX_LINE) { this.#end('mentischat sent an answer that is too large'); this.stop(); return; }
    let end;
    while ((end = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, end);
      this.#buffer = this.#buffer.slice(end + 1);
      let message;
      try { message = JSON.parse(line); } catch (_) { continue; }
      const waiting = this.#pending.get(message.id);
      if (!waiting) continue;
      this.#pending.delete(message.id);
      clearTimeout(waiting.timer);
      if (message.error) waiting.reject(new MentisError('rpc_error', message.error.message));
      else waiting.resolve(message.result);
    }
  }

  // The client is gone or no longer usable: fail everything that waits on it.
  #end(reason) {
    if (this.#gone) return;
    this.#gone = new MentisError('client_gone', reason);
    for (const { reject, timer } of this.#pending.values()) { clearTimeout(timer); reject(this.#gone); }
    this.#pending.clear();
  }
}
