// worker.js (P08) - the extract worker (docs/SPEC.md §10.2): a module worker started by client.js through
// spawnWorker (blob bootstrap, so the page CSP applies inside it). Formats, metadata, image decode, thumbnails and
// PDF page renders all run here, never in the leader or the page. Wire format: engine/rpc.js (§10.3).
import { createRpc } from '../../rpc.js';
import { createHandlers } from './handlers.js';

createRpc(self, createHandlers());
