// Query-state helpers for the search field (docs/SPEC.md §3.2, §3.3). Owner: P11.
// Pure functions over {pills, text}: no DOM, no engine, so they are unit-tested in Node (tests/web/ui/main-query).
//
// Model (§3.2): the query string q is the source of truth for the engine; the field shows pills + a plain input.
//   q = pills.map(p => p.raw).join(' ') + (text ? ' ' + text : '')
// with one extension for the scope pill (SPEC-GAP, recorded in docs/progress/P11.md): a pill {key:'scope'} has
// raw '' and, instead of contributing text itself, prefixes every free-text word of `text` with its field
// ("In: what was said" + text `passport drawer` → q `said:passport said:drawer`). That is exactly what the
// "Found in" control writes (§3.3) and what the engine reports back as result.scope (§8.1 delta 12).

import { cpLength, cpSlice } from '../../../engine/core/cp.js';

/** result.scope → field prefix written into q, and the pill label (§3.2). */
export const SCOPES = Object.freeze({
  name: { prefix: 'name', label: 'In: file names', found: 'File name' },
  content: { prefix: 'content', label: 'In: document text', found: 'Document text' },
  ocr: { prefix: 'ocr', label: 'In: text in images & videos', found: 'Text in images & videos' },
  transcript: { prefix: 'said', label: 'In: what was said', found: 'What was said' },
  symbols: { prefix: 'symbol', label: 'In: code', found: 'Code' },
});

/** Field prefixes that belong to a scope group (§8.1 delta 12). Stripped by "Anywhere" / scope absorption. */
export const SCOPE_FIELDS = Object.freeze({
  name: 'name', filename: 'name', file: 'name',
  content: 'content', body: 'content',
  ocr: 'ocr', seen: 'ocr',
  said: 'transcript', transcript: 'transcript', spoken: 'transcript', heard: 'transcript',
  symbol: 'symbols', sym: 'symbols', def: 'symbols',
});

const OPERATORS = new Set(['OR', 'AND', 'NOT', '|']);

/** Make a scope pill. */
export function scopePill(scope) {
  const s = SCOPES[scope];
  if (!s) return null;
  return { key: 'scope', value: scope, label: s.label, raw: '', span: [0, 0], natural: false, negated: false };
}

/** A pill created by the UI before the engine confirmed it (chip click, popover choice). */
export function provisionalPill(raw, label) {
  return { key: '', value: '', label: label || raw, raw: String(raw), span: [0, 0], natural: false, negated: false, provisional: true };
}

/**
 * Split text into tokens, keeping quoted phrases (with an optional ~N proximity suffix) and parentheses apart.
 * Returns [{type:'space'|'paren'|'word'|'phrase'|'field'|'op', raw, neg?, field?, value?}].
 */
export function tokenize(text) {
  const s = String(text || '');
  const out = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      let j = i; while (j < s.length && /\s/.test(s[j])) j++;
      out.push({ type: 'space', raw: s.slice(i, j) }); i = j; continue;
    }
    if (c === '(' || c === ')') { out.push({ type: 'paren', raw: c }); i++; continue; }
    // one token: up to whitespace/paren, but a double quote runs to its closing quote
    let j = i;
    let inQ = false;
    while (j < s.length) {
      const d = s[j];
      if (d === '"') { inQ = !inQ; j++; continue; }
      if (!inQ && (/\s/.test(d) || d === '(' || d === ')')) break;
      j++;
    }
    const raw = s.slice(i, j);
    i = j;
    out.push(classify(raw));
  }
  return out;
}

function classify(raw) {
  if (OPERATORS.has(raw) || /^NEAR(\/\d+)?$/.test(raw)) return { type: 'op', raw };
  const neg = raw.startsWith('-') && raw.length > 1;
  const body = neg ? raw.slice(1) : raw;
  const m = /^([A-Za-z][\w-]*):(.*)$/s.exec(body);
  if (m && !body.startsWith('"')) return { type: 'field', raw, neg, field: m[1].toLowerCase(), value: m[2] };
  if (body.startsWith('"')) return { type: 'phrase', raw, neg, value: body };
  return { type: 'word', raw, neg, value: body };
}

/** Remove scope-group field prefixes from every free-text token (`said:passport` → `passport`). */
export function stripScope(text) {
  return tokenize(text).map((t) => {
    if (t.type === 'field' && SCOPE_FIELDS[t.field] && t.value) return (t.neg ? '-' : '') + t.value;
    return t.raw;
  }).join('');
}

/**
 * Prefix every positive free-text word and phrase with `prefix:` (the "Found in" rewrite, §3.3). Negated words,
 * operators, parentheses and filters (`type:pdf`) are left alone; existing scope prefixes are replaced.
 * prefix null → same as stripScope.
 */
export function applyScope(text, prefix) {
  if (!prefix) return stripScope(text);
  return tokenize(text).map((t) => {
    if (t.neg) return t.raw;
    if (t.type === 'word' || t.type === 'phrase') return `${prefix}:${t.value}`;
    if (t.type === 'field' && SCOPE_FIELDS[t.field] && t.value) return `${prefix}:${t.value}`;
    return t.raw;
  }).join('');
}

/** The query string for pills + text (§3.2, plus the scope-pill rule above). */
export function composeQ(pills, text) {
  const list = pills || [];
  const scope = list.find((p) => p.key === 'scope');
  const head = list.filter((p) => p.key !== 'scope' && p.raw).map((p) => p.raw).join(' ');
  let t = String(text || '');
  if (scope && SCOPES[scope.value]) t = applyScope(t, SCOPES[scope.value].prefix);
  if (!head) return t;
  return t ? head + ' ' + t : head;
}

/** Code-point length of the pills part of q plus its separator (where `text` starts in q). */
function textStart(pills, text) {
  const head = composeQ((pills || []).filter((p) => p.key !== 'scope'), '');
  if (!head) return 0;
  return cpLength(head) + (text ? 1 : 0);
}

function removeRanges(text, ranges) {
  // ranges: code-point [a,b) relative to text; remove and tidy whitespace
  const sorted = [...ranges].sort((x, y) => y[0] - x[0]);
  let t = String(text);
  for (const [a, b] of sorted) t = cpSlice(t, 0, a) + ' ' + cpSlice(t, b);
  return t.replace(/\s+/g, ' ').trim();
}

/** `raw` as plain text after the first `at` words of `text` (a phrase in quotes is one word). */
function insertWords(text, at, raw) {
  const toks = tokenize(text);
  let i = 0;
  for (let n = 0; i < toks.length; i++) if (toks[i].type !== 'space' && n++ === at) break;
  const left = toks.slice(0, i).map((t) => t.raw).join('');
  const right = toks.slice(i).map((t) => t.raw).join('');
  const head = left.trim() ? `${left.trimEnd()} ${raw}` : raw;
  return right ? `${head} ${right}` : head + (/\s$/.test(text) ? ' ' : '');
}
const countWords = (text) => tokenize(text).filter((t) => t.type !== 'space').length;

/**
 * After a result arrives, move filter chips whose raw span lies inside `text` into pills (§3.2) and refresh the
 * labels of pills the engine confirmed. Only applies when result.q === composeQ(pills, text).
 * A chip still being typed is left in the text: in 'typing' mode a chip is absorbed only when whitespace follows
 * it ("Typing `type:pdf ` becomes a pill"), in 'submit' mode always.
 * The other way round, a natural pill the engine no longer reports becomes plain text again, at the place its words were
 * typed ("in 2023 " made a pill, "in 2023 report.docx" is a name): a pill never shows a filter that is not applied. Pills
 * picked from a menu and `key:value` filters are never turned into text.
 * When result.scope is set and there is no scope pill, scope prefixes are stripped from text and a scope pill is
 * added (§3.2 "Scope pill").
 * @returns {{pills:object[], text:string, changed:boolean}}
 */
export function absorb(pills, text, result, mode = 'submit') {
  const p0 = pills || [];
  const t0 = String(text || '');
  if (!result || result.q !== composeQ(p0, t0)) return { pills: p0, text: t0, changed: false };
  const q = result.q;
  const qLen = cpLength(q);
  const start = textStart(p0, t0);
  const scoped = p0.some((p) => p.key === 'scope');
  const nextPills = [];
  // 1. pills region: confirm provisional pills by raw. While typing, a month at the very end is not reported because its
  //    year may follow: with no text after the pills that says nothing about them
  const chips = (result.chips || []).filter((c) => c && typeof c.raw === 'string' && c.raw);
  const usedChip = new Set();
  const back = [];                                // natural pills that are words after all
  const judged = Array.isArray(result.chips) && (mode !== 'typing' || t0.trim() !== '');
  for (const p of p0) {
    if (p.key === 'scope') { nextPills.push(p); continue; }
    const ci = chips.findIndex((c, i) => !usedChip.has(i) && c.raw === p.raw && c.span && c.span[0] < start);
    if (ci >= 0) {
      usedChip.add(ci);
      nextPills.push({ ...chips[ci], ...(p.at ? { at: p.at } : {}), ...(p.provisional || p.picked ? { picked: true } : {}) });
    } else if (judged && p.natural && !p.picked && p.raw) back.push(p);
    else nextPills.push(p);
  }
  // 2. text region: chips to absorb
  const ranges = [];
  for (let i = 0; i < chips.length; i++) {
    if (usedChip.has(i)) continue;
    const c = chips[i];
    if (!c.span || c.span[0] < start) continue;
    const after = cpSlice(q, c.span[1], c.span[1] + 1);
    const complete = mode !== 'typing' || (c.span[1] < qLen && /\s/.test(after));
    if (!complete) continue;
    let a; let b;
    if (!scoped) {
      a = c.span[0] - start; b = c.span[1] - start;
      if (cpSlice(t0, a, b) !== c.raw) { a = -1; }
    } else a = -1;
    if (a < 0) {                                  // scoped text was rewritten: find the raw in the plain text
      const idx = t0.indexOf(c.raw);
      if (idx < 0) continue;
      a = cpLength(t0.slice(0, idx)); b = a + cpLength(c.raw);
    }
    // at: how many words of the text stand before it, should it have to go back
    const at = c.natural ? countWords(removeRanges(cpSlice(t0, 0, a), ranges.filter((r) => r[1] <= a))) : 0;
    ranges.push([a, b]);
    nextPills.push({ ...c, ...(at ? { at } : {}) });
  }
  let nextText = ranges.length ? removeRanges(t0, ranges) : t0;
  if (ranges.length && /\s$/.test(t0) && nextText) nextText += ' ';
  // the last one first, so that the places of the others still count from the same words
  back.map((p, i) => [p, i]).sort((x, y) => (y[0].at || 0) - (x[0].at || 0) || y[1] - x[1])
    .forEach(([p]) => { nextText = insertWords(nextText, p.at || 0, p.raw); });
  // 3. scope
  if (result.scope && SCOPES[result.scope] && !scoped) {
    const stripped = stripScope(nextText);
    if (stripped !== nextText || nextText.trim()) {
      nextText = stripped;
      nextPills.push(scopePill(result.scope));
    }
  }
  const changed = nextText !== t0 || nextPills.length !== p0.length || nextPills.some((p, i) => p !== p0[i]);
  return { pills: nextPills, text: nextText, changed };
}

/**
 * Remove pill i. A natural date pill puts its words back into the text as a quoted phrase (§3.2), so the parser
 * reads them as words, not as a date.
 */
export function removePill(pills, text, i) {
  const list = [...(pills || [])];
  const [p] = list.splice(i, 1);
  let t = String(text || '');
  if (p && p.natural && p.raw) {
    const words = p.raw.replace(/"/g, '').trim();
    t = (t.trim() ? t.trim() + ' ' : '') + `"${words}"`;
  }
  return { pills: list, text: t };
}

/** Replace pill i by a provisional pill with a new raw (popover alternatives). */
export function replacePill(pills, i, raw, label) {
  const list = [...(pills || [])];
  list[i] = provisionalPill(raw, label);
  return list;
}

/** Set (or with null clear) the scope pill; the text keeps plain words. */
export function setScope(pills, text, scope) {
  const list = (pills || []).filter((p) => p.key !== 'scope');
  const t = stripScope(text);
  if (scope && SCOPES[scope]) list.push(scopePill(scope));
  return { pills: list, text: t };
}

/** Free-text words of the text (for "Nothing contains …" and highlighting fallbacks). */
export function plainWords(text) {
  return tokenize(stripScope(text)).filter((t) => (t.type === 'word' || t.type === 'phrase') && !t.neg)
    .map((t) => t.value.replace(/^"|"$/g, '').replace(/"~\d+$/, '').replace(/\*$/, '')).filter(Boolean);
}

/** Shortest free text that searches inside files; shorter text only matches names (engine tier 'names'). */
export const MIN_WORD = 3;

/** True while the free text is too short to search inside files ('ha'): the user is still typing, not without results.
 *  Chinese, Japanese and Korean words are that short, so they never count. */
export function isShortText(text) {
  const words = plainWords(text);
  return words.length > 0 && words.every((w) => cpLength(w) < MIN_WORD && !/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(w));
}

/** Queries compare without whitespace noise ('a  b ' = 'a b'). */
export function normQuery(q) { return String(q || '').trim().replace(/\s+/g, ' '); }

/** True when `next` continues typing `prev` (or takes some of it back): one search, not two. */
export function isSameTyping(prev, next) {
  const a = normQuery(prev).toLowerCase(); const b = normQuery(next).toLowerCase();
  return a.startsWith(b) || b.startsWith(a);
}

/** Recent searches with q first, without duplicates, at most `max`; `replaces` = a shorter form of q to drop. */
export function addRecent(list, q, max = 20, replaces = null) {
  const s = normQuery(q).slice(0, 2000);
  if (!s) return [...(list || [])];
  const key = s.toLowerCase(); const drop = replaces ? normQuery(replaces).toLowerCase() : null;
  return [s, ...(list || []).filter((x) => { const k = normQuery(x).toLowerCase(); return k && k !== key && k !== drop; })].slice(0, max);
}

/** The words of `text` from word index `from` on removed (a filter suggestion consumed them). */
export function dropWords(text, from) {
  return tokenize(text).filter((t) => t.type !== 'space').slice(0, from).map((t) => t.raw).join(' ');
}

/** True when the text has no free-text words (filter-only or empty query). */
export function isFilterOnly(pills, text) {
  return plainWords(text).length === 0;
}

/** Kind word typed in the text that maps to a coarse group (§3.2 "Kind words"), e.g. 'photos' → 'photos'. */
export function kindWordGroup(text, typeAliases) {
  if (!typeAliases) return null;
  for (const w of plainWords(text)) {
    const g = typeAliases[w.toLowerCase()];
    if (g && !g.startsWith('kind:')) return g;
  }
  return null;
}

/** Quote a folder for `in:` when it holds spaces, commas, quotes (doubled) or parentheses. */
export function quoteValue(v) {
  const s = String(v);
  return /[\s,"()]/.test(s) || s === '' ? `"${s.replace(/"/g, '""')}"` : s;
}
