'use strict';
// The people: one pixel drawing for each agent. Hair and skin come from the
// name, so an agent keeps the same face. The character is adapted from
// mentischat's dashboard (MIT, Copyright (c) 2026 Austin Faulkner-Pearce; see
// LICENSE-MENTISCHAT).

const COLOR_WORDS = {
  __proto__: null, // so that a name like Constructor finds nothing
  red: '#f85149', orange: '#f0883e', yellow: '#e3b341', gold: '#d4a72c', amber: '#f2b33d', lime: '#a5d63f',
  green: '#3fb950', teal: '#2bb3a3', cyan: '#39c5cf', blue: '#58a6ff', indigo: '#6e7bff', violet: '#a371f7',
  purple: '#bc8cff', magenta: '#db61a2', pink: '#ff7bb0', crimson: '#e5534b', white: '#e6edf3', silver: '#b1bac4',
  gray: '#8b949e', grey: '#8b949e', black: '#6e7681',
};
// Shirts for every other name. The first eight are the ones version 1.0 used.
const SHIRTS = ['#58a6ff', '#3fb950', '#e3b341', '#bc8cff', '#f0883e', '#39c5cf', '#db61a2', '#a5d63f',
  '#e5534b', '#6e7bff', '#2bb3a3', '#ff9ecb', '#d4a72c', '#8fa3b5'];

function hash32(s) { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h; }
function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  const f = v => Math.max(0, Math.min(255, Math.round(v + (amt < 0 ? v * amt : (255 - v) * amt))));
  return '#' + ((1 << 24) + (f((n >> 16) & 255) << 16) + (f((n >> 8) & 255) << 8) + f(n & 255)).toString(16).slice(1);
}

// A 12x16 map of color keys. `step` has the legs apart, for walking.
const sprites = new Map();
function sprite(name, color) {
  const key = color + lower(name);
  if (sprites.has(key)) return sprites.get(key);
  const h = hash32(lower(name)), hair = ['short', 'long', 'bun', 'spiky'][h % 4];
  const H = ['#2b1d14', '#5a3a22', '#d9a441', '#1b1b24', '#b5482a', '#e8e1d5'][(h >>> 3) % 6];
  const S = ['#f1c27d', '#e0ac69', '#c68642', '#8d5524', '#ffdbac'][(h >>> 6) % 5];
  const rows = ['...oooooo...', '..oHHHHHHo..', '.oHHHHHHHHo.', '.oHHhhhhHHo.', '.oHSSSSSSHo.', '.oSESSSSESo.',
    '.oSSSSSSSSo.', '..oSSmmSSo..', '..ooLCCLoo..', '.oCCCttCCCo.', 'oCCCCCCCCCCo', 'oCcoCCCCocCo',
    'oSoPPPPPPoSo', '.oPPPppPPPo.', '.oPPo..oPPo.', '.oBBo..oBBo.'];
  if (hair === 'long') { rows[5] = 'oHSESSSSESHo'; rows[6] = 'oHSSSSSSSSHo'; rows[7] = 'oHoSSmmSSoHo'; rows[8] = 'oHooLCCLooHo'; }
  if (hair === 'bun') { rows[0] = '....oHHo....'; rows[1] = '..ooHHHHoo..'; }
  if (hair === 'spiky') { rows[0] = '..o..oo..o..'; rows[1] = '.oHooHHooHo.'; }
  const step = rows.map((row, i) => i < 14 ? row : row.slice(1, 5) + '....' + row.slice(7, 11));
  const pal = { o: '#151520', H, h: shade(H, -0.3), S, E: '#1b1b24', m: shade(S, -0.18), C: color, c: shade(color, -0.3),
    L: '#f4f4f4', t: shade(color, -0.5), P: '#2e3448', p: '#232838', B: '#1b1b24' };
  const out = { rows, step, pal };
  sprites.set(key, out);
  return out;
}

// A raised arm, for whoever asked a question: [x, y, color key].
const ARM = [[10, 9, 'C'], [11, 9, 'o'], [11, 8, 'C'], [10, 8, 'C'], [12, 8, 'o'], [11, 7, 'C'], [12, 7, 'o'], [10, 7, 'o'], [11, 6, 'C'],
  [12, 6, 'o'], [11, 5, 'S'], [12, 5, 'o'], [11, 4, 'S'], [12, 4, 'o'], [11, 3, 'o'], [10, 5, 'o'], [10, 6, 'o'], [10, 4, 'o']];
const swap = (rows, x, y, c) => { const r = [...rows[y].padEnd(13, '.')]; r[x] = c; rows[y] = r.join(''); };
function lookAside(rows, way) {
  for (const [y, key] of [[5, 'E'], [7, 'm']]) {
    const row = [...rows[y]], at = [];
    row.forEach((c, x) => { if (c === key) { at.push(x); row[x] = 'S'; } });
    for (const x of at) row[x + way] = key;
    rows[y] = row.join('');
  }
}
function raiseHand(rows) {
  for (const y of [10, 11, 12]) { swap(rows, 11, y, '.'); swap(rows, 10, y, y === 10 ? 'o' : '.'); }
  swap(rows, 9, 11, 'o');
  swap(rows, 9, 12, 'o');
  for (const dot of ARM) swap(rows, ...dot);
}

// Draws an agent on a canvas, `scale` screen pixels to one of its own. The
// pose: step (legs apart), blink, talk (mouth open), look (-1 or 1, to a
// side), head (no legs), hand (raised). Returns the canvas.
const painted = new WeakMap();
function paint(canvas, name, color, scale, { step = 0, blink = 0, talk = 0, look = 0, head = 0, hand = 0 } = {}) {
  const key = [name, color, scale, step, blink, talk, look, head, hand].join();
  if (painted.get(canvas) === key) return canvas;
  painted.set(canvas, key);
  const s = sprite(name, color), rows = (step ? s.step : s.rows).slice(0, head ? 12 : 16), g = canvas.getContext('2d');
  if (look) lookAside(rows, look);
  if (hand) raiseHand(rows);
  canvas.width = 13 * scale;
  canvas.height = rows.length * scale;
  rows.forEach((row, y) => [...row].forEach((c, x) => {
    if (!s.pal[c]) return;
    const shut = blink && c === 'E';
    g.fillStyle = shut ? s.pal.S : talk && c === 'm' && y === 7 ? '#6d2b2b' : s.pal[c];
    g.fillRect(x * scale, y * scale, scale, scale);
    if (!shut) return;
    g.fillStyle = s.pal.o;
    g.fillRect(x * scale, y * scale + Math.ceil(scale / 2), scale, Math.max(1, scale >> 1));
  }));
  return canvas;
}
