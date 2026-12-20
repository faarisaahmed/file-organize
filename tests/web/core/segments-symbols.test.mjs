// core/segments.js locate() on the symbols column: a word hit names the symbol it belongs to and its definition line
// (twin of tests/py/core/test_core_rules.py test_locate_symbols_maps_a_word_hit_to_the_symbol_it_belongs_to).
import test from 'node:test';
import assert from 'node:assert/strict';
import { locate } from '../../../site/app/engine/core/segments.js';

test('a word hit in the symbols column maps to the symbol around it', () => {
  const segs = [{ symbol: 'InvoiceTotals', line: 10 }, { symbol: 'parse_invoice', line: 4 }];
  const marked = '\x02parse\x03_\x02invoice\x03 \x02parse\x03 \x02invoice\x03 InvoiceTotals invoice totals';
  const hits = locate(marked, 'symbols', segs, 'code');
  assert.deepEqual(hits[0], { charStart: 0, symbol: 'parse_invoice', line: 4 });
  assert.equal(hits[1].symbol, 'parse_invoice');
  assert.equal(hits[1].line, 4);
  assert.deepEqual(hits[2], { charStart: 14, symbol: 'parse' });
});

test('an exact symbol token wins; offsets are code points', () => {
  const segs = [{ symbol: 'InvoiceTotals', line: 10 }, { symbol: 'parse_invoice', line: 4 }];
  assert.deepEqual(locate('𝔸 \x02InvoiceTotals\x03', 'symbols', segs, 'code'), [{ charStart: 2, symbol: 'InvoiceTotals', line: 10 }]);
});
