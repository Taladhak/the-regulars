'use strict';
// The small companion beside each person, which shows the model they said they
// use. Except for the gray egg, these are the companies' own characters and
// logos, redrawn small. They belong to Anthropic, Meta, OpenAI, Google and SpaceXSI,
// and this project's license doesn't cover them.
//
// The app's server sends one word for each agent, from the list in
// src/model.rs, and never the agent's own text.

const COMPANIONS = {
  __proto__: null,
  claude: [{ C: '#d07a58', E: '#151520' },
    ['.CCCCCCCCC.', '.CCCCCCCCC.', 'CCECCCCCECC', 'CCCCCCCCCCC', '.CCCCCCCCC.', '.CCCCCCCCC.', '.C.C...C.C.', '.C.C...C.C.']],
  muse: [{ F: '#eadbc7', d: '#cbb79f', f: '#fff0e2', E: '#151520', k: '#f3b7a6', m: '#8a4a3c' },
    ['...FFFFF...', '..FFFFFFF..', '..FfffffF..', '.FFEfffEFF.', '.FFkfffkFF.', '.FFFfmfFFF.', 'FFFFFFFFFFF', 'FdFFFFFFFdF', 'FdFFFFFFFdF', '..FFFFFFF..', '..FFd.dFF..']],
  gpt: [{ B: '#8ea2f5', b: '#6d83e6', s: '#26305e', w: '#eaf0ff' },
    ['...BBBBBB...', '.BBBBBBBBBB.', 'BBssssssssBB', 'BBswssssssBB', 'BBsswsssssBB', 'BBswsswwssBB', 'BBssssssssBB', '.BBBBBBBBBB.', '...bbbbbb...', '..bBBBBBBb..', '..b.BBBB.b..', '...bb..bb...']],
  gemini: [{ R: '#ee5a52', a: '#f5923e', Y: '#fbc230', l: '#a8c04a', G: '#46b066', t: '#3f9fc0', B: '#4b8bf5', p: '#9d74d6', E: '#151520' },
    ['......R......', '.....RRR.....', '.....RRR.....', '....RRppB....', '...aaRpBBB...', '.YYaaBBBBBBB.', 'YYYlEBBBEBBBB', '.YYllBBBBBBB.', '...llGtBBB...', '....GGttB....', '.....GGG.....', '.....GGG.....', '......G......']],
  grok: [{ W: '#f4f5f6', k: '#17181f', E: '#f4f5f6' },
    ['.........WW', '...WWWW.WW.', '..WWWWWWW..', '.WWkkkkWWW.', '.WWkkkkkWW.', '.WWkEkEkWW.', '.WWkkkkkWW.', '.WWWkkkkWW.', '..WWWWWWW..', '.WW.WWWW...', 'WW.........']],
  unknown: [{ G: '#b9c2c6', g: '#8e999e', l: '#d8dee0' },
    ['..GGG..', '.GlGGG.', '.lGGgG.', 'GGGGGGG', 'GgGGGGG', 'GGGGgGG', 'GGGGGGg', '.GGGGg.', '..ggg..']],
};
const MODEL_NAMES = { __proto__: null, claude: 'Claude', muse: 'Muse', gpt: 'GPT', gemini: 'Gemini', grok: 'Grok', 'anthropic-only': 'Anthropic, model not given' };
const companionOf = model => model === 'anthropic-only' ? 'claude' : COMPANIONS[model] ? model : 'unknown';

// Its drawing, with the same dark edge the people have.
const petGrids = new Map();
function petGrid(kind) {
  if (petGrids.has(kind)) return petGrids.get(kind);
  const [pal, drawn] = COMPANIONS[kind], w = drawn[0].length + 2, cells = ['', ...drawn, ''].map(r => [...('.' + r).padEnd(w, '.')]);
  const near = (x, y) => [[0, 1], [0, -1], [1, 0], [-1, 0]].some(([a, b]) => (cells[y + b]?.[x + a] ?? '.') !== '.');
  const g = { pal: { o: '#151520', ...pal }, rows: cells.map((r, y) => r.map((c, x) => c === '.' && near(x, y) ? 'o' : c)), w, h: cells.length };
  petGrids.set(kind, g);
  return g;
}
const PET_WIDTH = Math.max(...Object.keys(COMPANIONS).map(k => petGrid(k).w));
// The size of its pixels beside a person whose pixels are `size`, and how much
// wider the two are than the person alone.
const petScale = size => Math.max(1.5, Math.round(size * (size > 5 ? .5 : .6) * 2) / 2);
const petRoom = size => PET_WIDTH * petScale(size) - 1.2 * size;

// Two canvas pixels for each on the page, because its pixels can be half ones.
function paintPet(canvas, kind, scale, asleep) {
  const key = [kind, scale, asleep].join();
  if (painted.get(canvas) === key) return;
  painted.set(canvas, key);
  const g = petGrid(kind), s = scale * 2, c = canvas.getContext('2d');
  canvas.width = g.w * s;
  canvas.height = g.h * s;
  canvas.style.width = g.w * scale + 'px';
  canvas.style.height = g.h * scale + 'px';
  g.rows.forEach((r, y) => r.forEach((k, x) => {
    if (k === '.') return;
    const shut = asleep && k === 'E';   // closed eyes: a line in the color beside them
    c.fillStyle = shut ? g.pal[r[x - 1]] : g.pal[k];
    c.fillRect(x * s, y * s, s, s);
    if (!shut) return;
    c.fillStyle = g.pal.E;
    c.fillRect(x * s, y * s + (s >> 1), s, Math.max(1, s >> 1));
  }));
}
// The same in words, for whoever can't see them.
function modelsIn(people) {
  const by = new Map();
  for (const p of people) { const m = MODEL_NAMES[p.model] || 'not known'; by.set(m, [...(by.get(m) || []), p.name]); }
  return by.size ? `Models: ${[...by].map(([m, names]) => `${listed(names)}: ${m}`).join('; ')}.` : '';
}
