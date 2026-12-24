// site/app/ui/thumbfit.js: which grid tiles fit their picture inside (contain) and which fill (cover).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tileFit, plainEdges, isPage, miniMode, miniLines, miniTokens, firstSlide, SAMPLE } from '../../../site/app/ui/thumbfit.js';

test('tileFit: documents and text matches contain, screenshots by name contain, other pictures and videos auto', () => {
  assert.equal(tileFit({ kind: 'pdf', name: 'Invoice.pdf' }), 'contain');
  assert.equal(tileFit({ kind: 'presentation', name: 'Q4.pptx' }), 'contain');
  assert.equal(tileFit({ kind: 'image', name: 'IMG_4821.jpg', reason: { kind: 'photo_text' } }), 'contain');
  assert.equal(tileFit({ kind: 'image', name: 'x.png', reason: { kind: 'screenshot_text' } }), 'contain');
  assert.equal(tileFit({ kind: 'image', name: 'Screenshot 2024-05-01 at 10.00.00.png' }), 'contain');
  assert.equal(tileFit({ kind: 'image', name: 'Screen Shot 2019-01-01 at 1.png' }), 'contain');
  assert.equal(tileFit({ kind: 'image', name: 'IMG_4821.jpg', reason: { kind: 'label' } }), 'auto');
  assert.equal(tileFit({ kind: 'image', name: 'IMG_4821.jpg', reason: null }), 'auto');
  assert.equal(tileFit({ kind: 'video', name: 'clip.webm' }), 'auto');
  assert.equal(tileFit({ kind: 'video', name: 'Screen Recording 2024-06-02.mov', reason: { kind: 'video_text' } }), 'contain');
  assert.equal(tileFit({ kind: 'audio', name: 'memo.m4a' }), 'cover');
  assert.equal(tileFit(null), 'cover');
});

const img = (fn) => {
  const a = new Uint8ClampedArray(SAMPLE * SAMPLE * 4);
  for (let y = 0; y < SAMPLE; y++) for (let x = 0; x < SAMPLE; x++) {
    const [r, g, b, al = 255] = fn(x, y);
    a.set([r, g, b, al], (y * SAMPLE + x) * 4);
  }
  return a;
};

test('plainEdges: paper, page or window backgrounds are plain; photos and saturated colours are not', () => {
  // a document photo / screenshot: light plain background, dark text in the middle
  const doc = img((x, y) => (y > 12 && y < 16 && x > 3 && x < 29 ? [20, 20, 20] : [236, 236, 230]));
  assert.equal(plainEdges(doc, SAMPLE, SAMPLE), true);
  // dark mode window
  assert.equal(plainEdges(img(() => [30, 31, 34]), SAMPLE, SAMPLE), true);
  // transparent edges (a logo)
  assert.equal(plainEdges(img((x, y) => (x > 8 && x < 24 && y > 8 && y < 24 ? [200, 40, 40] : [0, 0, 0, 0])), SAMPLE, SAMPLE), true);
  // a photo: varied edges
  const photo = img((x, y) => [(x * 53 + y * 11) % 256, (x * 7 + y * 31) % 256, (x * 19 + y * 5) % 256]);
  assert.equal(plainEdges(photo, SAMPLE, SAMPLE), false);
  // a sky gradient (top to bottom): edges vary
  assert.equal(plainEdges(img((x, y) => [40 + y * 6, 90 + y * 4, 220 - y * 3]), SAMPLE, SAMPLE), false);
  // one saturated colour (a red wall, a blue sky): a photo, not paper
  assert.equal(plainEdges(img(() => [230, 30, 30]), SAMPLE, SAMPLE), false);
  assert.equal(plainEdges(img(() => [90, 140, 200]), SAMPLE, SAMPLE), false);
  // the FakeEngine's pastel thumbnails (hsl(h, 45%, 82%)) stay photos
  assert.equal(plainEdges(img(() => [230, 188, 188]), SAMPLE, SAMPLE), false);
});

test('isPage and miniMode: documents are pages, code and text files preview as their first lines', () => {
  assert.equal(isPage({ kind: 'pdf' }), true);
  assert.equal(isPage({ kind: 'presentation' }), true);
  assert.equal(isPage({ kind: 'image' }), false);
  assert.equal(isPage(null), false);
  assert.equal(miniMode({ kind: 'code' }), 'code');
  assert.equal(miniMode({ kind: 'data' }), 'code');
  assert.equal(miniMode({ kind: 'text' }), 'doc');
  assert.equal(miniMode({ kind: 'document' }), 'doc');
  for (const kind of ['image', 'video', 'audio', 'archive', 'pdf', 'other']) assert.equal(miniMode({ kind }), null, kind);
  assert.equal(miniMode({ kind: 'presentation' }), 'slide');
  assert.equal(firstSlide('# Slide 1\n\n# Slide 2: Plan\nKestrel\nReview\n\n# Slide 3\nx'), 'Kestrel\nReview');
  assert.equal(firstSlide('Kestrel\nReview'), 'Kestrel\nReview');
  assert.equal(miniMode(null), null);
});

test('miniLines: ten lines of at most 600 characters, no leading or trailing blank lines, tabs as spaces', () => {
  assert.deepEqual(miniLines('\n  \n\tpackage main\r\nfunc main() {  \n}\n\n'), ['  package main', 'func main() {', '}']);
  assert.equal(miniLines(Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n')).length, 10);
  assert.ok(miniLines('x'.repeat(5000)).join('').length <= 600);
  assert.deepEqual(miniLines(''), []);
  assert.deepEqual(miniLines(null), []);
});

test('miniTokens: tints comments, strings, numbers and keywords and never loses text', () => {
  const cls = (line) => miniTokens(line).filter((t) => t.cls).map((t) => [t.text, t.cls]);
  assert.deepEqual(cls('def parse(x):  # the total'), [['def', 'tk-k'], ['# the total', 'tk-c']]);
  assert.deepEqual(cls('const a = "hi // there"; // note'), [['const', 'tk-k'], ['"hi // there"', 'tk-s'], ['// note', 'tk-c']]);
  assert.deepEqual(cls('return 42'), [['return', 'tk-k'], ['42', 'tk-n']]);
  assert.deepEqual(cls('important = classy'), []);
  for (const l of ['', "it's unterminated \"string", 'color: #ff8800;', 'a -- b', '/* open', '"esc \\" q" + 1.5e3', '<!-- c -->']) {
    assert.equal(miniTokens(l).map((t) => t.text).join(''), l);
  }
});
