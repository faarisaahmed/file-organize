// Test-only extract worker: the real handlers, except that extract() of a file named "hang.txt" spins forever
// (a parser stuck in a loop: only terminate() stops it) and "crash.txt" kills the worker with an uncaught error.
import { createRpc } from '../engine/rpc.js';
import { createHandlers } from '../engine/web/extract/handlers.js';

const h = createHandlers();
const real = h.extract;
h.extract = async (params, meta) => {
  const [file] = params;
  if (file && file.name === 'hang.txt') { for (;;) { /* stuck */ } }
  if (file && file.name === 'crash.txt') { setTimeout(() => { throw new Error('boom'); }); return new Promise(() => {}); }
  return real(params, meta);
};
createRpc(self, h);
