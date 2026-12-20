// Fake MlClient (§6.7 shape) for P07 specs: no models.
export function createMlClient() {
  return {
    async ocr() { return { text: '', lines: [] }; }, async labels() { return []; },
    async transcribe() { return { text: '', segments: [], language: 'en' }; }, async videoText() { return { frames: [] }; },
    async frameAt() { return null; }, listModels() { return []; }, async downloadModels() {}, async cancelDownload() {},
    async removeModel() {}, isReady() { return false; }, on() { return () => {}; }, close() {},
  };
}
