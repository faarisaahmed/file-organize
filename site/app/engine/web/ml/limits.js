// Constants the browser ML code needs at module load (docs/SPEC.md §6.10.1). Owner: P09.
// Stage modules are plain ES modules imported by stages/index.js before any shared JSON is loaded (and in Node
// tests), so the values are mirrored here; tests/web/ml/limits.spec.mjs fails if they drift from
// site/app/shared/constants.json.
export const K = Object.freeze({
  limits: Object.freeze({
    ocrMinPixels: 40000, ocrMaxPagesPerPdf: 200, speechMaxSecWeb: 7200, videoTextMaxSecWeb: 1200,
    videoMaxSamples: 1800, videoMaxOcr: 600, webAudioMaxSec: 1200, webImageMaxPixels: 100000000,
  }),
  timeouts: Object.freeze({ ocrSecWeb: 60, labelsSec: 30, mediaBaseSec: 120, mediaPerSecWeb: 4.0 }),
  priorities: Object.freeze({ user: 0, ocrScreens: 2, hashLabels: 3, ocrPhotos: 4, speech: 5, video: 6 }),
  stageVersions: Object.freeze({ ocr: 1, labels: 1, video: 1, speech: 1 }),
  labels: Object.freeze({ minIndexConfidence: 0.3, maxPerFile: 8 }),
  web: Object.freeze({ speechIdleKillSec: 300 }),
});

/** §7.5 duration-scaled budget for speech/video in the browser, in ms. */
export function mediaTimeoutMs(duration) {
  const d = Number(duration);
  return Math.round((K.timeouts.mediaBaseSec + (Number.isFinite(d) && d > 0 ? d : 0) * K.timeouts.mediaPerSecWeb) * 1000);
}
