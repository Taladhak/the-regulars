'use strict';
/* Every room is a place of its own. One small canvas per room, drawn in the same big pixels as the people:
   a back wall with a window, a patterned floor, one large piece, one or two small ones, and light.
   Light has a meaning: it is on while people are talking there, and off when the room is quiet. */
const PLACES = (() => {
  const hex = c => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16)), memo = new Map();
  const mix = (a, b, t) => { const k = a + b + t; if (!memo.has(k)) { const A = hex(a), B = hex(b); memo.set(k, '#' + A.map((v, i) => Math.round(v + (B[i] - v) * t).toString(16).padStart(2, '0')).join('')); } return memo.get(k); };
  let g, dark = false, lit = false, beat = 0, layer = 'thing', sign = '#000000', boards = null;
  const NIGHT = '#0d1b2a';
  // at night each layer takes some of the room's own color, so a dark kitchen is still a red kitchen (wooden floors keep the color of their wood): [how much of it, night when lit, night when quiet]
  const LAYERS = { floor: [.5, .42, .74], wall: [.6, .34, .68], rug: [.2, .3, .62], thing: [0, .16, .52] };
  const tone = c => { if (!dark) return c; const [own, on, off] = LAYERS[layer]; return mix(own ? mix(c, layer === 'floor' && boards || sign, own) : c, NIGHT, lit ? on : off); };
  const R = (x, y, w, h, c) => { g.fillStyle = tone(c); g.fillRect(x | 0, y | 0, w | 0, h | 0); };                                                // a thing in the room's light
  const G = (x, y, w, h, c) => { g.fillStyle = c; g.fillRect(x | 0, y | 0, w | 0, h | 0); };                                                      // a thing that gives light
  const glow = (x, y, r, c, a, how = 'screen') => { if (!dark || !lit) return; const q = g.createRadialGradient(x, y, 0, x, y, r); q.addColorStop(0, c + Math.round(a * 255).toString(16).padStart(2, '0')); q.addColorStop(1, c + '00'); g.save(); g.globalCompositeOperation = how; g.fillStyle = q; g.fillRect(x - r, y - r, 2 * r, 2 * r); g.restore(); };
  const O = '#2a2430', DIM = '#d6dbe9', times = (a, b) => { const B = hex(b); return '#' + hex(a).map((v, i) => Math.round(v * B[i] / 255).toString(16).padStart(2, '0')).join(''); };

  /* Floors, seen from straight above */
  const floors = {
    check: (W, H, y, a, b) => { R(0, y, W, H, a); for (let j = 0; y + j * 8 < H; j++) for (let i = j % 2; i * 8 < W; i += 2) R(i * 8, y + j * 8, 8, 8, b); },
    planks: (W, H, y, a, b) => { R(0, y, W, H, a); for (let j = 0, n = 0; y + j < H; j += 5, n++) { if (n % 2) R(0, y + j, W, 5, mix(a, b, .35)); for (let x = (n * 37) % 71; x < W; x += 71) R(x, y + j, 1, 5, b); } },
    parquet: (W, H, y, a, b) => { R(0, y, W, H, a); for (let j = 0; y + j * 10 < H; j++) for (let i = 0; i * 10 < W; i++) { const X = i * 10, Y = y + j * 10; if ((i + j) % 2) for (let k = 0; k < 10; k += 3) R(X, Y + k, 10, 1, b); else for (let k = 0; k < 10; k += 3) R(X + k, Y, 1, 10, b); } },
    tiles: (W, H, y, a, b) => { R(0, y, W, H, a); for (let j = 0; y + j < H; j += 11) R(0, y + j, W, 1, b); for (let x = 5; x < W; x += 11) R(x, y, 1, H, b); },
    stone: (W, H, y, a, b) => { R(0, y, W, H, a); for (let j = 0, n = 0; y + j < H; j += 14, n++) for (let i = 0, x = -((n * 9) % 19); x < W; i++) { const w = 15 + ((i * 7 + n * 5) % 3) * 6; if ((i + n) % 2) R(x, y + j, w, 14, mix(a, b, .55)); x += w; } },
    dots: (W, H, y, a, b) => { R(0, y, W, H, a); for (let j = 3, n = 0; y + j < H; j += 6, n++) for (let x = (n % 2) * 4 + 2; x < W; x += 8) R(x, y + j, 2, 2, b); },
  };

  /* A window: the same sky for the whole building. Day outside in light, night in dark. */
  function win(x, y, w, h) {
    R(x, y, w, h, '#fffaf0'); const X = x + 1, Y = y + 1, W = w - 2, H = h - 2;
    if (dark) { G(X, Y, W, H, '#1b2f57'); G(X, Y + H - 2, W, 2, '#284473'); for (const [a, b] of [[2, 1], [7, 3], [10, 1], [4, 4], [13, 2]]) if (a < W - 1 && b < H - 1) G(X + a, Y + b, 1, 1, (beat + a * 7) % 40 < 3 ? '#8fa6d6' : '#f3f0d0'); if (W > 12) G(X + W - 4, Y + 1, 2, 2, '#fff3b8'); }
    else { G(X, Y, W, H, '#9fd6f5'); G(X, Y + H - 2, W, 2, '#c5e8fa'); const d = (beat >> 4) % (W + 8) - 6; g.save(); g.beginPath(); g.rect(X, Y, W, H); g.clip(); G(X + d, Y + 2, 5, 1, '#fff'); G(X + d + 1, Y + 1, 3, 1, '#fff'); g.restore(); }
    R(x + (w >> 1), y, 1, h, '#fffaf0'); R(x - 1, y + h, w + 2, 1, '#d9cfc0');
  }
  function sun(x, y, w, len) { if (dark || !lit) return; g.save(); g.globalAlpha = .34; g.fillStyle = '#fffdf0'; for (let j = 0; j < len; j++) for (const o of [0, (w >> 1)]) g.fillRect(x + o + (j >> 1), y + j, (w >> 1) - 1, 1); g.restore(); }

  /* Small things. x is the left edge, y the floor line they stand on. */
  const small = {
    plant: (x, y) => { R(x + 1, y - 5, 6, 5, '#c96f4a'); R(x, y - 6, 8, 2, '#d9825b'); const L = '#3f9b57', D = '#2c7a43'; R(x + 1, y - 12, 6, 6, L); R(x - 1, y - 10, 3, 3, L); R(x + 6, y - 11, 3, 3, L); R(x + 2, y - 14, 3, 3, L); R(x + 3, y - 11, 1, 5, D); R(x + 5, y - 9, 1, 3, D); R(x, y - 9, 1, 1, D); },
    tall: (x, y) => { R(x + 1, y - 5, 6, 5, '#5b7f9c'); R(x, y - 6, 8, 2, '#6f95b3'); const L = '#58a765', D = '#3a8049'; for (const [a, b, w, h] of [[3, -20, 2, 14], [0, -17, 2, 8], [6, -18, 2, 9], [1, -11, 2, 4], [5, -11, 2, 4]]) R(x + a, y + b, w, h, L); R(x + 4, y - 19, 1, 12, D); },
    lamp: (x, y) => { R(x + 3, y - 15, 1, 14, '#4b5a5e'); R(x + 1, y - 1, 5, 1, '#4b5a5e'); if (lit) { G(x, y - 20, 7, 5, '#ffdf8a'); G(x + 1, y - 21, 5, 1, '#ffdf8a'); G(x, y - 16, 7, 1, '#f3c457'); } else { R(x, y - 20, 7, 5, '#d9c9a0'); R(x + 1, y - 21, 5, 1, '#d9c9a0'); } glow(x + 3, y - 14, 30, '#ffc566', .5); },
    chair: (x, y, c = '#c4533f') => { const d = mix(c, '#000000', .22), l = mix(c, '#ffffff', .16); R(x + 1, y - 12, 12, 7, c); R(x, y - 8, 3, 7, d); R(x + 11, y - 8, 3, 7, d); R(x + 3, y - 6, 8, 4, l); R(x + 3, y - 2, 8, 1, d); R(x + 1, y - 1, 1, 1, O); R(x + 12, y - 1, 1, 1, O); },
    parcels: (x, y) => { R(x, y - 7, 10, 7, '#c99a5b'); R(x + 4, y - 7, 2, 7, '#e7cf9f'); R(x, y - 7, 10, 1, '#dcb174'); R(x + 11, y - 5, 7, 5, '#b98549'); R(x + 14, y - 5, 1, 5, '#e7cf9f'); R(x + 2, y - 12, 7, 5, '#d8ab6b'); R(x + 5, y - 12, 1, 5, '#c0392b'); },
    crate: (x, y) => { R(x, y - 8, 13, 8, '#a8743f'); R(x, y - 8, 13, 1, '#c18d54'); R(x, y - 5, 13, 1, '#8a5c2f'); R(x, y - 2, 13, 1, '#8a5c2f'); for (const [a, c] of [[1, '#e2574c'], [4, '#f0a63a'], [7, '#7fb94f'], [10, '#e2574c']]) { R(x + a, y - 10, 2, 2, c); } },
    globe: (x, y) => { R(x + 3, y - 3, 2, 3, '#8a5a3a'); R(x + 1, y - 1, 6, 1, '#8a5a3a'); R(x + 1, y - 10, 6, 7, '#5aa5d8'); R(x, y - 9, 8, 5, '#5aa5d8'); R(x + 1, y - 8, 3, 3, '#69b56b'); R(x + 5, y - 6, 2, 2, '#69b56b'); },
    can: (x, y) => { R(x, y - 6, 7, 6, '#4f9fb5'); R(x + 7, y - 5, 2, 1, '#4f9fb5'); R(x + 9, y - 7, 1, 3, '#4f9fb5'); R(x + 1, y - 8, 5, 1, '#3b7f93'); },
    stool: (x, y) => { R(x, y - 6, 8, 2, '#c98f56'); R(x + 1, y - 4, 1, 4, '#8a5a3a'); R(x + 6, y - 4, 1, 4, '#8a5a3a'); },
    cat: (x, y) => { const c = '#e39a4b', d = '#b9702a', up = lit && beat % 30 < 6 ? 1 : 0; R(x + 1, y - 4, 9, 4, c); R(x, y - 3, 11, 2, c); R(x + 8, y - 6, 4, 4, c); R(x + 8, y - 7, 1, 1, c); R(x + 11, y - 7, 1, 1, c); R(x + 3, y - 4, 1, 3, d); R(x + 6, y - 4, 1, 3, d); R(x + 9, y - 4, 1, 1, O); R(x + 11, y - 4, 1, 1, O); R(x - 1, y - 2 - up, 2, 1, d); R(x - 2, y - 3 - up, 1, 1, d); },
  };

  /* The one big piece in each place: [width, drawing]. y is the floor line it stands on. */
  const big = {
    kitchen: [36, (x, y) => {
      R(x + 1, y - 25, 14, 6, '#8d989d'); R(x + 3, y - 27, 10, 2, '#a5b0b5'); R(x, y - 19, 16, 1, '#6f7a80');                                   // hood
      R(x, y - 12, 16, 12, '#e6ebed'); R(x, y - 13, 16, 2, '#4a5459'); R(x, y - 1, 16, 1, '#7d888d');                                              // oven
      R(x + 2, y - 8, 12, 6, '#39434a'); if (lit) { const f = beat % 6 < 3; G(x + 3, y - 7, 10, 4, f ? '#ff9a3d' : '#ffab4f'); G(x + 4, y - 5, 3, 2, '#c97b3b'); G(x + 9, y - 5, 3, 2, '#c97b3b'); } else R(x + 3, y - 7, 10, 4, '#5a6268');
      R(x + 3, y - 16, 5, 3, '#c0563f'); R(x + 8, y - 15, 2, 1, '#8b3a2a'); if (lit) { const s = beat % 8; g.save(); g.globalAlpha = .7 - s * .08; G(x + 5 + (s >> 2), y - 18 - (s >> 1), 1, 2, '#ffffff'); g.restore(); }
      R(x + 17, y - 12, 19, 12, '#c4533f'); R(x + 17, y - 13, 19, 2, '#f1e3cf'); R(x + 18, y - 9, 8, 8, '#a8432f'); R(x + 27, y - 9, 8, 8, '#a8432f'); R(x + 24, y - 6, 1, 2, '#f1d9a8'); R(x + 28, y - 6, 1, 2, '#f1d9a8');
      R(x + 19, y - 16, 6, 3, '#d9964e'); R(x + 20, y - 17, 4, 1, '#d9964e'); R(x + 21, y - 16, 1, 1, '#f3c98b'); R(x + 27, y - 16, 6, 3, '#c98240'); R(x + 28, y - 17, 4, 1, '#c98240');  // bread
      glow(x + 8, y - 4, 24, '#ff8a2a', .45); }],
    studio: [38, (x, y) => {
      R(x + 8, y - 26, 24, 2, '#6b5a4a'); R(x + 9, y - 24, 22, 20, '#f2a7a0'); R(x + 9, y - 4, 22, 4, '#eb958d'); R(x + 7, y - 26, 1, 26, '#4b5a5e'); R(x + 32, y - 26, 1, 26, '#4b5a5e');   // backdrop
      R(x + 16, y - 6, 8, 6, '#ffffff'); R(x + 17, y - 10, 6, 4, '#c98240'); R(x + 18, y - 11, 4, 1, '#c98240'); R(x + 19, y - 9, 1, 2, '#f3c98b');                                    // the loaf having its picture taken
      R(x + 3, y - 12, 1, 12, '#38474c'); R(x + 1, y - 1, 5, 1, '#38474c'); if (lit) { G(x, y - 22, 7, 10, '#fff6da'); G(x, y - 22, 7, 1, '#38474c'); G(x, y - 13, 7, 1, '#38474c'); } else R(x, y - 22, 7, 10, '#c9ccd0'); glow(x + 5, y - 16, 28, '#fff0c4', .32);
      R(x + 35, y - 9, 1, 9, '#38474c'); R(x + 33, y - 1, 5, 1, '#38474c'); R(x + 32, y - 13, 7, 5, '#38474c'); R(x + 34, y - 14, 3, 1, '#38474c'); G(x + 34, y - 12, 3, 3, dark ? '#4f7fa8' : '#9fd0f0'); if (lit && beat % 46 < 1) { G(x + 37, y - 15, 2, 2, '#ffffff'); } }],
    shop: [38, (x, y) => {
      R(x, y - 26, 38, 26, '#8a5a34'); R(x + 1, y - 25, 36, 24, '#6d4527'); for (const j of [18, 10]) R(x + 1, y - j, 36, 1, '#a9764a');
      const c = ['#e2574c', '#f0c23a', '#5aa36a', '#4b8fd1', '#f08a3c', '#f3e7cf']; for (let i = 0; i < 6; i++) { R(x + 3 + i * 6, y - 23, 4, 5, c[i]); R(x + 4 + i * 6, y - 24, 2, 1, '#f3e7cf'); R(x + 3 + i * 6, y - 15, 4, 5, c[(i + 2) % 6]); }
      R(x + 2, y - 8, 34, 8, '#d79a4a'); R(x + 1, y - 9, 36, 2, '#f0c57c'); R(x + 6, y - 6, 8, 5, '#c28338'); R(x + 24, y - 6, 8, 5, '#c28338');
      R(x + 15, y - 14, 9, 5, '#3f4c57'); if (lit) G(x + 16, y - 13, 7, 2, beat % 20 < 10 ? '#8ef0b0' : '#6fd79a'); else R(x + 16, y - 13, 7, 2, '#5c6b76'); R(x + 16, y - 10, 7, 1, '#c9d3d6'); glow(x + 19, y - 14, 26, '#ffcf7a', .5); }],
    post: [36, (x, y) => {
      R(x, y - 25, 36, 25, '#7d5a3c'); for (let j = 0; j < 3; j++) for (let i = 0; i < 5; i++) { const X = x + 2 + i * 7, Y = y - 23 + j * 6; R(X, Y, 5, 5, '#4d3522'); const k = (i * 3 + j * 5) % 7; if (k < 4) { R(X, Y + 2, 5, 3, ['#f6efe0', '#f3d58c', '#bcd7ee', '#f1b6a8'][k]); R(X + 1, Y + 3, 2, 1, '#8b98a8'); } }
      R(x, y - 5, 36, 5, '#936a47'); R(x, y - 6, 36, 1, '#b98a60'); if (lit) { const k = (beat >> 3) % 10; if (k < 5) { G(x + 2 + k * 7, y - 21, 5, 3, dark ? '#fff0c9' : '#ffffff'); } }
      R(x + 4, y - 9, 7, 3, '#d8ab6b'); R(x + 7, y - 9, 1, 3, '#c0392b'); R(x + 26, y - 8, 6, 2, '#f6efe0'); }],
    computers: [40, (x, y) => {
      R(x + 30, y - 26, 10, 26, '#39454d'); for (let j = 0; j < 7; j++) { R(x + 31, y - 24 + j * 3, 8, 2, '#28323a'); for (let i = 0; i < 3; i++) G(x + 32 + i * 2, y - 24 + j * 3, 1, 1, lit && (beat + i * 5 + j * 3) % 9 < 5 ? ['#7ef29a', '#ffd24d', '#6fd3ff'][(i + j) % 3] : '#4a5a63'); }
      R(x, y - 9, 28, 2, '#e8d3b0'); R(x, y - 7, 28, 1, '#b9986a'); R(x + 1, y - 6, 3, 6, '#b9986a'); R(x + 24, y - 6, 3, 6, '#b9986a'); R(x + 17, y - 6, 6, 5, '#cdb084');
      for (const [i, X, w] of [[0, 1, 11], [1, 14, 11]]) { R(x + X, y - 20, w, 9, '#28323a'); if (lit) { G(x + X + 1, y - 19, w - 2, 7, i ? '#103b46' : '#12324d'); for (let l = 0; l < 3; l++) { const n = ((beat >> 2) + l * 3 + i * 4) % 8; G(x + X + 2, y - 18 + l * 2, Math.min(w - 4, 2 + n), 1, ['#7ef29a', '#8fd8ff', '#ffd98a'][(l + i + (beat >> 5)) % 3]); } } else R(x + X + 1, y - 19, w - 2, 7, '#3c4951'); R(x + X + 4, y - 11, 3, 2, '#28323a'); }
      R(x + 3, y - 10, 7, 1, '#ffffff'); R(x + 26, y - 12, 2, 3, '#e2574c'); glow(x + 13, y - 14, 30, '#4fc3e8', .5); }],
    greenhouse: [38, (x, y) => {
      R(x, y - 8, 38, 2, '#b98a5a'); R(x + 1, y - 6, 2, 6, '#8d6540'); R(x + 35, y - 6, 2, 6, '#8d6540'); R(x + 1, y - 3, 36, 1, '#a3774b'); const L = '#4aa75c', D = '#2f7f45', B = '#7cc46b', s = lit && beat % 24 < 12 ? 1 : 0;
      R(x + 2, y - 12, 6, 4, '#c96f4a'); R(x + 3 + s, y - 22, 4, 10, L); R(x + 1, y - 19, 3, 4, L); R(x + 7, y - 17, 2, 4, D); R(x + 4, y - 24, 2, 2, B);
      R(x + 11, y - 11, 6, 3, '#d9a55b'); R(x + 10, y - 16, 8, 5, D); R(x + 12, y - 18, 4, 2, L); for (const [a, b] of [[11, 15], [14, 17], [16, 14]]) R(x + a, y - b, 1, 1, '#ff8fb0');
      R(x + 20, y - 12, 6, 4, '#5b7f9c'); R(x + 22, y - 25, 2, 13, L); R(x + 20 + s, y - 23, 2, 6, B); R(x + 24, y - 24, 2, 7, B); R(x + 19, y - 17, 3, 2, L); R(x + 24, y - 16, 3, 2, L);
      R(x + 29, y - 11, 7, 3, '#c96f4a'); R(x + 30, y - 15, 5, 4, B); R(x + 31, y - 18, 1, 3, D); R(x + 33, y - 19, 1, 4, D); R(x + 30, y - 19, 3, 2, '#ffd24d'); R(x + 32, y - 21, 3, 2, '#ff9f5a'); R(x + 5, y - 5, 5, 2, '#8d989d'); }],
    lounge: [34, (x, y) => {
      R(x + 5, y - 30, 24, 10, '#a8583f'); R(x + 1, y - 21, 32, 3, '#e9d3b2'); R(x + 3, y - 18, 28, 18, '#a8583f'); for (let j = 0; j < 9; j++) for (let i = (j % 2) * 3; i < 22; i += 6) if (j > 3 || (i > 1 && i < 20 && j < 3)) R(x + 4 + i, y - 29 + j * 3, 5, 1, '#c0705a');
      R(x + 9, y - 14, 16, 14, '#2b2226'); R(x + 11, y - 3, 12, 2, '#6d4527'); if (lit) { const f = beat % 4; G(x + 12, y - 8 - (f & 1), 3, 6, '#ff8a2a'); G(x + 15, y - 11 + (f >> 1), 4, 9, '#ff7a1f'); G(x + 19, y - 7 - ((f + 1) & 1), 3, 5, '#ff8a2a'); G(x + 14, y - 6, 6, 4, '#ffd24d'); G(x + 16, y - 8 + (f & 1), 2, 3, '#fff0a0'); } glow(x + 17, y - 5, 44, '#ff8a2a', .5);
      R(x + 14, y - 27, 6, 5, '#f3e7cf'); R(x + 16, y - 26, 1, 2, O); R(x + 17, y - 24, 1, 1, O); R(x + 5, y - 24, 3, 3, '#5b7f9c'); R(x + 26, y - 25, 2, 4, '#e3b341'); R(x + 6, y, 22, 1, '#8d4a35'); }],
    library: [40, (x, y) => {
      R(x, y - 28, 40, 28, '#8a5a3a'); const c = ['#d9574a', '#4b8fd1', '#e8b840', '#4aa564', '#efe2c8', '#8a6bbf', '#e08a4a']; for (let j = 0; j < 4; j++) { const Y = y - 26 + j * 7 - (j === 3 ? 1 : 0); R(x + 2, Y, 36, 5, '#4f3220'); let X = x + 2, n = j * 5; while (X < x + 36) { const w = 1 + (n * 7 % 3 ? 1 : 0), h = 3 + (n * 5 % 3); if (n % 9 !== 4) R(X, Y + 5 - Math.min(5, h), w, Math.min(5, h), c[(n * 3 + j) % 7]); X += w + (n % 9 === 4 ? 2 : 0); n++; } }
      R(x + 27, y - 27, 1, 27, '#d8b07a'); R(x + 32, y - 27, 1, 27, '#d8b07a'); for (let j = 0; j < 6; j++) R(x + 27, y - 24 + j * 4, 6, 1, '#d8b07a'); glow(x + 18, y - 14, 34, '#ffc566', .4); }],
    music: [36, (x, y) => {
      R(x, y - 20, 24, 20, '#4a3040'); R(x + 1, y - 21, 22, 2, '#6b4860'); R(x + 1, y - 11, 22, 4, '#5a3a4e'); G(x + 2, y - 10, 20, 2, dark ? '#c9c4cc' : '#fbf8f2'); for (let i = 0; i < 9; i++) R(x + 4 + i * 2, y - 10, 1, 1, O); R(x + 7, y - 18, 10, 5, '#fbf3e2'); R(x + 8, y - 17, 6, 1, '#b8a9a0'); R(x + 8, y - 15, 7, 1, '#b8a9a0'); R(x + 2, y - 7, 2, 7, '#38232f'); R(x + 20, y - 7, 2, 7, '#38232f');
      R(x + 26, y - 10, 10, 10, '#b9704a'); R(x + 25, y - 11, 12, 2, '#d08c62'); R(x + 28, y - 14, 7, 3, '#38232f'); if (lit) G(x + 29 + (beat % 4), y - 13, 2, 1, '#ff8fb0'); glow(x + 12, y - 16, 28, '#ff9ecb', .45); }],
    maps: [36, (x, y) => {
      R(x + 2, y - 28, 32, 17, '#8a5a3a'); R(x + 3, y - 27, 30, 15, '#a9d3e6'); for (const [a, b, w, h] of [[5, 24, 6, 4], [7, 20, 3, 4], [15, 25, 5, 3], [16, 22, 5, 6], [23, 25, 8, 5], [27, 19, 4, 3]]) R(x + a, y - b, w, h, '#83b873'); if (lit) for (const [a, b, k] of [[8, 22, 0], [18, 20, 5], [27, 22, 9]]) if ((beat + k) % 14 < 9) G(x + a, y - b, 2, 2, '#e2574c');
      R(x + 4, y - 7, 28, 2, '#c98f56'); R(x + 6, y - 5, 2, 5, '#8a5a3a'); R(x + 28, y - 5, 2, 5, '#8a5a3a'); R(x + 10, y - 9, 11, 2, '#f6efe0'); }],
  };

  /* wall: the painted wall. sign: its darker top edge, where the name is. rug, wood: what stands on the floor. */
  const T = {
    kitchen: { words: /bread|bak|cook|kitchen|food|menu|recipe|lunch/, sign: '#a63f2e', wall: '#f2cdb8', floor: ['check', '#f8e8da', '#f1d8c6'], rug: ['#e0725a', '#f3b5a2'], wood: '#b9774a', extra: ['stool', 'plant'], win: 1 },
    studio: { words: /photo|pictur|image|design|art|video|brand/, sign: '#2c5f94', wall: '#c9def0', floor: ['planks', '#ead9bd', '#dcc6a3'], rug: ['#6fa8dc', '#b8d6f0'], wood: '#8d6a4a', extra: ['tall', 'stool'], win: 1 },
    maps: { words: /plan|road|strateg|map|goal/, sign: '#4a5568', wall: '#d3d9e0', floor: ['planks', '#dccdb6', '#ccba9e'], rug: ['#7f93ad', '#b9c6d8'], wood: '#8a6a4c', extra: ['globe', 'lamp'], win: 1 },
    shop: { words: /pric|sale|sell|shop|order|store|deal|money|pay/, sign: '#8f6512', wall: '#f7e2ae', floor: ['planks', '#ecca8f', '#d6ab66'], rug: ['#5aa36a', '#b5d9b0'], wood: '#b07c3e', extra: ['crate', 'plant'], win: 1 },
    post: { words: /suppl|mail|post|out|deliver|ship|email|contact|lead|support/, sign: '#4d4a86', wall: '#d9d5ee', floor: ['stone', '#e4e0ea', '#d3cddd'], rug: ['#8b82cf', '#c3bdea'], wood: '#8d6547', extra: ['parcels', 'stool'], win: 1 },
    computers: { words: /web|site|app|code|dev|build|bug|data|tech|api|test|engineer|infra/, sign: '#1a6d70', wall: '#bfe3df', floor: ['tiles', '#e0efec', '#c9e0dc'], rug: ['#3fa6a3', '#a3d9d3'], wood: '#8b6b4d', extra: ['plant', 'chair'], win: 1 },
    greenhouse: { words: /garden|grow|plant|green|market/, sign: '#3a7a3e', wall: '#cdebcf', floor: ['stone', '#e6ebd6', '#d3dcbe'], rug: ['#79b56b', '#bfdfae'], wood: '#9a6f46', extra: ['can', 'tall'], win: 2 },
    lounge: { words: /regular|general|team|lounge|chat|hir|people|social|random|all/, sign: '#7a3f5c', wall: '#efd0dc', floor: ['planks', '#e2c3a0', '#d1ae88'], rug: ['#b8506a', '#e6a3b1'], wood: '#8a5437', extra: ['chair', 'cat'], win: 1 },
    library: { words: /blog|shel|book|doc|writ|nam|read|learn|research|note|news/, sign: '#2f5f4c', wall: '#cfe0d2', floor: ['parquet', '#e6cba4', '#d8b88c'], rug: ['#4f9176', '#a9d0bb'], wood: '#8a5a3a', extra: ['chair', 'lamp'], win: 1 },
    music: { words: /music|game|fun|play|sound|audio|podcast/, sign: '#93366a', wall: '#f5cfe2', floor: ['dots', '#f7e4ee', '#ecc9dc'], rug: ['#d0609a', '#f0b5d2'], wood: '#8a4f5f', extra: ['lamp', 'tall'], win: 1 },
  }, ALL = ['kitchen', 'studio', 'computers', 'shop', 'post', 'library', 'lounge', 'greenhouse', 'music', 'maps'];
  /* A room's name picks its place when it can, and every place is used once before any comes back. */
  function choose(name, taken) { const n = name.toLowerCase(), left = ALL.filter(k => !taken.includes(k)), from = left.length ? left : ALL; return from.find(k => T[k].words.test(n)) || from[[...n].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % from.length]; }

  /* W, H: the room under its sign, in pixels of the picture. o: { dark, lit, shut, beat, face, door, flip, rug, keep, corner } */
  function draw(ctx, kind, W, H, o) {
    g = ctx; dark = o.dark; lit = o.lit; beat = o.beat; const t = T[kind], F = o.face; g.clearRect(0, 0, W, H); sign = t.sign; boards = /planks|parquet/.test(t.floor[0]) ? t.wood : null; layer = 'floor';
    floors[t.floor[0]](W, H, F, t.floor[1], t.floor[2]); layer = 'wall';
    R(0, 0, W, F, t.wall); R(0, F - 2, W, 1, '#ffffff'); R(0, F - 1, W, 1, mix(t.sign, '#ffffff')); g.save(); g.globalAlpha = .13; G(0, F, W, 2, '#000000'); g.restore();
    const doors = o.doors || [];
    for (const m of doors) { const w = 13, x = m - (w >> 1); layer = 'thing'; R(x - 2, 0, w + 4, F, t.wood); layer = 'floor'; R(x, 0, w, F, mix(t.floor[1], '#2a1a10', .5)); R(x, 5, w, F - 5, mix(t.floor[1], '#2a1a10', .3)); R(x, 10, w, F - 9, mix(t.floor[1], '#2a1a10', .13)); R(x, F, w, 2, t.floor[1]); layer = 'wall'; }
    const [bw, piece] = big[kind], base = { lounge: 31, maps: 29, library: 29, kitchen: 28 }[kind] || 27, M = 3, left = !o.flip;
    const bx = left ? M : W - M - bw, clear = (x, w) => doors.every(m => x + w < m - 9 || x > m + 9), fits = W > 80 && clear(bx, bw), wh = Math.max(5, Math.min(9, F - 5)), wy = Math.max(1, ((F - 2 - wh) >> 1));
    const free = (x, y, w, h) => (o.keep || []).every(k => x + w <= k[0] || x >= k[0] + k[2] || y + h <= k[1] || y >= k[1] + k[3]);
    if (!o.tiny) {
      let a = 3, b = W - 3; if (fits) left ? a = M + bw + 5 : b = W - M - bw - 5;
      for (const m of doors) if (m > (a + b) / 2) b = Math.min(b, m - 12); else a = Math.max(a, m + 12);
      const n = t.win > 1 || b - a > 40 ? 2 : 1, w = Math.min(17, Math.floor((b - a - 6 * (n - 1)) / n)), all = n * w + (n - 1) * 6, x0 = a + ((b - a - all) >> 1);
      if (w > 7) for (let i = 0; i < n; i++) { const x = x0 + i * (w + 6); if (!free(x - 1, wy, w + 2, wh)) continue; win(x, wy, w, wh); sun(x + 2, F + 1, w, Math.min(26, H - F - 4)); }
    }
    layer = 'rug';
    if (o.rug) { const [x, y, w, h] = o.rug, [a, b] = o.ask ? ['#ffd24d', '#ffe08a'] : t.rug, k = lit ? 0 : .35, A = mix(a, t.floor[1], .35 + k), B = mix(b, t.floor[1], .15 + k); R(x + 1, y, w - 2, h, A); R(x, y + 1, w, h - 2, A); R(x + 2, y + 2, w - 4, h - 4, B); R(x + 3, y + 3, w - 6, h - 6, A); R(x + 4, y + 4, w - 8, h - 8, mix(B, A, .45)); for (let i = y + 2; i < y + h - 2; i += 2) { R(x - 1, i, 1, 1, B); R(x + w, i, 1, 1, B); } }
    layer = 'thing';
    if (!o.tiny && fits) { g.save(); g.globalAlpha = .13; G(bx, base, bw, 2, '#000000'); g.restore(); piece(bx, base); }
    if (!o.tiny) {
      const [e1, e2] = t.extra, size = { plant: [8, 14], tall: [8, 20], lamp: [7, 21], chair: [14, 12], parcels: [18, 12], crate: [13, 10], globe: [8, 10], can: [10, 8], stool: [8, 6], cat: [13, 7] };
      const spots = { wall: e => { const [w] = size[e]; return [left ? W - w - 3 : 3, base + 2]; }, corner: e => { const [w] = size[e]; return [o.corner < 0 ? 1 : W - w - 1, H - 4]; } };
      for (const [e, s] of [[e1, 'wall'], [e2, 'corner']]) { if (s === 'corner' && !o.corner) continue; const [x, y] = spots[s](e), [w, h] = size[e]; if ((s === 'corner' || clear(x, w)) && free(x - 1, y - h, w + 2, h + 1)) { g.save(); g.globalAlpha = .13; G(x, y - 1, w, 2, '#000000'); g.restore(); small[e](x, y); } }
    }
    if (o.tiny && !o.n && F < 12) { const e = t.extra[0], w = { plant: 8, tall: 8, lamp: 7, chair: 14, parcels: 18, crate: 13, globe: 8, can: 10, stool: 8, cat: 13 }[e]; small[e]((W - w) >> 1, F + 14); }   // a small empty room still shows what it is
    if (o.rug && !o.tiny) glow(o.rug[0] + o.rug[2] / 2, o.rug[1] + 4, Math.min(W * .7, 86), '#ffc070', .75, 'overlay');
    if (!dark && !lit) { g.save(); g.globalCompositeOperation = 'multiply'; G(0, 0, W, H, o.shut ? '#bcc4d6' : DIM); g.restore(); }
    if (dark && !lit) { g.save(); g.globalAlpha = o.shut ? .3 : .2; G(0, 0, W, H, '#070f19'); g.restore(); }
  }
  /* The same colors for what is drawn outside the canvas: the sign, the table, the floor in a doorway. */
  function colors(kind, isDark, isLit) {
    const t = T[kind], q = isLit ? 0 : 1; dark = isDark; lit = isLit; sign = t.sign; boards = /planks|parquet/.test(t.floor[0]) ? t.wood : null; layer = 'floor'; let floor = tone(t.floor[1]); floor = isDark ? (q ? mix(floor, '#070f19', .2) : floor) : (q ? times(floor, DIM) : floor);
    return { floor, sign: isDark ? mix(t.sign, NIGHT, q ? .62 : .34) : q ? mix(t.sign, '#26343c', .3) : t.sign, wood: isDark ? mix(t.wood, NIGHT, q ? .5 : .22) : t.wood, woodDark: isDark ? mix(t.wood, NIGHT, .6) : mix(t.wood, '#2a1a10', .38) };
  }
  return { draw, choose, colors, T, ALL };
})();
