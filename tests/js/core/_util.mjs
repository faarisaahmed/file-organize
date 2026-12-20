// Helpers for tests/js/core (Owner: P01). The vectors are generated with TZ=Europe/Lisbon: set it before any Date
// is created (Node re-reads process.env.TZ on assignment).
process.env.TZ = 'Europe/Lisbon';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const readJson = (rel) => JSON.parse(readFileSync(path.join(ROOT, rel), 'utf8'));
export const vectorFile = (name) => readJson(`tests/vectors/${name}`);
export const vectors = (name) => vectorFile(name).entries;
export const shared = () => ({
  constants: readJson('site/app/shared/constants.json'),
  filetypes: readJson('site/app/shared/filetypes.json'),
  languages: readJson('site/app/shared/languages.json'),
  labels: readJson('site/app/shared/labels.json'),
});
/** Python gen_vectors.norm(): what the value looks like once written to JSON (sets -> sorted lists). */
export function norm(v) {
  return JSON.parse(JSON.stringify(v, (_k, x) => (x instanceof Set ? [...x].sort() : x instanceof Map ? Object.fromEntries(x) : x)));
}
export const NOW = 1797700000.0;
export const HOME = '/Users/u';
