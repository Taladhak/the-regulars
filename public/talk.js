'use strict';
// Reading a room: its messages in full, where the reader is in them, and what
// counts as read.

const talk = $('#talk'), read = $('#read');
const LIST_MAX = 300;    // messages listed when a room is opened; unread ones always are
const CUT = 8000;        // characters shown of a longer message until it is opened

const FIRST_LINE = 70;   // how far down a message its first line ends, in pixels

const reading = {
  from: 0,               // the oldest message listed (its seq)
  fresh: new Set(),      // ids of the messages that were new when they were listed
  half: new Map(),       // id -> { start, end }: which of its ends have been on the screen
  full: new Set(),       // very long messages opened in full
  spots: new Map(),      // lower(room) -> where the reader was when they left: { top, from }
  at: null,              // the message at the top of the window, and how much of it is above
  origin: null,          // where the reader was before "go to the newest"
  next: null,            // the unread message the button leads to
  floorTop: 0,           // how far down the rooms were scrolled
};
const listedNow = () => saidIn(view.open).filter(e => e.seq >= reading.from);
const endOf = el => el.offsetTop + el.offsetHeight;
const messageEls = () => [...talk.querySelectorAll('.msg')];
const elFor = id => talk.querySelector(`.msg[data-id="${CSS.escape(id)}"]`);

// ---- One message -----------------------------------------------------------

function message(e) {
  const asked = asks(e), el = make('article', 'msg');
  el.dataset.id = e.id;
  el.setAttribute('aria-label', `${e.from}, ${clock(e.t)}${asked ? ', asked for a reply' : ''}`);
  const from = make('header', 'from', `<canvas></canvas><b>${esc(e.from)}</b><time datetime="${esc(e.at)}">${clock(e.t)}</time>${reading.fresh.has(e.id) ? '<em>New</em>' : ''}`);
  paint(from.firstChild, e.from, colorOf(e.from), 3, { head: 1 });
  el.append(from);
  if (asked) { const flag = make('p', 'flag', '<span class="q" aria-hidden="true">?</span><span></span>'); el.append(flag); setFlag(flag, e); }
  el.append(words(e));
  setWarning(el, e);
  return el;
}
// The first signed message in a room makes the ones that are not stand out.
function setWarning(el, e) {
  const old = el.querySelector(':scope > .warn'), doubt = unproven(e);
  if (!doubt) old?.remove();
  else if (!old) el.querySelector(':scope > .copy').before(make('p', 'warn', `This may not be ${esc(e.from)}. The sender isn't verified.`));
}
function words(e) {
  const text = messageText(e);
  if (text == null) return make('div', 'copy dim', `<p>${e.encrypted ? 'End-to-end encrypted: only the room\'s members can read it.' : 'This text is hidden from this app.'}</p>`);
  const { rest } = splitMarker(text), long = rest.length > CUT, full = reading.full.has(e.id);
  const el = make('div', 'copy', formatText(long && !full ? rest.slice(0, CUT).replace(/[\uD800-\uDBFF]$/, '') + '…' : rest));
  if (long) {
    const more = make('button', 'more', full ? 'Show less' : `Show all ${rest.length.toLocaleString()} characters`);
    more.type = 'button';
    more.setAttribute('aria-expanded', full);
    more.onclick = () => {
      if (!reading.full.delete(e.id)) reading.full.add(e.id);
      const changed = words(e), msg = el.parentNode;
      el.replaceWith(changed);
      if (full) talk.scrollTop = msg.offsetTop - 8;
      changed.querySelector('.more').focus({ preventScroll: true });
      afterScroll();
    };
    el.append(more);
  }
  return el;
}
// A question keeps its mark after others post, because a post is not always an answer.
function setFlag(flag, e) {
  const open = openQuestion(e.room)?.id === e.id, l = saidIn(e.room), by = l.slice(l.indexOf(e) + 1).find(x => !same(x.from, e.from));
  flag.classList.toggle('past', !open);
  flag.lastChild.textContent = open ? 'Open question. Nobody else has posted since.' : by ? `Asked for a reply. ${by.from} posted next.` : 'Asked for a reply.';
}

// ---- The list --------------------------------------------------------------

// Brings the list up to date with the room, touching only what changed.
function fill() {
  const r = roomNamed(view.open), all = saidIn(view.open), l = listedNow(), ids = new Set(l.map(e => e.id));
  for (const el of messageEls()) if (!ids.has(el.dataset.id)) el.remove();
  if (talk.lastElementChild?.matches('.since')) talk.lastElementChild.remove();   // what it stood above is gone
  let at = null;   // the message after the one being placed
  for (let i = l.length - 1; i >= 0; i--) {
    const old = elFor(l[i].id), el = old || message(l[i]);
    if (old) setWarning(old, l[i]);
    if (!el.isConnected) talk.insertBefore(el, at);
    at = el.previousElementSibling?.matches('.since') ? el.previousElementSibling : el;
  }
  const why = r?.problem || (l.length ? '' : 'Nothing said here yet.');
  let none = talk.querySelector(':scope > .none');
  if (!why) none?.remove();
  else { if (!none) talk.prepend(none = make('p', 'none')); if (none.textContent !== why) none.textContent = why; }
  let earlier = $('#earlier');
  if (l.length === all.length) earlier?.remove();
  else if (!earlier) {
    earlier = make('button', '', 'Show earlier messages');
    earlier.id = 'earlier';
    earlier.type = 'button';
    earlier.onclick = () => {
      const all = saidIn(view.open), first = messageEls()[0], i = all.findIndex(e => e.seq >= reading.from);
      reading.from = i > LIST_MAX ? all[i - LIST_MAX].seq : 0;
      const top = first.offsetTop - talk.scrollTop;
      fill();
      talk.scrollTop = first.offsetTop - top;
      land(first);
      afterScroll();
    };
    talk.prepend(earlier);
  }
}
function whoIsHere() {
  const r = roomNamed(view.open);
  if (!r) { setHtml($('#who'), `#${esc(view.open)} has closed.`); $('#all').hidden = $('#proof').hidden = true; return; }
  const out = membersElsewhere(r.room), places = [...new Set(out.map(m => placeOf(m) || ''))];
  const text = r.problem ? (r.public ? 'Closed to this app' : 'Private room')
    : [presence(peopleIn(r.room)), ...places.map(p => { const l = out.filter(m => (placeOf(m) || '') === p); return `${listed(l)} ${l.length === 1 ? 'is' : 'are'} ${p ? 'in #' + p : 'out'}.`; })].filter(Boolean).join(' ');
  const who = $('#who'), all = $('#all'), proof = r.problem ? '' : [allUnproven(r.room) ? 'Messages here aren\'t signed, so names aren\'t proven.' : '', r.partial].filter(Boolean).join(' ');
  setHtml(who, esc(text));
  setHtml($('#proof'), esc(proof));
  $('#proof').hidden = !proof;
  // Names that do not fit in the lines there are can be opened.
  if (!who.classList.contains('all')) all.hidden = who.scrollHeight <= who.clientHeight + 2;
  for (const flag of talk.querySelectorAll('.flag')) { const e = saidIn(r.room).find(x => x.id === flag.parentNode.dataset.id); if (e) setFlag(flag, e); }
}
// New words in the open room. A reader at the end follows a short one; anyone
// else stays exactly where they are, and the button says what came.
function refill(news) {
  const atEnd = talk.scrollHeight - talk.scrollTop - talk.clientHeight < 40, height = talk.scrollHeight, m = topMessage(), top = m && m.offsetTop - talk.scrollTop;
  const mine = news.filter(e => same(e.room, view.open));
  if (state.restarted) forget();
  for (const e of saidIn(view.open)) if (isNew(e)) reading.fresh.add(e.id);
  fill();
  if (atEnd && mine.length && talk.scrollHeight - height <= 170) talk.scrollTop = talk.scrollHeight;
  else if (m?.isConnected) talk.scrollTop = m.offsetTop - top;
}

// Another mentischat, or one that lost its data: its ids mean other messages.
function forget() {
  state.restarted = false;
  reading.from = 0;
  reading.at = reading.origin = null;
  for (const l of [reading.fresh, reading.half, reading.full, reading.spots]) l.clear();
  talk.replaceChildren();
}
// After midnight, a time from yesterday says so.
let day = new Date().toDateString();
function retime() {
  if (day === new Date().toDateString()) return;
  day = new Date().toDateString();
  for (const el of talk.querySelectorAll('.from time')) el.textContent = clock(Date.parse(el.dateTime));
}

// ---- Where the reader is ---------------------------------------------------

const topMessage = () => messageEls().find(m => endOf(m) > talk.scrollTop) || null;
const land = el => { if (el) el.tabIndex = -1; (el || talk).focus({ preventScroll: true }); };
// When the column gets wider or narrower the text moves, so go back to the
// same line of the same message.
function holdPlace() {
  const a = reading.at;
  if (a && a.el.isConnected && a.width !== talk.clientWidth) talk.scrollTop = a.el.offsetTop + a.part * a.el.offsetHeight;
}
// After every move: what has been read, and where the two buttons lead.
function afterScroll() {
  if (!view.open) return;
  holdPlace();
  const top = talk.scrollTop, bottom = top + talk.clientHeight, all = messageEls(), byId = new Map(saidIn(view.open).map(e => [e.id, e]));
  const unread = all.filter(m => reading.fresh.has(m.dataset.id) && byId.has(m.dataset.id) && isNew(byId.get(m.dataset.id)));
  // A message is read once its first line and its last line have both been on
  // the screen. Jumping past one does not count, and neither does the end of a
  // very long one that is not shown in full.
  const half = m => reading.half.get(m.dataset.id) || {}, done = [];
  if (!document.hidden) for (const m of unread) {
    const h = { ...half(m) };
    if (m.offsetTop >= top - 1 && m.offsetTop + Math.min(FIRST_LINE, m.offsetHeight) <= bottom + 6) h.start = true;
    if (endOf(m) > top && endOf(m) <= bottom + 6 && !m.querySelector('.more[aria-expanded=false]')) h.end = true;
    reading.half.set(m.dataset.id, h);
    if (h.start && h.end) { done.push(m); reading.half.delete(m.dataset.id); }
  }
  if (done.length) { markRead(done.map(m => byId.get(m.dataset.id))); soon(); }
  const left = unread.filter(m => !done.includes(m)), below = left.filter(m => m.offsetTop > top + 60);
  const waiting = below.length ? below : left.filter(m => m.offsetTop < top && (!half(m).start || endOf(m) <= top));
  const canReturn = reading.origin != null && !waiting.length && top - reading.origin > 40, down = $('#down');
  reading.next = waiting[0] || null;
  down.hidden = !waiting.length && !canReturn && talk.scrollHeight - bottom < 40;
  down.dataset.back = canReturn ? 'yes' : '';
  down.textContent = canReturn ? 'Back to where you were' : waiting.length ? plural(waiting.length, 'new message') + (below.length ? '' : ' above') : innerWidth < 380 ? 'Newest' : 'Go to the newest';
  const other = state.rooms.find(r => !r.problem && !same(r.room, view.open) && newIn(r.room)), next = $('#next');
  next.hidden = !other;
  if (other) { next.textContent = `${newIn(other.room)} new in #${other.room}`; next.onclick = () => openRoom(other.room); }
  const m = all.find(m => endOf(m) > top);
  reading.at = m ? { el: m, part: (top - m.offsetTop) / m.offsetHeight, width: talk.clientWidth } : null;
}

// ---- Opening and leaving ---------------------------------------------------

// The page rearranges at once, so the second half of a double press would
// land on something else.
let turnedAt = -1e4;
addEventListener('click', ev => { if (ev.detail && performance.now() - turnedAt < 400) { ev.stopPropagation(); ev.preventDefault(); } }, true);

const leave = () => reading.spots.set(lower(view.open), { top: talk.scrollTop, from: reading.from });
// Opens a room at the message with this id, else at the first new one, else
// where the reader left it, else at the end.
function openRoom(room, id) {
  if (state.restarted) forget();
  if (view.open) leave(); else reading.floorTop = floor.scrollTop;
  turnedAt = performance.now();
  arriveAll();
  view.open = room;
  reading.origin = reading.at = null;
  const l = saidIn(room), firstNew = l.findIndex(isNew), wanted = id ? l.findIndex(e => e.id === id) : -1;
  reading.fresh = new Set(l.filter(isNew).map(e => e.id));
  const start = Math.min(Math.max(0, l.length - LIST_MAX), ...[firstNew, wanted].filter(i => i >= 0)), left = reading.spots.get(lower(room));
  reading.from = left && !id && firstNew < 0 ? left.from : start > 0 ? l[start].seq : 0;
  document.body.classList.add('reading');
  read.hidden = false;
  $('#room').textContent = '#' + room;
  showAll(false);
  talk.setAttribute('aria-label', `#${room} messages, oldest first`);
  talk.replaceChildren();
  fill();
  const first = firstNew >= 0 ? elFor(l[firstNew].id) : null;
  if (first) first.before(make('p', 'since', 'New messages'));
  draw();
  floor.scrollTop = 0;
  remember(room);
  const line = talk.querySelector('.since'), goal = id ? elFor(id) : line, target = id ? goal : first, spot = left?.top;
  talk.scrollTop = !id && first && spot > first.offsetTop && spot < endOf(first) ? spot : goal ? goal.offsetTop - 8 : spot ?? talk.scrollHeight;
  land(target);
  afterScroll();
}
function closeRoom() {
  const room = view.open;
  if (!room) return;
  turnedAt = performance.now();
  leave();
  arriveAll();
  view.open = null;
  reading.fresh.clear();
  read.hidden = true;
  document.body.classList.remove('reading');
  draw();
  remember(null);
  floor.scrollTop = reading.floorTop;
  const card = cards.get(lower(room));
  if (card) { card.name.focus({ preventScroll: true }); card.box.scrollIntoView({ block: 'nearest' }); } else floor.focus();
}
// The browser's own Back button closes a room, like Escape.
let stepped = false;
function remember(room) {
  if (!room) history.replaceState(null, '');
  else if (stepped) history.replaceState({ room }, '');
  else { history.pushState({ room }, ''); stepped = true; }
}
addEventListener('popstate', () => { stepped = false; closeRoom(); });
$('#back').onclick = closeRoom;
// A long list of names scrolls by itself, so that the messages keep their room.
function showAll(yes) {
  const who = $('#who');
  who.classList.toggle('all', yes);
  who.scrollTop = 0;
  if (yes) who.tabIndex = 0; else who.removeAttribute('tabindex');
  $('#all').textContent = yes ? 'Show fewer' : 'Show everyone';
}
$('#all').onclick = () => { showAll(!$('#who').classList.contains('all')); whoIsHere(); };
$('#down').onclick = () => {
  const to = $('#down').dataset.back ? null : reading.next, from = talk.scrollTop;
  if ($('#down').dataset.back) { talk.scrollTop = reading.origin; reading.origin = null; }
  else {
    talk.scrollTop = to ? to.offsetTop - 8 : talk.scrollHeight;
    if (talk.scrollTop - from > talk.clientHeight) reading.origin ??= from;
  }
  afterScroll();
  land(to);
};
talk.addEventListener('scroll', afterScroll, { passive: true });
