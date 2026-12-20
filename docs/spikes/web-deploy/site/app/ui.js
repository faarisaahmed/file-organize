// The one UI. It knows the Engine contract and nothing about which engine is behind it.
import { createEngine } from './engine/index.js';
import { applyCapabilities } from './engine/contract.js';

const $ = (id) => document.getElementById(id);

export async function startUi({ cfg, sw, t0, offerUpdate }) {
const qs = new URLSearchParams(location.search);
let engine, currentJob = null, shown = [];

// ---- update banner: shown as soon as a verified new version is waiting
const showUpdate = (apply) => {
  $('update-banner').hidden = false;
  $('update-now').onclick = () => { $('update-now').disabled = true; apply(); };   // -> controllerchange -> reload in every tab
};
globalThis.__siftShowUpdate = showUpdate;
if (offerUpdate) showUpdate(offerUpdate);

try {
  engine = await createEngine(cfg);
} catch (err) {
  $('splash').textContent = 'Sift could not start: ' + err.message;
  throw err;
}
const caps = engine.capabilities;

// ---- render
applyCapabilities(document, caps);
$('engine-kind').textContent = engine.kind;
$('status').textContent = [
  sw.version ? `v${sw.version}` : null,
  caps.offline ? 'offline-ready' : null,
  caps.threads ? 'threads' : 'single-thread',
].filter(Boolean).join(' · ');
$('splash').hidden = true;
$('app').hidden = false;

// ---- sources
$('file-input').addEventListener('change', async (ev) => {
  await engine.addFiles([...ev.target.files]);
  ev.target.value = '';
});
$('add-folder').addEventListener('click', async () => { await engine.addFolder(); });

// ---- long job with progress + cancel (identical code path for both engines)
engine.on('job', (j) => {
  if (!currentJob || j.id !== currentJob) return;
  const running = j.state === 'running';
  $('index-progress').hidden = $('index-cancel').hidden = !running;
  $('index-progress').max = Math.max(j.total, 1);
  $('index-progress').value = j.done;
  $('index-label').textContent = running ? `${j.done}/${j.total} ${j.label || ''}` : `${j.state} (${j.done}/${j.total})`;
  $('index-label').dataset.state = j.state;
  if (!running) { currentJob = null; $('index-start').disabled = false; search(); }
});
$('index-start').addEventListener('click', async () => {
  $('index-start').disabled = true;
  $('index-label').dataset.state = 'starting';
  const delayMs = Number(qs.get('delay') || 0);                       // test hook: slow the toy job down
  const job = await engine.startJob('index', { delayMs });
  currentJob = job.jobId;
});
$('index-cancel').addEventListener('click', () => currentJob && engine.cancelJob(currentJob));

// ---- search
let searchSeq = 0;
async function search() {
  const seq = ++searchSeq;
  const { hits, total } = await engine.search($('q').value);
  if (seq !== searchSeq) return;                                      // a newer keystroke won
  for (const s of shown) s.release();                                 // free object URLs of the previous page
  shown = [];
  const ul = $('results');
  ul.replaceChildren();
  ul.dataset.total = total;
  for (const h of hits) {
    const li = document.createElement('li');
    const img = document.createElement('img');
    const name = Object.assign(document.createElement('span'), { className: 'name', textContent: h.name + (h.lang ? ` (${h.lang})` : '') });
    li.append(img, name);
    if (caps.revealInFileManager) {
      const b = Object.assign(document.createElement('button'), { textContent: 'Reveal in Finder', className: 'reveal' });
      b.onclick = () => engine.reveal(h.id);
      li.append(b);
    }
    ul.append(li);
    engine.thumbnail(h.id, { size: 96 }).then((ref) => { shown.push(ref); img.src = ref.url; });
  }
}
$('q').addEventListener('input', search);

// ---- hooks for the Playwright tests (harmless in production)
globalThis.__sift = { engine, cfg, sw, startupMs: Math.round(performance.now() - t0), readyAt: Date.now() };
document.documentElement.dataset.ready = '1';
}
