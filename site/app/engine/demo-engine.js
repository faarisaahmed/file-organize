// DemoEngine: the §6.2 engine interface over a built-in SAMPLE library (docs/SPEC.md §6; docs/progress/PREVIEW.md).
// Owner: PREVIEW (interim preview deploy).
//
// Selected by engine/index.js when the page URL has ?demo or #demo. Nothing here touches the user's computer: no
// folder pickers, no storage, no network. The library is ~55 made-up files with badly chosen names (IMG_4821.jpg,
// Untitled 3.docx, recording.m4a, final_v2.py…) whose smart titles, text in photos, words said in recordings,
// on-screen text in videos, code symbols, tags and labels make them findable. Search is a small in-memory matcher
// (AND of words, phrases, -exclusions, field prefixes, the common filters of §8.1) with why-it-matched snippets.
// Thumbnails, page renders and video frames are SVG drawings generated from the sample text, so the OCR boxes and
// on-screen text line up with what is drawn. Adapted from FakeEngine in tests/web/lib.mjs (P00).
import { SiftError, ERR } from './contract.js';
import { parsePeriod, bucket as dateBucket } from './core/dates.js';

const DAY = 86400;
const EVENT_TYPES = ['queue', 'library', 'roots', 'models', 'batch', 'notice', 'settings', 'storage', 'update', 'bye'];
const DEMO_UNSUPPORTED = ['pickDestination', 'droppedPaths', 'reveal', 'quickLook', 'emptySiftTrash'];
export const DEMO_BANNER_TEXT = 'Preview with sample files - nothing from your computer is used';

const GROUPS = {
  image: 'photos', video: 'videos', audio: 'audio', pdf: 'documents', document: 'documents', spreadsheet: 'documents',
  presentation: 'documents', text: 'documents', email: 'documents', ebook: 'documents', code: 'code',
  archive: 'archives', design: 'photos', other: 'other',
};
const GROUP_LABELS = { photos: 'Photos', videos: 'Videos', audio: 'Audio', documents: 'Documents', code: 'Code', archives: 'Archives', other: 'Other' };
const KIND_LABELS = { image: 'Images', video: 'Videos', audio: 'Audio', pdf: 'PDFs', document: 'Documents', spreadsheet: 'Spreadsheets',
  presentation: 'Presentations', text: 'Text', email: 'Email', ebook: 'Books', code: 'Code', archive: 'Archives', design: 'Designs', other: 'Other' };
const TYPE_ALIASES = {
  photo: 'g:photos', photos: 'g:photos', picture: 'g:photos', pictures: 'g:photos', image: 'k:image', images: 'k:image', img: 'k:image',
  video: 'g:videos', videos: 'g:videos', movie: 'g:videos', movies: 'g:videos', audio: 'g:audio', sound: 'g:audio', music: 'g:audio',
  doc: 'g:documents', docs: 'g:documents', document: 'g:documents', documents: 'g:documents', pdf: 'k:pdf', pdfs: 'k:pdf',
  spreadsheet: 'k:spreadsheet', spreadsheets: 'k:spreadsheet', sheet: 'k:spreadsheet', sheets: 'k:spreadsheet', excel: 'k:spreadsheet',
  presentation: 'k:presentation', presentations: 'k:presentation', slides: 'k:presentation', deck: 'k:presentation',
  text: 'k:text', email: 'k:email', emails: 'k:email', mail: 'k:email', ebook: 'k:ebook', book: 'k:ebook', books: 'k:ebook',
  code: 'g:code', source: 'g:code', archive: 'g:archives', archives: 'g:archives', zip: 'k:archive', design: 'k:design', designs: 'k:design',
};
const LANGS = {
  python: 'Python', typescript: 'TypeScript', javascript: 'JavaScript', go: 'Go', rust: 'Rust', swift: 'Swift', shell: 'Shell',
  sql: 'SQL', css: 'CSS', markdown: 'Markdown', html: 'HTML', json: 'JSON',
};
const LANG_ALIASES = { py: 'python', python3: 'python', ts: 'typescript', js: 'javascript', node: 'javascript', golang: 'go', rs: 'rust',
  sh: 'shell', bash: 'shell', zsh: 'shell', md: 'markdown', postgres: 'sql', postgresql: 'sql', sqlite: 'sql' };
const THUMB_KINDS = ['image', 'video', 'pdf', 'presentation', 'design'];
const FIELD_COLS = {
  name: ['name'], filename: ['name'], file: ['name'], title: ['title'], content: ['content'], body: ['content'], text: ['content', 'ocr'],
  ocr: ['ocr'], seen: ['ocr'], transcript: ['transcript'], said: ['transcript'], spoken: ['transcript'], heard: ['transcript'],
  path: ['path'], folder: ['path'], symbol: ['symbols'], sym: ['symbols'], def: ['symbols'], tags: ['tags'], looks: ['labels'], meta: ['meta'],
};
const SCOPE_OF = { name: 'name', filename: 'name', file: 'name', content: 'content', body: 'content', ocr: 'ocr', seen: 'ocr',
  said: 'transcript', transcript: 'transcript', spoken: 'transcript', heard: 'transcript', symbol: 'symbols', sym: 'symbols', def: 'symbols' };
const FILTER_KEYS = ['type', 'kind', 'ext', 'lang', 'language', 'tag', 'label', 'in', 'is', 'has', 'date', 'on', 'before', 'after', 'modified'];
const CAT_LABELS = { screenshot: 'Screenshots', photo: 'Photos', scan: 'Scans', receipt: 'Receipts', recording: 'Recordings',
  music: 'Music', 'screen-recording': 'Screen recordings' };
const STOP = new Set(['the', 'a', 'an', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'is', 'it', 'at', 'by', 'with']);

const cps = (s) => Array.from(s || '');
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
/** Case- and diacritics-folding that keeps one code point per code point, so offsets stay valid in the original. */
export const fold = (s) => cps(String(s || '')).map((ch) => {
  const d = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (cps(d).length === 1) return d;
  const l = ch.toLowerCase();
  return cps(l).length === 1 ? l : ch;
}).join('');

// =====================================================================================================================
// SAMPLE library. ago = days before now. Text sources:
//   content: string, or an array of page strings (pages → page segments)
//   ocr: array of lines (image/screenshot), drawn and boxed at `at` = [x, y, lineHeight, gap] (fractions of the image)
//   scan: array of pages, each an array of lines (scanned PDF: OCR with page + box)
//   speech: [[seconds, text], …] → transcript with t/tEnd segments
//   frames: [[seconds, text, 'top'|'mid'|'low'], …] → on-screen text of a video (ocr column with t + box)
// =====================================================================================================================
const SAMPLE = [
  // ---------------------------------------------------------------- photos & screenshots
  { rel: 'Pictures/2026/IMG_4821.jpg', kind: 'image', ext: 'jpg', size: 2871203, ago: 41, dims: [4032, 3024], junk: true,
    title: 'Guest Wi-Fi card on the fridge', camera: 'iPhone 15 Pro', gps: true, scene: 'card', cats: ['photo'],
    ocr: ['GUEST WI-FI', 'Network: Pelican-Guest', 'WiFi password: sunflower-2291', 'Please ask before streaming'], at: [0.24, 0.3, 0.052, 0.042],
    labels: [['text', 0.91], ['paper', 0.74]], tags: ['home'] },
  { rel: 'Desktop/Screenshot 2026-12-14 at 09.12.44.png', kind: 'image', ext: 'png', size: 512338, ago: 6, dims: [2880, 1800], junk: true,
    title: 'Screenshot: Error 507 — storage quota exceeded', scene: 'screen', cats: ['screenshot'],
    ocr: ['kestrel-staging · Deployments', 'Error 507: storage quota exceeded', 'Project kestrel-staging is using 10.2 GB of 10 GB', 'Delete old builds or upgrade your plan', 'Build 4821 failed at 09:12'], at: [0.08, 0.2, 0.06, 0.06],
    tags: ['work'] },
  { rel: 'Desktop/Screenshot 2026-11-28 at 21.40.03.png', kind: 'image', ext: 'png', size: 731002, ago: 22, dims: [2880, 1800], junk: true,
    title: 'Screenshot: Boarding pass GL 1351 Lisbon → London', scene: 'screen', cats: ['screenshot'],
    ocr: ['Gull Air · Boarding pass', 'GL 1351  Lisbon (LIS) → London (LGW)', 'Booking reference: QX7P2L', 'Seat 14C · Boarding 06:25 · Gate 22', 'Passenger: A. SILVA'], at: [0.08, 0.2, 0.06, 0.06],
    tags: ['travel'] },
  { rel: 'Desktop/Screen Shot 2025-06-03 at 18.20.01.png', kind: 'image', ext: 'png', size: 455120, ago: 565, dims: [2560, 1600], junk: true,
    title: 'Screenshot: Lemon olive oil cake recipe', scene: 'screen', cats: ['screenshot'],
    ocr: ['Lemon olive oil cake', '3 eggs · 200 g sugar · 2 lemons', '120 ml olive oil · 180 g flour', 'Bake 40 minutes at 180°C'], at: [0.08, 0.2, 0.065, 0.065],
    tags: ['recipes'] },
  { rel: 'Pictures/2026/IMG_5102.HEIC', kind: 'image', ext: 'heic', size: 2311840, ago: 124, dims: [4032, 3024], junk: true,
    title: 'Dog on the beach, Aug 18, 2026', camera: 'iPhone 15 Pro', gps: true, scene: 'beach-dog', cats: ['photo'],
    labels: [['dog', 0.95], ['beach', 0.86], ['sea', 0.7]], suggested: ['pets'], tags: ['holiday 2026'], fav: true },
  { rel: 'Pictures/2026/IMG_5103.HEIC', kind: 'image', ext: 'heic', size: 2201002, ago: 124, dims: [4032, 3024], junk: true,
    title: 'Sunset over the sea, Aug 18, 2026', camera: 'iPhone 15 Pro', gps: true, scene: 'sunset', cats: ['photo'],
    labels: [['sunset', 0.9], ['sea', 0.78]], tags: ['holiday 2026'] },
  { rel: 'Downloads/IMG_5102 copy.HEIC', kind: 'image', ext: 'heic', size: 2311840, ago: 110, dims: [4032, 3024], junk: true,
    title: 'Dog on the beach, Aug 18, 2026', scene: 'beach-dog', cats: ['photo'], labels: [['dog', 0.95], ['beach', 0.86]], dupOf: 'Pictures/2026/IMG_5102.HEIC' },
  { rel: 'Pictures/2026/IMG_5230.jpg', kind: 'image', ext: 'jpg', size: 3001221, ago: 120, dims: [3024, 4032], junk: true,
    title: 'Menu at Tasca do Mar', camera: 'iPhone 15 Pro', gps: true, scene: 'menu', cats: ['photo'],
    ocr: ['TASCA DO MAR', 'Grilled sardines  12.50', 'Octopus salad  9.00', 'Clams Bulhão Pato  14.00', 'Custard tart  2.00'], at: [0.2, 0.2, 0.05, 0.045],
    labels: [['menu', 0.82], ['text', 0.8]], tags: ['holiday 2026'] },
  { rel: 'Pictures/2025/IMG_0412.JPG', kind: 'image', ext: 'jpg', size: 1987001, ago: 380, dims: [4032, 3024], junk: true,
    title: 'Parking sign: Level P3, Row F, Bay 117', camera: 'iPhone 13', scene: 'sign', cats: ['photo'],
    ocr: ['LEVEL P3', 'ROW F · BAY 117', 'Pay at the machine before returning'], at: [0.3, 0.3, 0.1, 0.06], labels: [['sign', 0.77]] },
  { rel: 'Pictures/IMG_3377.JPG', kind: 'image', ext: 'jpg', size: 2456000, ago: 33, dims: [4032, 3024], junk: true,
    title: 'Whiteboard: Q1 roadmap', camera: 'iPhone 15 Pro', scene: 'whiteboard', cats: ['photo'],
    ocr: ['Q1 roadmap', '1. Offline search everywhere', '2. Speech in 12 languages', '3. Smart rename suggestions', 'Owner: Ana · review Jan 15'], at: [0.14, 0.18, 0.075, 0.055],
    labels: [['whiteboard', 0.88], ['text', 0.85]], tags: ['work'] },
  { rel: 'Pictures/IMG_6610.jpg', kind: 'image', ext: 'jpg', size: 1755230, ago: 9, dims: [3024, 4032], junk: true,
    title: 'Receipt — Café Pelicano, €7.90', camera: 'iPhone 15 Pro', scene: 'receipt', cats: ['photo', 'receipt'],
    ocr: ['CAFÉ PELICANO', 'Rua Augusta 41, Lisboa', '2 x Flat white  6.40', '1 x Pastel de nata  1.50', 'TOTAL EUR  7.90', 'VISA ****2291'], at: [0.28, 0.16, 0.045, 0.04],
    labels: [['receipt', 0.93]], tags: ['receipts'] },
  { rel: 'Pictures/2026/IMG_5398.jpg', kind: 'image', ext: 'jpg', size: 2650300, ago: 70, dims: [4032, 3024], junk: true,
    title: 'Mountain lake at Serra da Estrela', camera: 'iPhone 15 Pro', gps: true, scene: 'mountain', cats: ['photo'],
    labels: [['mountain', 0.89], ['lake', 0.81]] },
  { rel: 'Design/Untitled-1.psd', kind: 'design', ext: 'psd', size: 18874368, ago: 52, junk: true, title: 'Poster: Harbour Nights — live at the Lighthouse',
    scene: 'poster', ocr: ['HARBOUR NIGHTS', 'Pelican Brass · live at the Lighthouse', 'Friday 23 January · 21:00'], at: [0.12, 0.6, 0.07, 0.04] },

  // ---------------------------------------------------------------- documents
  { rel: 'Documents/Untitled 3.docx', kind: 'document', ext: 'docx', size: 24576, ago: 0.1, junk: true, title: 'Lease agreement — draft 2',
    content: 'Lease agreement — draft 2\nRua das Flores 12, 2º Esq., Lisboa\nLandlord: M. Costa · Tenant: A. Silva\nMonthly rent: €1,150, due on the 1st.\nThe deposit is two months of rent and is returned within 30 days.\nThe boiler is serviced every year by the landlord.', tags: ['home'] },
  { rel: 'Documents/Untitled document.docx', kind: 'document', ext: 'docx', size: 19870, ago: 14, junk: true, title: 'Cover letter — Product Designer, Harbour Studio',
    content: 'Dear Harbour Studio team,\nI am applying for the Product Designer role. For the last four years I have designed search and organisation tools that people use every day.\nI care about calm interfaces, honest privacy and fast feedback.\nKind regards,\nA. Silva', tags: ['work'] },
  { rel: 'Documents/Invoices/Invoice_March_2026.pdf', kind: 'pdf', ext: 'pdf', size: 88231, ago: 270,
    title: 'Invoice INV-2026-031 — Harbour Design Studio',
    content: ['Invoice INV-2026-031\nHarbour Design Studio\nBilled to: Pelican Logistics\nWebsite redesign, phase 2   €980.00\nHosting (12 months)   €260.00',
      'Total due €1,240.00 by 31 March 2026.\nPayment by bank transfer to the account on page 3.',
      'Bank details\nIBAN available on request.\nThank you for your business.'],
    tags: ['receipts', 'tax 2026'] },
  { rel: 'Documents/Scans/scan_0001.pdf', kind: 'pdf', ext: 'pdf', size: 1534112, ago: 300, junk: true, title: 'Signed lease — Rua das Flores 12', cats: ['scan'],
    scan: [['LEASE AGREEMENT', 'Rua das Flores 12, 2º Esq., Lisboa', 'Tenant: A. Silva', 'Monthly rent: €1,150'],
      ['The deposit is two months of rent.', 'Signed in Lisboa on 2 February 2026']], tags: ['home'] },
  { rel: 'Documents/Scans/scan_0002.pdf', kind: 'pdf', ext: 'pdf', size: 1101200, ago: 18, junk: true, title: 'Passport renewal appointment letter', cats: ['scan'],
    scan: [['PASSPORT RENEWAL', 'Appointment confirmed', 'Date: 14 March 2027 at 10:30', 'Bring: old passport, two photos, proof of address']] },
  { rel: 'Downloads/document(1).pdf', kind: 'pdf', ext: 'pdf', size: 210040, ago: 46, junk: true, title: 'Car insurance policy — renewal 2027',
    content: ['Motor insurance policy MP-77120\nVehicle: Renault Clio · AA-12-BC\nCover: comprehensive, windscreen included\nRenewal date: 3 February 2027', 'Excess: €250\nRoadside assistance: 24 hours, call 800 200 300'], tags: ['car'] },
  { rel: 'Downloads/download.pdf', kind: 'pdf', ext: 'pdf', size: 66120, ago: 12, junk: true, title: 'Electricity bill, November 2026 — €84.12',
    content: ['Electricity bill · November 2026\nCustomer 4410-221\nConsumption: 212 kWh\nAmount due: €84.12 by 28 December 2026'], tags: ['bills', 'home'] },
  { rel: 'Documents/doc_2026_04_11.pdf', kind: 'pdf', ext: 'pdf', size: 140210, ago: 253, junk: true, title: 'Vaccination record — Luna (dog)',
    content: ['Vaccination record\nPatient: Luna · Border collie · 3 years\nRabies vaccine given 11 April 2026\nNext rabies booster due April 2027\nVet: Clínica Veterinária do Rio'], tags: ['pets'] },
  { rel: 'Documents/Receipts/Receipt-Mercado-Azul-2026-12-01.pdf', kind: 'pdf', ext: 'pdf', size: 40960, ago: 19, title: 'Receipt — Mercado Azul, 1 Dec 2026',
    content: ['MERCADO AZUL\nBananas 1.29\nCoffee beans 8.99\nOlive oil 7.49\nTOTAL EUR 17.77\n01.12.2026 18:42'], tags: ['receipts', 'tax 2026'], cats: ['receipt'] },
  { rel: 'Documents/Budget 2026.xlsx', kind: 'spreadsheet', ext: 'xlsx', size: 18432, ago: 61,
    content: 'Budget 2026\nRent\t1150\nGroceries\t420\nElectricity\t85\nTransport\t90\nDog food and vet\t70\nTotal\t1815', tags: ['home'] },
  { rel: 'Documents/Tax/2025 tax summary.xlsx', kind: 'spreadsheet', ext: 'xlsx', size: 22011, ago: 230,
    content: 'Tax summary 2025\nIncome\t48200\nDeductible: health\t640\nDeductible: education\t310\nRefund expected\t412', tags: ['tax 2026'] },
  { rel: 'Documents/Work/Quarterly Review.pptx', kind: 'presentation', ext: 'pptx', size: 2097152, ago: 23,
    title: 'Quarterly Review Q4 2026', content: ['Quarterly Review Q4 2026', 'Revenue up 18%\nActive users 41,200', 'Pelican Logistics renewal signed', 'Next: staging migration in January'], tags: ['work'] },
  { rel: 'Documents/Work/final_FINAL_v3.pptx', kind: 'presentation', ext: 'pptx', size: 3311000, ago: 4, junk: true, title: 'Kestrel launch plan',
    content: ['Kestrel launch plan', 'Beta: 200 users from the waitlist\nLaunch week: 9 February', 'Risks: storage quota on staging, App Store review'], tags: ['work'], fav: true },
  { rel: 'Documents/Trip Notes.docx', kind: 'document', ext: 'docx', size: 24576, ago: 131, title: 'Trip Notes — Algarve',
    content: 'Trip Notes — Algarve\nBook the ferry to Ilha Deserta before 10:00.\nPack the snorkel, sunscreen and the blue towel.\nDinner at Tasca do Mar on Saturday.', tags: ['holiday 2026', 'travel'] },
  { rel: 'Mail/Re: lease renewal.eml', kind: 'email', ext: 'eml', size: 8120, ago: 2, title: 'Re: lease renewal',
    content: 'From: Ana Costa\nTo: A. Silva\nSubject: Re: lease renewal\nGood news: the landlord agreed to keep the rent at €1,150 for another year. He will send the new contract next week.', tags: ['home'] },
  { rel: 'Documents/Books/the-harbour-keeper.epub', kind: 'ebook', ext: 'epub', size: 412330, ago: 410, title: 'The Harbour Keeper',
    content: 'The Harbour Keeper\nChapter 1\nThe lighthouse had not been lit for forty years when Marta climbed its stairs with a lantern and a notebook.' },
  { rel: 'Desktop/Untitled.txt', kind: 'text', ext: 'txt', size: 52, ago: 3, junk: true, title: 'Remember the dentist on Tuesday',
    content: 'Remember the dentist on Tuesday at 9:30. Bring the insurance card.' },
  { rel: 'Documents/Notes/notes.md', kind: 'text', ext: 'md', size: 300, ago: 1, lang: 'markdown',
    content: '# Notes\n- call the landlord about the deposit\n- renew passport (appointment 14 March)\n- print the lighthouse photo\n- ask Ana for the guest wifi password' },

  // ---------------------------------------------------------------- audio
  { rel: 'Voice Memos/recording.m4a', kind: 'audio', ext: 'm4a', size: 2411724, ago: 1, duration: 162, junk: true,
    title: 'Voice memo: where the passport and keys are', cats: ['recording'],
    speech: [[0, 'Okay, quick note before I forget.'], [4.2, 'The spare keys are in the kitchen drawer under the takeaway menus.'],
      [38, 'The car insurance renewal is in February, the letter is in my downloads.'], [84, 'And the dentist moved to Tuesday at nine thirty.'],
      [125, 'Most important: the passport is in the blue drawer, and the renewal appointment is in March.'], [146, 'That is everything, talk later.']] },
  { rel: 'Voice Memos/New Recording 14.m4a', kind: 'audio', ext: 'm4a', size: 3110200, ago: 15, duration: 214, junk: true,
    title: 'Meeting with the landlord about the boiler', cats: ['recording'],
    speech: [[0, 'Recording the call with the landlord so I remember the details.'], [21, 'He says the boiler will be replaced before the end of January.'],
      [65, 'The deposit stays the same, two months of rent.'], [140, 'If anything breaks again, email him and copy Ana.']], tags: ['home'] },
  { rel: 'Voice Memos/audio_2026-09-30.m4a', kind: 'audio', ext: 'm4a', size: 1220300, ago: 81, duration: 74, junk: true,
    title: 'Idea: search photos by the text in them', cats: ['recording'],
    speech: [[0, 'App idea: search all my photos by the text that is in them.'], [12, 'Like finding the wifi password from a picture of the router.'],
      [40, 'And it should work offline, nothing uploaded.']] },
  { rel: 'Music/Pelican Brass/Harbour Nights.mp3', kind: 'audio', ext: 'mp3', size: 4718592, ago: 400, duration: 214, title: 'Harbour Nights — Pelican Brass',
    meta: 'Harbour Nights · Pelican Brass · Live at the Lighthouse (2024) · Jazz', cats: ['music'] },
  { rel: 'Music/Pelican Brass/Low Tide.mp3', kind: 'audio', ext: 'mp3', size: 5112000, ago: 400, duration: 251, title: 'Low Tide — Pelican Brass',
    meta: 'Low Tide · Pelican Brass · Live at the Lighthouse (2024) · Jazz', cats: ['music'] },
  { rel: 'Downloads/podcast_ep42.mp3', kind: 'audio', ext: 'mp3', size: 38110000, ago: 27, duration: 1830, junk: true,
    title: 'Podcast: The Slow Bread Show, episode 42', meta: 'The Slow Bread Show · Episode 42',
    speech: [[0, 'Welcome back to the Slow Bread Show.'], [95, 'Today: how to keep a sourdough starter alive while you are on holiday.'],
      [410, 'Feed it, put it in the fridge, and it will happily wait two weeks.'], [1220, 'Next week we bake focaccia with rosemary.']] },

  // ---------------------------------------------------------------- video
  { rel: 'Movies/Screen Recording 2026-12-01 at 10.14.22.mov', kind: 'video', ext: 'mov', size: 48234496, ago: 19, duration: 78, dims: [1920, 1080],
    title: 'Screen recording: staging deploy fails with quota exceeded', cats: ['screen-recording'], scene: 'screen-video',
    frames: [[3, 'kestrel-staging · Dashboard', 'top'], [22, 'Deploying build 4821…', 'mid'], [41, 'Error: storage quota exceeded', 'mid'], [63, 'Deleted 14 old builds · 3.1 GB freed', 'low'], [71, 'Deploy succeeded · build 4822', 'mid']],
    speech: [[1, 'So here is the staging dashboard.'], [20, 'I start the deploy of build forty eight twenty one.'], [40, 'And there it fails, storage quota exceeded.'], [60, 'After deleting the old builds it goes through.']], tags: ['work'] },
  { rel: 'Movies/IMG_5311.MOV', kind: 'video', ext: 'mov', size: 88201000, ago: 123, duration: 34, dims: [1920, 1080], junk: true,
    title: 'Luna learning to fetch on the beach', camera: 'iPhone 15 Pro', gps: true, scene: 'beach-dog', labels: [['dog', 0.92], ['beach', 0.8]],
    speech: [[2, 'Luna, fetch! Go on, fetch the ball!'], [14, 'Good girl, good girl Luna!'], [25, 'One more time.']], tags: ['holiday 2026', 'pets'] },
  { rel: 'Movies/video1.mp4', kind: 'video', ext: 'mp4', size: 152003000, ago: 58, duration: 412, dims: [1920, 1080], junk: true,
    title: 'Tutorial: replacing a bike chain', scene: 'workshop',
    frames: [[8, 'How to replace a bike chain', 'mid'], [95, 'Step 3: remove the quick link', 'low'], [230, 'Step 5: count 108 links', 'low']],
    speech: [[5, 'Today we are replacing the chain on a road bike.'], [90, 'Squeeze the quick link with the pliers to open it.'], [225, 'A new chain usually needs a hundred and eight links.']] },
  { rel: 'Movies/standup-demo.mov', kind: 'video', ext: 'mov', size: 15728640, ago: 5, duration: 42, dims: [1920, 1080], title: 'Standup demo: deploy the staging server',
    scene: 'screen-video', frames: [[12, 'Staging: OK', 'top'], [30, 'Build 4822 passed', 'low']],
    speech: [[2, 'Okay, next we deploy the staging server and check the dashboard.'], [5.5, 'Everything is green.']], tags: ['work'] },

  // ---------------------------------------------------------------- code
  { rel: 'Code/billing/final_v2.py', kind: 'code', ext: 'py', lang: 'python', size: 1822, ago: 8, junk: true, title: 'Invoice parser: turn supplier invoices into line items',
    content: '"""Invoice parser: turn supplier invoices into line items."""\nimport re\nfrom dataclasses import dataclass\n\n\n@dataclass\nclass InvoiceLine:\n    description: str\n    amount_cents: int\n\n\ndef parse_invoice(text: str) -> list[InvoiceLine]:\n    """Return the line items of an invoice."""\n    out = []\n    for m in re.finditer(r"^(.+?)\\s+€([\\d,.]+)$", text, re.M):\n        out.append(InvoiceLine(m.group(1).strip(), round(float(m.group(2).replace(",", "")) * 100)))\n    return out\n\n\ndef total_cents(lines: list[InvoiceLine]) -> int:\n    return sum(line.amount_cents for line in lines)\n', tags: ['work'] },
  { rel: 'Code/billing/test_final_v2.py', kind: 'code', ext: 'py', lang: 'python', size: 640, ago: 8,
    content: 'from final_v2 import parse_invoice, total_cents\n\n\ndef test_parse_invoice_reads_two_lines():\n    lines = parse_invoice("Website redesign   €980.00\\nHosting   €260.00")\n    assert total_cents(lines) == 124000\n' },
  { rel: 'Code/scratch/untitled2.py', kind: 'code', ext: 'py', lang: 'python', size: 410, ago: 95, junk: true, title: 'Fibonacci with memoisation',
    content: 'from functools import lru_cache\n\n\n@lru_cache(maxsize=None)\ndef fibonacci(n: int) -> int:\n    return n if n < 2 else fibonacci(n - 1) + fibonacci(n - 2)\n\n\nprint(fibonacci(90))\n' },
  { rel: 'Code/kestrel/src/render.ts', kind: 'code', ext: 'ts', lang: 'typescript', size: 940, ago: 10,
    content: 'import { Scene } from "./scene";\n\nexport interface RenderOptions {\n  fps: number;\n  wings: "spread" | "folded";\n}\n\nexport function renderKestrel(scene: Scene, opts: RenderOptions = { fps: 60, wings: "spread" }): void {\n  scene.clear();\n  scene.draw("kestrel", opts);\n}\n' },
  { rel: 'Code/web/app.js', kind: 'code', ext: 'js', lang: 'javascript', size: 720, ago: 29,
    content: '// Search box: debounce keystrokes so we do not search on every key\nexport function debounce(fn, ms = 150) {\n  let timer;\n  return (...args) => {\n    clearTimeout(timer);\n    timer = setTimeout(() => fn(...args), ms);\n  };\n}\n\nexport const onSearchInput = debounce((q) => runSearch(q));\n' },
  { rel: 'Code/quota/main.go', kind: 'code', ext: 'go', lang: 'go', size: 512, ago: 31,
    content: 'package main\n\nimport "fmt"\n\n// QuotaExceeded is returned when a project is over its storage quota.\ntype QuotaExceeded struct{ Project string }\n\nfunc (e QuotaExceeded) Error() string { return "storage quota exceeded: " + e.Project }\n\nfunc main() {\n\tfmt.Println(QuotaExceeded{"kestrel-staging"})\n}\n' },
  { rel: 'Code/fuzzy/src/lib.rs', kind: 'code', ext: 'rs', lang: 'rust', size: 860, ago: 64,
    content: '/// Edit distance between two words, used for "did you mean".\npub fn levenshtein(a: &str, b: &str) -> usize {\n    let b: Vec<char> = b.chars().collect();\n    let mut prev: Vec<usize> = (0..=b.len()).collect();\n    for (i, ca) in a.chars().enumerate() {\n        let mut cur = vec![i + 1];\n        for (j, cb) in b.iter().enumerate() {\n            cur.push((prev[j] + (ca != *cb) as usize).min(prev[j + 1] + 1).min(cur[j] + 1));\n        }\n        prev = cur;\n    }\n    prev[b.len()]\n}\n' },
  { rel: 'Code/ios/WeatherView.swift', kind: 'code', ext: 'swift', lang: 'swift', size: 610, ago: 140,
    content: 'import SwiftUI\n\nstruct WeatherView: View {\n    let city: String\n    let celsius: Double\n\n    var body: some View {\n        Text("\\(city): \\(Int(celsius))°C")\n            .font(.largeTitle)\n    }\n}\n' },
  { rel: 'Code/scripts/backup.sh', kind: 'code', ext: 'sh', lang: 'shell', size: 330, ago: 200,
    content: '#!/bin/sh\n# Nightly backup of Documents to the external drive\nset -eu\nbackup_documents() {\n  rsync -a --delete "$HOME/Documents/" /Volumes/Backup/Documents/\n}\nbackup_documents\n' },
  { rel: 'Code/billing/schema.sql', kind: 'code', ext: 'sql', lang: 'sql', size: 300, ago: 8,
    content: 'CREATE TABLE invoices (\n  id INTEGER PRIMARY KEY,\n  number TEXT NOT NULL UNIQUE,\n  customer TEXT NOT NULL,\n  total_cents INTEGER NOT NULL,\n  due_date TEXT\n);\n' },
  { rel: 'Code/kestrel/README.md', kind: 'text', ext: 'md', lang: 'markdown', size: 400, ago: 10,
    content: '# Kestrel\nA tiny renderer for bird animations.\n\n## Run\n`npm start` then open the staging dashboard.\n' },

  // ---------------------------------------------------------------- archives and the rest
  { rel: 'Downloads/Archive.zip', kind: 'archive', ext: 'zip', size: 312000000, ago: 180, junk: true, title: 'Wedding photos — Rita & João (142 files)',
    content: 'Rita & João wedding/IMG_0001.JPG\nRita & João wedding/IMG_0002.JPG\nRita & João wedding/speeches.m4a\nRita & João wedding/menu.pdf' },
  { rel: 'Downloads/backup-2024.zip', kind: 'archive', ext: 'zip', size: 52428800, ago: 700, content: 'backup-2024/contacts.vcf\nbackup-2024/photos/IMG_0001.JPG' },
  { rel: 'Downloads/locked.pdf', kind: 'pdf', ext: 'pdf', size: 65536, ago: 80, error: 'E_ENCRYPTED' },
];

const SHELVES = [
  { id: 'starred', label: 'Starred', query: 'is:favorite' },
  { id: 'screenshots', label: 'Screenshots', query: 'is:screenshot' },
  { id: 'photos', label: 'Photos', query: 'is:photo' },
  { id: 'scans', label: 'Scans & documents', query: 'is:scan' },
  { id: 'receipts', label: 'Receipts', query: 'is:receipt' },
  { id: 'recordings', label: 'Recordings', query: 'is:recording' },
  { id: 'screen-recordings', label: 'Screen recordings', query: 'is:screen-recording' },
  { id: 'music', label: 'Music', query: 'is:music' },
  { id: 'code', label: 'Code', query: 'type:code' },
];
const EXAMPLES = [
  { kind: 'photo_text', label: 'Text in a photo', query: 'wifi password' },
  { kind: 'speech', label: 'Said in a recording', query: '"blue drawer"' },
  { kind: 'code', label: 'Code', query: 'parse_invoice' },
  { kind: 'video_text', label: 'On screen in a video', query: 'quota exceeded' },
];
const MODELS = [
  { id: 'tesseract-eng', label: 'Text in images', purpose: 'Reads text in screenshots, photos and scans',
    bytes: 4113088, downloadBytes: 0, host: 'this site', licence: 'Apache-2.0', bundle: true, state: 'ready' },
  { id: 'whisper-tiny.en', label: 'Speech (English)', purpose: 'Turns speech in recordings and videos into searchable text',
    bytes: 43534389, downloadBytes: 0, host: 'this site', licence: 'MIT', bundle: true, state: 'ready' },
  { id: 'mobileclip-s0', label: 'Things in photos', purpose: 'Recognises things in photos (dog, beach, receipt…)',
    bytes: 45000000, downloadBytes: 0, host: 'this site', licence: 'Apple Sample Code', bundle: false, state: 'ready' },
];
const DEFAULT_SETTINGS = {
  'ui.sort': 'relevance', 'ui.window': null, 'ui.firstRunAt': null, 'ui.closeHintShown': true,
  'home.examplesDismissed': false, 'reading.ocrLanguages': ['en-US'], 'reading.pauseOnBattery': false,
  'reading.videoTextAuto': true, 'privacy.sensitiveDefaults': true, 'helpers.cardDismissed': true,
  'queue.paused': false, 'queue.pausedUntil': null, 'history.keepDays': 90, 'backup.autoExport': false, 'log.level': 'info',
};
const SETTING_CHECKS = {
  'ui.sort': (v) => v === 'relevance' || v === 'newest', 'history.keepDays': (v) => Number.isInteger(v) && v >= 1 && v <= 3650,
  'log.level': (v) => ['debug', 'info', 'warning', 'error'].includes(v),
  'reading.ocrLanguages': (v) => Array.isArray(v) && v.length > 0 && v.length <= 20,
};
const MIME = { png: 'image/png', jpg: 'image/jpeg', heic: 'image/heic', psd: 'image/vnd.adobe.photoshop', pdf: 'application/pdf',
  m4a: 'audio/mp4', mp3: 'audio/mpeg', mov: 'video/quicktime', mp4: 'video/mp4', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain', md: 'text/markdown', eml: 'message/rfc822', epub: 'application/epub+zip', zip: 'application/zip',
  py: 'text/x-python', ts: 'text/plain', js: 'text/javascript', go: 'text/plain', rs: 'text/plain', swift: 'text/plain', sh: 'text/x-sh', sql: 'text/plain' };

// ------------------------------------------------------------------ building the library
const SYMBOL_RES = {
  python: [/^\s*(?:async\s+)?def\s+(\w+)/, /^\s*class\s+(\w+)/],
  typescript: [/^\s*export\s+(?:async\s+)?function\s+(\w+)/, /^\s*(?:export\s+)?interface\s+(\w+)/, /^\s*(?:export\s+)?class\s+(\w+)/],
  javascript: [/^\s*export\s+(?:async\s+)?function\s+(\w+)/, /^\s*export\s+const\s+(\w+)\s*=/],
  go: [/^func\s+(?:\([^)]*\)\s*)?(\w+)/, /^type\s+(\w+)/],
  rust: [/^\s*pub\s+fn\s+(\w+)/, /^\s*fn\s+(\w+)/, /^\s*(?:pub\s+)?struct\s+(\w+)/],
  swift: [/^\s*struct\s+(\w+)/, /^\s*func\s+(\w+)/, /^\s*class\s+(\w+)/],
  shell: [/^\s*(\w+)\s*\(\)\s*\{/],
  sql: [/^\s*CREATE\s+TABLE\s+(\w+)/i],
};

function symbolsOf(text, lang) {
  const res = SYMBOL_RES[lang] || [];
  const out = [];
  text.split('\n').forEach((line, i) => {
    for (const re of res) { const m = re.exec(line); if (m) { out.push({ name: m[1], line: i + 1 }); break; } }
  });
  return out;
}

/** Normalised boxes for drawn OCR lines: first line a little larger, width from the character count. */
function layoutLines(lines, at, aspect) {
  const [x0, y0, lh, gap] = at;
  const boxes = [];
  let y = y0;
  lines.forEach((line, i) => {
    const h = i === 0 ? lh * 1.25 : lh;
    const w = Math.min(0.98 - x0, (cps(line).length * 0.56 * h) / aspect + 0.01);
    boxes.push([round4(x0), round4(y), round4(w), round4(h)]);
    y += h + gap;
  });
  return boxes;
}
const round4 = (v) => Math.round(v * 10000) / 10000;

/** Join lines into one column text with one segment per line ({charStart, charEnd, ...extra(i)}). */
function joinSegments(parts, extra, sep = '\n') {
  let text = '';
  const segs = [];
  parts.forEach((p, i) => {
    if (i) text += sep;
    const start = cps(text).length;
    text += p;
    segs.push({ charStart: start, charEnd: cps(text).length, ...extra(i) });
  });
  return { text, segs };
}

const FRAME_Y = { top: 0.08, mid: 0.44, low: 0.82 };

function buildFile(s, id, now, rootName, relToId) {
  const name = s.rel.split('/').pop();
  const folderRel = s.rel.includes('/') ? s.rel.slice(0, s.rel.lastIndexOf('/')) : '';
  const base = '/' + rootName;
  let date = Math.round(now - s.ago * DAY);
  if (s.ago >= 1) { const d = new Date(date * 1000); d.setHours(8 + ((id * 7) % 13), (id * 17) % 60, (id * 31) % 60, 0); date = Math.floor(d.getTime() / 1000); }
  const [w, h] = s.dims || [null, null];
  const aspect = w && h ? w / h : (s.kind === 'video' ? 16 / 9 : 4 / 3);
  const text = { content: '', ocr: '', transcript: '' };
  const segs = {};
  let pages = null;
  if (Array.isArray(s.content)) {
    const j = joinSegments(s.content, (i) => ({ page: i + 1 }), '\n\n');
    text.content = j.text; segs.content = j.segs; pages = s.content.length;
  } else if (s.content) {
    text.content = s.content;
    if (s.kind === 'presentation') pages = 1;
  }
  if (s.ocr) {
    const boxes = layoutLines(s.ocr, s.at || [0.08, 0.2, 0.06, 0.05], aspect);
    const j = joinSegments(s.ocr, (i) => ({ box: boxes[i] }));
    text.ocr = j.text; segs.ocr = j.segs;
  }
  if (s.scan) {
    const lines = [], extra = [];
    s.scan.forEach((pg, p) => {
      const boxes = layoutLines(pg, [0.12, 0.1, 0.035, 0.03], 1 / 1.414);
      pg.forEach((line, i) => { lines.push(line); extra.push({ page: p + 1, box: boxes[i] }); });
    });
    const j = joinSegments(lines, (i) => extra[i]);
    text.ocr = j.text; segs.ocr = j.segs; pages = s.scan.length;
  }
  if (s.frames) {
    const j = joinSegments(s.frames.map((f) => f[1]), (i) => {
      const [t, line, pos] = s.frames[i];
      const lh = 0.075;
      const bw = Math.min(0.9, (cps(line).length * 0.56 * lh) / aspect + 0.01);
      return { t, box: [round4((1 - bw) / 2), FRAME_Y[pos] || 0.44, round4(bw), lh] };
    });
    text.ocr = j.text; segs.ocr = j.segs;
  }
  if (s.speech) {
    const j = joinSegments(s.speech.map((x) => x[1]), (i) => ({ t: s.speech[i][0], tEnd: i + 1 < s.speech.length ? s.speech[i + 1][0] : (s.duration || s.speech[i][0] + 5) }), ' ');
    text.transcript = j.text; segs.transcript = j.segs;
  }
  if (s.kind === 'presentation' && Array.isArray(s.content)) pages = s.content.length;
  return {
    id, rootId: 1, name, relPath: s.rel, folder: folderRel ? `${base}/${folderRel}` : base, path: `${base}/${s.rel}`,
    kind: s.kind, group: GROUPS[s.kind] || 'other', ext: s.ext, lang: s.lang || null, size: s.size, date, mtime: date,
    ctime: date - DAY, takenAt: s.camera ? date : null, duration: s.duration ?? null, width: w, height: h, pages,
    smartTitle: s.title === undefined ? null : s.title, junkName: Boolean(s.junk), favorite: Boolean(s.fav), status: 'ok',
    error: s.error || null, pendingDeep: false, namesOnly: false, gps: Boolean(s.gps), camera: s.camera || null,
    tags: [...(s.tags || [])], labels: (s.labels || []).map(([label, confidence]) => ({ label, confidence, source: 'vision' })),
    suggestedTags: [...(s.suggested || [])], symbols: s.kind === 'code' ? symbolsOf(text.content, s.lang) : [],
    categories: [...(s.cats || [])], dupOf: s.dupOf ? relToId.get(s.dupOf) || null : null, scene: s.scene || null,
    meta: s.meta || [s.camera, s.duration ? null : null].filter(Boolean).join(' · '),
    text, segs, frames: s.frames || null, mime: MIME[s.ext] || null, lastOpened: null,
  };
}

export function buildLibrary(now = Math.floor(Date.now() / 1000), rootName = 'Sample files') {
  const relToId = new Map(SAMPLE.map((s, i) => [s.rel, i + 1]));
  return SAMPLE.map((s, i) => buildFile(s, i + 1, now, rootName, relToId));
}

// ------------------------------------------------------------------ query parsing (a practical subset of §8.1)
function chipLabel(key, value, negated) {
  let label;
  const v = fold(value);
  if (key === 'type' || key === 'kind') {
    const a = TYPE_ALIASES[v] || (GROUP_LABELS[v] ? 'g:' + v : KIND_LABELS[v] ? 'k:' + v : null);
    label = a ? (a[0] === 'g' ? GROUP_LABELS[a.slice(2)] : KIND_LABELS[a.slice(2)]) : value.toUpperCase();
  } else if (key === 'ext') label = value.split(',').map((x) => x.replace(/^\./, '').toUpperCase()).join(', ');
  else if (key === 'lang') label = LANGS[LANG_ALIASES[v] || v] || value;
  else if (key === 'tag') label = 'Tag: ' + value;
  else if (key === 'label') label = 'Looks like: ' + value;
  else if (key === 'in') label = 'In ' + value.split('/').filter(Boolean).pop();
  else if (key === 'is') label = { favorite: 'Starred', starred: 'Starred', fav: 'Starred', duplicate: 'Duplicates', unnamed: 'Badly named', tagged: 'Tagged', untagged: 'Untagged', unreadable: "Couldn't read" }[v] || CAT_LABELS[v] || value;
  else if (key === 'has') label = { text: 'Has text', ocr: 'Has text in images', speech: 'Has speech', tags: 'Has tags', gps: 'Has location' }[v] || 'Has ' + value;
  else if (key === 'date') label = value.charAt(0).toUpperCase() + value.slice(1).replace(/-/g, ' ');
  else label = value;
  return (negated ? 'Not ' : '') + label;
}

const NATURAL_RE = /^(?:today|yesterday|(?:this|last)\s+(?:week|month|year)|last\s+\d+\s+days)\b/i;

export function parseQuery(q) {
  const text = String(q || '');
  const out = { terms: [], excluded: [], filters: [], chips: [], scope: null, warnings: [] };
  const re = /(-?)([A-Za-z]+):("([^"]*)"?|[^\s]+)|(-?)"([^"]*)"?|(\S+)/gu;
  const cpAt = (i) => cps(text.slice(0, i)).length;
  let m;
  const scopes = [];
  let positivePlain = 0;
  const lower = text.toLowerCase();
  while ((m = re.exec(text))) {
    const start = cpAt(m.index), end = cpAt(m.index + m[0].length);
    if (m[2]) {
      const key = m[2].toLowerCase();
      const value = m[4] !== undefined ? m[4] : m[3];
      const neg = m[1] === '-';
      if (FIELD_COLS[key]) {
        const words = value.split(/\s+/).filter(Boolean).map(fold);
        if (!words.length) continue;
        const term = { words, phrase: words.length > 1, cols: FIELD_COLS[key], prefix: false };
        if (neg) out.excluded.push(term);
        else { out.terms.push(term); positivePlain += 1; scopes.push(SCOPE_OF[key] || null); }
        continue;
      }
      if (FILTER_KEYS.includes(key)) {
        let k = key === 'kind' ? 'type' : key === 'language' ? 'lang' : key;
        if (['on', 'before', 'after', 'modified'].includes(k)) k = k === 'modified' ? 'modified' : k === 'on' ? 'date' : k;
        const f = { key: k, value, negated: neg, op: key };
        out.filters.push(f);
        out.chips.push({ key: k === 'before' || k === 'after' ? 'date' : k, value, label: chipLabel(k === 'before' || k === 'after' ? 'date' : k, k === 'before' ? 'before ' + value : k === 'after' ? 'after ' + value : value, neg), raw: m[0], span: [start, end], natural: false, negated: neg });
        continue;
      }
      // unknown prefix: plain text
      const words = fold(m[0]).split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
      if (words.length) { out.terms.push({ words, phrase: true, cols: null, prefix: false }); positivePlain += 1; scopes.push(null); }
      continue;
    }
    if (m[6] !== undefined) {
      const words = m[6].split(/\s+/).filter(Boolean).map(fold);
      if (!words.length) continue;
      const term = { words, phrase: words.length > 1, cols: null, prefix: false, quoted: true };
      if (m[5] === '-') out.excluded.push(term); else { out.terms.push(term); positivePlain += 1; scopes.push(null); }
      continue;
    }
    const tok = m[7];
    const nat = NATURAL_RE.exec(lower.slice(m.index));
    if (nat) {
      const phrase = nat[0].replace(/\s+/g, ' ');
      const endIdx = m.index + nat[0].length;
      const f = { key: 'date', value: phrase.toLowerCase(), negated: false, op: 'date' };
      out.filters.push(f);
      out.chips.push({ key: 'date', value: f.value, label: chipLabel('date', f.value, false), raw: text.slice(m.index, endIdx), span: [start, cpAt(endIdx)], natural: true, negated: false });
      re.lastIndex = endIdx;
      continue;
    }
    if (/^(and|or|\|)$/i.test(tok)) continue;
    if (tok === 'NOT') continue;
    const neg = tok.startsWith('-') && tok.length > 1;
    const prefixStar = tok.endsWith('*');
    const words = fold(tok.replace(/^-/, '').replace(/\*$/, '')).split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
    if (!words.length) { if (tok.trim()) out.warnings.push(`ignored '${tok}'`); continue; }
    const term = { words, phrase: words.length > 1, cols: null, prefix: prefixStar };
    if (neg) out.excluded.push(term); else { out.terms.push(term); positivePlain += 1; scopes.push(null); }
  }
  if (positivePlain && scopes.every((s) => s && s === scopes[0])) out.scope = scopes[0];
  out.plain = out.terms.flatMap((t) => t.words);
  return out;
}

// ------------------------------------------------------------------ text matching
function wordVariants(w) {
  const v = new Set([w]);
  if (w.includes('_')) v.add(w.replace(/_/g, ' '));
  if (w.length > 4 && w.endsWith('ies')) v.add(w.slice(0, -3) + 'y');
  if (w.length > 4 && w.endsWith('es')) v.add(w.slice(0, -2));
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) v.add(w.slice(0, -1));
  if (w.length > 5 && w.endsWith('ing')) v.add(w.slice(0, -3));
  if (w.length > 4 && w.endsWith('ed')) v.add(w.slice(0, -2));
  return [...v];
}

const isWordChar = (ch) => /[\p{L}\p{N}]/u.test(ch || '');

/**
 * Code-point ranges of `term` in `text`. A word matches at a word start; it must end at a word end unless it is
 * a prefix query (typing / word*) or ≥ 4 letters (then "pass" finds "password"). Phrases need the words in order,
 * separated only by non-word characters. Also matches inside identifiers (parse_invoice ↔ "parse invoice").
 */
export function termRanges(text, term, prefix) {
  const t = fold(text);
  const tc = cps(t);
  const out = [];
  const words = term.words;
  const allowPrefix = (w, isLast) => prefix && isLast || term.prefix && isLast || w.length >= 4;
  const matchWordAt = (i, w, isLast) => {
    if (i > 0 && isWordChar(tc[i - 1]) && tc[i - 1] !== '_' && !(/[a-z]/.test(tc[i - 1]) && false)) return -1;
    for (const v of wordVariants(w)) {
      const vc = cps(v);
      let ok = true;
      for (let k = 0; k < vc.length; k++) if (tc[i + k] !== vc[k]) { ok = false; break; }
      if (!ok) continue;
      const after = tc[i + vc.length];
      if (!after || !isWordChar(after) || after === '_' || allowPrefix(w, isLast)) {
        // extend to the end of the word for nicer highlights
        let e = i + vc.length;
        if (after && isWordChar(after) && after !== '_') while (e < tc.length && isWordChar(tc[e]) && tc[e] !== '_') e++;
        return e;
      }
    }
    return -1;
  };
  for (let i = 0; i < tc.length; i++) {
    if (i > 0 && isWordChar(tc[i - 1]) && tc[i - 1] !== '_') continue;
    let pos = i, end = -1, ok = true;
    for (let wi = 0; wi < words.length; wi++) {
      if (wi > 0) {
        let sep = 0;
        while (pos < tc.length && !isWordChar(tc[pos])) { pos++; sep++; }
        if (!sep && tc[pos - 1] !== '_') { ok = false; break; }
      }
      const e = matchWordAt(pos, words[wi], wi === words.length - 1);
      if (e < 0) { ok = false; break; }
      end = e; pos = e;
    }
    if (ok && end > i) { out.push([i, end]); i = end - 1; }
  }
  return out;
}

function mergeRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of sorted) { const last = merged[merged.length - 1]; if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else merged.push([...r]); }
  return merged;
}

export function snippet(text, ranges, max = 200, anchor = null) {
  const c = cps(text);
  const first = anchor != null ? anchor : ranges.length ? ranges[0][0] : 0;
  // start at the beginning of the line or sentence that holds the first hit (at most 90 chars before it), else a
  // few words before it
  let start = first;
  while (start > 0 && first - start < 90 && c[start - 1] !== '\n' && !(/[.!?]/.test(c[start - 2] || '') && /\s/.test(c[start - 1]))) start--;
  if (start > 0 && first - start >= 90) { start = Math.max(0, first - 32); while (start > 0 && start < first && !/\s/.test(c[start - 1])) start++; }
  const end = Math.min(c.length, start + max);
  let html = start > 0 ? '…' : '';
  let pos = start;
  for (const [a, b] of ranges) {
    if (b <= start || a >= end) continue;
    const s = Math.max(a, pos), e = Math.min(b, end);
    if (e <= s) continue;
    html += esc(c.slice(pos, s).join('')) + '<mark>' + esc(c.slice(s, e).join('')) + '</mark>';
    pos = e;
  }
  html += esc(c.slice(pos, end).join('')) + (end < c.length ? '…' : '');
  return html.replace(/\s*\n\s*/g, ' · ');
}

// ------------------------------------------------------------------ SVG art (thumbnails, originals, pages, frames)
const FONT = "-apple-system, 'SF Pro Text', 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, 'SF Mono', Menlo, Consolas, monospace";
const HAND = "'Marker Felt', 'Comic Sans MS', 'Chalkboard SE', cursive";

function svgUrl(body, vw, vh, w, h) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(w)}" height="${Math.round(h)}" viewBox="0 0 ${vw} ${round4(vh)}" preserveAspectRatio="xMidYMid slice">${body}</svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function textAt(line, box, vw, vh, { fill = '#1d1d1f', font = FONT, weight = 400, anchor = null } = {}) {
  const [x, y, w, h] = box;
  const fs = h * vh * 0.78;
  return `<text x="${round4(x * vw)}" y="${round4((y + h * 0.8) * vh)}" font-family="${esc(font)}" font-size="${round4(fs)}" font-weight="${weight}" fill="${fill}" textLength="${round4(w * vw * 0.97)}" lengthAdjust="spacingAndGlyphs"${anchor ? ` text-anchor="${anchor}"` : ''}>${esc(line)}</text>`;
}

function sceneArt(scene, vw, vh) {
  switch (scene) {
    case 'beach-dog': case 'beach':
      return `<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#8fc9f2"/><stop offset="1" stop-color="#d9eefb"/></linearGradient></defs>
<rect width="${vw}" height="${vh}" fill="url(#s)"/><circle cx="${vw * 0.8}" cy="${vh * 0.18}" r="${vh * 0.08}" fill="#fff5c2"/>
<rect y="${vh * 0.45}" width="${vw}" height="${vh * 0.2}" fill="#3f8fc2"/><path d="M0 ${vh * 0.6} Q ${vw * 0.25} ${vh * 0.56} ${vw * 0.5} ${vh * 0.61} T ${vw} ${vh * 0.6} V ${vh} H 0 Z" fill="#e9d3a5"/>
${scene === 'beach-dog' ? `<g fill="#3b2a20"><ellipse cx="${vw * 0.45}" cy="${vh * 0.72}" rx="${vw * 0.11}" ry="${vh * 0.06}"/><circle cx="${vw * 0.57}" cy="${vh * 0.64}" r="${vh * 0.055}"/><ellipse cx="${vw * 0.6}" cy="${vh * 0.6}" rx="${vh * 0.02}" ry="${vh * 0.04}" fill="#2a1d16"/>
<rect x="${vw * 0.37}" y="${vh * 0.74}" width="${vw * 0.02}" height="${vh * 0.1}"/><rect x="${vw * 0.51}" y="${vh * 0.74}" width="${vw * 0.02}" height="${vh * 0.1}"/><path d="M ${vw * 0.34} ${vh * 0.7} q -${vw * 0.05} -${vh * 0.06} -${vw * 0.07} -${vh * 0.02}" stroke="#3b2a20" stroke-width="${vh * 0.02}" fill="none"/></g>
<circle cx="${vw * 0.7}" cy="${vh * 0.82}" r="${vh * 0.025}" fill="#d8f04a"/>` : ''}`;
    case 'sunset':
      return `<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4b2a6b"/><stop offset=".5" stop-color="#f08a4b"/><stop offset="1" stop-color="#ffd27a"/></linearGradient></defs>
<rect width="${vw}" height="${vh}" fill="url(#s)"/><circle cx="${vw * 0.5}" cy="${vh * 0.58}" r="${vh * 0.12}" fill="#fff0b3"/><rect y="${vh * 0.6}" width="${vw}" height="${vh * 0.4}" fill="#2d3e66"/>
<g stroke="#ffcf87" stroke-width="${vh * 0.008}" opacity=".7"><line x1="${vw * 0.4}" y1="${vh * 0.66}" x2="${vw * 0.6}" y2="${vh * 0.66}"/><line x1="${vw * 0.43}" y1="${vh * 0.72}" x2="${vw * 0.57}" y2="${vh * 0.72}"/><line x1="${vw * 0.46}" y1="${vh * 0.78}" x2="${vw * 0.54}" y2="${vh * 0.78}"/></g>`;
    case 'mountain':
      return `<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#a7d3f5"/><stop offset="1" stop-color="#e8f4fb"/></linearGradient></defs>
<rect width="${vw}" height="${vh}" fill="url(#s)"/><path d="M0 ${vh * 0.62} L ${vw * 0.28} ${vh * 0.22} L ${vw * 0.45} ${vh * 0.45} L ${vw * 0.62} ${vh * 0.15} L ${vw} ${vh * 0.6} Z" fill="#6c7a89"/>
<path d="M ${vw * 0.56} ${vh * 0.24} L ${vw * 0.62} ${vh * 0.15} L ${vw * 0.69} ${vh * 0.26} Z M ${vw * 0.23} ${vh * 0.3} L ${vw * 0.28} ${vh * 0.22} L ${vw * 0.33} ${vh * 0.3} Z" fill="#fff"/>
<rect y="${vh * 0.6}" width="${vw}" height="${vh * 0.2}" fill="#4c8fb5"/><rect y="${vh * 0.8}" width="${vw}" height="${vh * 0.2}" fill="#5b8a4a"/>`;
    case 'workshop':
      return `<rect width="${vw}" height="${vh}" fill="#2b2f36"/><circle cx="${vw * 0.32}" cy="${vh * 0.6}" r="${vh * 0.22}" fill="none" stroke="#9aa3ad" stroke-width="${vh * 0.02}"/>
<circle cx="${vw * 0.68}" cy="${vh * 0.6}" r="${vh * 0.22}" fill="none" stroke="#9aa3ad" stroke-width="${vh * 0.02}"/><path d="M ${vw * 0.32} ${vh * 0.6} L ${vw * 0.45} ${vh * 0.35} L ${vw * 0.6} ${vh * 0.35} L ${vw * 0.68} ${vh * 0.6} M ${vw * 0.45} ${vh * 0.35} L ${vw * 0.5} ${vh * 0.6} L ${vw * 0.32} ${vh * 0.6}" stroke="#e05d44" stroke-width="${vh * 0.025}" fill="none"/>`;
    case 'screen-video':
      return `<rect width="${vw}" height="${vh}" fill="#101418"/><rect x="${vw * 0.04}" y="${vh * 0.04}" width="${vw * 0.92}" height="${vh * 0.92}" rx="${vh * 0.02}" fill="#1b222b"/>
<g fill="#2b3644"><rect x="${vw * 0.08}" y="${vh * 0.22}" width="${vw * 0.25}" height="${vh * 0.14}" rx="6"/><rect x="${vw * 0.37}" y="${vh * 0.22}" width="${vw * 0.25}" height="${vh * 0.14}" rx="6"/><rect x="${vw * 0.66}" y="${vh * 0.22}" width="${vw * 0.25}" height="${vh * 0.14}" rx="6"/>
<rect x="${vw * 0.08}" y="${vh * 0.62}" width="${vw * 0.83}" height="${vh * 0.12}" rx="6"/></g>`;
    default:
      return `<rect width="${vw}" height="${vh}" fill="#c9c2b6"/>`;
  }
}

/** Paper / card / sign / board under drawn OCR lines. */
function surfaceArt(f, vw, vh) {
  const boxes = (f.segs.ocr || []).map((s) => s.box).filter(Boolean);
  const x0 = Math.min(...boxes.map((b) => b[0])) - 0.06, y0 = Math.min(...boxes.map((b) => b[1])) - 0.06;
  const x1 = Math.max(...boxes.map((b) => b[0] + b[2])) + 0.06, y1 = Math.max(...boxes.map((b) => b[1] + b[3])) + 0.06;
  const r = (x, y, w, h, fill, extra = '') => `<rect x="${round4(x * vw)}" y="${round4(y * vh)}" width="${round4(w * vw)}" height="${round4(h * vh)}" fill="${fill}" ${extra}/>`;
  switch (f.scene) {
    case 'card':
      return `<rect width="${vw}" height="${vh}" fill="#dfe3e6"/>${r(0, 0, 1, 1, '#e8ecef')}<circle cx="${vw * 0.86}" cy="${vh * 0.2}" r="${vh * 0.05}" fill="#d64545"/>`
        + r(x0, y0, x1 - x0, y1 - y0, '#fffdf6', `rx="${vh * 0.01}" transform="rotate(-1.2 ${vw / 2} ${vh / 2})" stroke="#d9d2c0"`);
    case 'menu':
      return `<rect width="${vw}" height="${vh}" fill="#6b4a32"/>` + r(x0, y0, x1 - x0, y1 - y0 + 0.05, '#f6efe1', `rx="${vh * 0.008}"`);
    case 'sign':
      return `<rect width="${vw}" height="${vh}" fill="#5a5f66"/>` + r(x0, y0, x1 - x0, y1 - y0, '#f2c230', `rx="${vh * 0.02}"`);
    case 'whiteboard':
      return `<rect width="${vw}" height="${vh}" fill="#b8bcc2"/>` + r(0.06, 0.08, 0.88, 0.84, '#fbfbfb', `stroke="#8c9096" stroke-width="${vh * 0.012}"`);
    case 'receipt':
      return `<rect width="${vw}" height="${vh}" fill="#8a7a66"/>` + r(x0, y0 - 0.02, x1 - x0, y1 - y0 + 0.08, '#fbfaf7');
    case 'poster':
      return `<defs><linearGradient id="p" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#16324f"/><stop offset="1" stop-color="#0b1a2b"/></linearGradient></defs><rect width="${vw}" height="${vh}" fill="url(#p)"/>
<path d="M ${vw * 0.6} ${vh * 0.55} L ${vw * 0.66} ${vh * 0.12} L ${vw * 0.72} ${vh * 0.55} Z" fill="#e6e1d3"/><path d="M ${vw * 0.66} ${vh * 0.14} L ${vw} ${vh * 0.02} L ${vw} ${vh * 0.3} Z" fill="#f7d774" opacity=".35"/>`;
    case 'screen':
    default:
      return `<rect width="${vw}" height="${vh}" fill="#f5f5f7"/><rect width="${vw}" height="${vh * 0.075}" fill="#e3e3e8"/>
<circle cx="${vh * 0.04}" cy="${vh * 0.0375}" r="${vh * 0.012}" fill="#ff5f57"/><circle cx="${vh * 0.075}" cy="${vh * 0.0375}" r="${vh * 0.012}" fill="#febc2e"/><circle cx="${vh * 0.11}" cy="${vh * 0.0375}" r="${vh * 0.012}" fill="#28c840"/>
<rect x="${vw * 0.06}" y="${vh * 0.14}" width="${vw * 0.88}" height="${vh * 0.78}" rx="${vh * 0.015}" fill="#fff" stroke="#e1e1e6"/>`;
  }
}

function imageArt(f, w, h) {
  const vw = 1000, vh = 1000 * (f.height && f.width ? f.height / f.width : 0.75);
  if (!f.segs.ocr) return svgUrl(sceneArt(f.scene, vw, vh), vw, vh, w, h);
  const styles = { card: { fill: '#22303c' }, menu: { fill: '#3b2a1a', font: "Georgia, 'Times New Roman', serif" }, sign: { fill: '#111', weight: 700 },
    whiteboard: { fill: '#1f4fa3', font: HAND }, receipt: { fill: '#333', font: MONO }, poster: { fill: '#f7f1e3', weight: 700 }, screen: { fill: '#1d1d1f' } };
  const st = styles[f.scene] || styles.screen;
  const lines = cps(f.text.ocr).join('').split('\n');
  const body = surfaceArt(f, vw, vh) + f.segs.ocr.map((s, i) => textAt(lines[i], s.box, vw, vh, { ...st, weight: i === 0 ? 700 : st.weight || 400,
    fill: f.scene === 'screen' && /error|failed/i.test(lines[i]) ? '#c4221a' : st.fill })).join('');
  return svgUrl(body, vw, vh, w, h);
}

function pageLines(text, maxChars) {
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (cps(line + ' ' + word).length > maxChars && line) { out.push(line); line = word; } else line = line ? line + ' ' + word : word;
    }
    out.push(line);
  }
  return out;
}

function pageArt(f, page, w, h) {
  if (f.kind === 'presentation') {
    const vw = 1600, vh = 900;
    const slides = f.text.content.split('\n\n');
    const sl = (slides[page - 1] || slides[0] || '').split('\n');
    const body = `<rect width="${vw}" height="${vh}" fill="#fff"/><rect width="${vw}" height="${vh * 0.012}" y="${vh * 0.94}" fill="#e05d44"/>`
      + `<text x="110" y="${page === 1 ? 420 : 200}" font-family="${esc(FONT)}" font-size="${page === 1 ? 84 : 64}" font-weight="700" fill="#1d1d1f">${esc(sl[0] || '')}</text>`
      + sl.slice(1).map((l, i) => `<text x="130" y="${330 + i * 90}" font-family="${esc(FONT)}" font-size="48" fill="#3a3a3c">• ${esc(l)}</text>`).join('')
      + `<text x="${vw - 110}" y="${vh - 80}" font-family="${esc(FONT)}" font-size="28" fill="#8e8e93" text-anchor="end">${page}</text>`;
    return svgUrl(body, vw, vh, w, h);
  }
  const vw = 1000, vh = 1414;
  if (f.segs.ocr && f.kind === 'pdf' && !f.text.content) {
    // scanned page: lines drawn at their OCR boxes
    const lines = f.text.ocr.split('\n');
    const segs = f.segs.ocr.map((s, i) => ({ ...s, line: lines[i] })).filter((s) => s.page === page);
    const body = `<rect width="${vw}" height="${vh}" fill="#f4f1ea"/>` + segs.map((s, i) => textAt(s.line, s.box, vw, vh, { fill: '#2a2a2a', font: "Georgia, 'Times New Roman', serif", weight: i === 0 && page === 1 ? 700 : 400 })).join('')
      + (page === (f.pages || 1) ? `<path d="M 620 ${vh * 0.8} q 40 -60 80 0 t 80 0 t 60 -10" stroke="#1d3c8f" stroke-width="5" fill="none"/>` : '');
    return svgUrl(body, vw, vh, w, h);
  }
  const pages = f.text.content.split('\n\n');
  const txt = (f.pages ? pages[page - 1] : f.text.content) || '';
  const lines = pageLines(txt, f.kind === 'code' ? 60 : 52).slice(0, 34);
  const mono = f.kind === 'code' || f.kind === 'spreadsheet';
  const body = `<rect width="${vw}" height="${vh}" fill="#fff"/>` + lines.map((l, i) => `<text x="90" y="${150 + i * 44}" font-family="${esc(mono ? MONO : FONT)}" font-size="${i === 0 && !mono ? 40 : 28}" font-weight="${i === 0 ? 700 : 400}" fill="${i === 0 ? '#1d1d1f' : '#3a3a3c'}">${esc(l.replace(/\t/g, '    '))}</text>`).join('')
    + `<text x="${vw - 90}" y="${vh - 70}" font-family="${esc(FONT)}" font-size="24" fill="#8e8e93" text-anchor="end">${page}</text>`;
  return svgUrl(body, vw, vh, w, h);
}

function frameArt(f, t, w, h, play = false) {
  const vw = 1000, vh = 562.5;
  let body = sceneArt(f.scene || 'screen-video', vw, vh);
  if (f.frames && f.segs.ocr) {
    // on-screen text visible at t: the latest frame line at or before t (the first one before any)
    let idx = 0;
    f.frames.forEach((fr, i) => { if (fr[0] <= t + 0.01) idx = i; });
    const s = f.segs.ocr[idx];
    const line = f.frames[idx][1];
    const err = /error|exceeded|failed/i.test(line);
    const [x, y, bw, bh] = s.box;
    body += `<rect x="${(x - 0.015) * vw}" y="${(y - 0.012) * vh}" width="${(bw + 0.03) * vw}" height="${(bh + 0.024) * vh}" rx="8" fill="${err ? '#5c1a17' : '#0d2a3d'}" opacity=".92"/>`
      + textAt(line, s.box, vw, vh, { fill: err ? '#ffb4a8' : '#e6f3ff', weight: 600 });
  }
  if (play) body += `<circle cx="${vw / 2}" cy="${vh / 2}" r="46" fill="#000" opacity=".45"/><path d="M ${vw / 2 - 14} ${vh / 2 - 22} L ${vw / 2 + 24} ${vh / 2} L ${vw / 2 - 14} ${vh / 2 + 22} Z" fill="#fff"/>`;
  return svgUrl(body, vw, vh, w, h);
}

// ------------------------------------------------------------------ the banner (CSP-safe: DOM + existing CSS classes)
export function showDemoBanner(doc = globalThis.document) {
  if (!doc || !doc.getElementById) return null;
  const existing = doc.getElementById('demo-banner');
  if (existing) return existing;
  const el = doc.createElement('div');
  el.id = 'demo-banner';
  el.className = 'banner is-info demo-banner';
  el.setAttribute('role', 'status');
  el.setAttribute('data-banner', 'demo');
  const p = doc.createElement('p');
  p.className = 'banner-text';
  const b = doc.createElement('strong');
  b.textContent = 'Preview with sample files';
  p.append(b, ' - nothing from your computer is used. Try “wifi password”, “blue drawer”, “quota exceeded” or lang:python.');
  el.append(p);
  const place = () => {
    const slot = doc.getElementById('view-banners');
    if (!slot) return false;
    if (el.parentNode !== slot) slot.insertBefore(el, slot.firstChild);
    return true;
  };
  // the banners view clears its slot when it mounts: (re)insert once the app is shown, and whenever the slot is emptied
  const tryPlace = () => { if (!place()) setTimeout(tryPlace, 50); };
  tryPlace();
  if (globalThis.MutationObserver) {
    const mo = new MutationObserver(() => { if (!el.isConnected) place(); });
    mo.observe(doc.body || doc.documentElement, { childList: true, subtree: true });
  }
  return el;
}

// =====================================================================================================================
export class DemoEngine {
  constructor(opts = {}) {
    this.opts = { now: Math.floor(Date.now() / 1000), rankCap: 2000, banner: true, ...opts };
    this.kind = 'web';
    this.demo = true;
    this.listeners = new Map();
    this.channels = new Map();
    this.seq = 0;
    this.closed = false;
    this.state = this._initialState();
    this.info = null;
    this.capabilities = null;
    if (this.opts.banner && globalThis.document) showDemoBanner(globalThis.document);
  }

  _initialState() {
    const o = this.opts;
    const files = buildLibrary(o.now);
    const roots = [{ id: 1, kind: 'handle', name: 'Sample files', path: null, state: 'ok', fileCount: files.length, lastScanAt: o.now - 300,
      snapshotAt: null, removable: false, volumeName: null, attention: null, settings: { exclude: [], namesOnly: [] } }];
    const tagNames = [...new Set(files.flatMap((f) => f.tags))];
    return {
      roots, files, tags: tagNames.map((name, i) => ({ id: i + 1, name })),
      saved: [{ id: 1, name: 'Tax receipts', query: 'tag:receipts tag:"tax 2026"', pinned: true },
        { id: 2, name: 'Work recordings', query: 'tag:work has:speech', pinned: true }],
      settings: { ...DEFAULT_SETTINGS, 'ui.firstRunAt': o.now - 3600 },
      models: clone(MODELS), notices: [], batches: [], plans: new Map(), paused: false, dismissed: {},
    };
  }

  _err(code, message, details) { return new SiftError(code, message || code, details || {}); }

  async _enter(method) {
    if (this.closed) throw this._err(ERR.CANCELLED, 'engine closed');
    if (DEMO_UNSUPPORTED.includes(method)) throw this._err(ERR.UNSUPPORTED, 'Not available in the preview with sample files');
  }

  _previewOnly(what) {
    const n = { id: 'demo-' + (++this.seq), level: 'info', code: 'demo', message: `${what} is turned off in this preview. Open Sift without “?demo” to use your own folders.`, at: this.opts.now };
    this.emit('notice', n);
  }

  emit(type, data) {
    for (const fn of [...(this.listeners.get(type) || [])]) {
      try { fn(data); } catch (err) { setTimeout(() => { throw err; }); }
    }
  }

  on(type, fn) {
    if (!EVENT_TYPES.includes(type)) throw this._err(ERR.BAD_REQUEST, `unknown event ${type}`);
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
    return () => { const s = this.listeners.get(type); if (s) s.delete(fn); };
  }

  async close() { this.closed = true; this.listeners.clear(); }

  _get(id) {
    const f = this.state.files.find((x) => x.id === Number(id));
    if (!f) throw this._err(ERR.NOT_FOUND, 'no such file', { id });
    return f;
  }

  _library(ids) { this.emit('library', { added: 0, changed: ids.length, removed: 0, ids: ids.length <= 200 ? ids : undefined }); }

  // ------------------------------------------------------------------ info / status
  _caps() {
    return {
      fileInput: true, directoryPicker: true, nativeFolderDialog: false, persistentFolderAccess: true, watchFolders: true,
      snapshotRoots: false, organize: true, renameFiles: true, moveFiles: true, systemTrash: false, siftTrash: true,
      revealInFileManager: false, openWithDefaultApp: false, quickLook: false, ocrImages: true, imageLabels: true, videoText: true,
      transcribeAudio: true, pdfPageRender: true, frameExtraction: true, threads: false, webgpu: false, offline: false,
      serviceWorker: false, jobsSurviveReload: true, privacyNetLog: false, exportIndex: false, autoBackupFile: false,
    };
  }

  async engineInfo() {
    await this._enter('engineInfo');
    return { engine: 'web', demo: true, version: '0.1.0-preview', commit: 'sample-files', capabilities: this._caps(), limits: { maxFiles: 200000, rankCap: this.opts.rankCap } };
  }

  _queue() {
    const n = this.state.files.length;
    const lane = (done) => ({ queued: 0, running: 0, done, failed: 0, blocked: 0, ratePerMin: null, etaSec: null });
    const count = (fn) => this.state.files.filter(fn).length;
    return {
      paused: this.state.paused, pauseReason: this.state.paused ? 'user' : null, pausedUntil: null, throttled: false,
      lanes: { light: lane(n), heavy: lane(count((f) => f.text.ocr || f.text.transcript)) },
      stages: { text: lane(n), ocr: lane(count((f) => f.text.ocr)), speech: lane(count((f) => f.text.transcript)), video: lane(count((f) => f.frames)) },
      coverage: { files: n, text: count((f) => f.text.content), ocr: count((f) => f.text.ocr), speech: count((f) => f.text.transcript),
        video: count((f) => f.frames), labels: count((f) => f.labels.length) },
      failed: count((f) => f.error), failedByReason: { E_ENCRYPTED: count((f) => f.error === 'E_ENCRYPTED') }, blockedByReason: {},
      current: null, scanning: [], keptPrivate: 0,
    };
  }

  async status() {
    await this._enter('status');
    return { queue: this._queue(), roots: clone(this.state.roots), models: clone(this.state.models), notices: clone(this.state.notices),
      settings: clone(this.state.settings), storage: { persisted: true, usage: 2 * 1024 * 1024, quota: 20 * 1024 * 1024 * 1024 } };
  }

  // ------------------------------------------------------------------ roots (nothing from the user's computer)
  async pickFolders() { await this._enter('pickFolders'); this._previewOnly('Adding folders'); return []; }
  async droppedPaths() { await this._enter('droppedPaths'); return []; }
  async addRoot() { await this._enter('addRoot'); this._previewOnly('Adding folders'); throw this._err(ERR.UNSUPPORTED, 'Adding folders is turned off in the preview'); }
  _root(id) {
    const r = this.state.roots.find((x) => x.id === Number(id));
    if (!r) throw this._err(ERR.NOT_FOUND, 'no such folder', { rootId: id });
    return r;
  }
  async removeRoot(rootId) {
    await this._enter('removeRoot');
    this._root(rootId);
    this.state.roots = this.state.roots.filter((r) => r.id !== Number(rootId));
    const gone = this.state.files.filter((f) => f.rootId === Number(rootId)).length;
    this.state.files = this.state.files.filter((f) => f.rootId !== Number(rootId));
    this.emit('roots', clone(this.state.roots));
    this.emit('library', { added: 0, changed: 0, removed: gone });
  }
  async reconnectRoot(rootId) { await this._enter('reconnectRoot'); return clone(this._root(rootId)); }
  async rescan(rootId, opts = {}) {
    await this._enter('rescan');
    for (const r of this.state.roots) {
      if (rootId != null && r.id !== Number(rootId)) continue;
      r.lastScanAt = Math.floor(Date.now() / 1000);
      const why = r.attention && r.attention.reason;
      if ((opts.acceptLarge && why === 'large_folder') || (opts.acceptMissing && why && why !== 'large_folder')) Object.assign(r, { state: 'ok', attention: null });
    }
    this.emit('roots', clone(this.state.roots));
  }
  async setRootSettings(rootId, s = {}) {
    await this._enter('setRootSettings');
    const r = this._root(rootId);
    // acceptLarge / a new respectGitignore answer the folder's open question (contract.js Root.attention)
    const why = r.attention && r.attention.reason;
    if ((s.acceptLarge && why === 'large_folder') || (s.respectGitignore === false && why === 'many_ignored')) Object.assign(r, { state: 'ok', attention: null });
    const { acceptLarge, ...rules } = s;
    r.settings = { ...r.settings, ...rules };
    this.emit('roots', clone(this.state.roots));
    return clone(r);
  }
  // Code folders (contract.js SkipSummary / ScanPreview): what this sample library can tell from its files; nothing is ever skipped.
  // state.scans[rootId] = {summary, preview} stands in for a scan of a real code folder (tests/web/ui/folders.spec.mjs)
  async rootSkipSummary(rootId, opts = {}) {
    await this._enter('rootSkipSummary');
    const r = this._root(rootId);
    const files = this.state.files.filter((f) => f.rootId === r.id);
    const zero = { files: 0, folders: 0, uncounted: 0 };
    const tops = this._topFolders(files);
    return { rootId: r.id, scannedAt: r.lastScanAt || null, respectGitignore: (r.settings || {}).respectGitignore !== false,
      included: { files: files.length, namesOnly: 0 }, skipped: zero, byReason: [], topSkipped: [],
      topIncluded: tops.map((t) => ({ rel: t.rel, files: t.files, exclude: t.exclude })), projects: [], ...clone(((this.state.scans || {})[r.id] || {}).summary || {}) };
  }

  async scanPreview(rootId) {
    await this._enter('scanPreview');
    const r = this._root(rootId);
    const files = this.state.files.filter((f) => f.rootId === r.id);
    const folders = this._topFolders(files);
    return { rootId: r.id, needsConfirm: Boolean(r.attention && r.attention.reason === 'large_folder'), scannedAt: r.lastScanAt || null,
      files: files.length, looseFiles: files.length - folders.reduce((n, t) => n + t.files, 0), threshold: 50000, maxFiles: null,
      skipped: { files: 0, folders: 0, uncounted: 0 }, folders, ...clone(((this.state.scans || {})[r.id] || {}).preview || {}) };
  }

  _topFolders(files) {
    const n = new Map();
    for (const f of files) { const i = f.relPath.indexOf('/'); if (i > 0) { const k = f.relPath.slice(0, i); n.set(k, (n.get(k) || 0) + 1); } }
    return [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([rel, c]) => ({ rel, name: rel, files: c, skippedFolders: 0, exclude: `${rel}/**`, project: null, kind: null }));
  }

  async listFolders(rootId, rel = '') {
    await this._enter('listFolders');
    this._root(rootId);
    const prefix = rel ? rel.replace(/\/$/, '') + '/' : '';
    const names = new Set();
    for (const f of this.state.files) {
      if (f.rootId !== Number(rootId) || !f.relPath.startsWith(prefix)) continue;
      const rest = f.relPath.slice(prefix.length).split('/');
      if (rest.length > 1 && !rest[0].startsWith('.')) names.add(rest[0]);
    }
    return [...names].sort((a, b) => a.localeCompare(b)).map((name) => ({ name, rel: prefix + name }));
  }
  async pickDestination() { await this._enter('pickDestination'); return null; }

  // ------------------------------------------------------------------ search
  _filterOk(f, flt) {
    const v = fold(flt.value).trim();
    const vals = v.split(',').map((x) => x.trim()).filter(Boolean);
    let ok;
    switch (flt.key) {
      case 'type': ok = vals.some((x) => {
        const a = TYPE_ALIASES[x] || (GROUP_LABELS[x] ? 'g:' + x : KIND_LABELS[x] ? 'k:' + x : null);
        if (flt.op === 'kind') return f.kind === x;
        if (a) return a[0] === 'g' ? f.group === a.slice(2) : f.kind === a.slice(2);
        return f.ext === x.replace(/^\./, '');
      }); break;
      case 'ext': ok = vals.some((x) => f.ext === x.replace(/^\./, '')); break;
      case 'lang': ok = vals.some((x) => (f.lang || '') === (LANG_ALIASES[x] || x)); break;
      case 'tag': ok = vals.some((x) => f.tags.some((t) => fold(t) === x)); break;
      case 'label': ok = vals.some((x) => f.labels.some((l) => fold(l.label) === x && l.confidence >= 0.5)); break;
      case 'in': { const p = v.replace(/^~\//, '').replace(/^\/+|\/+$/g, ''); ok = fold(f.folder + '/').includes('/' + p + '/'); break; }
      case 'is': ok = (v === 'fav' || v === 'favorite' || v === 'starred') ? f.favorite
        : v === 'unnamed' ? f.junkName : v === 'tagged' ? f.tags.length > 0 : v === 'untagged' ? !f.tags.length
          : v === 'duplicate' ? Boolean(f.dupOf || this.state.files.some((x) => x.dupOf === f.id))
            : v === 'unreadable' || v === 'failed' ? Boolean(f.error) : v === 'missing' ? f.status === 'missing' : f.categories.includes(v); break;
      case 'has': ok = v === 'text' ? Boolean(f.text.content || f.text.ocr) : v === 'ocr' ? Boolean(f.text.ocr) : v === 'speech' ? Boolean(f.text.transcript)
        : v === 'tags' ? f.tags.length > 0 : v === 'gps' ? f.gps : false; break;
      case 'date': case 'modified': case 'before': case 'after': {
        const per = parsePeriod(v.replace(/ /g, '-').replace(/^last-(\d+)-days$/, 'last $1 days'), this.opts.now) || parsePeriod(v, this.opts.now);
        if (!per) { ok = true; break; }
        const t = flt.key === 'modified' ? f.mtime : f.date;
        ok = flt.key === 'before' ? t < per[0] : flt.key === 'after' ? t >= per[0] : t >= per[0] && t < per[1];
        break;
      }
      default: ok = true;
    }
    return flt.negated ? !ok : ok;
  }

  /** [{col, kind, text}] in display priority. */
  _fields(f) {
    const ocrKind = f.kind === 'video' ? 'video_text' : f.categories.includes('screenshot') ? 'screenshot_text' : f.kind === 'pdf' ? 'scan_page' : 'photo_text';
    const contentKind = f.kind === 'code' ? 'code' : (f.pages && (f.kind === 'pdf' || f.kind === 'presentation')) ? 'page' : 'text';
    return [
      { col: 'name', kind: 'filename', text: f.name },
      { col: 'title', kind: 'title', text: f.smartTitle || '' },
      { col: 'tags', kind: 'tag', text: f.tags.join(' · ') },
      { col: 'labels', kind: 'label', text: [...f.labels.map((l) => l.label), ...f.categories].join(' · ') },
      { col: 'path', kind: 'folder', text: f.folder },
      { col: 'symbols', kind: 'code', text: f.symbols.map((s) => s.name).join(' ') },
      { col: 'meta', kind: 'meta', text: f.meta || '' },
      { col: 'content', kind: contentKind, text: f.text.content },
      { col: 'ocr', kind: ocrKind, text: f.text.ocr },
      { col: 'transcript', kind: 'speech', text: f.text.transcript },
    ];
  }

  /** Reason priority for the primary "why it matched" line: deep content beats derived titles. */
  _priority(kind, f) {
    if (kind === 'filename') return f.junkName ? 1 : 9;
    return { code: 8, photo_text: 8, screenshot_text: 8, video_text: 8, speech: 8, scan_page: 8, page: 7, text: 7, tag: 5, label: 5, title: 4, meta: 3, folder: 2 }[kind] || 1;
  }

  /** Where in a column the hits cluster best: the range start with the most distinct terms within 120 chars. */
  _anchor(tagged) {
    let best = tagged[0], bestN = 0;
    for (const r of tagged) {
      const n = new Set(tagged.filter((x) => x[0] >= r[0] && x[0] < r[0] + 120).map((x) => x[2])).size;
      if (n > bestN) { best = r; bestN = n; }
    }
    return best[0];
  }

  _reason(f, fld, ranges, terms, anchor = ranges[0][0]) {
    const r = { kind: fld.kind, snippetHtml: snippet(fld.text, ranges, 200, anchor), col: fld.col, charStart: anchor };
    const seg = (f.segs[fld.col] || []).find((s) => s.charStart <= anchor && anchor < s.charEnd);
    if (seg) for (const k of ['t', 'page', 'box']) if (seg[k] !== undefined) r[k] = seg[k];
    if (fld.col === 'content' && f.kind === 'code') r.line = cps(fld.text).slice(0, anchor).filter((ch) => ch === '\n').length + 1;
    if (fld.col === 'symbols') {
      const rank = (x) => Math.max(0, ...terms.flatMap((t) => t.words).map((w) => fold(x.name) === w ? 3 : fold(x.name).split('_').includes(w) ? 2 : termRanges(x.name, { words: [w] }, true).length ? 1 : 0));
      const s = [...f.symbols].sort((a, b) => rank(b) - rank(a))[0];
      if (s) { r.symbol = s.name; r.line = s.line; }
    }
    if (fld.col === 'tags') r.tag = f.tags.find((t) => terms.some((x) => termRanges(t, x, true).length));
    if (fld.col === 'labels') r.label = (f.labels.find((l) => terms.some((x) => termRanges(l.label, x, true).length)) || {}).label || f.categories[0];
    if (fld.col === 'path') r.folder = f.folder.split('/').slice(-2).join('/');
    return r;
  }

  /** Evaluate one file: null when it does not match, else {reasons, score}. */
  _evalFile(f, p, prefix) {
    const fields = this._fields(f);
    const lastIdx = p.terms.length - 1;
    const perField = new Map();          // col -> ranges
    const termHits = [];
    for (let ti = 0; ti < p.terms.length; ti++) {
      const term = p.terms[ti];
      let hit = false;
      for (const fld of fields) {
        if (!fld.text || (term.cols && !term.cols.includes(fld.col))) continue;
        const rs = termRanges(fld.text, term, prefix && ti === lastIdx && !term.quoted);
        if (!rs.length) continue;
        hit = true;
        const list = perField.get(fld.col) || [];
        list.push(...rs.map((r) => [...r, ti]));
        perField.set(fld.col, list);
      }
      if (!hit) return null;
      termHits.push(ti);
    }
    for (const term of p.excluded) {
      if (fields.some((fld) => fld.text && (!term.cols || term.cols.includes(fld.col)) && termRanges(fld.text, term, false).length)) return null;
    }
    if (!p.terms.length) return { reasons: [], score: 0 };
    const reasons = [];
    const weights = { name: 10, title: 6, tags: 5, labels: 2, path: 1, symbols: 6, meta: 1.5, content: 1.4, ocr: 2, transcript: 1.5 };
    let score = 0;
    for (const fld of fields) {
      const rs = perField.get(fld.col);
      if (!rs) continue;
      const covered = new Set(rs.map((r) => r[2])).size;
      score += weights[fld.col] * (covered / p.terms.length) * (1 + Math.min(rs.length, 5) * 0.08);
      const reason = this._reason(f, fld, mergeRanges(rs.map((r) => [r[0], r[1]])), p.terms, this._anchor(rs));
      reason._covered = covered;
      reason._prio = this._priority(fld.kind, f);
      reasons.push(reason);
    }
    // the best reason covers the most terms, then has the highest display priority
    reasons.sort((a, b) => b._covered - a._covered || b._prio - a._prio);
    for (const r of reasons) { delete r._covered; delete r._prio; }
    // hide the folder reason when there is anything better
    const shown = reasons.length > 1 ? reasons.filter((r) => r.kind !== 'folder') : reasons;
    const age = (this.opts.now - f.date) / DAY;
    score *= 1 + 0.3 * Math.pow(0.5, age / 60);
    if (f.favorite) score *= 1.3;
    const stem = fold(f.name.replace(/\.[^.]+$/, ''));
    if (p.plain.some((w) => w === stem)) score *= 1.5;
    if (f.symbols.some((x) => p.plain.includes(fold(x.name)))) score *= 1.5;
    return { reasons: shown, score };
  }

  _hit(f, reasons, score) {
    const reason = reasons && reasons.length ? { ...reasons[0] } : null;
    if (reason) delete reason.charStart;
    return {
      id: f.id, rootId: f.rootId, name: f.name, smartTitle: f.smartTitle, junkName: f.junkName, kind: f.kind, group: f.group,
      ext: f.ext, lang: f.lang, folder: f.folder, relPath: f.relPath, size: f.size, date: f.date, mtime: f.mtime,
      duration: f.duration, width: f.width, height: f.height, favorite: f.favorite, status: f.status, error: f.error,
      pendingDeep: f.pendingDeep, hasThumb: THUMB_KINDS.includes(f.kind), reason,
      moreReasons: reasons ? Math.max(0, reasons.length - 1) : 0, score: Math.round(score * 1000) / 1000,
    };
  }

  _run(q, opts = {}) {
    const p = parseQuery(q || '');
    const typing = opts.mode === 'typing';
    const statusFilter = p.filters.some((x) => x.key === 'is' && fold(x.value) === 'missing');
    const rows = [];
    for (const f of this.state.files) {
      if (!statusFilter && f.status === 'missing') continue;
      if (!p.filters.every((x) => this._filterOk(f, x))) continue;
      const r = this._evalFile(f, p, typing);
      if (r) rows.push({ f, ...r });
    }
    return { p, rows };
  }

  _vocab() {
    if (this._vocabCache) return this._vocabCache;
    const v = new Set();
    for (const f of this.state.files) for (const fl of this._fields(f)) for (const w of fold(fl.text).split(/[^\p{L}\p{N}]+/u)) if (w.length > 3 && !/^\d+$/.test(w)) v.add(w);
    this._vocabCache = v;
    return v;
  }

  _didYouMean(q, p) {
    const vocab = this._vocab();
    let out = q;
    let changed = false;
    for (const w of p.plain) {
      if (w.length < 4 || vocab.has(w)) continue;
      let best = null, bd = 3;
      for (const v of vocab) { if (Math.abs(v.length - w.length) > 2) continue; const d = lev(w, v); if (d < bd || (d === bd && best && v < best)) { bd = d; best = v; } }
      if (best && bd <= (w.length > 6 ? 2 : 1)) { out = out.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), best); changed = true; }
    }
    return changed ? out : null;
  }

  async _superseding(method, channel, fn) {
    const key = method + '\u0000' + channel;
    const mine = ++this.seq;
    this.channels.set(key, mine);
    await this._enter(method);
    await new Promise((r) => setTimeout(r, 0));
    if (this.channels.get(key) !== mine) throw this._err(ERR.SUPERSEDED, 'superseded');
    return fn();
  }

  async search(q, opts = {}) {
    const o = { mode: 'submit', sort: 'relevance', offset: 0, limit: 50, channel: 'main', ...(opts || {}) };
    return this._superseding('search', o.channel, () => {
      const t0 = Date.now();
      const { p, rows } = this._run(q, o);
      let tier = 'ranked';
      const textLen = cps(String(q || '').trim()).length;
      if (o.mode === 'typing' && !p.filters.length && textLen > 0 && textLen < 3) tier = 'names';
      if (rows.length > this.opts.rankCap) tier = 'recent';
      let list = tier === 'names' ? rows.filter((r) => r.reasons.some((x) => x.kind === 'filename' || x.kind === 'title')) : rows;
      const byDate = (a, b) => b.f.date - a.f.date || b.f.id - a.f.id;
      list = [...list].sort(o.sort === 'newest' || tier === 'recent' || !p.terms.length ? byDate : (a, b) => b.score - a.score || byDate(a, b));
      const page = list.slice(o.offset, o.offset + o.limit);
      const didYouMean = !rows.length && p.plain.length && !o.noCorrect ? this._didYouMean(q, p) : null;
      return {
        q, total: list.length, tier, hits: page.map((r) => this._hit(r.f, r.reasons, r.score)), offset: o.offset, limit: o.limit,
        chips: p.chips, scope: p.scope, warnings: p.warnings, terms: p.plain.filter((w) => !STOP.has(w)), corrected: null, didYouMean,
        pending: { text: 0, ocr: 0, speech: 0, video: 0 }, tookMs: Date.now() - t0,
      };
    });
  }

  async facets(q, opts = {}) {
    const o = { channel: 'main', ...(opts || {}) };
    return this._superseding('facets', o.channel, () => {
      const { p, rows } = this._run(q);
      const count = (keyFn) => {
        const m = new Map();
        for (const r of rows) for (const k of [].concat(keyFn(r.f)).filter(Boolean)) m.set(k, (m.get(k) || 0) + 1);
        return [...m.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
      };
      const kinds = count((f) => f.group).map(([v, n]) => ({ value: v, label: GROUP_LABELS[v] || v, count: n, raw: `type:${v}` }));
      const dates = count((f) => dateBucket(f.date, this.opts.now)).map(([v, n]) => ({ value: v,
        label: { today: 'Today', week: 'This week', month: 'This month', year: 'This year', older: 'Older' }[v] || v, count: n,
        raw: { today: 'date:today', week: 'date:this-week', month: 'date:this-month', year: 'date:this-year', older: 'before:this-year' }[v] || `date:${v}` }));
      const folders = count((f) => f.folder).slice(0, 5).map(([v, n]) => {
        const parts = v.split('/').filter(Boolean);
        const tail = parts.slice(-2).join('/');
        return { value: v, label: parts[parts.length - 1], count: n, raw: /\s/.test(tail) ? `in:"${tail}"` : `in:${tail}` };
      });
      const langs = count((f) => f.lang).slice(0, 5).map(([v, n]) => ({ value: v, label: LANGS[v] || v, count: n, raw: `lang:${v}` }));
      const tags = count((f) => f.tags).slice(0, 5).map(([v, n]) => ({ value: v, label: v, count: n, raw: `tag:"${v}"` }));
      const cats = count((f) => f.categories).map(([v, n]) => ({ value: v, label: CAT_LABELS[v] || v, count: n, raw: `is:${v}` }));
      const withoutChip = p.chips.map((c) => ({ raw: c.raw, count: this._run(cps(q).filter((_, i) => i < c.span[0] || i >= c.span[1]).join('')).rows.length }));
      return { total: rows.length, kinds, dates, folders, langs, tags, cats, withoutChip };
    });
  }

  async home() {
    await this._enter('home');
    const files = this.state.files.filter((f) => f.status !== 'missing');
    const recent = [...files].sort((a, b) => b.date - a.date || b.id - a.id).slice(0, 8).map((f) => this._hit(f, null, 0));
    const shelves = SHELVES.map((s) => ({ ...s, count: this._run(s.query).rows.length })).filter((s) => s.count > 0);
    const code = shelves.find((s) => s.id === 'code');
    if (code) {
      const m = new Map();
      for (const f of files) if (f.lang && f.kind === 'code') m.set(f.lang, (m.get(f.lang) || 0) + 1);
      code.sub = [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([l, n]) => ({ label: LANGS[l] || l, query: `lang:${l}`, count: n }));
    }
    const tagCounts = new Map();
    for (const f of files) for (const t of f.tags) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
    const dups = files.filter((f) => f.dupOf);
    return {
      recent, examples: this.state.settings['home.examplesDismissed'] ? [] : EXAMPLES.slice(0, 4), shelves,
      tags: [...tagCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8).map(([name, count]) => ({ name, count, query: `tag:"${name}"` })),
      saved: this.state.saved.filter((s) => s.pinned).map(({ id, name, query }) => ({ id, name, query })),
      duplicates: { files: dups.length, bytes: dups.reduce((s, f) => s + f.size, 0), query: 'is:duplicate' },
      unnamed: { files: files.filter((f) => f.junkName).length, query: 'is:unnamed' },
    };
  }

  async matches(id, q, opts = {}) {
    await this._enter('matches');
    const f = this._get(id);
    const p = parseQuery(q || '');
    const out = [];
    const prio = { ocr: 0, transcript: 0, content: 1 };
    for (const fld of this._fields(f)) {
      if (!['content', 'ocr', 'transcript'].includes(fld.col) || !fld.text) continue;
      const ranges = mergeRanges(p.terms.filter((t) => !t.cols || t.cols.includes(fld.col)).flatMap((t) => termRanges(fld.text, t, false)));
      const segOf = (pos) => (f.segs[fld.col] || []).find((s) => s.charStart <= pos && pos < s.charEnd);
      const groups = [];
      for (const r of ranges) {
        const g = groups[groups.length - 1];
        if (g && r[0] - g[g.length - 1][1] <= 40 && segOf(r[0]) === segOf(g[0][0])) g.push(r); else groups.push([r]);
      }
      for (const g of groups) {
        const r = g[0];
        const m = { kind: fld.kind, snippetHtml: snippet(fld.text, g, 120), col: fld.col, charStart: r[0], _p: prio[fld.col] };
        const seg = segOf(r[0]);
        if (seg) for (const k of ['t', 'page', 'box']) if (seg[k] !== undefined) m[k] = seg[k];
        if (f.kind === 'code') m.line = cps(fld.text).slice(0, r[0]).filter((ch) => ch === '\n').length + 1;
        out.push(m);
      }
    }
    out.sort((a, b) => a._p - b._p || a.charStart - b.charStart);
    for (const m of out) delete m._p;
    return out.slice(0, (opts && opts.limit) || 5);
  }

  async getFile(id) {
    await this._enter('getFile');
    const f = this._get(id);
    const stages = { hash: 'done', meta: 'done', text: f.error ? 'failed' : 'done' };
    if (f.kind === 'image' || f.categories.includes('scan') || f.kind === 'design') stages.ocr = 'done';
    if (f.kind === 'image') stages.labels = 'done';
    if (f.kind === 'audio' || f.kind === 'video') stages.speech = 'done';
    if (f.kind === 'video') stages.video = 'done';
    const dups = this.state.files.filter((x) => x.id !== f.id && (x.dupOf === f.id || f.dupOf === x.id || (f.dupOf && x.dupOf === f.dupOf)));
    return {
      ...this._hit(f, null, 0), path: f.path, mime: f.mime, ctime: f.ctime, takenAt: f.takenAt, pages: f.pages, gps: f.gps,
      camera: f.camera, tags: [...f.tags], labels: clone(f.labels), suggestedTags: f.suggestedTags.filter((t) => !f.tags.includes(t) && !(this.state.dismissed[f.id] || []).includes(t)),
      symbols: clone(f.symbols), categories: [...f.categories], stages,
      duplicates: dups.map((x) => ({ id: x.id, path: x.path })), available: true, unavailableReason: null,
      textStats: { content: cps(f.text.content).length, ocr: cps(f.text.ocr).length, transcript: cps(f.text.transcript).length },
    };
  }

  async getText(id, opts = {}) {
    const o = { col: 'content', offset: 0, limit: 200000, ...(opts || {}) };
    await this._enter('getText');
    const f = this._get(id);
    if (!['content', 'ocr', 'transcript'].includes(o.col)) throw this._err(ERR.BAD_REQUEST, 'bad column', { col: o.col });
    const all = cps(f.text[o.col]);
    const text = all.slice(o.offset, o.offset + o.limit);
    const end = o.offset + text.length;
    const full = all.join('');
    const marks = o.q ? mergeRanges(parseQuery(o.q).terms.filter((t) => !t.cols || t.cols.includes(o.col)).flatMap((t) => termRanges(full, t, false)))
      .filter(([a, b]) => b > o.offset && a < end).map(([a, b]) => [Math.max(a, o.offset) - o.offset, Math.min(b, end) - o.offset]) : [];
    const segments = (f.segs[o.col] || []).filter((s) => s.charEnd > o.offset && s.charStart < end)
      .map((s) => ({ ...s, charStart: Math.max(0, s.charStart - o.offset), charEnd: Math.min(end, s.charEnd) - o.offset }));
    return { text: text.join(''), marks, segments, offset: o.offset, truncated: end < all.length, total: all.length };
  }

  // ------------------------------------------------------------------ page methods (URLs: generated SVG drawings)
  _art(f, size) {
    const aspect = f.kind === 'video' ? 16 / 9 : f.kind === 'presentation' ? 16 / 9 : (f.kind === 'pdf') ? 1 / 1.414 : f.width && f.height ? f.width / f.height : 4 / 3;
    const w = size, h = Math.round(size / aspect);
    if (f.kind === 'image' || f.kind === 'design') return imageArt(f, w, h);
    if (f.kind === 'video') return frameArt(f, f.frames ? f.frames[0][0] : 0, w, h, true);
    if (f.kind === 'pdf' || f.kind === 'presentation') return pageArt(f, 1, w, h);
    return null;
  }
  async mediaUrl(id) { const f = this._get(id); return f.kind === 'image' || f.kind === 'design' ? this._art(f, 1600) : null; }
  async thumbnailUrl(id, opts = {}) {
    const f = this._get(id);
    if (!THUMB_KINDS.includes(f.kind) || f.error) return null;
    const s = [96, 256, 1024].includes(opts && opts.size) ? opts.size : 256;
    return this._art(f, Math.max(s * 2, 256));
  }
  async frameUrl(id, t) { const f = this._get(id); return f.kind === 'video' ? frameArt(f, Number(t) || 0, 1280, 720) : null; }
  async pageUrl(id, page, opts = {}) {
    const f = this._get(id);
    if (!f.pages || f.error) return null;
    const w = Number(opts && opts.width) || 1200;
    const n = Math.min(Math.max(1, page | 0), f.pages);
    return pageArt(f, n, w, f.kind === 'presentation' ? Math.round(w * 9 / 16) : Math.round(w * 1.414));
  }
  async releaseUrl() { /* data: URLs, nothing to revoke */ }

  // ------------------------------------------------------------------ actions
  async open(id) { await this._enter('open'); this._get(id); this._previewOnly('Opening sample files'); return { opened: false, revealed: false }; }
  async reveal() { await this._enter('reveal'); }
  async quickLook() { await this._enter('quickLook'); }
  async markOpened(id) { await this._enter('markOpened'); this._get(id).lastOpened = Math.floor(Date.now() / 1000); }
  async prioritize() { await this._enter('prioritize'); }
  async retry() { await this._enter('retry'); return { requeued: 0 }; }
  async pause(opts = {}) {
    await this._enter('pause');
    this.state.paused = true;
    const q = this._queue();
    q.pausedUntil = (opts && opts.until) || null;
    this.emit('queue', q);
    return q;
  }
  async resume() { await this._enter('resume'); this.state.paused = false; const q = this._queue(); this.emit('queue', q); return q; }

  // ------------------------------------------------------------------ tags, favorites, saved searches (in memory)
  _validTag(name) {
    const n = String(name || '').trim().normalize('NFC');
    if (!n || cps(n).length > 40 || /["\u0000-\u001f]/.test(n) || n.startsWith('#')) throw this._err(ERR.BAD_REQUEST, 'Tag names are 1–40 characters, without quotes', { name });
    return n;
  }
  async listTags() {
    await this._enter('listTags');
    return this.state.tags.map((t) => ({ id: t.id, name: t.name, count: this.state.files.filter((f) => f.tags.some((x) => fold(x) === fold(t.name))).length }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }
  async tagFiles(ids, names) {
    await this._enter('tagFiles');
    const clean = names.map((n) => this._validTag(n));
    for (const n of clean) if (!this.state.tags.some((t) => fold(t.name) === fold(n))) this.state.tags.push({ id: Math.max(0, ...this.state.tags.map((t) => t.id)) + 1, name: n });
    for (const id of ids) { const f = this._get(id); for (const n of clean) if (!f.tags.some((t) => fold(t) === fold(n))) f.tags.push(n); }
    this._vocabCache = null;
    this._library(ids);
  }
  async untagFiles(ids, names) {
    await this._enter('untagFiles');
    for (const id of ids) { const f = this._get(id); f.tags = f.tags.filter((t) => !names.some((n) => fold(n) === fold(t))); }
    this.state.tags = this.state.tags.filter((t) => this.state.files.some((f) => f.tags.some((x) => fold(x) === fold(t.name))));
    this._library(ids);
  }
  async renameTag(oldName, newName) {
    await this._enter('renameTag');
    const n = this._validTag(newName);
    const ids = [];
    for (const f of this.state.files) if (f.tags.some((t) => fold(t) === fold(oldName))) {
      f.tags = [...new Set(f.tags.map((t) => (fold(t) === fold(oldName) ? n : t)))];
      ids.push(f.id);
    }
    this.state.tags = this.state.tags.filter((t) => fold(t.name) !== fold(oldName));
    if (!this.state.tags.some((t) => fold(t.name) === fold(n))) this.state.tags.push({ id: Math.max(0, ...this.state.tags.map((t) => t.id)) + 1, name: n });
    this._library(ids);
  }
  async deleteTag(name) {
    await this._enter('deleteTag');
    const ids = [];
    for (const f of this.state.files) if (f.tags.some((t) => fold(t) === fold(name))) { f.tags = f.tags.filter((t) => fold(t) !== fold(name)); ids.push(f.id); }
    this.state.tags = this.state.tags.filter((t) => fold(t.name) !== fold(name));
    this._library(ids);
  }
  async setFavorite(ids, on) { await this._enter('setFavorite'); for (const id of ids) this._get(id).favorite = Boolean(on); this._library(ids); }
  async dismissLabel(id, label) {
    await this._enter('dismissLabel');
    const f = this._get(id);
    f.suggestedTags = f.suggestedTags.filter((t) => t !== label);
    (this.state.dismissed[id] ||= []).push(label);
  }
  async listSaved() { await this._enter('listSaved'); return clone(this.state.saved); }
  async saveSearch(name, query) {
    await this._enter('saveSearch');
    if (this.state.saved.some((s) => fold(s.name) === fold(name))) throw this._err(ERR.CONFLICT, 'A saved search with this name exists', { reason: 'name_exists', name });
    const id = Math.max(0, ...this.state.saved.map((s) => s.id)) + 1;
    this.state.saved.push({ id, name, query, pinned: true });
    return { id };
  }
  async renameSaved(id, name) {
    await this._enter('renameSaved');
    const s = this.state.saved.find((x) => x.id === Number(id));
    if (!s) throw this._err(ERR.NOT_FOUND, 'no such saved search', { id });
    s.name = name;
  }
  async deleteSaved(id) { await this._enter('deleteSaved'); this.state.saved = this.state.saved.filter((x) => x.id !== Number(id)); }

  // ------------------------------------------------------------------ organize (simulated on the sample list only)
  _suggest(id) {
    const f = this._get(id);
    if (!f.junkName || !f.smartTitle) return { id: f.id, current: f.name, suggested: null, reason: 'The name already describes the file' };
    const d = new Date(f.date * 1000).toISOString().slice(0, 10);
    const stem = f.smartTitle.replace(/^(Screenshot|Photo|Voice memo|Podcast|Screen recording|Tutorial|Idea|Poster|Whiteboard):\s*/i, '')
      .replace(/[/:\\]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 60);
    const why = f.text.ocr ? (f.kind === 'video' ? 'From the text on screen' : 'From the text in the image') : f.text.transcript ? 'From what is said'
      : f.kind === 'code' ? 'From the code' : f.labels.length ? 'From what is in the photo' : 'From the file contents';
    return { id: f.id, current: f.name, suggested: `${d} ${stem}.${f.ext}`, reason: why };
  }
  async suggestNames(ids) { await this._enter('suggestNames'); return ids.map((id) => this._suggest(id)); }

  async planOrganize(req = {}) {
    await this._enter('planOrganize');
    const op = req.op || 'rename';
    if (!['rename', 'move', 'trash', 'dedupe'].includes(op)) throw this._err(ERR.BAD_REQUEST, 'bad op', { op });
    const ids = op === 'dedupe' ? this.state.files.filter((f) => f.dupOf).map((f) => f.id) : (req.ids || []);
    const items = [];
    let seq = 0, bytes = 0;
    for (const id of ids) {
      const f = this._get(id);
      seq += 1;
      let dst = null, kind = op;
      if (op === 'rename') dst = f.folder + '/' + ((req.names && req.names[id]) || this._suggest(id).suggested || f.name);
      else if (op === 'move') dst = '/Sample files/' + String(req.dest || 'Sorted').replace(/^\/+/, '').replace(/^Sample files\//, '') + '/' + f.name;
      else kind = 'trash';
      bytes += f.size;
      const item = { seq, id, kind, src: f.path, dst, displaySrc: f.relPath, displayDst: dst ? dst.split('/').slice(-2).join('/') : null, status: 'ok' };
      if (op === 'dedupe') item.note = 'tags and ☆ move to the kept file';
      items.push(item);
    }
    const planId = 'P' + String(++this.seq).padStart(25, '0');
    const n = items.length;
    const plan = { planId, planHash: 'demo' + this.seq, op, title: `${op[0].toUpperCase()}${op.slice(1)} ${n} sample file${n === 1 ? '' : 's'}`,
      items, totals: { count: n, bytes, skipped: 0 },
      warnings: [{ code: 'demo', message: 'Preview: only the sample list changes, nothing on your computer.', count: n }],
      expiresAt: Math.floor(Date.now() / 1000) + 900 };
    this.state.plans.set(planId, plan);
    return clone(plan);
  }

  async applyPlan(planId, planHash) {
    await this._enter('applyPlan');
    const plan = this.state.plans.get(planId);
    if (!plan || plan.planHash !== planHash) throw this._err(ERR.PLAN_STALE, 'The preview is out of date', { planId });
    this.state.plans.delete(planId);
    const batchId = 'B' + String(++this.seq).padStart(25, '0');
    const ok = plan.items.filter((i) => i.status !== 'skip');
    const now = Math.floor(Date.now() / 1000);
    const batch = { id: batchId, op: plan.op, state: 'applying', title: plan.title, createdAt: now, appliedAt: now,
      counts: { total: ok.length, done: 0, skipped: 0, failed: 0 }, undoOf: null, undoneBy: null, canUndo: false, _undo: [] };
    this.state.batches.unshift(batch);
    let done = 0;
    const step = () => {
      if (done < ok.length) {
        const it = ok[done++];
        const f = this.state.files.find((x) => x.id === it.id);
        if (f && it.dst) {
          batch._undo.push({ id: f.id, path: f.path, name: f.name, relPath: f.relPath, folder: f.folder, junkName: f.junkName });
          f.path = it.dst; f.name = it.dst.split('/').pop(); f.relPath = it.dst.replace(/^\/Sample files\//, ''); f.folder = it.dst.slice(0, it.dst.lastIndexOf('/'));
          if (plan.op === 'rename') f.junkName = false;
        }
        if (f && it.kind === 'trash') { batch._undo.push({ restore: f }); this.state.files = this.state.files.filter((x) => x !== f); }
        batch.counts.done = done;
        this.emit('batch', { batchId, state: 'applying', done, total: ok.length, failed: 0 });
        setTimeout(step, 40);
      } else {
        batch.state = 'done';
        batch.canUndo = true;
        this._vocabCache = null;
        this.emit('batch', { batchId, state: 'done', done, total: ok.length, failed: 0 });
        this._library(ok.map((i) => i.id).filter(Boolean));
      }
    };
    setTimeout(step, 40);
    return { batchId };
  }

  async listBatches(opts = {}) {
    await this._enter('listBatches');
    return this.state.batches.slice(0, (opts && opts.limit) || 50).map(({ _undo, ...b }) => clone(b));
  }

  async recoverBatch(batchId, action) {
    await this._enter('recoverBatch');
    const b = this.state.batches.find((x) => x.id === batchId);
    if (!b) throw this._err(ERR.NOT_FOUND, 'no such batch', { batchId });
    if (!['undo', 'finish', 'leave'].includes(action)) throw this._err(ERR.BAD_REQUEST, 'bad action', { action });
    if (action !== 'undo') { if (action === 'leave') b.state = 'abandoned'; return null; }
    // undo: put the sample list back right away, then hand the UI an empty, already-done plan
    for (const u of [...b._undo].reverse()) {
      if (u.restore) { this.state.files.push(u.restore); continue; }
      const f = this.state.files.find((x) => x.id === u.id);
      if (f) Object.assign(f, { path: u.path, name: u.name, relPath: u.relPath, folder: u.folder, junkName: u.junkName });
    }
    this.state.files.sort((x, y) => x.id - y.id);
    b._undo = [];
    b.canUndo = false;
    b.state = 'undone';
    this._vocabCache = null;
    this._library(this.state.files.map((f) => f.id));
    const planId = 'P' + String(++this.seq).padStart(25, '0');
    const plan = { planId, planHash: 'demo' + this.seq, op: 'undo', title: `Undo: ${b.title}`, items: [], totals: { count: 0, bytes: 0, skipped: 0 },
      warnings: [], expiresAt: Math.floor(Date.now() / 1000) + 900 };
    this.state.plans.set(planId, plan);
    return clone(plan);
  }

  async emptySiftTrash() { await this._enter('emptySiftTrash'); return { removed: 0, bytes: 0 }; }

  // ------------------------------------------------------------------ models (the sample library is already read)
  async listModels() { await this._enter('listModels'); return clone(this.state.models); }
  async downloadModels() { await this._enter('downloadModels'); throw this._err(ERR.UNSUPPORTED, 'The preview needs no downloads: the sample files are already read'); }
  async cancelDownload() { await this._enter('cancelDownload'); }
  async removeModel() { await this._enter('removeModel'); throw this._err(ERR.UNSUPPORTED, 'Not available in the preview with sample files'); }

  // ------------------------------------------------------------------ settings, privacy, data
  async getSettings() { await this._enter('getSettings'); return clone(this.state.settings); }
  async setSettings(patch) {
    await this._enter('setSettings');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw this._err(ERR.BAD_REQUEST, 'settings patch must be an object');
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULT_SETTINGS)) throw this._err(ERR.BAD_REQUEST, `unknown setting ${k}`, { key: k });
      const chk = SETTING_CHECKS[k];
      const typeOk = chk ? chk(v) : (DEFAULT_SETTINGS[k] === null || typeof v === typeof DEFAULT_SETTINGS[k] || v === null);
      if (!typeOk) throw this._err(ERR.BAD_REQUEST, `bad value for ${k}`, { key: k });
    }
    Object.assign(this.state.settings, patch);
    this.emit('settings', clone(this.state.settings));
    return clone(this.state.settings);
  }

  async privacyReport() {
    await this._enter('privacyReport');
    return {
      locations: [{ label: 'Sample library (this tab only, in memory)', path: 'Nothing is stored', bytes: 0 }],
      network: { allowedHosts: ['this site'], log: [] },
      guard: { engine: 'web', csp: true, sw: false, crossOriginIsolated: globalThis.crossOriginIsolated === true, violations: 0, sharedOrigin: true },
    };
  }

  async exportUserData() {
    await this._enter('exportUserData');
    return {
      format: 'sift-userdata', version: 1, exportedAt: Math.floor(Date.now() / 1000),
      tags: this.state.tags.map((t) => t.name), saved: this.state.saved.map(({ name, query }) => ({ name, query })),
      files: this.state.files.filter((f) => f.tags.length || f.favorite).map((f) => ({ relPath: f.relPath, root: 'Sample files', size: f.size, tags: f.tags, favorite: f.favorite })),
      dismissed: clone(this.state.dismissed), settings: clone(this.state.settings),
    };
  }
  async importUserData(doc) {
    await this._enter('importUserData');
    if (!doc || doc.format !== 'sift-userdata') throw this._err(ERR.BAD_REQUEST, 'This is not a Sift backup file');
    let matched = 0;
    for (const e of doc.files || []) {
      const f = this.state.files.find((x) => x.relPath === e.relPath);
      if (f) { matched += 1; f.tags = [...new Set([...f.tags, ...(e.tags || [])])]; f.favorite = f.favorite || Boolean(e.favorite); }
    }
    return { matched, pending: (doc.files || []).length - matched };
  }
  async exportIndex() { await this._enter('exportIndex'); throw this._err(ERR.UNSUPPORTED, 'Not available in the preview with sample files'); }
  async wipeAll(confirm) {
    await this._enter('wipeAll');
    if (confirm !== 'DELETE') throw this._err(ERR.BAD_REQUEST, 'Type DELETE to confirm');
    // nothing is stored: start the sample library again
    this.state = this._initialState();
    this.emit('roots', clone(this.state.roots));
    this._library(this.state.files.map((f) => f.id));
  }
  async dismissNotice(id) { await this._enter('dismissNotice'); this.state.notices = this.state.notices.filter((n) => n.id !== id); }
}

function lev(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 3;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

/** True when the page asked for the sample-files preview (?demo, ?demo=1, #demo). */
export function isDemoLocation(loc = globalThis.location) {
  if (!loc) return false;
  const qs = new URLSearchParams(loc.search || '');
  const v = qs.get('demo');
  return (v !== null && v !== '0' && v !== 'false') || /^#demo\b/.test(loc.hash || '');
}
