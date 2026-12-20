// dump_filetypes.mjs - writes site/shared/filetypes.json (kinds, extension->kind, extension->MIME, compound extensions)
// from site/js/formats/filetypes.js, so the Python engine can load the SAME table instead of keeping its own copy.
//   node tools/dump_filetypes.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS, EXT_KIND, EXT_MIME, COMPOUND_EXTS } from '../site/js/formats/filetypes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = { schema: 1, kinds: KINDS, compound_exts: COMPOUND_EXTS, ext_kind: EXT_KIND, ext_mime: EXT_MIME };
fs.writeFileSync(path.join(ROOT, 'site/shared/filetypes.json'), JSON.stringify(out, null, 1));
console.log(`${Object.keys(EXT_KIND).length} extensions, ${Object.keys(EXT_MIME).length} MIME types`);
