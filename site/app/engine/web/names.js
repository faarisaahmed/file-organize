// Finding an entry of a directory handle by the name the index stores (docs/SPEC.md §7.6, §10.5). Owner: P13.
//
// The walk stores every name in NFC (fs.js), like the Mac. APFS and HFS+ find a file by either normalisation, but
// file systems that compare names byte for byte do not: OPFS, Linux (ext4, btrfs), many network shares. There a
// file named in NFD ("Cafe\u0301 menu.docx", as macOS writes decomposed names) was listed, indexed, and then every read
// failed with NotFoundError (P13 e2e, OPFS-backed fixture folder). childHandle() tries the stored name first and only
// then lists the directory for the entry whose NFC form matches.
const ASCII = /^[\x00-\x7f]*$/;

/**
 * @param {FileSystemDirectoryHandle} dir
 * @param {string} name   as stored (NFC)
 * @param {'file'|'directory'} kind
 * @param {{create?:boolean}} [opts]  with create, no fallback (a new entry is made under `name`)
 */
export async function childHandle(dir, name, kind = 'file', opts) {
  try {
    return kind === 'directory' ? await dir.getDirectoryHandle(name, opts) : await dir.getFileHandle(name, opts);
  } catch (e) {
    if (!e || e.name !== 'NotFoundError' || (opts && opts.create) || ASCII.test(name)) throw e;
    const want = String(name).normalize('NFC');
    for await (const [n, h] of dir.entries()) {
      if (h.kind === kind && n !== name && n.normalize('NFC') === want) return h;
    }
    throw e;
  }
}
