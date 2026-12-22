// site/app/ui/views/preview/_common.js findCodeLine: the source line for a match on part of a symbol.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findCodeLine } from '../../../site/app/ui/views/preview/_common.js';

const HS = 'module Parser where\n\n-- | Parse a manifest\n  parseManifestHs :: Text -> Manifest\nparseManifestHs = undefined\n';

test('findCodeLine: an identifier holding the word wins over prose, with its 1-based number', () => {
  assert.deepEqual(findCodeLine(HS, ['parse']), { line: 4, text: 'parseManifestHs :: Text -> Manifest' });
  assert.deepEqual(findCodeLine(HS, ['manifest']), { line: 4, text: 'parseManifestHs :: Text -> Manifest' });
  assert.deepEqual(findCodeLine('# parse it\ndef parse_invoice(x):\n', ['parse']), { line: 2, text: 'def parse_invoice(x):' });
  assert.deepEqual(findCodeLine('x = 1\ndef load_invoice(x):\n', ['INVOICE']), { line: 2, text: 'def load_invoice(x):' });
});

test('findCodeLine: falls back to a whole word, then to any occurrence, else null', () => {
  assert.deepEqual(findCodeLine('sparse = 1\nparse it\n', ['parse']), { line: 2, text: 'parse it' });
  assert.deepEqual(findCodeLine('a\nsparse = 1\n', ['parse']), { line: 2, text: 'sparse = 1' });
  assert.deepEqual(findCodeLine('a\nr\u00e9sum\u00e9_text = 1', ['resume']), { line: 2, text: 'r\u00e9sum\u00e9_text = 1' });
  assert.equal(findCodeLine(HS, ['pelican']), null);
  assert.equal(findCodeLine('', ['parse']), null);
  assert.equal(findCodeLine(HS, []), null);
  assert.equal(findCodeLine(HS, [null, '*']), null);
});
