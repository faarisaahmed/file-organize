// The fixed list of browser stages (docs/SPEC.md §6.7, §7.1). Owner: P00; v2: W1-ENGINE. Registration never edits this list:
// each stage module (owned by P07/P08/P09) exports `stage`.
import { stage as hash } from './hash.js';
import { stage as meta } from './meta.js';
import { stage as text } from './text.js';
import { stage as ocr } from './ocr.js';
import { stage as labels } from './labels.js';
import { stage as video } from './video.js';
import { stage as speech } from './speech.js';
import { stage as embed } from './embed.js';

// v2 (W1-ENGINE): 'embed' (meaning vectors, lane 'embed', lowest priority; docs/V2-PLAN.md §5.3).
export const STAGE_NAMES = Object.freeze(['hash', 'meta', 'text', 'ocr', 'labels', 'video', 'speech', 'embed']);
export const STAGES = Object.freeze([hash, meta, text, ocr, labels, video, speech, embed]);
export const stagesByName = Object.freeze(Object.fromEntries(STAGES.map((s) => [s.name, s])));
