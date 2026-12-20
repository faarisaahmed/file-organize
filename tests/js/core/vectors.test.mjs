// engine/core/*.js (P01 ports) against the cross-engine vectors (docs/SPEC.md §6.8, §6.10.6, §14.1 P01).
// Every tests/vectors/*.json file except lang/filetypes (P00, tests/js/contract/core.test.mjs) and the search
// family (search/facets/home/matches/gettext: search_flow.test.mjs here and tests/web/core/ in Chromium).
// The Python core (mac/sift/core/) is the source of truth; the JS output must equal every `out` exactly once both
// are written as JSON.
import { vectors, vectorFile, shared, norm, NOW, HOME } from './_util.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as query from '../../../site/app/engine/core/query.js';
import * as dates from '../../../site/app/engine/core/dates.js';
import * as plan from '../../../site/app/engine/core/plan.js';
import * as rank from '../../../site/app/engine/core/rank.js';
import * as snippet from '../../../site/app/engine/core/snippet.js';
import * as segments from '../../../site/app/engine/core/segments.js';
import * as fuzzy from '../../../site/app/engine/core/fuzzy.js';
import * as identifiers from '../../../site/app/engine/core/identifiers.js';
import * as categories from '../../../site/app/engine/core/categories.js';
import * as smarttitle from '../../../site/app/engine/core/smarttitle.js';
import * as naming from '../../../site/app/engine/core/naming.js';
import * as exclusions from '../../../site/app/engine/core/exclusions.js';
import * as derive from '../../../site/app/engine/core/derive.js';

const SH = shared();
const clone = (o) => structuredClone(o);
const label = (e, k = 'q') => JSON.stringify(e[k] ?? e.fn ?? '').slice(0, 80);

test('vector files carry the fixed inputs (now, TZ, home)', () => {
  for (const f of ['query.json', 'dates.json', 'plan.json', 'rank.json', 'derive.json']) {
    const v = vectorFile(f);
    assert.equal(v.now, NOW, f);
    assert.equal(v.tz, 'Europe/Lisbon', f);
    assert.equal(v.home, HOME, f);
  }
  assert.equal(new Date(NOW * 1000).getTimezoneOffset(), 0, 'TZ=Europe/Lisbon (UTC+0 in December)');
  assert.equal(new Date(Date.UTC(2026, 6, 1)).getTimezoneOffset(), -60, 'TZ=Europe/Lisbon (WEST in July)');
});

test('query.json: parse + compile, byte-for-byte', () => {
  const es = vectors('query.json');
  assert.ok(es.length >= 250);
  for (const e of es) {
    const o = e.opts;
    const cq = query.build(e.q, { now: NOW, home: o.home, naturalDates: o.naturalDates, prefixLast: o.prefixLast, shared: SH });
    assert.deepEqual(norm(cq.toJSON()), e.out, label(e));
    assert.deepEqual(norm(cq), e.out, `JSON.stringify(cq) ${label(e)}`);
  }
});

test('dates.json: parsePeriod', () => {
  const es = vectors('dates.json');
  assert.ok(es.length >= 80);
  for (const e of es) assert.deepEqual(norm(dates.parsePeriod(e.s, NOW)), e.out, label(e, 's'));
});

test('plan.json: every plan function', () => {
  const es = vectors('plan.json');
  assert.ok(es.length >= 60);
  for (const e of es) {
    const fn = e.fn;
    if (fn === 'seg_cols') assert.deepEqual(norm(plan.planSegCols(e.ids)), e.out);
    else if (fn === 'segments') assert.deepEqual(norm(plan.planSegments(e.ids, e.cols)), e.out);
    else if (fn === 'files') assert.deepEqual(norm(plan.planFiles(e.ids)), e.out);
    else if (fn === 'tags') assert.deepEqual(norm(plan.planTags(e.ids)), e.out);
    else if (fn === 'pending') assert.deepEqual(norm(plan.planPending()), e.out);
    else if (fn === 'vocab') assert.deepEqual(norm(plan.planVocab(e.minLen, e.minDocs)), e.out);
    else {
      assert.equal(fn, undefined, `unknown plan fn ${fn}`);
      const o = e.opts;
      const cq = query.build(e.q, { now: NOW, home: o.home, prefixLast: o.prefixLast, shared: SH });
      const opts = { mode: o.mode, sort: o.sort, offset: o.offset, limit: o.limit };
      const sc = Object.fromEntries(Object.entries(e.segCols).map(([k, v]) => [Number(k), new Set(v)]));
      const got = {
        count: plan.planCount(cq), page: plan.planPage(cq, e.total, opts, SH), names: plan.planNames(cq, opts),
        decorate: plan.planDecorate(cq, e.ids, sc, SH),
        facets: plan.planFacets(cq, NOW, SH, e.ids.length === 1 && e.ids[0] === 5),
        namesHl: plan.planNamesHl(cq, e.ids),
      };
      assert.deepEqual(norm(got), e.out, label(e));
      // the plan functions also accept the toJSON() form of a compiled query
      assert.deepEqual(norm(plan.planCount(cq.toJSON())), e.out.count);
      assert.deepEqual(norm(plan.planNames(cq.toJSON(), opts)), e.out.names);
    }
  }
});

test('rank.json: rescore order and scores to 6 dp', () => {
  const es = vectors('rank.json');
  assert.ok(es.length >= 40);
  for (const e of es) {
    const cq = query.build(e.q, { now: NOW, home: HOME, shared: SH });
    const out = rank.rescore(clone(e.rows), cq, NOW, SH);
    assert.deepEqual([out.map((r) => r.id), out.map((r) => r.score)], e.out, label(e));
  }
});

test('snippet.json: escape / trim / marks / reasons', () => {
  const es = vectors('snippet.json');
  assert.ok(es.length >= 60);
  for (const e of es) {
    const fn = e.fn;
    if (fn === 'escape_marked') assert.equal(snippet.escapeMarked(e.in), e.out);
    else if (fn === 'trim_snippet') assert.equal(snippet.trimSnippet(e.in, e.maxCp), e.out);
    else if (fn === 'marks_of') assert.deepEqual(norm(snippet.marksOf(e.in)), e.out);
    else if (fn === 'make_reason') {
      const cq = query.build(e.q, { now: NOW, home: HOME, shared: SH });
      const got = snippet.makeReason(clone(e.row), cq, SH);
      assert.deepEqual(norm(got), e.out, label(e));
      if (got) assert.ok(!got.snippetHtml.replace(/<\/?mark>/g, '').includes('<'), 'only <mark> markup');
    } else if (fn === 'more_reasons') assert.equal(snippet.moreReasons(clone(e.row), SH), e.out);
    else assert.fail(`unknown fn ${fn}`);
  }
});

test('segments.json: locate and markerOffsets', () => {
  const es = vectors('segments.json');
  assert.ok(es.length >= 40);
  for (const e of es) {
    if (e.fn === 'locate') assert.deepEqual(norm(segments.locate(e.marked, e.col, clone(e.segs), e.kind)), e.out, JSON.stringify(e.marked).slice(0, 60));
    else assert.deepEqual(norm(segments.markerOffsets(e.marked)), e.out);
  }
});

test('fuzzy.json: pick, damerau, trigrams and the SQL helpers', () => {
  const es = vectors('fuzzy.json');
  assert.ok(es.length >= 40);
  for (const e of es) {
    const fn = e.fn;
    if (fn === 'pick') assert.equal(fuzzy.pick(e.stem, e.rows), e.out, e.stem);
    else if (fn === 'damerau') assert.equal(fuzzy.damerau(e.a, e.b, e.cap), e.out);
    else if (fn === 'trigrams') assert.deepEqual(fuzzy.trigrams(e.s), e.out);
    else if (fn === 'surface_of') assert.equal(fuzzy.surfaceOf(e.s), e.out);
    else if (fn === 'stem_sql') assert.deepEqual(norm(fuzzy.stemSql(e.terms)), e.out);
    else if (fn === 'candidates_sql') assert.deepEqual(norm(fuzzy.candidatesSql(e.stem)), e.out);
    else if (fn === 'known_sql') assert.deepEqual(norm(fuzzy.knownSql(e.term)), e.out);
    else if (fn === 'surface_sql') assert.deepEqual(norm(fuzzy.surfaceSql(e.stem)), e.out);
    else assert.fail(`unknown fn ${fn}`);
  }
});

test('identifiers.json', () => {
  const fns = { split_identifier: identifiers.splitIdentifier, name_text: identifiers.nameText, path_text: identifiers.pathText, symbols_text: identifiers.symbolsText };
  const es = vectors('identifiers.json');
  assert.ok(es.length >= 80);
  for (const e of es) assert.deepEqual(fns[e.fn](e.in), e.out, `${e.fn} ${JSON.stringify(e.in)}`);
});

test('categories.json: computeCats, suggestTags, catNames', () => {
  const es = vectors('categories.json');
  assert.ok(es.length >= 60);
  for (const e of es) {
    if (e.fn === 'compute_cats') assert.equal(categories.computeCats(e.file, e.labels, e.doc, SH), e.out, e.file.name);
    else if (e.fn === 'suggest_tags') assert.deepEqual(categories.suggestTags(e.file, e.labels, e.tags, e.dismissed, e.folderTags, SH), e.out, e.file.name);
    else assert.deepEqual(categories.catNames(e.cats), e.out);
  }
});

test('smarttitle.json: isJunk, smartTitle, mediaTitle', () => {
  const es = vectors('smarttitle.json');
  assert.ok(es.length >= 80);
  for (const e of es) {
    if (e.fn === 'is_junk') assert.equal(smarttitle.isJunk(e.name), e.out, e.name);
    else if (e.fn === 'smart_title') {
      const t = smarttitle.smartTitle(clone(e.file), e.doc, e.segments, e.labels, e.tz, SH);
      assert.deepEqual({ title: t, junk: smarttitle.isJunk(e.file.name) }, e.out, e.file.name);
    } else assert.equal(smarttitle.mediaTitle(e.file, e.tz, e.forName), e.out, JSON.stringify(e.file));
  }
});

test('exclusions.json: classify, globMatch, isBundle', () => {
  const es = vectors('exclusions.json');
  assert.ok(es.length >= 80);
  for (const e of es) {
    if (e.fn === 'classify') assert.equal(exclusions.classify(e.relPath, e.isDir, e.rootSettings, e.sensitiveDefaults), e.out, JSON.stringify(e));
    else if (e.fn === 'glob_match') assert.equal(exclusions.globMatch(e.glob, e.relPath), e.out, JSON.stringify(e));
    else if (e.fn === 'is_bundle') assert.equal(exclusions.isBundle(e.name), e.out, e.name);
    // classify_why, generated_name, sniff_generated, scan: tests/js/core/codefolders.test.mjs
  }
});

test('derive.json: derive()', () => {
  const es = vectors('derive.json');
  assert.ok(es.length >= 60);
  for (const e of es) {
    const out = derive.derive(clone(e.file), clone(e.doc), clone(e.segments), clone(e.labels), SH, e.tz);
    assert.deepEqual(norm(out), e.out, e.file.name);
  }
});

test('derive.json videoOcrRatio: covered time of the tracked OCR lines', () => {
  const es = vectorFile('derive.json').videoOcrRatio;
  assert.ok(es.length >= 10 && es.some((e) => e.out >= 0.9));
  for (const e of es) assert.deepEqual(norm(derive.videoOcrRatio(clone(e.file), clone(e.segments), SH)), e.out, JSON.stringify(e));
});

test('naming.json: sanitize, nameKey, suggestName, resolveConflict, expandTemplate', () => {
  const es = vectors('naming.json');
  assert.ok(es.length >= 60);
  for (const e of es) {
    const fn = e.fn;
    if (fn === 'sanitize') assert.equal(naming.sanitize(e.in), e.out, JSON.stringify(e.in));
    else if (fn === 'name_key') assert.equal(naming.nameKey(e.in), e.out, JSON.stringify(e.in));
    else if (fn === 'suggest_name') assert.equal(naming.suggestName(e.file, e.smartTitle, e.tz), e.out, JSON.stringify(e.file));
    else if (fn === 'resolve_conflict') assert.equal(naming.resolveConflict(e.in, new Set(e.taken)), e.out, e.in);
    else assert.equal(naming.expandTemplate(e.tpl, e.file, e.tz), e.out, e.tpl);
  }
});
