// hl.js - syntax highlighting for the preview pane with highlight.js, in the worker, one grammar file per language on demand.
//   highlight(code, 'python') -> HTML string of <span class="hljs-..."> (already escaped; safe to assign to innerHTML of a <code>)
// The grammar name comes from languages.json ("hl"), so the Mac app can use the same class names / theme CSS.
// Core is 20 KB; each grammar 1-10 KB, fetched from vendor/hljs/languages/<name>.min.js only when first needed.
let core = null;
const loaded = new Map();
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function highlight(code, hl, { maxChars = 400000 } = {}) {
  if (!hl) return { html: escapeHtml(code.slice(0, maxChars * 4)), highlighted: false };
  core ??= (await import('../../vendor/hljs/core.min.js')).default;
  if (!loaded.has(hl)) loaded.set(hl, import(`../../vendor/hljs/languages/${hl}.min.js`).then((m) => { core.registerLanguage(hl, m.default); return true; }, () => false));
  if (!(await loaded.get(hl))) return { html: escapeHtml(code), highlighted: false };
  // very large files: highlight the first maxChars, append the rest as plain text (keeps the preview instant)
  const head = code.length > maxChars ? code.slice(0, code.lastIndexOf('\n', maxChars) + 1 || maxChars) : code;
  const html = core.highlight(head, { language: hl, ignoreIllegals: true }).value + (head.length < code.length ? escapeHtml(code.slice(head.length)) : '');
  return { html, highlighted: true };
}
