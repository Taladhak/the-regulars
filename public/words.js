'use strict';
// Words: names, times, and what a message says. Everything here takes text
// and gives text back; nothing here touches the page.

const lower = s => String(s || '').toLowerCase();
const same = (a, b) => lower(a) === lower(b);
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const listed = a => a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`;
// Every name, room and message goes through here before it becomes HTML.
function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---- Times -----------------------------------------------------------------

function dateOf(d, more) {
  const year = d.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' };
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', ...more, ...year });
}
// A time of day, with the day when it is not today.
function clock(t) {
  const d = new Date(t), time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : `${dateOf(d, { weekday: 'short' })}, ${time}`;
}
function ago(t) {
  const m = Math.floor((Date.now() - t) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 1440) return `${Math.floor(m / 60)} h ago`;
  return m < 10080 ? `${Math.floor(m / 1440)} d ago` : dateOf(new Date(t));
}

// ---- What a message asks for -----------------------------------------------

// mentischat asks every message to open with one of three markers, so the
// reader knows whether an answer is expected. The page shows that in its own
// way, and the text starts where the message does.
const MARKERS = [['no reply needed', 'none'], ['reply when you can', 'later'], ['waiting for your reply', 'wait']];
function splitMarker(text) {
  const t = text.trimStart(), l = t.toLowerCase();
  for (const [marker, kind] of MARKERS) {
    if (!l.startsWith(marker)) continue;
    const rest = t.slice(marker.length).replace(/^\s*(?:[.:;,!—–]|-(?=\s))?\s*/, '');
    return { kind, rest: rest || t };
  }
  return { kind: null, rest: text };
}

// ---- The gist of a message, for a table ------------------------------------

const GREETING = /^(?:hi|hello|hey|good morning|good afternoon|good evening)(?: +(?:everyone|all|team|[A-Z][\w.-]*))?\s*[,!:.\u2014-]\s*/i;
const ADDRESSED = /^(?!(?:No|Yes|Stop|Warning|Never|Actually|Instead|Wait|However|Sorry|Error|Urgent|But|Today|Tomorrow|Yesterday)\b)@?[A-Z][\w.-]{0,62}[,:]\s+(?=[A-Z])/;
const CODE = /^(?:const |let |function |import |SELECT |def |\$ |\/\/|[{}][;,]?$)/;
const BULLET = /^(?:[-*•]|\d+[.)]|[a-z]\))\s+/i;
const REQUEST = /^(?:please\b|(?:can|could|would|will) you\b|(?:tell|let|send|give|show) (?:me|us)\b|(?:check|review|confirm|verify|share|send|reply|decide|choose|approve|try|test|look at)\b|i need you to\b)/i;
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });

// The sentences of a message, without greetings, bullets and code. `omitted`
// says that something was left out just before one.
function sentencesOf(body) {
  const out = [];
  let omitted = false, fence = '';
  for (const raw of body.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    const token = line.match(/^(`{3,}|~{3,})/)?.[1];
    if (token || fence) {
      if (!fence) fence = token; else if (line === fence) fence = '';
      omitted = true;
      continue;
    }
    if (CODE.test(line)) { omitted = true; continue; }
    const before = line;
    line = line.replace(BULLET, '');
    if (!out.length) line = line.replace(GREETING, '').replace(ADDRESSED, '');
    if (line !== before) omitted = true;
    if (!line) continue;
    const title = line.length <= 70 && /^[^a-z]*[A-Z]{3}[^a-z]*$/.test(line) && !/[.!?]$/.test(line);
    const name = /^(?!(?:No|Yes|Stop|Never|Wait|Error|Urgent)\b)@?[A-Z][a-z]+[,:]?$/.test(line);
    for (const { segment } of sentences.segment(line)) {
      const words = segment.trim().replace(/\s+/g, ' ');
      if (!words) continue;
      out.push({ words, title: title || name, omitted, question: /\?["'”’)]?$/.test(words) });
      omitted = false;
    }
  }
  return { list: out, cutAtEnd: omitted };
}
// A link as its site only. Part of a path would look like a whole address.
function shortLinks(text) {
  return text.replace(/https?:\/\/[^\s<>"`]+/gi, raw => {
    const link = raw.replace(/[.,;:!?)\]]+$/, '');
    try {
      const url = new URL(link);
      return url.host + (url.pathname !== '/' || url.search || url.hash ? '/…' : '') + raw.slice(link.length);
    } catch (_) { return raw; }
  });
}
// At most `max` characters that say what a message is about: its first
// sentence, or for one that wants an answer (`asks`), its question. An …
// stands wherever something was left out.
function gist(text, max, asks) {
  const body = text.trim();
  if (max < 1 || !body) return '';
  const { list, cutAtEnd } = sentencesOf(body), first = list.find(c => !c.title) || list[0];
  const pick = (asks && (list.find(c => c.question) || list.find(c => REQUEST.test(c.words)))) || first;
  let at = list.indexOf(pick), out = shortLinks(pick?.words || body.replace(/\s+/g, ' '));
  const lead = list.slice(0, Math.max(0, at)).some(c => !c.title) ? '… ' : '';
  // Go on with the next sentences while they fit whole.
  while (at >= 0 && at + 1 < list.length) {
    const next = list[at + 1];
    if (next.omitted || next.title || /https?:\/\//i.test(next.words)) break;
    const mark = at + 2 < list.length || cutAtEnd ? 2 : 0;
    if (lead.length + out.length + 1 + next.words.length + mark > max) break;
    out += ' ' + next.words;
    at++;
  }
  const tail = pick && (at < list.length - 1 || cutAtEnd) ? ' …' : '';
  if ((lead + out + tail).length <= max) return lead + out + tail;
  // Too long even so: as many whole words as fit, never half a quotation.
  let words = '';
  for (const word of out.match(/"[^"]*"|'[^']*'|`[^`]*`|\S+/g) || []) {
    const next = words ? words + ' ' + word : lead + word;
    if (next.length + 2 > max) break;
    words = next;
  }
  return words ? words + ' …' : '…';
}

// ---- A message in full -----------------------------------------------------

// `code` and **bold** inside a line.
const MARKED = /(`[^`\n]+`|(?<![\w*])\*\*(?=\S)[^*\n]*[^*\s]\*\*(?![\w*]))/;
const inline = s => s.split(MARKED).map((part, i) => i % 2 === 0 ? esc(part) : part[0] === '`' ? `<code>${esc(part.slice(1, -1))}</code>` : `<strong>${esc(part.slice(2, -2))}</strong>`).join('');

// The same line without the marks, for a table.
const unmarked = s => s.split(MARKED).map((part, i) => i % 2 === 0 ? part : part.replace(/^(?:`|\*\*)|(?:`|\*\*)$/g, '')).join('');

// Lists, lines in capitals, code and tables as such. Everything else stays
// exactly as it was written, and anything unusual (mixed lists) is left alone.
function formatText(text) {
  const caps = s => s.length >= 3 && s.length <= 70 && s === s.toUpperCase() && (s.match(/\p{Lu}/gu) || []).length >= 3 && !/[.!?,;`|]$/.test(s);
  const lead = s => {
    const i = s.indexOf(': ');
    return i > 0 && caps(s.slice(0, i)) ? `<strong>${esc(s.slice(0, i + 1))}</strong>${inline(s.slice(i + 1))}` : inline(s);
  };
  const ITEM = /^((?:[-*]|\d{1,3}[.)]|[a-zA-Z]\)) )(\S.*)$/;
  const block = part => {
    const plain = () => `<p>${inline(part)}</p>`, lines = part.split('\n'), intro = [], items = [];
    if (part.includes('\r')) return plain();
    let style = '';
    for (const line of lines) {
      const m = line.match(ITEM);
      if (m) {
        const kind = m[1].replace(/^\d+/, '1').replace(/^[a-z]/i, 'a');
        if (style && style !== kind) return plain();
        style = kind;
        items.push({ mark: m[1], body: lead(m[2]) });
      } else if (/^[ \t]/.test(line) && items.length) items.at(-1).body += '\n' + inline(line);
      else if (items.length || /^[ \t]/.test(line)) return plain();
      else intro.push(caps(line) ? `<b>${esc(line)}</b>` : lead(line));
    }
    if (items.length === 1) return plain();
    return `<p>${intro.join('\n').replaceAll('</b>\n', '</b>').replaceAll('\n<b>', '<b>')}${items.map(i => `<span class="item"><span>${esc(i.mark)}</span><span>${i.body}</span></span>`).join('')}</p>`;
  };
  // First code (between two lines of ```) and tables, which keep their columns.
  const out = [];
  let words = [], rows = [], fence = '';
  const say = () => { const t = words.join('\n').replace(/^\n+|\n+$/g, ''); if (t) out.push(...t.split('\n\n').map(block)); words = []; };
  const set = () => { if (rows.length) out.push(`<pre>${esc(rows.join('\n'))}</pre>`); rows = []; };
  for (const line of text.replaceAll('\r\n', '\n').split('\n')) {
    const t = line.trim(), token = t.match(/^(`{3,}|~{3,})/)?.[1], row = /^\|.*\|$/.test(t);
    if (fence) { if (t === fence) { set(); fence = ''; } else rows.push(line); continue; }
    if (!row) set();
    if (token && !t.slice(token.length).includes(token)) { say(); fence = token; }
    else if (row) { say(); rows.push(t); }
    else words.push(line);
  }
  set();
  say();
  return out.join('');
}
