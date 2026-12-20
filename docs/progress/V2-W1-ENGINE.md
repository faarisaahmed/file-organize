# V2 W1-ENGINE: embed core and browser engine hooks

Brief: docs/V2-PLAN.md §7.4-§7.6, §11.2 W1-ENGINE.

## Done
- `core/embed` in both ports (`mac/sift/core/embed.py` source of truth, `site/app/engine/core/embed.js`):
  BERT normalizer + pre-tokenizer + WordPiece, special tokens matched in the raw text like HF added tokens, [UNK]
  dropped, first 512 ids; SIFTE8 int8 table read/write; quantisation (`quantize_rows`, `quantize_safetensors` for
  the Mac); embed (mean of dequantised rows, L2, float32); chunker; float16; cosine.
- `tools/gen_vectors_embed.py` -> `tests/vectors/embed.json` (synthetic 210-token vocab, 16-d table; `--check`).
- Tests: `tests/js/core/embed.test.mjs`, `tests/py/core/test_embed.py` (incl. numpy and pure-Python paths agree).
- Verified locally against the model2vec reference (model2vec 0.6.0, tokenizers 0.21.1, potion-base-8M `main`):
  0 token-id mismatches over 325 texts (accents, CJK, Greek, Cyrillic, Arabic, Devanagari, Hangul, emoji,
  control chars, special tokens); int8 table vs fp32 reference cosine >= 0.99993; vocab.txt line order equals
  tokenizer.json ids; JS and Python give bit-identical vectors on the real table.

## Precision rules (for W1-INFRA derive_model.py `static-int8` and W2-MEANING's parity test)
- scale = float32(max|x| / 127) computed in double from the float32 inputs (1.0 for an all-zero row);
  q = clamp(sign(x) * floor(|x| / scale + 0.5), -127, 127) with |x| and scale widened to double.
- embed: sums in double, tokens in order then dimensions; mean; L2 in double; one float32 rounding at the end.
