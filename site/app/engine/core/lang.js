// lang.js - programming-language recognition + cheap symbol extraction, driven ONLY by shared/languages.json
// (docs/SPEC.md §6.10.4). Owner: P00. Lifted from docs/spikes/web-formats/site/js/formats/lang.js; the Python twin is
// mac/sift/core/lang.py and the two are line-for-line parallel (vectors: tests/vectors/lang.json).
//
//   const det = createDetector(shared.languages);
//   det.detect('foo.h', headText) -> {language:'C++', kind:'code', type:'programming', hl:'cpp', source:'heuristic'} | null
//   det.symbols('Python', text)    -> [{kind:'function', name:'main', line:12}, ...]
//   langId(data, 'C++') -> 'cpp'   resolveAlias(data, 'py') -> 'python'   displayName(data, 'cpp') -> 'C++'
//
// `headText` = the first data.head_bytes (16 KiB) of the file decoded as text. Pure functions, no DOM, no I/O.

const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());   // NOT toLowerCase(): must equal Python's ASCII-only version
const JS_ONLY_SPACE = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]/g;
const ASTRAL = /[\ud800-\udbff][\udc00-\udfff]/g;

/** Make JS and Python regex engines see the same thing: \n line ends only, ASCII-only \s, no astral code points. */
export function normalize(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(JS_ONLY_SPACE, ' ').replace(ASTRAL, '\ufffd');
}

export function createDetector(data) {
  const cache = new Map();
  /** "pattern" | ["pattern","i"]  ->  RegExp   (always multiline; never the u flag) */
  const rx = (p, extra = '') => {
    const src = typeof p === 'string' ? p : p[0], flags = 'm' + (typeof p === 'string' ? '' : p[1]) + extra;
    const key = flags + ' ' + src;
    let r = cache.get(key);
    if (!r) cache.set(key, (r = new RegExp(src, flags)));
    return r;
  };
  const list = (v) => (v === undefined ? [] : typeof v === 'string' ? [v] : v);
  const test = (p, text) => rx(p).test(text);

  function ruleMatches(rule, text) {
    if (rule.any === undefined && rule.all === undefined && rule.none === undefined) return true;   // catch-all
    if (text === null) return false;
    if (rule.any !== undefined && !rule.any.some((p) => test(p, text))) return false;
    if (rule.all !== undefined && !rule.all.every((group) => group.some((p) => test(p, text)))) return false;
    if (rule.none !== undefined && rule.none.some((p) => test(p, text))) return false;
    return true;
  }

  function modeline(text) {
    const lines = text.split('\n');
    for (const key of Object.keys(data.modelines)) {
      const m = data.modelines[key];
      const zone = lines.length <= m.lines * 2 ? lines : lines.slice(0, m.lines).concat(lines.slice(-m.lines));
      const hay = zone.join('\n');
      for (const p of m.patterns) {
        const hit = rx(p).exec(hay);
        if (hit) { const lang = data.aliases[asciiLower(hit[1])]; if (lang !== undefined) return lang; }
      }
    }
    return null;
  }

  function shebang(text) {
    if (!text.startsWith('#!')) return [];
    const nl = text.indexOf('\n');
    const tokens = (nl < 0 ? text : text.slice(0, nl)).slice(2).split(/[ \t]+/).filter((t) => t !== '');
    if (tokens.length === 0) return [];
    const base = (t) => t.slice(t.lastIndexOf('/') + 1);
    let script = base(tokens[0]);
    if (data.shebang.wrappers.includes(script)) {
      let i = 1;
      while (i < tokens.length && (tokens[i].startsWith('-') || tokens[i].includes('='))) i++;
      if (i >= tokens.length) return [];
      script = base(tokens[i]);
    }
    script = script.replace(/(?:\.[0-9]+)+$/, '');
    if (script === 'sh') {
      const hit = rx(data.shebang.exec_pattern).exec(text.split('\n').slice(0, 5).join('\n'));
      if (hit) script = hit[1];
    }
    let found = data.interpreters[script];
    if (found === undefined) found = data.interpreters[script.replace(/[0-9]+$/, '')];
    return list(found);
  }

  /** candidates for the longest known (possibly compound) extension: [".d.ts", ["TypeScript"]] */
  function byExtension(base) {
    const lower = asciiLower(base);
    let i = lower.indexOf('.', 1);                       // a leading dot is part of the name (".bashrc"), not an extension
    if (lower.startsWith('.') && i < 0) i = 0;           // ...unless the dotfile IS an extension we know (".eslintrc", ".env")
    for (; i >= 0; i = lower.indexOf('.', i + 1)) {
      const ext = lower.slice(i);
      if (Object.prototype.hasOwnProperty.call(data.extensions, ext)) return [ext, list(data.extensions[ext])];
    }
    return [null, []];
  }

  function result(language, source) {
    const info = data.languages[language];
    return { language, kind: info.kind, type: info.type, hl: info.hl === undefined ? null : info.hl, source };
  }

  /**
   * @param {string} name  file name or path
   * @param {string|null} head  decoded start of the file, or null when only the name is known
   * @returns {{language:string,kind:string,type:string,hl:string|null,source:string}|null}
   *   source: modeline | filename | shebang | extension | heuristic | default (ambiguous, no rule fired) | content
   */
  function detect(name, head = null) {
    const base = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1);
    const text = head === null ? null : normalize(head);

    if (text !== null) { const m = modeline(text); if (m !== null) return result(m, 'modeline'); }

    if (Object.prototype.hasOwnProperty.call(data.filenames, base)) return result(data.filenames[base], 'filename');
    for (const [p, lang] of data.filename_patterns) if (test(p, base)) return result(lang, 'filename');

    const she = text === null ? [] : shebang(text);
    if (she.length === 1) return result(she[0], 'shebang');

    const [ext, byExt] = byExtension(base);
    let cands = byExt, source = 'extension';
    if (she.length > 1) {
      const both = she.filter((l) => byExt.includes(l));
      cands = both.length > 0 ? both : she; source = 'shebang';
    }
    if (cands.length === 1) return result(cands[0], source);
    if (cands.length === 0) {
      if (text !== null && /^[ \t\n]*<\?xml[ \t\n]/.test(text)) return result('XML', 'content');
      return null;
    }
    const rules = ext === null ? undefined : data.rules[ext];
    if (rules !== undefined) for (const rule of rules) if (cands.includes(rule.language) && ruleMatches(rule, text)) return result(rule.language, 'heuristic');
    return result(cands[0], 'default');
  }

  /** @returns {{kind:string,name:string,line:number}[]} in source order; text is capped at maxChars, output at maxSymbols */
  function symbols(language, text, maxChars = 2000000, maxSymbols = 1000) {
    let spec = data.symbols[language];
    if (typeof spec === 'string') spec = data.symbols[spec];
    if (spec === undefined) return [];
    const t = normalize(text.length > maxChars ? text.slice(0, maxChars) : text);
    const hits = [];
    spec.forEach(([kind, p], order) => {
      const re = rx(p, 'gd'); re.lastIndex = 0;            // d = match indices (Chrome 90, Safari 15, Firefox 88)
      for (let m; (m = re.exec(t)) !== null;) {
        if (m[0] === '') { re.lastIndex++; continue; }
        if (m[1] !== undefined) hits.push({ kind, name: m[1], at: m.indices[1][0], order });
      }
    });
    hits.sort((a, b) => a.at - b.at || a.order - b.order);
    const out = [], seen = new Set();
    let line = 1, pos = 0;
    for (const h of hits) {
      for (; pos < h.at; pos++) if (t.charCodeAt(pos) === 10) line++;
      const key = h.name + '\u0000' + line;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ kind: h.kind, name: h.name, line });
      if (out.length >= maxSymbols) break;
    }
    return out;
  }

  return { detect, symbols, data };
}

/** Linguist name -> files.lang id ('C++' -> 'cpp'); null if unknown. */
export function langId(data, language) {
  if (!language) return null;
  const info = data.languages[language];
  if (!info) return null;
  return info.id || language.toLowerCase().replace(/ /g, '-');
}

/** lang: filter value -> files.lang id ('py' -> 'python', 'c++' -> 'cpp'); null if unknown. */
export function resolveAlias(data, value) {
  const v = String(value || '').trim();
  const name = data.aliases[v.replace(/[A-Z]/g, (c) => c.toLowerCase())] ?? data.aliases[v.toLowerCase()];
  return name ? langId(data, name) : null;
}

/** files.lang id -> display name ('cpp' -> 'C++'); the id itself when unknown. */
export function displayName(data, id) {
  if (!id) return null;
  for (const [name, info] of Object.entries(data.languages)) if (info.id === id) return name;
  return id;
}
