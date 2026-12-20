// No framework, no build step, no network beyond this origin.
// Every /api call carries the CSRF header; media/SSE ride on the HttpOnly cookie.
const CSRF = document.querySelector('meta[name="sift-csrf"]').content;
const $ = (id) => document.getElementById(id);

// The bootstrap URL was /?t=<one-time nonce>; scrub it from the address bar/history.
if (location.search) history.replaceState(null, '', '/');

export async function api(path, { method = 'GET', body } = {}) {
  const r = await fetch(path, {
    method,
    headers: { 'X-Sift-Token': CSRF, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
    body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    credentials: 'same-origin',
  });
  if (!r.ok) throw new Error(`${path} -> ${r.status}`);
  return r.json();
}

let cspViolations = 0;
document.addEventListener('securitypolicyviolation', (e) => {
  cspViolations += 1; $('csp').textContent = cspViolations;
  window.__siftCsp = (window.__siftCsp || []).concat(`${e.violatedDirective} blocked=${e.blockedURI} at=${e.sourceFile || '-'}:${e.lineNumber || 0}`);
});

async function refresh() {
  const [st, files] = await Promise.all([api('/api/status'), api('/api/files')]);
  $('status').textContent = st.native_window ? 'native window' : 'browser'; $('status').classList.add('ok');
  $('count').textContent = st.files;
  const ul = $('files'); ul.replaceChildren();
  for (const f of files) {
    const li = document.createElement('li');
    const name = document.createElement('span'); name.className = 'name'; name.textContent = f.name;
    li.append(name);
    for (const [label, act] of [['Preview', 'quicklook'], ['Open', 'open'], ['Reveal', 'reveal']]) {
      const b = document.createElement('button'); b.textContent = label;
      b.addEventListener('click', () => api(`/api/${act}/${f.id}`, { method: 'POST' }));
      li.append(b);
    }
    if (f.type.startsWith('video/') || f.type.startsWith('audio/')) {
      const b = document.createElement('button'); b.textContent = 'Play';
      b.addEventListener('click', () => { $('player').src = `/media/${f.id}`; });
      li.append(b);
      if (!$('player').getAttribute('src')) $('player').src = `/media/${f.id}`;
    } else if (f.type.startsWith('image/') && !$('pic').getAttribute('src')) {
      $('pic').src = `/media/${f.id}`;
    }
    ul.append(li);
  }
  window.__siftReady = { files: files.length, native: st.native_window };
}

// Server-Sent Events: progress from the background indexer. EventSource reconnects by itself.
let n = 0, pending = false;
const es = new EventSource('/api/events');
const bump = () => { n += 1; $('sse').textContent = n; window.__siftSse = n; };
es.addEventListener('hello', bump);
es.addEventListener('progress', () => { bump(); if (!pending) { pending = true; setTimeout(() => { pending = false; refresh(); }, 300); } });
es.addEventListener('done', () => { bump(); refresh(); });
es.addEventListener('bye', () => es.close());

$('pick').addEventListener('click', async () => {
  const r = await api('/api/pick-folder', { method: 'POST' });
  if (r.access && !r.ok) $('dropped').textContent = `macOS blocked access to "${r.name}" (${r.access.state}). Allow it in System Settings > Privacy & Security > Files and Folders.`;
});

// Drag and drop. A web page never sees real paths. In the native window the
// Python side captures them from the drag pasteboard (see run_demo.py) and we
// only tell the server "a drop happened". In a plain browser the drop yields
// names only, so we point the user at the folder picker instead.
const drop = $('drop');
for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', async (e) => {
  e.preventDefault(); drop.classList.remove('over');
  const names = [...e.dataTransfer.files].map((f) => f.name);
  const r = await api('/api/dropped', { method: 'POST' });      // server drains natively captured paths
  window.__siftDrop = { names, server: r };
  $('dropped').textContent = r.ok
    ? `Added ${r.count} dropped item(s).`
    : `Dropped ${names.length} item(s), but a browser cannot see where they live. Use "Add folder" instead.`;
});
// a drop anywhere else must not navigate the window to the file
for (const ev of ['dragover', 'drop']) window.addEventListener(ev, (e) => e.preventDefault());

refresh().catch((e) => { $('status').textContent = String(e); });
