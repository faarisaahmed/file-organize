// In-memory File System Access fake for the P10 Node specs (docs/SPEC.md §11.7). Owner: P10.
//
// Models what the organizer relies on: directory/file handles with getDirectoryHandle/getFileHandle({create}),
// removeEntry({recursive}), entries()/keys(), isSameEntry, queryPermission/requestPermission, File snapshots with
// size + lastModified, createWritable(), and FileSystemFileHandle.move(dir?, name) that keeps lastModified.
// Options: caseInsensitive (APFS default: true), moveOverwrites (R2: move() replaces an existing destination),
// noMove (no FileSystemFileHandle.move), perm {read, readwrite}. Hooks: beforeMove(srcPath, dstPath) runs inside
// move() before it changes anything (tests use it to check the journal and to inject races); onGetFile(path) runs in
// getFile() and may throw (unreadable / locked files); beforeWrite(path) is awaited in createWritable().close()
// before the bytes land (tests hold a write open with it). `log` records every mutation in order:
// {op: 'write'|'move'|'remove'|'mkdir', path, to?}.
// `windows: {prefix}` acts like Chromium on a Windows disk (measured, tests/windows/facts.spec.mjs): names Windows refuses
// throw TypeError, nothing can be made at a path of more than 259 characters (prefix: length of the folder path the page
// never sees), and a file whose path is in `openElsewhere` cannot be moved (InvalidStateError).
const enc = new TextEncoder();
const keyOf = (fs, name) => (fs.caseInsensitive ? String(name).normalize('NFC').toLowerCase() : String(name));
const err = (name, msg) => new DOMException(msg || name, name);

export class FakeFs {
  constructor({ caseInsensitive = true, moveOverwrites = false, noMove = false, clock = 1700000000000, windows = null } = {}) {
    this.caseInsensitive = caseInsensitive;
    this.moveOverwrites = moveOverwrites;
    this.noMove = noMove;
    this.clock = clock;
    this.perm = { read: 'granted', readwrite: 'granted' };
    this.log = [];
    this.beforeMove = null;
    this.onGetFile = null;
    this.beforeWrite = null;
    this.windows = windows;
    this.openElsewhere = new Set();
    this.top = { type: 'dir', name: '', children: new Map(), parent: null };
  }

  /** Would Windows (and Chromium on it) take this name here? */
  check(dirNode, name, { creating = false, dir = false } = {}) {
    if (!this.windows) return;
    if (/[<>:"/\\|?*\x00-\x1f]|^ |[. ]$|\.(lnk|url|scf)$/i.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) {
      throw new TypeError('Name is not allowed.');
    }
    if (creating && this.windows.prefix + 1 + `${this.pathOf(dirNode)}/${name}`.split('/').slice(1).join('/').length > (dir ? 247 : 259)) throw err('NotFoundError');
  }

  tick() { this.clock += 1000; return this.clock; }

  // ---------------------------------------------------------------- node-level helpers (the "disk")
  _walk(rel, { create = false } = {}) {
    let n = this.top;
    for (const p of String(rel).split('/').filter(Boolean)) {
      let c = n.children.get(keyOf(this, p));
      if (!c) {
        if (!create) return null;
        c = { type: 'dir', name: p, children: new Map(), parent: n };
        n.children.set(keyOf(this, p), c);
      }
      if (c.type !== 'dir') return null;
      n = c;
    }
    return n;
  }

  node(rel) {
    const parts = String(rel).split('/').filter(Boolean);
    const dir = this._walk(parts.slice(0, -1).join('/'));
    return dir ? dir.children.get(keyOf(this, parts[parts.length - 1])) || null : null;
  }

  /** Write a file on the "disk" (not logged): body string|Uint8Array, lastModified ms (default: clock tick). */
  write(rel, body, { lastModified } = {}) {
    const parts = String(rel).split('/').filter(Boolean);
    const dir = this._walk(parts.slice(0, -1).join('/'), { create: true });
    const name = parts[parts.length - 1];
    const bytes = typeof body === 'string' ? enc.encode(body) : body;
    const old = dir.children.get(keyOf(this, name));
    const node = old && old.type === 'file' ? old : { type: 'file', name, parent: dir };
    node.bytes = bytes;
    node.lastModified = lastModified ?? this.tick();
    dir.children.set(keyOf(this, name), node);
    return node;
  }

  read(rel) { const n = this.node(rel); return n && n.type === 'file' ? new TextDecoder().decode(n.bytes) : null; }
  exists(rel) { return Boolean(this.node(rel)); }

  /** Real name (with case) of the entry at rel, or null. */
  nameAt(rel) { const n = this.node(rel); return n ? n.name : null; }

  /** {relPath: content} of every file under rel (default: everything). */
  files(rel = '') {
    const out = {};
    const start = rel ? this._walk(rel) : this.top;
    const rec = (n, prefix) => {
      for (const c of n.children.values()) {
        const p = prefix ? `${prefix}/${c.name}` : c.name;
        if (c.type === 'dir') rec(c, p); else out[p] = new TextDecoder().decode(c.bytes);
      }
    };
    if (start) rec(start, rel);
    return out;
  }

  /** Sorted multiset of file contents (the "no file lost, nothing overwritten" invariant). */
  contents(rel = '') { return Object.values(this.files(rel)).sort(); }

  pathOf(node) {
    const parts = [];
    for (let n = node; n && n.parent; n = n.parent) parts.unshift(n.name);
    return parts.join('/');
  }

  /** Directory handle of rel (created). */
  dir(rel = '') { return new FakeDirHandle(this, this._walk(rel, { create: true })); }
}

export class FakeDirHandle {
  constructor(fs, node) { this.fs = fs; this._node = node; this.kind = 'directory'; }
  get name() { return this._node.name; }

  async queryPermission({ mode = 'read' } = {}) { return this.fs.perm[mode]; }
  async requestPermission({ mode = 'read' } = {}) { return this.fs.perm[mode]; }
  async isSameEntry(o) { return Boolean(o && o._node === this._node); }

  _child(name) { return this._node.children.get(keyOf(this.fs, name)) || null; }
  _alive() { if (!this._node.parent && this._node !== this.fs.top) throw err('NotFoundError', 'directory removed'); }

  async getDirectoryHandle(name, opts = {}) {
    this._alive();
    this.fs.check(this._node, name, { creating: Boolean(opts.create) && !this._child(name), dir: true });
    let c = this._child(name);
    if (c && c.type !== 'dir') throw err('TypeMismatchError');
    if (!c) {
      if (!opts.create) throw err('NotFoundError', `no directory ${name}`);
      if (this.fs.perm.readwrite !== 'granted') throw err('NotAllowedError');
      c = { type: 'dir', name, children: new Map(), parent: this._node };
      this._node.children.set(keyOf(this.fs, name), c);
      this.fs.log.push({ op: 'mkdir', path: this.fs.pathOf(c) });
    }
    return new FakeDirHandle(this.fs, c);
  }

  async getFileHandle(name, opts = {}) {
    this._alive();
    this.fs.check(this._node, name, { creating: Boolean(opts.create) && !this._child(name) });
    let c = this._child(name);
    if (c && c.type !== 'file') throw err('TypeMismatchError');
    if (!c) {
      if (!opts.create) throw err('NotFoundError', `no file ${name}`);
      if (this.fs.perm.readwrite !== 'granted') throw err('NotAllowedError');
      c = { type: 'file', name, bytes: new Uint8Array(0), lastModified: this.fs.tick(), parent: this._node };
      this._node.children.set(keyOf(this.fs, name), c);
    }
    return new FakeFileHandle(this.fs, c);
  }

  async removeEntry(name, opts = {}) {
    const c = this._child(name);
    if (!c) throw err('NotFoundError');
    if (this.fs.perm.readwrite !== 'granted') throw err('NotAllowedError');
    if (c.type === 'dir' && c.children.size && !opts.recursive) throw err('InvalidModificationError');
    this.fs.log.push({ op: 'remove', path: this.fs.pathOf(c) });
    this._node.children.delete(keyOf(this.fs, name));
    c.parent = null;
  }

  async *entries() {
    for (const c of [...this._node.children.values()]) {
      yield [c.name, c.type === 'dir' ? new FakeDirHandle(this.fs, c) : new FakeFileHandle(this.fs, c)];
    }
  }
  async *keys() { for await (const [k] of this.entries()) yield k; }
  async *values() { for await (const [, v] of this.entries()) yield v; }
  [Symbol.asyncIterator]() { return this.entries(); }
}

export class FakeFileHandle {
  constructor(fs, node) {
    this.fs = fs; this._node = node; this.kind = 'file';
    if (fs.noMove) this.move = undefined;
  }
  get name() { return this._node.name; }
  async isSameEntry(o) { return Boolean(o && o._node === this._node); }
  async queryPermission({ mode = 'read' } = {}) { return this.fs.perm[mode]; }

  async getFile() {
    if (!this._node.parent) throw err('NotFoundError', 'file removed');
    if (this.fs.onGetFile) this.fs.onGetFile(this.fs.pathOf(this._node));
    return new File([this._node.bytes], this._node.name, { lastModified: this._node.lastModified });
  }

  async createWritable() {
    if (this.fs.perm.readwrite !== 'granted') throw err('NotAllowedError');
    const chunks = [];
    const node = this._node;
    const fs = this.fs;
    return {
      async write(data) { chunks.push(typeof data === 'string' ? enc.encode(data) : new Uint8Array(data)); },
      async close() {
        if (fs.beforeWrite) await fs.beforeWrite(fs.pathOf(node));
        const len = chunks.reduce((s, c) => s + c.length, 0);
        const out = new Uint8Array(len);
        let off = 0;
        for (const c of chunks) { out.set(c, off); off += c.length; }
        node.bytes = out;
        node.lastModified = fs.tick();
        fs.log.push({ op: 'write', path: fs.pathOf(node) });
      },
      async abort() {},
    };
  }

  async move(a, b) {
    const fs = this.fs;
    if (fs.perm.readwrite !== 'granted') throw err('NotAllowedError');
    const node = this._node;
    if (!node.parent) throw err('NotFoundError', 'file removed');
    const dest = typeof a === 'string' ? node.parent : a._node;
    const name = typeof a === 'string' ? a : b;
    const from = fs.pathOf(node);
    const to = dest === fs.top ? name : `${fs.pathOf(dest)}/${name}`;
    fs.check(dest, name, { creating: true });
    if (fs.openElsewhere.has(from)) throw err('InvalidStateError');
    if (fs.beforeMove) await fs.beforeMove(from, to);
    const k = keyOf(fs, name);
    const existing = dest.children.get(k);
    if (existing && existing !== node) {
      if (!fs.moveOverwrites || existing.type !== 'file') throw err('InvalidModificationError', 'destination exists');
      existing.parent = null;
    }
    node.parent.children.delete(keyOf(fs, node.name));
    node.name = name;
    node.parent = dest;
    dest.children.set(k, node);
    if (fs.windows) node.lastModified = Date.now();        // measured: the browser marks a moved file as downloaded, which dates it now
    fs.log.push({ op: 'move', path: from, to });
  }
}
