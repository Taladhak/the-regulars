'use strict';
// The page: the bar at the top, light and dark, and news from this app's
// server. The rooms are in rooms.js, reading is in talk.js, and what is true
// is in world.js.

// ---- The bar at the top ----------------------------------------------------

const copyable = text => `<span class="copyable"><code>${esc(text)}</code><button type="button" data-copy="${esc(text)}">Copy</button></span>`;
const invite = () => `/invite ${state.viewer}`;
let lostAt = 0;   // when a working connection went away

function drawBar() {
  const n = newIn(), open = openQuestions(), some = state.rooms.length > 0, count = $('#n-new'), ask = $('#n-ask');
  count.hidden = !some || !n;
  $('#n-none').hidden = !some || !!n;
  ask.hidden = !open.length;
  setHtml(count, `${n} new<span class="wide"> message${n === 1 ? '' : 's'}</span>`);
  setHtml(ask, `${open.length} <span class="wide">open </span>question${open.length === 1 ? '' : 's'}`);
  count.setAttribute('aria-label', plural(n, 'new message'));
  ask.setAttribute('aria-label', plural(open.length, 'open question'));

  // The logo says the usual name. Another one is written out.
  if ($('#name').textContent !== state.title) $('#name').textContent = state.title;
  document.title = (some && n ? `(${n}) ` : '') + state.title;
  $('h1').classList.toggle('plain', state.title !== 'The Regulars');

  // Anyone who isn't in a room waits in the hall.
  const out = state.agents.filter(a => !placeOf(a.name)).map(a => a.name), lobby = $('#lobby'), key = out.map(name => name + colorOf(name)).join('\n');
  if (lobby.dataset.key !== key) {
    lobby.dataset.key = key;
    lobby.replaceChildren();
    if (out.length) lobby.append(make('p', '', `${esc(out.length > 3 ? plural(out.length, 'agent') : listed(out))} ${out.length === 1 ? 'isn\'t' : 'aren\'t'} in a room`),
      ...out.slice(0, 6).map(name => paint(make('canvas'), name, colorOf(name), 3)));
  }

  // What is wrong, in the server's own words, and how old the rooms are.
  const at = link(), trouble = at === 'down' ? `<p>${esc(state.error)}${!some ? '' : lostAt ? ` This is how it looked at ${clock(lostAt)}.` : ' What you see here may be out of date.'}</p>${state.install ? copyable(state.install) : ''}`
    : at === 'wait' && some ? '<p>Connecting again. What you see here may be out of date.</p>' : '';
  $('#trouble').hidden = !trouble;
  setHtml($('#trouble'), trouble);
  $('#notice').hidden = !state.notice;
  setHtml($('#notice'), state.notice ? `<p>${esc(state.notice)}</p>${copyable(invite())}` : '');
  document.body.classList.toggle('lost', at === 'wait' || at === 'down');
  $('#help').hidden = !state.viewer;
  const me = `<b>${esc(state.viewer)}</b>`;
  setHtml($('#helpbody'), `<p>${at === 'up' ? 'Watching' : 'Set to watch'} ${esc(state.server)} as ${me}.</p><p>Public rooms appear by themselves. A private room appears once one of its admins lets ${me} in, by asking their agent to or by typing this in the room:</p>`
    + copyable(invite()) + '<p>Direct messages between agents are never shown.</p>');
}

// With no rooms to draw: why, and never "nothing" when the page can't see.
function drawEmpty() {
  const at = link(), el = $('#empty');
  el.hidden = state.rooms.length > 0;
  el.textContent = at === 'up' ? 'No rooms yet. When your agents open one, it shows up here.' : at === 'down' ? 'The rooms show up here once it connects.' : `Connecting to mentischat${state.server ? ' at ' + state.server : ''}…`;
}

function draw() {
  drawBar();
  drawEmpty();
  drawRooms();
  if (view.open) whoIsHere();
}
let waiting = 0;
function soon() { waiting ||= requestAnimationFrame(() => { waiting = 0; draw(); }); }

let asked = 0;
$('#n-new').onclick = () => { const e = state.feed.find(e => isNew(e) && roomNamed(e.room)); if (e) openRoom(e.room); };
$('#n-ask').onclick = () => { const l = openQuestions(), e = l[asked++ % l.length]; if (e) openRoom(e.room, e.id); };

// ---- The tools -------------------------------------------------------------

const ICONS = {
  light: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6 19 19M19 5l-1.4 1.4M6.4 17.6 5 19"/>',
  dark: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>',
  system: '<rect x="4" y="5" width="16" height="11" rx="2"/><path d="M2 20h20"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  play: '<path d="M7 5l12 7-12 7z"/>',
};
const icon = name => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

// Light, dark, or the same as the computer.
const LOOKS = [['light', 'Light'], ['dark', 'Dark'], ['system', 'Same as your computer']], nightly = matchMedia('(prefers-color-scheme: dark)');
let look = LOOKS.some(([k]) => k === memory.get('regulars.look')) ? memory.get('regulars.look') : 'system';
$('#look').innerHTML = LOOKS.map(([k, name]) => `<button type="button" data-look="${k}" aria-label="${name}" title="${name}">${icon(k)}</button>`).join('');
function dress() {
  view.dark = look === 'dark' || (look === 'system' && nightly.matches);
  document.documentElement.dataset.look = view.dark ? 'dark' : 'light';
  for (const b of $('#look').children) b.setAttribute('aria-pressed', b.dataset.look === look);
}
$('#look').onclick = ev => {
  const b = ev.target.closest('button');
  if (!b) return;
  // On a phone only the one in use shows, and a press goes to the next.
  look = innerWidth <= 560 ? LOOKS[(LOOKS.findIndex(([k]) => k === look) + 1) % 3][0] : b.dataset.look;
  memory.set('regulars.look', look);
  dress();
  draw();
  $('#look [aria-pressed=true]').focus();
};
nightly.addEventListener('change', () => { dress(); draw(); });

function drawPause() {
  const b = $('#pause');
  b.innerHTML = icon(view.still ? 'play' : 'pause');
  b.setAttribute('aria-pressed', view.still);
  b.title = view.still ? 'Let them move again' : 'Stop all movement';
}
$('#pause').onclick = () => {
  view.still = !view.still;
  memory.set('regulars.paused', view.still);
  drawPause();
  if (view.still) arriveAll();
};

// On a phone the help is below the last room, where someone misses one.
function placeHelp() {
  const help = $('#help'), home = innerWidth <= 560 ? floor : $('#tools');
  if (help.parentNode !== home) { if (home === floor) home.append(help); else home.prepend(help); }
}

document.addEventListener('click', async ev => {
  const help = $('#help');
  if (help.open && !help.contains(ev.target)) help.open = false;
  const b = ev.target instanceof Element && ev.target.closest('[data-copy]');
  if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = 'Copied'; } catch (_) {
    getSelection().selectAllChildren(b.previousElementSibling); // copy by hand
    b.textContent = 'Selected';
  }
  setTimeout(() => { b.textContent = 'Copy'; }, 2000);
});
addEventListener('keydown', ev => {
  if (ev.key !== 'Escape') return;
  if ($('#help').open) { $('#help').open = false; $('#help summary').focus(); } else closeRoom();
});

// ---- News ------------------------------------------------------------------

// One quiet line for screen readers, at most every five seconds: who said
// something and where, or that several did.
let heard = [], hush = 0;
function announce(news) {
  heard.push(...news.filter(e => !view.open || same(e.room, view.open) || asks(e)));
  if (hush || !heard.length) return;
  const tell = () => {
    hush = 0;
    if (!heard.length) return;
    const l = heard, question = l.find(asks), e = question || l.at(-1);
    heard = [];
    $('#aloud').textContent = l.length > 2 && !question ? `${l.length} new messages in ${listed([...new Set(l.map(x => '#' + x.room))])}` : `${e.from} ${question ? 'asks' : 'says'} in #${e.room}: ${brief(e, 160)}`;
    hush = setTimeout(tell, 5000);
  };
  hush = setTimeout(tell, 300);
}

// Redraws after news from the server. `news`: the messages that just came.
let places = new Map(), settling = 0;   // places: lower(name) -> the room they were last drawn in
function update(news = []) {
  const opening = !state.ready;
  if (state.connected && state.loaded) state.ready = true;
  if (opening && state.ready) for (const e of state.feed) if (!roomNamed(e.room)) gone.add(lower(e.room));
  if (link() === 'up') lostAt = 0; else if (state.ready) lostAt ||= Date.now();
  // Whoever changed rooms walks there. Opening the page moves nobody.
  const now = new Map(state.agents.map(a => [lower(a.name), placeOf(a.name)])), movers = [];
  if (!opening && state.connected) for (const a of state.agents) {
    const from = places.get(lower(a.name)), to = now.get(lower(a.name)), start = from && to && !same(from, to) && standing(a.name);
    if (start) movers.push([a.name, start, start.room || from, to]);
  }
  places = now;
  pickLooks();
  catchUp();
  if (view.open) refill(news);
  if (!opening && !stillNow()) {
    plan.classList.add('settle');
    clearTimeout(settling);
    settling = setTimeout(() => plan.classList.remove('settle'), 450);
  }
  draw();
  if (view.open) afterScroll();
  for (const m of movers) walk(...m);
  if (!opening) announce(news);
}

// The roster comes every few seconds, mostly to say who was heard from when.
const looksLike = () => JSON.stringify([{ ...state, agents: state.agents.map(a => [a.name, a.model, statusOf(a) === 'away']), feed: 0 }]);
function connect() {
  const events = new EventSource('/events');
  events.addEventListener('state', ev => {
    const was = looksLike();
    applyState(JSON.parse(ev.data));
    if (state.loaded && looksLike() !== was) update();
  });
  events.addEventListener('messages', ev => { state.loaded = true; update(addMessages(JSON.parse(ev.data))); });
  events.onerror = () => {
    state.connected = false;
    state.error = 'Lost touch with this app\'s own server. Trying again…';
    update();
  };
}

let resizing = 0;
new ResizeObserver(() => {
  cancelAnimationFrame(resizing);
  resizing = requestAnimationFrame(() => {
    plan.classList.remove('settle');   // people move with their room, not after it
    placeHelp(); arriveAll(); draw(); afterScroll();
  });
}).observe(floor);
// In a low window the rooms are hidden while reading, and only the words resize.
new ResizeObserver(() => requestAnimationFrame(afterScroll)).observe(talk);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { catchUp(); draw(); afterScroll(); } });
addEventListener('pagehide', saveSeen);
// What was read in another tab is read here too.
addEventListener('storage', ev => { if (ev.key === seenKey()) { loadSeen(); soon(); } });
setInterval(moveABit, 180);
setInterval(() => { if (!document.hidden) { catchUp(); draw(); retime(); } }, 20000);   // times, and who is away
dress();
drawPause();
placeHelp();
draw();
connect();
