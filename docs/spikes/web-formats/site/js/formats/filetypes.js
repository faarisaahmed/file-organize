// filetypes.js - the kind taxonomy, extension -> kind table, MIME types and magic-byte signatures.  Pure data.
// The extension lists are the SAME ones the Mac engine spike uses (formats/sift_detect.py _EXT_KIND_SRC) so both apps
// file things under the same kind.  `node tools/dump_filetypes.mjs` writes this as shared/filetypes.json for the Python side.

export const KINDS = ['document', 'spreadsheet', 'presentation', 'pdf', 'image', 'video', 'audio', 'code', 'text', 'data',
  'archive', 'ebook', 'email', 'font', 'design', 'app', 'folder', 'other'];

const SRC = {
  document: 'doc docx docm dot dotx rtf rtfd odt ott pages wpd wps abw sxw hwp hwpx webarchive mht mhtml html htm xhtml xps oxps ps eps tex gdoc pub',
  spreadsheet: 'xls xlsx xlsm xlsb xlt xltx ods ots numbers csv tsv tab gsheet sxc dif slk',
  presentation: 'ppt pptx pptm pps ppsx pot potx odp otp key gslides sxi',
  pdf: 'pdf',
  image: 'jpg jpeg jpe jfif png gif bmp tif tiff webp heic heif avif jxl ico icns svg svgz psb tga pcx ppm pgm pbm exr hdr dds jp2 j2k cr2 cr3 nef nrw arw srf sr2 dng raf orf rw2 pef srw x3f raw 3fr erf kdc mos mrw qoi',
  video: 'mp4 m4v mov avi mkv webm wmv flv f4v mpg mpeg m2v 3gp 3g2 mts m2ts vob ogv mxf asf rm rmvb divx dv',
  audio: 'mp3 m4a m4b m4r aac wav wave aif aiff aifc flac ogg oga opus wma amr ape wv mka mid midi caf au ra dsf mpc tta ac3 dts spx weba',
  ebook: 'epub mobi azw azw3 kfx fb2 lit lrf djvu djv cbz cbr cb7 ibooks',
  email: 'eml emlx msg mbox mbx pst ost olm',
  font: 'ttf otf ttc otc woff woff2 eot pfb pfm afm dfont fon',
  design: 'psd ai sketch fig xd indd idml afdesign afphoto afpub xcf kra cdr dwg dxf blend obj stl fbx gltf glb 3mf skp step stp iges igs f3d 3ds dae usdz usd usda usdc procreate clip pxm pxd svgz drawio vsd vsdx graffle excalidraw',
  archive: 'zip tar gz tgz bz2 tbz tbz2 xz txz zst tzst lz lz4 lzma z 7z rar jar war ear cab iso img dmg sparseimage sparsebundle cpio ar deb rpm xar whl egg nupkg vsix crx xpi apkg aar lzh lha arj ace br sit sitx',
  app: 'app exe msi dll so dylib a o bin com apk ipa pkg mpkg appimage class dex pyc pyo wasm sys ko elf out framework kext bundle plugin prefpane saver qlgenerator mdimporter xpc appex',
  data: 'json jsonl ndjson geojson yaml yml toml xml plist ini cfg conf properties env sqlite sqlite3 db db3 mdb accdb parquet feather arrow avro orc h5 hdf5 hdf npy npz pkl pickle mat sav dta rds rdata nc bson msgpack vcf vcard ics ical kml kmz gpx lock sql dump bak log har dat rec dbf fits xsd dtd',
  text: 'txt text md markdown mdown mkd rst adoc asciidoc org nfo readme me 1st srt vtt ass ssa sub lrc bib log out err rmd qmd textile wiki',
};
export const EXT_KIND = {};
for (const [kind, list] of Object.entries(SRC)) for (const e of list.split(' ')) EXT_KIND['.' + e] ??= kind;
Object.assign(EXT_KIND, { '.log': 'text', '.sql': 'code', '.svg': 'image', '.tex': 'code', '.vcf': 'data', '.ts': 'code', '.obj': 'design', '.key': 'presentation', '.numbers': 'spreadsheet', '.pages': 'document' });

/** compound extensions, tried before the last-dot extension */
export const COMPOUND_EXTS = ['.tar.gz', '.tar.bz2', '.tar.xz', '.tar.zst', '.tar.lz', '.tar.lz4', '.tar.z', '.user.js', '.d.ts'];

/** extension -> MIME for what the browser will not tell us (File.type is empty for most of these) */
export const EXT_MIME = {
  '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword', '.xls': 'application/vnd.ms-excel', '.ppt': 'application/vnd.ms-powerpoint', '.rtf': 'application/rtf',
  '.odt': 'application/vnd.oasis.opendocument.text', '.ods': 'application/vnd.oasis.opendocument.spreadsheet', '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.pages': 'application/x-iwork-pages-sffpages', '.numbers': 'application/x-iwork-numbers-sffnumbers', '.key': 'application/x-iwork-keynote-sffkey',
  '.epub': 'application/epub+zip', '.html': 'text/html', '.htm': 'text/html', '.md': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
  '.json': 'application/json', '.yaml': 'application/yaml', '.yml': 'application/yaml', '.toml': 'application/toml', '.xml': 'application/xml', '.ipynb': 'application/x-ipynb+json',
  '.eml': 'message/rfc822', '.mbox': 'application/mbox', '.srt': 'application/x-subrip', '.vtt': 'text/vtt', '.svg': 'image/svg+xml',
  '.zip': 'application/zip', '.tar': 'application/x-tar', '.gz': 'application/gzip', '.tgz': 'application/gzip', '.tar.gz': 'application/gzip', '.7z': 'application/x-7z-compressed', '.rar': 'application/vnd.rar',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.heic': 'image/heic', '.heif': 'image/heif',
  '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.ico': 'image/x-icon', '.psd': 'image/vnd.adobe.photoshop',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/opus', '.aiff': 'audio/aiff', '.aif': 'audio/aiff',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2', '.sqlite': 'application/vnd.sqlite3', '.wasm': 'application/wasm',
};

// Magic signatures: [offset, hex, mime, kind, ext].  First match wins; containers (zip / ole / riff / ftyp / ebml / ogg) are refined in detect.js.
export const MAGIC = [
  [0, '25504446', 'application/pdf', 'pdf', '.pdf'],
  [0, '504b0304', 'application/zip', 'archive', '.zip'], [0, '504b0506', 'application/zip', 'archive', '.zip'], [0, '504b0708', 'application/zip', 'archive', '.zip'],
  [0, 'd0cf11e0a1b11ae1', 'application/x-ole-storage', 'other', ''],
  [0, '89504e470d0a1a0a', 'image/png', 'image', '.png'], [0, 'ffd8ff', 'image/jpeg', 'image', '.jpg'], [0, '474946383761', 'image/gif', 'image', '.gif'], [0, '474946383961', 'image/gif', 'image', '.gif'],
  [0, '49492a00', 'image/tiff', 'image', '.tiff'], [0, '4d4d002a', 'image/tiff', 'image', '.tiff'], [0, '00000100', 'image/x-icon', 'image', '.ico'], [0, '38425053', 'image/vnd.adobe.photoshop', 'design', '.psd'],
  [0, 'ff0a', 'image/jxl', 'image', '.jxl'], [0, '0000000c4a584c200d0a870a', 'image/jxl', 'image', '.jxl'], [0, '69636e73', 'image/icns', 'image', '.icns'], [0, '716f6966', 'image/qoi', 'image', '.qoi'],
  [0, '494433', 'audio/mpeg', 'audio', '.mp3'], [0, 'fffb', 'audio/mpeg', 'audio', '.mp3'], [0, 'fff3', 'audio/mpeg', 'audio', '.mp3'], [0, 'fff2', 'audio/mpeg', 'audio', '.mp3'],
  [0, '664c6143', 'audio/flac', 'audio', '.flac'], [0, '4d546864', 'audio/midi', 'audio', '.mid'], [0, '2321414d52', 'audio/amr', 'audio', '.amr'], [0, '63616666', 'audio/x-caf', 'audio', '.caf'],
  [0, '4f676753', 'application/ogg', 'audio', '.ogg'], [0, '1a45dfa3', 'video/x-matroska', 'video', '.mkv'],
  [0, '3026b2758e66cf11', 'video/x-ms-asf', 'video', '.asf'], [0, '464c5601', 'video/x-flv', 'video', '.flv'], [0, '000001ba', 'video/mpeg', 'video', '.mpg'], [0, '000001b3', 'video/mpeg', 'video', '.mpg'],
  [0, '1f8b', 'application/gzip', 'archive', '.gz'], [0, '425a68', 'application/x-bzip2', 'archive', '.bz2'], [0, 'fd377a585a00', 'application/x-xz', 'archive', '.xz'], [0, '28b52ffd', 'application/zstd', 'archive', '.zst'],
  [0, '377abcaf271c', 'application/x-7z-compressed', 'archive', '.7z'], [0, '526172211a07', 'application/vnd.rar', 'archive', '.rar'], [257, '7573746172', 'application/x-tar', 'archive', '.tar'],
  [0, '4d534346', 'application/vnd.ms-cab-compressed', 'archive', '.cab'], [0, '78617221', 'application/x-xar', 'archive', '.xar'], [0, '213c617263683e0a', 'application/x-archive', 'archive', '.ar'],
  [0, 'edabeedb', 'application/x-rpm', 'archive', '.rpm'], [0, '04224d18', 'application/x-lz4', 'archive', '.lz4'],
  [0, '53514c69746520666f726d6174203300', 'application/vnd.sqlite3', 'data', '.sqlite'], [0, '62706c6973743030', 'application/x-bplist', 'data', '.plist'],
  [0, '50415231', 'application/vnd.apache.parquet', 'data', '.parquet'], [0, '894844460d0a1a0a', 'application/x-hdf5', 'data', '.h5'], [0, '934e554d5059', 'application/x-npy', 'data', '.npy'],
  [0, '0001000000', 'font/ttf', 'font', '.ttf'], [0, '4f54544f', 'font/otf', 'font', '.otf'], [0, '74746366', 'font/collection', 'font', '.ttc'], [0, '774f4646', 'font/woff', 'font', '.woff'], [0, '774f4632', 'font/woff2', 'font', '.woff2'],
  [0, 'cffaedfe', 'application/x-mach-binary', 'app', ''], [0, 'cefaedfe', 'application/x-mach-binary', 'app', ''], [0, 'feedfacf', 'application/x-mach-binary', 'app', ''], [0, 'feedface', 'application/x-mach-binary', 'app', ''],
  [0, '7f454c46', 'application/x-elf', 'app', ''], [0, '0061736d', 'application/wasm', 'app', '.wasm'], [0, '6465780a', 'application/x-dex', 'app', '.dex'],
  [0, '7b5c727466', 'application/rtf', 'document', '.rtf'], [0, '25215053', 'application/postscript', 'document', '.ps'],
  [0, '41542654464f524d', 'image/vnd.djvu', 'ebook', '.djvu'], [60, '424f4f4b4d4f4249', 'application/x-mobipocket-ebook', 'ebook', '.mobi'],
  [0, '67696d7020786366', 'image/x-xcf', 'design', '.xcf'], [0, '676c5446', 'model/gltf-binary', 'design', '.glb'], [0, '424c454e444552', 'application/x-blender', 'design', '.blend'], [0, '41433130', 'image/vnd.dwg', 'design', '.dwg'],
];
