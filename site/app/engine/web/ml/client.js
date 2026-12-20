// MlClient: runs in the leader; owns the ocr, ml, speech and video workers (docs/SPEC.md §6.7).
// stub->P09: created by P00 with the exact exports of docs/SPEC.md; ownership transfers to P09 in wave 1.
import { notImplemented } from '../../contract.js';

/**
 * @param {{spawnWorker:Function, host:object, modelUrl:Function, settings:object}} opts
 */
export function createMlClient({ spawnWorker, host, modelUrl, settings } = {}) {
  return {
    async ocr(image, opts) { throw notImplemented('ocr'); },
    async labels(image) { throw notImplemented('labels'); },
    async transcribe(file, info, opts) { throw notImplemented('transcribe'); },
    async videoText(file, info, opts) { throw notImplemented('videoText'); },
    async frameAt(file, info, t, width) { throw notImplemented('frameAt'); },
    listModels() { return []; },
    async downloadModels(ids, opts) { throw notImplemented('downloadModels'); },
    async cancelDownload(id) { throw notImplemented('cancelDownload'); },
    async removeModel(id) { throw notImplemented('removeModel'); },
    isReady(id) { return false; },
    on(type, fn) { return () => {}; },
    close() {},
  };
}
