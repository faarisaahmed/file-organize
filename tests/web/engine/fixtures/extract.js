// Fake ExtractClient (§6.7 shape) for P07 specs: renderThumb returns a 1x1 PNG.
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
export function createExtractClient() {
  let thumbs = 0;
  return {
    async extract() { return { text: '' }; },
    async renderThumb(file, info, size) { thumbs++; globalThis.__thumbs = thumbs; return { mime: 'image/png', bytes: PNG.slice() }; },
    async renderPage(file, info, page, width) { return { mime: 'image/png', bytes: PNG.slice() }; },
    async decodeImage() { return null; },
    async imageSize() { return { width: 1, height: 1 }; },
    close() {},
  };
}
