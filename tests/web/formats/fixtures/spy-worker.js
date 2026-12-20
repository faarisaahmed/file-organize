// Test-only extract worker: the real handlers, with createImageBitmap counted (every decode in this worker goes
// through it). imageSize() of a file named "__spy__" answers {width: decodes so far, height: limits.webImageMaxPixels
// in effect}, so a spec can prove that the pixel guard refused an image BEFORE any decoder saw it, and that the
// client's limits reached the worker.
import { createRpc } from '../engine/rpc.js';
import { createHandlers } from '../engine/web/extract/handlers.js';

let decodes = 0;
const real = self.createImageBitmap.bind(self);
self.createImageBitmap = (...args) => { decodes++; return real(...args); };

const h = createHandlers();
const realSize = h.imageSize;
h.imageSize = async (params, meta) => {
  const [file] = params;
  if (file && file.name === '__spy__') return { width: decodes, height: (await h.limits([])).webImageMaxPixels };
  return realSize(params, meta);
};
createRpc(self, h);
