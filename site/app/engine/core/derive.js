// derived values of a file (mac/sift/core/derive.py)
// stub->P01: created by P00 with the exact exports of docs/SPEC.md §6.8; bodies throw E_NOT_IMPLEMENTED until P01
// ports the Python source of truth (mac/sift/core/) and passes tests/vectors/*.json.
import { notImplemented } from '../contract.js';

/** derive(file, doc, segments, labels, shared, tz) -> {best_date, has_text, has_ocr, has_speech, cats, junk_name, smart_title, doc_title, doc_labels} */
export function derive(...args) { throw notImplemented('derive.js derive'); }

/** bestDate(file) -> number */
export function bestDate(...args) { throw notImplemented('derive.js bestDate'); }
