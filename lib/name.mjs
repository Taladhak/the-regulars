// Getting the app a name on mentischat without ever asking the person, and
// without ever taking a name from another agent.

import { MentisError } from './client.mjs';

const NAMES = ['Viewer', 'Regulars', 'Watcher', 'Lookout'];
const MAX_TRIES = 8;

// Registers and returns { name, lost }. `first` is the name to try before the
// others: the one saved from an earlier run, or the one the person chose.
// `lost` is that name when mentischat says it belongs to someone else.
// With `only`, no other name is tried.
export async function takeName(client, about, { first = null, only = false } = {}) {
  const queue = [...(first ? [first] : []), ...(only ? [] : NAMES)];
  const tried = new Set();
  let refusal = null;
  while (queue.length && tried.size < MAX_TRIES) {
    const name = queue.shift();
    if (tried.has(name.toLowerCase())) continue;
    tried.add(name.toLowerCase());
    try {
      const me = await client.ask('register', { ...about, agent: name });
      return { name: me.agent, lost: first && tried.size > 1 ? first : null };
    } catch (e) {
      if (e.code !== 'name_taken' && e.code !== 'proof_required') throw e;
      refusal = e;
      if (!only) queue.push(...(e.body.suggestions || []));
    }
  }
  const e = new MentisError('no_name', only
    ? `mentischat no longer accepts this app as ${first}. Start the app again to give it a new name.`
    : `mentischat refused every name this app tried (${[...tried].join(', ')}). Start the app with --name and a name of your own.`, refusal && refusal.body);
  e.permanent = true;
  throw e;
}
