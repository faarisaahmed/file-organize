// Helpers for tests/js/contract (Owner: P00).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const APP = path.join(ROOT, 'site/app');
export const readJson = (rel) => JSON.parse(readFileSync(path.join(ROOT, rel), 'utf8'));
export const vectors = (name) => readJson(`tests/vectors/${name}`).entries;
export const shared = () => ({
  constants: readJson('site/app/shared/constants.json'),
  filetypes: readJson('site/app/shared/filetypes.json'),
  languages: readJson('site/app/shared/languages.json'),
  labels: readJson('site/app/shared/labels.json'),
});
export const b64 = (s) => (s == null ? null : new Uint8Array(Buffer.from(s, 'base64')));

/** Python-side list from a mac/sift module (regex over the source; no Python needed). */
export function pyList(rel, name) {
  const src = readFileSync(path.join(ROOT, rel), 'utf8');
  const m = src.match(new RegExp(`^${name}\\s*=\\s*[\\(\\[{]([\\s\\S]*?)[\\)\\]}]\\s*$`, 'm'));
  if (!m) throw new Error(`${name} not found in ${rel}`);
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}
