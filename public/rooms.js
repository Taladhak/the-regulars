'use strict';
// The rooms from above: where each one goes on the page, the place it is, the
// table with the newest words, who is there, and how they walk to another.

const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
function make(tag, cls, html) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (html != null) el.innerHTML = html;
  return el;
}
// Replace an element's HTML only when it changed, so nothing in it restarts.
const written = new WeakMap();
function setHtml(el, html) { if (written.get(el) !== html) { written.set(el, html); el.innerHTML = html; } }

const calm = matchMedia('(prefers-reduced-motion: reduce)');
calm.addEventListener('change', () => { if (calm.matches) arriveAll(); });
const view = {
  open: null,          // the room being read
  still: memory.get('regulars.paused') === true,
  dark: false,
};
const stillNow = () => view.still || calm.matches;

const GAP = 10;             // between two rooms, in pixels
const BETWEEN = 6;          // at least this much between two names
const plan = $('#plan'), floor = $('#floor');
const cards = new Map();    // lower(room) -> its elements, and what is drawn in it
const folk = new Map();     // lower(name) -> an agent as drawn: where it is, how big, its pose
const boxes = new Map();    // lower(room) -> { x, y, w, h, mini, big, solo } on the plan
const doors = [];           // { a, b, x, y, w, h, side, at }: a is left of b, or above it
let beat = 0;               // counts up while the page moves
let round = 0;              // counts draws, to see who was not drawn in the last one
let commonSize = 0;         // people are the same size in every room

// ---- Where each room goes --------------------------------------------------

function rowsOf(n, width) {
  const best = { 1: [1], 2: [2], 3: [3], 4: [2, 2], 5: [3, 2], 6: [3, 3], 7: [4, 3], 8: [4, 4], 9: [3, 3, 3] };
  if (width >= 1000 && best[n]) return best[n];
  const most = width >= 1000 ? 4 : width >= 600 ? 2 : 1, rows = [];
  for (let left = n; left > 0; left -= most) rows.push(Math.min(most, left));
  return rows;
}
// The least height a room needs to show its table and its people.
function heightFor(room, wide) {
  if (roomNamed(room).problem) return wide || floor.clientWidth >= 600 ? 150 : 232;
  return peopleIn(room).length > 3 ? (wide ? 322 : 384) : wide ? 236 : 316;
}
function arrange() {
  const W = floor.clientWidth, H = floor.clientHeight, narrow = innerWidth <= 900, names = state.rooms.map(r => r.room);
  boxes.clear();
  let bottom = 0;
  const grid = (names, x, y, w, h, rows, least, mini) => {
    const spare = h - GAP * (rows.length - 1), even = spare / rows.length;
    let heights = [];
    if (!mini && even < 330) {
      let k = 0;
      heights = rows.map(c => Math.max(...names.slice(k, k += c).map(n => heightFor(n, W >= 1000))));
      const extra = Math.max(0, (spare - heights.reduce((a, b) => a + b, 0)) / rows.length);
      heights = heights.map(v => v + extra);
    }
    let i = 0, top = y;
    rows.forEach((c, r) => {
      const rh = heights[r] || Math.max(least, even), rw = (w - GAP * (c - 1)) / c;
      for (let k = 0; k < c; k++) {
        const left = Math.round(x + k * (rw + GAP)), t = Math.round(top), right = Math.round(x + k * (rw + GAP) + rw), b = Math.round(top + rh);
        boxes.set(lower(names[i++]), { x: left, y: t, w: right - left, h: b - t, mini });
        bottom = Math.max(bottom, b);
      }
      top += rh + GAP;
    });
  };
  if (!view.open || !roomNamed(view.open)) grid(names, GAP, GAP, W - 2 * GAP, H - 2 * GAP, rowsOf(names.length, W), 236, false);
  else {
    // The open room comes closer; the others wait below it, small.
    const rest = names.filter(n => !same(n, view.open)), most = Math.max(3, Math.floor(W / 156)), rows = [];
    if (!narrow) {
      const k = Math.ceil(rest.length / most);
      for (let i = 0, left = rest.length; i < k; i++) { const c = Math.ceil(left / (k - i)); rows.push(c); left -= c; }
    }
    const below = rows.length ? rows.length * 118 + (rows.length - 1) * GAP : 0;
    const box = { x: GAP, y: GAP, w: W - 2 * GAP, h: narrow ? H - 2 * GAP : Math.max(330, H - 2 * GAP - (below ? below + GAP : 0)), big: !narrow, mini: narrow, solo: narrow };
    boxes.set(lower(view.open), box);
    bottom = box.y + box.h;
    if (below) grid(rest, GAP, bottom + GAP, W - 2 * GAP, below, rows, 118, true);
  }
  plan.style.height = bottom + GAP + 'px';
}

// The size of a room's big pixels (unit), its sign (band), its picture (W by H
// of those pixels), and how much of its back wall shows (wall).
function frame(B) {
  const step = devicePixelRatio >= 2 ? 2 : 1, band = B.solo ? 0 : B.mini ? 34 : B.h < 330 ? 38 : 44, h = B.h - band;
  const unit = B.mini ? 3 : Math.max(2, Math.floor(Math.min(B.w / 112, h / 62) * step) / step);
  return { band, unit, W: Math.ceil(B.w / unit), H: Math.ceil(h / unit), wall: B.mini ? (B.solo ? 12 : 8) : 15 };
}

// Doors between neighbors, so that anyone who changes rooms has a way to walk.
// They are near a side, where the floor is free.
function makeDoors() {
  doors.length = 0;
  for (const el of $$('#plan > .door')) el.remove();
  if (view.open) return;
  const usable = state.rooms.filter(r => !r.problem);
  for (const a of usable) for (const b of usable) {
    const A = boxes.get(lower(a.room)), B = boxes.get(lower(b.room));
    if (a === b || !A || !B) continue;
    let d = null;
    if (B.x - (A.x + A.w) === GAP && A.y === B.y) d = { x: A.x + A.w, y: A.y + A.h - 74, w: GAP, h: 54, side: true };
    else if (B.y - (A.y + A.h) === GAP) {
      const { unit } = frame(B), left = Math.max(A.x, B.x), right = Math.min(A.x + A.w, B.x + B.w), edge = 10.5 * unit;
      if (right - left < 150) continue;
      const middle = Math.max(left + edge, Math.min(right - edge, homeOf(b.room).flip ? B.x + edge : B.x + B.w - edge)), at = Math.round((middle - B.x) / unit);
      d = { x: B.x + (at - 6) * unit, y: A.y + A.h, w: 13 * unit, h: GAP, side: false, at };
    }
    if (!d) continue;
    const el = make('div', d.side ? 'door side' : 'door'), c = PLACES.colors(homeOf(a.room).kind, view.dark, !quiet(a.room));
    el.style.cssText = `left:${d.x}px;top:${d.y}px;width:${d.w}px;height:${d.h}px`;
    el.style.setProperty('--floor', c.floor);
    el.style.setProperty('--jamb', c.woodDark);
    plan.append(el);
    doors.push({ a: lower(a.room), b: lower(b.room), ...d });
  }
}
const doorBetween = (j, k) => doors.find(d => (d.a === j && d.b === k) || (d.b === j && d.a === k));
// The rooms to walk through, or null when no doors lead there.
function route(from, to) {
  const queue = [[from]], met = new Set([from]);
  while (queue.length) {
    const path = queue.shift(), at = path.at(-1);
    if (at === to) return path;
    for (const d of doors) {
      const next = d.a === at ? d.b : d.b === at ? d.a : null;
      if (next && !met.has(next)) { met.add(next); queue.push([...path, next]); }
    }
  }
  return null;
}

// ---- The people ------------------------------------------------------------

// How wide a name is, in the size it has on the page.
const ruler = document.createElement('canvas').getContext('2d'), widths = new Map();
function nameWidth(name, huge) {
  const key = (huge ? 'h ' : 's ') + name;
  if (!widths.has(key)) {
    ruler.font = `600 ${huge ? 20 : 15}px ${getComputedStyle(document.documentElement).getPropertyValue('--names')}`;
    widths.set(key, ruler.measureText(name).width);
  }
  return widths.get(key);
}
// A name that does not fit breaks once, at the hyphen nearest its middle. When
// a half is too wide even in small letters, it breaks at more of its hyphens.
const fitsOn = (name, slot, huge) => nameWidth(name, huge) + 14 <= slot;
function linesOf(name, slot, huge) {
  if (fitsOn(name, slot, huge)) return [name];
  let at = -1;
  [...name].forEach((c, i) => { if (/[-_.]/.test(c) && Math.abs(i - name.length / 2) < Math.abs(at - name.length / 2)) at = i; });
  if (at <= 0 || at >= name.length - 1) return [name];
  const halves = [name.slice(0, at + 1), name.slice(at + 1)], small = l => nameWidth(l, huge) * .87 + 8 <= slot;
  if (halves.every(small)) return halves;
  const three = [];
  for (const part of name.match(/[^-_.]*[-_.]?/g).filter(Boolean)) if (three.length && small(three.at(-1) + part)) three.push(three.pop() + part); else three.push(part);
  return three.length === 3 && three.every(small) ? three : halves;
}
const nameHtml = (name, slot, huge) => linesOf(name, slot, huge).map(esc).join('<br>');
// A half that is still too wide is set smaller, before it breaks in a word.
const tightOn = (name, slot, huge) => linesOf(name, slot, huge).some(l => !fitsOn(l, slot, huge));
// "away" goes beside the name, or under it when there is no room.
const awayUnder = (name, slot, huge) => nameWidth(name, huge) + (huge ? 66 : 52) > slot;
// How wide each name in a row may be, and how far it moves sideways, as
// { slot, by }. One that is too wide for its own part of the row may use what
// the names beside it leave free, and moves a little to the freer side. xs:
// where everyone is.
const ASIDE = 14;           // any further and it would seem to be someone else's
function namesIn(people, xs, B, slot, huge) {
  const own = slot - BETWEEN, widest = p => Math.max(...linesOf(p.name, own, huge).map(l => nameWidth(l, huge)));
  const takes = p => Math.min(own, widest(p) + 14 + (p.status === 'away' && !awayUnder(p.name, own, huge) ? huge ? 60 : 46 : 0));
  // A name beside a wall slides away from it.
  const reach = i => { const half = takes(people[i]) / 2; return half + Math.max(0, half + 4 - Math.min(xs[i] - B.x, B.x + B.w - xs[i])); };
  return people.map((p, i) => {
    if (!tightOn(p.name, own, huge)) return { slot: own, by: 0 };
    const [left, right] = [i - 1, i + 1].map(k => Math.max(own / 2, people[k] ? slot - BETWEEN - reach(k) : own / 2 + ASIDE));
    const half = widest(p) * .87 / 2 + 5, both = Math.min(left, right);
    if (half <= both || left === right) return { slot: 2 * both, by: 0 };
    const by = Math.min(ASIDE, half - both, (Math.max(left, right) - both) / 2);
    return { slot: 2 * (both + by), by: right > left ? by : -by };
  });
}
function labelHeight(p, slot, huge) {
  const lines = fitsOn(p.name, slot, huge) ? 1 : Math.max(2, linesOf(p.name, slot, huge).length);
  return (4 + 16 * lines + (p.status === 'away' && awayUnder(p.name, slot, huge) ? 16 : 0)) * (huge ? 1.34 : 1);
}

function figure(name) {
  const k = lower(name);
  if (folk.has(k)) return folk.get(k);
  const box = make('div', 'one', '<i></i><canvas></canvas><canvas class="pet"></canvas><div class="z"><b>z</b></div><div class="name"></div>');
  box.setAttribute('aria-hidden', 'true');   // the room says who is there, in words
  plan.append(box);
  const f = { name, box, shadow: box.querySelector('i'), canvas: box.querySelector('canvas'), pet: box.querySelector('.pet'), z: box.querySelector('.z'), label: box.querySelector('.name'), x: 0, y: 0, size: 4, pose: {}, walk: null, round: 0 };
  folk.set(k, f);
  return f;
}
// Puts someone in a room. x is their middle and y their feet, on the plan. Their
// companion stands at their left.
function seat(p, B, x, y, size, { front = false, slot = 10, by = 0, spoke = false, asked = false, huge = false }) {
  const f = figure(p.name), away = p.status === 'away', s = size, name = p.name;
  Object.assign(f, { size, x, y, front, away, asked, round });
  f.pose = { ...f.pose, hand: asked ? 1 : 0, blink: away ? 1 : f.pose.blink };
  f.box.className = `one${huge ? ' huge' : ''}${front ? ' front' : ''}${away ? ' away' : ''}${spoke ? ' speaks' : ''}${away && !B.mini ? ' sleeps' : ''}`;
  f.box.style.transform = `translate(${Math.round(x - 6 * s)}px,${Math.round(y - 16 * s)}px)`;
  f.box.hidden = false;
  f.z.style.left = 11 * s + 'px';
  f.shadow.style.cssText = `left:${s}px;top:${15 * s}px;width:${10 * s}px;height:${2 * s}px`;
  paint(f.canvas, name, colorOf(name), s, f.pose);
  // The companion stands at the left, because a raised hand is at the right.
  f.pet.hidden = B.mini;
  if (!B.mini) {
    const kind = companionOf(p.model), scale = petScale(s), g = petGrid(kind);
    paintPet(f.pet, kind, scale, away);
    f.pet.style.left = Math.max(Math.round(1.2 * s - g.w * scale), Math.ceil(B.x + 3 - x + 6 * s)) + 'px';
    f.pet.high = g.h * scale;
    f.pet.behind = front ? 0 : 4 * s - scale;
    standPet(f);
  }
  setHtml(f.label, B.mini ? '' : `<span class="${tightOn(name, slot, huge) ? 'tight' : ''}${away && awayUnder(name, slot, huge) ? ' two' : ''}${linesOf(name, slot, huge).length > 2 ? ' three' : ''}"><b>${nameHtml(name, slot, huge)}</b>${away ? '<small>away</small>' : ''}</span>`);
  f.label.style.cssText = `width:${slot}px;left:${6 * s - slot / 2 + by}px;${front ? `top:${16 * s + 5}px` : 'bottom:4px'}`;
  if (B.mini) return f;
  const half = f.label.firstChild.offsetWidth / 2;   // a wide name near a wall slides in
  f.label.style.marginLeft = Math.min(0, B.x + B.w - 4 - x - by - half) + Math.max(0, B.x + 4 - x - by + half) + 'px';
  return f;
}
// A companion is on the floor beside its person. Behind a table it stands
// higher, or the table would hide it.
function standPet(f) {
  f.pet.style.top = Math.round(16 * f.size - (f.walk ? 0 : f.pet.behind) - f.pet.high) + 'px';
}
function presence(people) {
  const here = people.filter(p => p.status !== 'away').map(p => p.name), away = people.filter(p => p.status === 'away').map(p => p.name);
  if (!people.length) return 'Nobody is here.';
  return [here, away].map((l, i) => l.length ? `${listed(l)} ${l.length === 1 ? 'is' : 'are'} ${i ? 'away' : 'here'}.` : '').filter(Boolean).join(' ');
}

// ---- One room --------------------------------------------------------------

let ids = 0;
function cardOf(r) {
  const k = lower(r.room);
  if (cards.has(k)) return cards.get(k);
  const id = ++ids, box = make('section', 'room', '<div class="ground"><canvas></canvas></div><div class="band"></div><div class="sign"><h2><button type="button"></button></h2><span class="facts"></span></div>'
    + `<p class="sr" id="in-${id}"></p><div class="table" id="on-${id}"></div><p class="note"><span></span></p><span class="q" aria-hidden="true">?</span><div class="hit"></div>`);
  box.dataset.room = k;
  const q = s => box.querySelector(s);
  const card = { id, box, canvas: q('canvas'), name: q('button'), facts: q('.facts'), table: q('.table'), note: q('.note > span'), words: q('.sr') };
  // Pressing anywhere on a room opens it.
  q('.hit').onclick = card.name.onclick = () => { if (!same(view.open, r.room)) openRoom(r.room); };
  card.name.onfocus = () => box.scrollIntoView({ block: 'nearest' });
  plan.append(box);
  cards.set(k, card);
  return card;
}

// The facts on a room's sign, at the right.
function facts(r, B, fresh, more) {
  if (r.problem) return `<span class="key">${r.public ? 'Closed' : B.mini ? 'Private' : 'Private room'}</span>`;
  return (B.mini ? '' : r.partial ? '<span class="key">Not all readable</span>' : r.public ? '' : '<span class="key">Private</span>') + (more ? `<span class="key">${more} more here</span>` : '') + (fresh ? `<span class="fresh">${fresh} new</span>` : '');
}

// Draws one room. With `measuring`, only finds the largest size its people can
// have, so that they can be the same size in every room.
function furnish(r, measuring = false) {
  if (measuring && r.problem) return 0;
  const k = lower(r.room), B = boxes.get(k), card = cardOf(r);
  card.box.hidden = !B;
  if (!B) return 0;
  const shut = !!r.problem, mini = B.mini, home = homeOf(r.room), lit = !shut && !quiet(r.room), fr = frame(B);
  const question = shut ? null : openQuestion(r.room), last = shut ? null : question || lastIn(r.room), fresh = shut ? 0 : newIn(r.room), here = shut ? [] : peopleIn(r.room);
  const passed = shut || question ? null : passedQuestion(r.room), asker = question ? question.from : passed?.question.from;
  const roomy = B.big || (B.w >= 560 && B.h >= 420 && !mini), huge = !!B.big && B.h - fr.band >= 900 && B.w >= 1200;

  const color = PLACES.colors(home.kind, view.dark, lit);
  card.lit = lit;
  card.box.className = `room${shut ? ' shut' : ''}${mini ? ' mini' : ''}${roomy ? ' roomy' : ''}${huge ? ' huge' : ''}${B.solo ? ' solo' : ''}${mini && question ? ' asks' : ''}`;
  card.box.style.cssText = `left:${B.x}px;top:${B.y}px;width:${B.w}px;height:${B.h}px;--band:${fr.band}px;--sign:${color.sign};--wood:${color.wood};--wood-dark:${color.woodDark}`;
  card.name.textContent = '#' + r.room;
  card.name.setAttribute('aria-label', `Read #${r.room}`);
  card.name.setAttribute('aria-describedby', shut || mini ? `in-${card.id}` : `in-${card.id} on-${card.id}`);
  card.words.textContent = shut ? `${r.public ? 'Closed.' : 'Private room.'} ${r.problem}`
    : [r.public ? '' : 'Private room.', fresh ? plural(fresh, 'new message') + '.' : '', presence(here), modelsIn(here), passed ? `${passed.question.from} asked for a reply. ${passed.by} posted next.` : '',
      mini && last ? `${question ? 'Open question from ' : ''}${last.from}: ${brief(last, 120)}` : ''].filter(Boolean).join(' ');
  card.note.parentNode.hidden = !shut || mini;
  card.note.textContent = r.problem || '';
  card.table.hidden = shut || mini;

  // What does not move is drawn here, and again on each beat while people talk.
  const scene = more => {
    card.scene = { ...fr, kind: home.kind, looks: { dark: view.dark, lit, shut, tiny: mini, face: fr.wall, flip: home.flip, doors: doors.filter(d => d.b === k && !d.side).map(d => d.at), corner: freeCorner(k, B), ...more } };
    drawPlace(card);
  };
  if (mini || shut) setHtml(card.facts, facts(r, B, fresh, 0));
  if (mini) {
    const n = here.length, step = Math.min(B.solo ? 92 : 44, (B.w - 20) / Math.max(1, n)), s = Math.max(2, Math.min(B.solo ? 5 : 3, Math.floor(step / 12)));
    const feet = fr.band + (B.h - fr.band) * .5 + (B.solo ? 8.6 : 11) * s;
    here.forEach((p, i) => seat(p, B, B.x + B.w / 2 + (i - (n - 1) / 2) * step, B.y + feet, s, { front: true }));
    scene({ n, ask: !!question, rug: shut || !n ? null : [4, Math.round((feet - fr.band) / fr.unit) - 7, fr.W - 8, 11] });
    return 0;
  }
  if (shut) {
    const note = card.note, w = note.offsetWidth + 46, y = Math.max(fr.wall + 4, Math.round((note.offsetTop - 18) / fr.unit));
    scene({ rug: [Math.round((B.w - w) / 2 / fr.unit), y, Math.round(w / fr.unit), Math.min(fr.H - y - 3, Math.round((note.offsetHeight + 60) / fr.unit))] });
    return 0;
  }

  const best = setTable(card, r, B, { here, last, question, roomy, huge, measuring, height: B.h - fr.band });
  if (measuring) return best.size;
  setHtml(card.facts, facts(r, B, fresh, best.more));
  const { size: s, width: tw, height: th, slot, back, front, up, down } = best;
  const left = (B.w - tw) / 2, free = B.h - fr.band - (up + th + down), wall = 27 * fr.unit;
  const top = fr.band + up + (free > wall ? wall + (free - wall) * .4 : Math.max(2, free - 6));
  // For walking: the table's sides, its back and near edge, the aisle behind it, and the free floor in front.
  card.around = { box: B, left: B.x + left, right: B.x + left + tw, back: B.y + top + 4 * s, near: B.y + top + th + 20, aisle: B.y + Math.min(top + 4 * s, fr.band + 16 * s + 4), foot: B.y + B.h - 18 };
  Object.assign(card.table.style, { left: Math.round(left) + 'px', top: Math.round(top) + 'px', width: Math.round(tw) + 'px' });
  const row = (people, y, front) => {
    // Everyone and their companion are in the middle together.
    const xs = people.map((_, i) => B.x + B.w / 2 + (i - (people.length - 1) / 2) * slot + Math.round(petRoom(s) / 2)), names = namesIn(people, xs, B, slot, huge);
    return people.map((p, i) => seat(p, B, xs[i], B.y + y, s,
      { front, ...names[i], huge, spoke: !!last && same(p.name, last.from), asked: !!asker && same(p.name, asker) }));
  };
  const behind = row(back, top + 4 * s, false);
  row(front, top + th + 20 + 16 * s, true);
  // A corner of the table points at whoever said the words on it.
  const point = card.table.querySelector('.point'), speaker = last && [...back, ...front].some(p => same(p.name, last.from)) && figure(last.from);
  if (point) {
    point.hidden = !speaker;
    point.className = 'point' + (speaker?.front ? ' low' : '');
    if (speaker) point.style.left = Math.max(30, Math.min(tw - 30, speaker.x - B.x - left - 6)) + 'px';
  }
  // The picture leaves free what the table and the people need; above them,
  // only as wide as each name.
  const U = v => Math.round(v / fr.unit), rugW = Math.min(B.w - 24, tw + 46), rugY = top - 3 * s - fr.band;
  const rugH = Math.min(B.h - fr.band - rugY - 10, th + 3 * s + (front.length ? 24 + 16 * s : 40));
  const heads = behind.map(f => { const w = Math.max(13 * s, f.label.firstChild.offsetWidth) + 8; return [U(f.x - B.x - w / 2), U(top - up - fr.band), U(w), U(up)]; });
  scene({ rug: [U((B.w - rugW) / 2), U(rugY), U(rugW), U(rugH)], keep: [[U(left) - 1, U(top - 2 * s - fr.band), U(tw) + 2, U(th + down + 2 * s)], ...heads] });
  return s;
}

// The table carries the newest words, or the question nobody has answered.
// Finds the largest people, the most words and the seats that fit the room.
function setTable(card, r, B, { here, last, question, roomy, huge, measuring, height }) {
  const n = here.length, table = card.table, speaker = last && here.find(p => same(p.name, last.from));
  const sizes = (huge ? [13, 12, 11, 10, 9, 8, 7, 6] : roomy ? [8, 7, 6, 5, 4, 3] : [5, 4, 3, 2]).filter(s => B.big || measuring || s <= commonSize);
  const most = question || height >= 285 ? 3 : 2, lines = s => most > 2 ? [[s, most], [s, 2]] : [[s, most]];
  // People sit on both sides of the table when the room is deep enough. Before
  // anyone gets small, the table gives up a line of text or its second side.
  const readable = sizes.filter(s => s > 3), tries = [...readable.flatMap(lines).map(t => [...t, 2]), ...readable.flatMap(lines).map(t => [...t, 1]),
    ...sizes.filter(s => s < 4).flatMap(s => [[s, most, 2], [s, 2, 1]])];
  const SEAT = 96;
  let best = null;
  for (const [size, rows, sides] of tries) {
    const usual = roomy ? Math.min(huge ? 860 : 560, B.w * .72) : Math.max(Math.min(364, B.w * .8), n > 7 ? Math.min(B.w - 32, 4 * SEAT + 12 * size + 8) : 0);
    // Side by side, neither two names nor someone and the next one's companion meet.
    const both = 12 * size + petRoom(size), apart = both + size + 2, inRow = Math.floor(Math.min((B.w - 40 - 12 * size) / SEAT, (B.w - 40 - both) / apart)) + 1, a = Math.min(inRow, sides > 1 || n > inRow ? Math.ceil(n / 2) : n), b = Math.min(n - a, inRow), across = Math.max(a, b);
    const width = Math.min(B.w - 32, Math.max(usual, (across - 1) * Math.max(SEAT, apart) + both + 16));
    const slot = Math.min(Math.max(apart, huge ? 230 : roomy ? 150 : 126), across > 1 ? (width - both - 8) / (across - 1) : 160);
    table.className = 'table' + (question ? ' ask' : last ? '' : ' bare');
    table.style.width = Math.round(width) + 'px';
    const html = last ? mostWords(table, last, r, { question, speaker, width, rows, huge, roomy }) : '<p>Nothing said here yet</p>';
    setHtml(table, html);
    // Whoever spoke always has a seat.
    const seats = here.slice(0, a + b);
    if (speaker && !seats.includes(speaker)) seats[seats.length - 1] = speaker;
    const back = seats.slice(0, a), front = seats.slice(a), label = l => Math.max(0, ...l.map(p => labelHeight(p, slot - BETWEEN, huge)));
    const up = a ? label(back) + 6 + 12 * size : 0, down = b ? 20 + 16 * size + 6 + label(front) : 22, more = n - a - b, fits = up + table.offsetHeight + down <= height - 2;
    if (!best || (fits && !best.fits) || (fits === best.fits && more < best.more)) best = { size, width, height: table.offsetHeight, slot, back, front, up, down, more, fits, html };
    if (fits && !more) break;
  }
  setHtml(table, best.html);
  return best;
}
// As many words as fit the lines. How many letters that takes is an estimate,
// so a longer text is tried first and measured, once for each size.
const measured = new Map();   // message, size and lines -> how many letters
function mostWords(table, e, r, { question, speaker, width, rows, huge, roomy }) {
  const max = Math.floor((width - (roomy ? 60 : 44)) / (huge ? 14.4 : roomy ? 9.8 : 8.1)) * rows - 6, line = (huge ? 28 : roomy ? 19 : 16) * 1.4;
  const html = max => wordsOn(e, r, { question, speaker, width, max, big: huge ? 1.4 : roomy ? 1.1 : 1 }), key = [e.id, e.t, Math.round(width), rows, huge, roomy].join(' ');
  if (measured.size > 3000) measured.clear();
  if (!measured.has(key)) measured.set(key, [1.5, 1.35, 1.2, 1.1].map(more => Math.round(max * more)).find(more => {
    if (brief(e, more) === brief(e, max)) return false;
    setHtml(table, html(more));
    return table.querySelector('.say').offsetHeight <= rows * line + 2;
  }) || max);
  return html(measured.get(key));
}
function wordsOn(e, r, { question, speaker, width, max, big }) {
  const when = ago(e.t), place = speaker ? null : placeOf(e.from), doubt = unproven(e), elsewhere = !doubt && place && !same(place, r.room) ? `now in #${place}` : '';
  const aside = doubt ? '<span class="doubt">not verified</span>' : elsewhere ? `<span class="now">${esc(elsewhere)}</span>` : '';
  // "Open question from" is written out only where everything beside it fits
  // too, and where even "asks" does not, the question mark says it.
  const long = question && ((19 + e.from.length) * 7.8 + (when.length + elsewhere.length) * 7.4 + 46 + (elsewhere ? 10 : 0) + (doubt ? 100 : 0)) * big < width - 42;
  const asks = question && !long ? ((5 + e.from.length) * 7.8 + when.length * 7.4 + 46) * big < width - 42 ? ' asks' : '<span class="sr"> asks</span>' : '';
  return `<p class="by"><span class="who">${question ? '<span class="q" aria-hidden="true">?</span>' : ''}<b>${long ? 'Open question from ' : ''}${esc(e.from)}${asks}</b></span>${aside}<time>${when}</time></p>`
    + `<p class="say">${esc(brief(e, max))}</p><i class="point"></i>`;
}

// A corner of the floor that no door needs, for one small thing: -1 left, 1 right, 0 none.
function freeCorner(k, B) {
  const busy = side => doors.some(d => d.side ? (side < 0 ? d.b : d.a) === k : d.a === k && (d.x + d.w / 2 < B.x + B.w / 2 ? -1 : 1) === side);
  return !busy(-1) ? -1 : !busy(1) ? 1 : 0;
}
function drawPlace(card) {
  const { W, H, unit, kind, looks } = card.scene, c = card.canvas;
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  c.style.cssText = `width:${W * unit}px;height:${H * unit}px`;
  PLACES.draw(c.getContext('2d'), kind, W, H, { ...looks, beat });
}

// ---- All of them -----------------------------------------------------------

function drawRooms() {
  round++;
  for (const [k, card] of cards) if (!roomNamed(k)) { card.box.remove(); cards.delete(k); }
  arrange();
  makeDoors();
  commonSize = view.open ? 5 : Math.max(4, Math.min(7, ...state.rooms.map(r => furnish(r, true)).filter(Boolean)));
  for (const r of state.rooms) furnish(r);
  for (const [k, f] of folk) {
    if (f.round === round || f.walk) continue;
    f.box.hidden = true;
    if (!state.agents.some(a => lower(a.name) === k)) { f.box.remove(); folk.delete(k); }
  }
  // Keep the order for the Tab key the same as on the page, but never while
  // the keyboard is in there: moving its room would lose its place.
  const order = state.rooms.map(r => lower(r.room)), at = [...plan.children].map(el => el.dataset.room).filter(k => k != null);
  if (order.join('\n') !== at.join('\n') && !plan.contains(document.activeElement)) for (const k of order) plan.append(cards.get(k).box);
}

// ---- Walking ---------------------------------------------------------------

const SEATED_BEHIND = 3;    // the depth of someone behind a table; the table's is 4
// Where someone is right now, also in the middle of a walk.
function standing(name) {
  const f = folk.get(lower(name));
  if (!f || f.box.hidden) return null;
  if (!f.walk) return { x: f.x, y: f.y, z: f.front ? 6 : SEATED_BEHIND };
  const now = new DOMMatrix(getComputedStyle(f.box).transform), at = { x: now.e + 6 * f.size, y: now.f + 16 * f.size, z: 6 };
  for (const [k, B] of boxes) if (at.x >= B.x - GAP && at.x <= B.x + B.w && at.y >= B.y - GAP && at.y <= B.y + B.h) at.room = k;
  return at;
}
// Walks someone from where they stood to where they now are: along the free
// floor, around the tables, and through the doors.
function walk(name, start, from, to) {
  const f = folk.get(lower(name)), path = route(lower(from), lower(to));
  if (!f || !path || view.open || stillNow() || document.hidden) return;
  const points = [{ ...start }];
  const go = (x, y, z) => { const l = points.at(-1); if (Math.abs(l.x - x) + Math.abs(l.y - y) > 2) points.push({ x, y, z }); };
  const cross = (k, x, y) => {
    const g = cards.get(k).around, at = points.at(-1), leftLane = (g.box.x + g.left) / 2, rightLane = (g.right + g.box.x + g.box.w) / 2;
    const lane = v => v < g.left + 14 ? leftLane : v > g.right - 14 ? rightLane : 0, nearest = v => Math.abs(v - leftLane) < Math.abs(v - rightLane) ? leftLane : rightLane, behind = v => v <= g.back + 2;
    // The table may have moved when they got up: someone from behind it still
    // leaves behind it, and someone in front steps back from it first.
    const leavesBehind = at.z === SEATED_BEHIND || behind(at.y), floorY = Math.max(at.y, g.near);
    let here = lane(at.x), there = lane(x);
    if (!here && !there && !leavesBehind && !behind(y)) { go(at.x, floorY, 6); go(x, floorY, 6); go(x, y, 6); return; }
    if (!here) { if (leavesBehind) go(at.x, g.aisle, 2); else { here = there || nearest(at.x); go(at.x, floorY, 6); go(here, floorY, 6); } }
    if (!there && !behind(y)) there = here || nearest(x);
    if (here !== there) { if (here) go(here, g.aisle, 6); go(there || x, g.aisle, 2); }
    if (there) go(there, y, 6);
    go(x, y, behind(y) && !lane(x) ? SEATED_BEHIND : 6);
  };
  path.forEach((k, i) => {
    if (i === path.length - 1) { cross(k, f.x, f.y); return; }
    const next = path[i + 1], d = doorBetween(k, next), here = cards.get(k).around, there = cards.get(next).around, middle = d.x + d.w / 2;
    if (d.side) { const y = d.y + d.h - 4, way = d.a === k ? 1 : -1; cross(k, middle - way * 34, y); go(middle + way * 34, y, 6); }
    else if (d.a === k) { cross(k, middle, here.foot); go(middle, there.aisle, 6); }
    else { cross(k, middle, here.aisle); go(middle, there.foot, 6); }
  });
  let length = 0;
  const at = points.map((p, i) => (length += i ? Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y) : 0));
  if (length < 4) return;
  const s = f.size, frames = points.map((p, i) => ({ offset: at[i] / length, transform: `translate(${p.x - 6 * s}px,${p.y - 16 * s}px)`, zIndex: p.z || 6 }));
  // The table points at them once they are there.
  const point = show => { const el = cards.get(lower(to))?.table.querySelector('.point'); if (el) el.style.visibility = show ? '' : 'hidden'; };
  point(false);
  const old = f.walk;
  const now = f.walk = { points, at: at.map(v => v / length), moving: f.box.animate(frames, { duration: Math.min(6000, Math.max(700, length / .25)), easing: 'linear' }) };
  old?.moving.cancel();
  standPet(f);
  now.moving.onfinish = now.moving.oncancel = () => {
    if (f.walk !== now) return;
    f.walk = null;
    standPet(f);
    f.pose = { hand: f.asked ? 1 : 0, blink: f.away ? 1 : 0 };
    paint(f.canvas, f.name, colorOf(f.name), f.size, f.pose);
    point(true);
    if (f.round !== round) { f.box.hidden = true; return; }
    // Their seat may have moved while they were on the way.
    const last = points.at(-1);
    if (!now.cut && Math.hypot(last.x - f.x, last.y - f.y) > 2) f.box.animate([{ transform: frames.at(-1).transform }, { transform: f.box.style.transform }], { duration: 300, easing: 'ease-out' });
  };
}
// Everyone who is walking is there at once.
function arriveAll() { for (const f of folk.values()) if (f.walk) { f.walk.cut = true; f.walk.moving.finish(); } }
function facing(f) {
  const { points, at, moving } = f.walk, done = moving.effect.getComputedTiming().progress || 0, i = Math.max(1, at.findIndex(v => v > done));
  return Math.sign(Math.round(points[i].x - points[i - 1].x));
}

// Small movements: blinking, talking, looking around, and the light in a room.
function moveABit() {
  if (document.hidden) return;
  beat++;
  for (const [k, f] of folk) {
    if (f.box.hidden) continue;
    const hand = f.asked ? 1 : 0, h = hash32(f.name) + beat;
    if (stillNow()) f.pose = { hand, blink: f.away ? 1 : 0 };
    else if (f.walk) f.pose = { step: beat % 2, look: facing(f) };
    else {
      const agent = state.agents.find(a => lower(a.name) === k), talks = agent && statusOf(agent) === 'talking';
      f.pose = { hand, blink: f.away || h % 23 === 0 ? 1 : 0, talk: talks && beat % 2 ? 1 : 0, look: !talks && h % 61 < 8 ? (hash32(f.name) % 2 ? 1 : -1) : 0 };
    }
    paint(f.canvas, f.name, colorOf(f.name), f.size, f.pose);
  }
  if (beat % 2 && !stillNow()) for (const card of cards.values()) if (card.lit && card.scene && !card.scene.looks.tiny && !card.box.hidden) drawPlace(card);
}
