// core/categories.js: a picture with an EXIF camera is a photo, never a screenshot, whatever an image model's labels
// say (found by the P13 browser end-to-end test: MobileCLIP labels the router-sticker photo IMG_4821.jpg 'screenshot'
// at 0.65, which turned its OCR hit into "Text in a screenshot"). Mirror of mac/sift/core/categories.py compute_cats.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { computeCats, BITS } from '../../../site/app/engine/core/categories.js';

const constants = JSON.parse(readFileSync(new URL('../../../site/app/shared/constants.json', import.meta.url), 'utf8'));
const shared = { constants };
const photo = { kind: 'image', ext: 'jpg', name: 'IMG_4821.jpg', width: 1600, height: 1000, camera: 'Apple iPhone 12', taken_at: 1709460672 };
const label = [{ label: 'screenshot', confidence: 0.65 }];

test('a camera photo labelled "screenshot" stays a photo', () => {
  const cats = computeCats(photo, label, { ocr_len: 49 }, shared);
  assert.equal(cats & BITS.screenshot, 0);
  assert.equal(cats & BITS.photo, BITS.photo);
});

test('without a camera the screenshot label still counts', () => {
  const cats = computeCats({ ...photo, ext: 'jpg', camera: null, taken_at: null, name: 'image.jpg' }, label, {}, shared);
  assert.equal(cats & BITS.screenshot, BITS.screenshot);
});

test('a screenshot name wins over the camera rule', () => {
  const cats = computeCats({ ...photo, name: 'Screenshot 2024-05-01 at 10.00.00.png', ext: 'png' }, [], {}, shared);
  assert.equal(cats & BITS.screenshot, BITS.screenshot);
});
