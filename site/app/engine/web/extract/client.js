// ExtractClient: runs in the leader; owns 1-2 extract workers with a watchdog (docs/SPEC.md §6.7).
// stub->P08: created by P00 with the exact exports of docs/SPEC.md; ownership transfers to P08 in wave 1.
import { notImplemented } from '../../contract.js';

/**
 * @param {{spawnWorker:Function, count:number, limits:object}} opts
 * @returns {{extract(file, info):Promise<object>, renderThumb(file, info, size):Promise<{mime, bytes}|null>,
 *   renderPage(file, info, page, width):Promise<{mime, bytes}|null>, decodeImage(file, info, maxSide):Promise<ImageBitmap|null>,
 *   imageSize(file, info):Promise<{width, height}|null>, close():void}}
 */
export function createExtractClient({ spawnWorker, count, limits } = {}) {
  return {
    async extract(file, info) { throw notImplemented('extract'); },
    async renderThumb(file, info, size) { throw notImplemented('renderThumb'); },
    async renderPage(file, info, page, width) { throw notImplemented('renderPage'); },
    async decodeImage(file, info, maxSide) { throw notImplemented('decodeImage'); },
    async imageSize(file, info) { throw notImplemented('imageSize'); },
    close() {},
  };
}
