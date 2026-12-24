// DemoEngine: the §6.2 engine interface over a built-in SAMPLE library (docs/SPEC.md §6; docs/V2-PLAN.md W3-SHOWCASE).
// Owner: W3-SHOWCASE (was PREVIEW).
//
// Selected by engine/index.js when the page URL has ?demo or #demo. Nothing here touches the user's computer: no
// folder pickers, no storage, no network. The library is ~55 made-up files with badly chosen names (IMG_4821.jpg,
// Untitled 3.docx, recording.m4a, final_v2.py…) whose smart titles, text in photos, words said in recordings,
// on-screen text in videos, code symbols, tags and labels make them findable. Search is a small in-memory matcher
// (AND of words, phrases, -exclusions, field prefixes, the common filters of §8.1) with why-it-matched snippets, plus
// a small table of related words (RELATED) that stands in for the meaning and photo models of the real engine: a few
// files come back as "Similar meaning" or "Looks like". Recordings and videos have no sound or moving picture, so
// mediaUrl() gives null for them and the preview shows the frame and the timeline (never "can't play").
// Thumbnails, page renders and video frames are SVG drawings generated from the sample text, so the OCR boxes and
// on-screen text line up with what is drawn. The toolbar's "Sample library" chip (ui/views/topbar.js) reads
// info.demo and info.examples. Adapted from FakeEngine in tests/web/lib.mjs (P00).
import { SiftError, ERR, THUMB_SIZES } from './contract.js';
import * as folders from './demo-folders.js';
import { cleanFolderName, freeFolderName, validRules } from './core/folders.js';
import { nameKey } from './core/naming.js';
import { parsePeriod, bucket as dateBucket } from './core/dates.js';

const DAY = 86400;
const EVENT_TYPES = ['queue', 'library', 'roots', 'models', 'batch', 'notice', 'settings', 'storage', 'update', 'bye',
  'capabilities'];
const DEMO_UNSUPPORTED = ['pickDestination', 'droppedPaths', 'reveal', 'quickLook', 'emptySiftTrash', 'openWithApps', 'appIcons', 'openWith', 'openWithRules',
  'forgetOpenWith'];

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
    ocr: ['GUEST WI-FI', 'Network: Pelican-Guest', 'WiFi password: sunflower-2291', 'Please ask before streaming'], at: [0.17, 0.36, 0.076, 0.038],
    labels: [['text', 0.91], ['paper', 0.74]], tags: ['home'] },
  { rel: 'Desktop/Screenshot 2026-12-14 at 09.12.44.png', kind: 'image', ext: 'png', size: 512338, ago: 6, dims: [2880, 1800], junk: true,
    title: 'Screenshot: Error 507 — storage quota exceeded', scene: 'console', cats: ['screenshot'],
    ocr: ['kestrel-staging · Deployments', 'Error 507: storage quota exceeded', 'Project kestrel-staging is using 10.2 GB of 10 GB', 'Delete old builds or upgrade your plan', 'Build 4821 failed at 09:12'], at: [0.1, 0.2, 0.07, 0.045],
    tags: ['work'] },
  { rel: 'Desktop/Screenshot 2026-11-28 at 21.40.03.png', kind: 'image', ext: 'png', size: 731002, ago: 22, dims: [2880, 1800], junk: true,
    title: 'Screenshot: Boarding pass GL 1351 Lisbon → London', scene: 'pass', cats: ['screenshot'],
    ocr: ['Gull Air · Boarding pass', 'GL 1351  Lisbon (LIS) → London (LGW)', 'Booking reference: QX7P2L', 'Seat 14C · Boarding 06:25 · Gate 22', 'Passenger: A. SILVA'], at: [0.1, 0.18, 0.066, 0.068],
    tags: ['travel'] },
  { rel: 'Desktop/Screen Shot 2025-06-03 at 18.20.01.png', kind: 'image', ext: 'png', size: 455120, ago: 565, dims: [2560, 1600], junk: true,
    title: 'Screenshot: Lemon olive oil cake recipe', scene: 'recipe', cats: ['screenshot'],
    ocr: ['Lemon olive oil cake', '3 eggs · 200 g sugar · 2 lemons', '120 ml olive oil · 180 g flour', 'Bake 40 minutes at 180°C'], at: [0.06, 0.26, 0.07, 0.06],
    tags: ['recipes'] },
  { rel: 'Pictures/2026/IMG_5102.HEIC', kind: 'image', ext: 'heic', size: 2311840, ago: 124, dims: [4032, 3024], junk: true,
    title: 'Dog on the beach', camera: 'iPhone 15 Pro', gps: true, scene: 'beach-dog', cats: ['photo'],
    labels: [['dog', 0.95], ['beach', 0.86], ['sea', 0.7]], suggested: ['pets'], tags: ['holiday 2026'], fav: true },
  { rel: 'Pictures/2026/IMG_5103.HEIC', kind: 'image', ext: 'heic', size: 2201002, ago: 124, dims: [4032, 3024], junk: true,
    title: 'Sunset over the sea', camera: 'iPhone 15 Pro', gps: true, scene: 'sunset', cats: ['photo'],
    labels: [['sunset', 0.9], ['sea', 0.78]], tags: ['holiday 2026'] },
  { rel: 'Downloads/IMG_5102 copy.HEIC', kind: 'image', ext: 'heic', size: 2311840, ago: 110, dims: [4032, 3024], junk: true,
    title: 'Dog on the beach', scene: 'beach-dog', cats: ['photo'], labels: [['dog', 0.95], ['beach', 0.86]], dupOf: 'Pictures/2026/IMG_5102.HEIC' },
  { rel: 'Pictures/2026/IMG_5230.jpg', kind: 'image', ext: 'jpg', size: 3001221, ago: 120, dims: [3024, 4032], junk: true,
    title: 'Menu at Tasca do Mar', camera: 'iPhone 15 Pro', gps: true, scene: 'menu', cats: ['photo'],
    ocr: ['TASCA DO MAR', 'Grilled sardines  12.50', 'Octopus salad  9.00', 'Clams Bulhão Pato  14.00', 'Custard tart  2.00'], at: [0.22, 0.24, 0.05, 0.04],
    labels: [['menu', 0.82], ['text', 0.8]], tags: ['holiday 2026'] },
  { rel: 'Pictures/2025/IMG_0412.JPG', kind: 'image', ext: 'jpg', size: 1987001, ago: 380, dims: [4032, 3024], junk: true,
    title: 'Parking sign: Level P3, Row F, Bay 117', camera: 'iPhone 13', scene: 'sign', cats: ['photo'],
    ocr: ['LEVEL P3', 'ROW F · BAY 117', 'Pay at the machine before returning'], at: [0.3, 0.34, 0.06, 0.05], labels: [['sign', 0.77]] },
  { rel: 'Pictures/IMG_3377.JPG', kind: 'image', ext: 'jpg', size: 2456000, ago: 33, dims: [4032, 3024], junk: true,
    title: 'Whiteboard: Q1 roadmap', camera: 'iPhone 15 Pro', scene: 'whiteboard', cats: ['photo'],
    ocr: ['Q1 roadmap', '1. Offline search everywhere', '2. Speech in 12 languages', '3. Smart rename suggestions', 'Owner: Ana · review Jan 15'], at: [0.13, 0.15, 0.082, 0.05],
    labels: [['whiteboard', 0.88], ['text', 0.85]], tags: ['work'] },
  { rel: 'Pictures/IMG_6610.jpg', kind: 'image', ext: 'jpg', size: 1755230, ago: 9, dims: [3024, 4032], junk: true,
    title: 'Receipt — Café Pelicano, €7.90', camera: 'iPhone 15 Pro', scene: 'receipt', cats: ['photo', 'receipt'],
    ocr: ['CAFÉ PELICANO', 'Rua Augusta 41, Lisboa', '2 x Flat white  6.40', '1 x Pastel de nata  1.50', 'TOTAL EUR  7.90', 'VISA ****2291'], at: [0.2, 0.17, 0.041, 0.028],
    labels: [['receipt', 0.93]], tags: ['receipts'] },
  { rel: 'Pictures/2026/IMG_5398.jpg', kind: 'image', ext: 'jpg', size: 2650300, ago: 70, dims: [4032, 3024], junk: true,
    title: 'Mountain lake at Serra da Estrela', camera: 'iPhone 15 Pro', gps: true, scene: 'mountain', cats: ['photo'],
    labels: [['mountain', 0.89], ['lake', 0.81]] },
  { rel: 'Design/Untitled-1.psd', kind: 'design', ext: 'psd', size: 18874368, ago: 52, junk: true, title: 'Poster: Harbour Nights — live at the Lighthouse',
    scene: 'poster', ocr: ['HARBOUR NIGHTS', 'Pelican Brass · live at the Lighthouse', 'Friday 23 January · 21:00'], at: [0.08, 0.64, 0.072, 0.035] },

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
    title: 'Luna learning to fetch on the beach', camera: 'iPhone 15 Pro', gps: true, scene: 'beach-fetch', labels: [['dog', 0.92], ['beach', 0.8]],
    speech: [[2, 'Luna, fetch! Go on, fetch the ball!'], [14, 'Good girl, good girl Luna!'], [25, 'One more time.']], tags: ['holiday 2026', 'pets'] },
  { rel: 'Movies/video1.mp4', kind: 'video', ext: 'mp4', size: 152003000, ago: 58, duration: 412, dims: [1920, 1080], junk: true,
    title: 'Tutorial: replacing a bike chain', scene: 'workshop',
    frames: [[8, 'How to replace a bike chain', 'mid'], [95, 'Step 3: remove the quick link', 'low'], [230, 'Step 5: count 108 links', 'low']],
    speech: [[5, 'Today we are replacing the chain on a road bike.'], [90, 'Squeeze the quick link with the pliers to open it.'], [225, 'A new chain usually needs a hundred and eight links.']] },
  { rel: 'Movies/standup-demo.mov', kind: 'video', ext: 'mov', size: 15728640, ago: 5, duration: 42, dims: [1920, 1080], title: 'Standup demo: deploy the staging server',
    scene: 'screen-video', frames: [[12, 'Staging: OK', 'top'], [30, 'Build 4822 passed', 'low']],
    speech: [[2, 'Okay, next we deploy the staging server and check the dashboard.'], [5.5, 'Everything is green.']], tags: ['work'] },

  // ---------------------------------------------------------------- code
  { rel: 'Code/billing/final_v2.py', kind: 'code', ext: 'py', lang: 'python', size: 1822, ago: 8, junk: true, title: 'Invoice parser for supplier invoices',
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
  { rel: 'Downloads/tickets (2).pdf', kind: 'pdf', ext: 'pdf', size: 65536, ago: 7, junk: true, title: 'Concert tickets — Harbour Nights, 23 January',
    content: ['Harbour Nights · 2 tickets\nPelican Brass, live at the Lighthouse\nFriday 23 January 2027 · doors 20:00\nOrder HN-20817 · Row D, seats 11 and 12'], tags: ['music'] },
];

const SORT_VALUES = ['relevance', 'newest', 'largest', 'name'];
/** Added to the library most recently, newest first (the rest was there from the start): in the order of the dates shown. */
const ADDED = ['Documents/Work/final_FINAL_v3.pptx', 'Pictures/IMG_6610.jpg', 'Movies/Screen Recording 2026-12-01 at 10.14.22.mov',
  'Desktop/Screenshot 2026-11-28 at 21.40.03.png', 'Pictures/IMG_3377.JPG', 'Pictures/2026/IMG_5398.jpg', 'Pictures/2026/IMG_5102.HEIC', 'Documents/Receipts/Receipt-Mercado-Azul-2026-12-01.pdf',
  'Design/Untitled-1.psd', 'Pictures/2026/IMG_5103.HEIC', 'Voice Memos/recording.m4a', 'Desktop/Screen Shot 2025-06-03 at 18.20.01.png'];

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
/** The searches the empty search field suggests in turn (info.examples). Each finds something (tests). */
export const DEMO_QUERIES = Object.freeze(['wifi password', 'blue drawer', 'quota exceeded', 'puppy by the ocean', 'what I pay for power', 'invoice parser', 'receipts last 30 days']);

// Words that mean nearly the same, standing in for the real engine's meaning and photo models. A search whose words
// are all covered by a file's own words or by a related one finds that file too.
const RELATED = [
  ['power', 'energy', 'electricity', 'electric', 'kwh'], ['pay', 'paying', 'cost', 'costs', 'price', 'bill', 'bills', 'due', 'total', 'owe'],
  ['apartment', 'lease', 'rent', 'renting'], ['contract', 'agreement', 'lease', 'signed'],
  ['puppy', 'dog', 'doggo', 'collie', 'luna'], ['jab', 'jabs', 'shot', 'shots', 'vaccine', 'vaccination', 'rabies', 'booster'],
  ['flight', 'plane', 'flying', 'boarding', 'airline'], ['ticket', 'tickets', 'pass'], ['ocean', 'sea', 'beach', 'seaside', 'coast'],
  ['snowy', 'snow', 'peak', 'peaks', 'mountain', 'mountains', 'hills'], ['lake', 'water'], ['dusk', 'evening', 'sunset', 'sundown'],
  ['car', 'vehicle', 'motor'], ['cover', 'insurance', 'policy'], ['job', 'role', 'applying', 'application', 'career'],
  ['cake', 'dessert', 'baking', 'bake', 'pudding'], ['restaurant', 'menu', 'dinner', 'lunch', 'eating', 'grilled'], ['gig', 'concert', 'live', 'show', 'band'],
  ['bicycle', 'bike', 'cycling'], ['repair', 'repairing', 'fixing', 'replacing', 'replace'], ['heating', 'boiler', 'radiator'],
];
const FILLER = new Set(['what', 'where', 'when', 'who', 'how', 'much', 'many', 'do', 'does', 'did', 'i', 'we', 'my', 'our', 'me', 'us', 'are', 'was', 'were', 'about', 'from', 'some', 'that', 'this', 'have',
  'photo', 'photos', 'picture', 'pictures', 'file', 'files', 'find', 'show']);
const MODELS = [
  { id: 'tesseract-eng', label: 'Text in images', purpose: 'Reads text in screenshots, photos and scans',
    bytes: 4113088, licence: 'Apache-2.0', bundle: true, feature: 'ocr' },
  { id: 'potion-base-8M', label: 'Meaning search', purpose: 'Finds files by what they mean, not only the words they use',
    bytes: 7898627, licence: 'MIT', bundle: false, feature: 'meaning', auto: true },
  { id: 'tinyclip-39m', label: 'Photo search', purpose: 'Finds photos by what they show (a dog on a beach, a receipt, a whiteboard)',
    bytes: 88383814, licence: 'MIT', bundle: true, feature: 'photos' },
  { id: 'moonshine-base', label: 'Clearer speech (English)', purpose: 'Turns English speech in recordings and videos into searchable text',
    bytes: 86910235, licence: 'MIT', bundle: true, feature: 'speech' },
].map((m) => ({ downloadBytes: 0, host: 'this site', state: 'ready', auto: false, role: 'primary', ...m }));
const DEFAULT_SETTINGS = {
  'ui.sort': 'relevance', 'ui.window': null, 'ui.firstRunAt': null, 'ui.closeHintShown': true,
  'home.examplesDismissed': false, 'reading.ocrLanguages': ['en-US'], 'reading.pauseOnBattery': false,
  'reading.videoTextAuto': true, 'privacy.sensitiveDefaults': true, 'helpers.cardDismissed': true,
  'queue.paused': false, 'queue.pausedUntil': null, 'history.keepDays': 90, 'backup.autoExport': false, 'log.level': 'info',
  'search.recent': [], 'search.rememberRecent': true, 'search.meaning': true, 'saved.seenAt': {}, 'ui.sidebar': 'auto', 'ui.sidebarCollapsed': [],
  'ui.sidebarHidden': [], 'organize.rules': [],
};
const isStrings = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
const SETTING_CHECKS = {
  'ui.sort': (v) => SORT_VALUES.includes(v), 'history.keepDays': (v) => Number.isInteger(v) && v >= 1 && v <= 3650,
  'log.level': (v) => ['debug', 'info', 'warning', 'error'].includes(v),
  'reading.ocrLanguages': (v) => Array.isArray(v) && v.length > 0 && v.length <= 20,
  'organize.rules': validRules, 'search.recent': isStrings, 'ui.sidebarCollapsed': isStrings, 'ui.sidebarHidden': isStrings, 'saved.seenAt': (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v),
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

/** Rough width of a drawn line in em: the system sans by letter class, monospace and marker by count. Close enough (a few
 *  per cent) for boxes that must sit on the drawn text. */
function textWidth(line, font = 'sans', bold = false) {
  if (font === 'mono') return cps(line).length * 0.602;
  let w = 0;
  for (const ch of cps(line)) {
    w += /[iljI.,:;'|!·]/.test(ch) ? 0.27 : /[ ftr()\-]/.test(ch) ? 0.33 : /[mwMW@%→—]/.test(ch) ? 0.86 : /[A-ZÀ-Þ&€]/.test(ch) ? 0.68 : /\d/.test(ch) ? 0.6 : 0.55;
  }
  return w * (font === 'hand' ? 0.86 : font === 'serif' ? 0.97 : 1) * (bold ? 1.05 : 1);
}

/** Normalised boxes for drawn OCR lines: the first line a little larger and bold, widths as the text is drawn. */
function layoutLines(lines, at, aspect, { font = 'sans', bold = false } = {}) {
  const [x0, y0, lh, gap] = at;
  const boxes = [];
  let y = y0;
  lines.forEach((line, i) => {
    const h = i === 0 ? lh * 1.25 : lh;
    const w = Math.min(0.99 - x0, (textWidth(line, font, bold || i === 0) * 0.78 * h) / aspect);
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

const FRAME_Y = { top: 0.075, mid: 0.44, low: 0.82 };

/** Code folders of the sample library that count as projects: [kind, branch]. */
const SAMPLE_PROJECTS = { 'Code/billing': ['python', 'main'], 'Code/kestrel': ['node', 'main'], 'Code/quota': ['go', null], 'Code/fuzzy': ['rust', 'main'], 'Code/ios': ['swift', null], 'Code/web': ['node', null] };

function buildFile(s, id, now, rootName, relToId) {
  const name = s.rel.split('/').pop();
  const folderRel = s.rel.includes('/') ? s.rel.slice(0, s.rel.lastIndexOf('/')) : '';
  const base = '/' + rootName;
  let date = Math.round(now - s.ago * DAY);
  const added = ADDED.indexOf(s.rel);
  if (s.ago >= 1) { const d = new Date(date * 1000); d.setHours(8 + ((id * 7) % 13), (id * 17) % 60, (id * 31) % 60, 0); date = Math.floor(d.getTime() / 1000); }
  // a name that says its day is right: the file is from then
  const said = /(20\d\d)-(\d\d)-(\d\d)(?: at (\d\d)\.(\d\d)\.(\d\d))?/.exec(name);
  if (said) {
    const [y, mo, day, hh = 12, mi = 0, sec = 0] = said.slice(1).map((x) => (x == null ? undefined : Number(x)));
    const t = Math.floor(new Date(y, mo - 1, day, hh, mi, sec).getTime() / 1000);
    if (t < now) date = t;
  }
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
    const boxes = layoutLines(s.ocr, s.at || [0.08, 0.2, 0.06, 0.05], aspect, { font: { receipt: 'mono', whiteboard: 'hand', menu: 'serif' }[s.scene] || 'sans', bold: s.scene === 'sign' || s.scene === 'poster' });
    const j = joinSegments(s.ocr, (i) => ({ box: boxes[i] }));
    text.ocr = j.text; segs.ocr = j.segs;
  }
  if (s.scan) {
    const lines = [], extra = [];
    s.scan.forEach((pg, p) => {
      const boxes = layoutLines(pg, [0.12, 0.1, 0.032, 0.02], 1 / 1.414, { font: 'serif' });
      pg.forEach((line, i) => { lines.push(line); extra.push({ page: p + 1, box: boxes[i] }); });
    });
    const j = joinSegments(lines, (i) => extra[i]);
    text.ocr = j.text; segs.ocr = j.segs; pages = s.scan.length;
  }
  if (s.frames) {
    const j = joinSegments(s.frames.map((f) => f[1]), (i) => {
      const [t, line, pos] = s.frames[i];
      const lh = 0.075;
      const bw = Math.min(0.9, (textWidth(line, 'sans', true) * 0.78 * lh) / aspect);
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
    text, segs, frames: s.frames || null, mime: MIME[s.ext] || null, lastOpened: null, firstSeen: added >= 0 ? now - 600 * (added + 1) : now - 60 * DAY - id,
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
// Everything is drawn from the sample text, so OCR boxes and on-screen text line up with the picture. No filters and no
// textLength tricks: soft shadows are stacked translucent shapes, and boxes come from textWidth() below.
const FONT = "-apple-system, 'SF Pro Text', 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const SERIF = "Georgia, 'Times New Roman', serif";
const MONO = "ui-monospace, 'SF Mono', Menlo, Consolas, monospace";
const HAND = "'Marker Felt', 'Comic Sans MS', 'Chalkboard SE', cursive";
const LINE_FS = 0.78;                 // font size as a share of a line box's height

function svgUrl(body, vw, vh, w, h) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(w)}" height="${Math.round(h)}" viewBox="0 0 ${vw} ${round4(vh)}" preserveAspectRatio="xMidYMid slice">${body}</svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function textAt(line, box, vw, vh, { fill = '#1d1d1f', font = FONT, weight = 400 } = {}) {
  const [x, y, , h] = box;
  return `<text x="${round4(x * vw)}" y="${round4((y + h * 0.77) * vh)}" font-family="${esc(font)}" font-size="${round4(h * vh * LINE_FS)}" font-weight="${weight}" fill="${fill}" xml:space="preserve">${esc(line)}</text>`;
}

/** Rectangle in viewBox units. */
const R = (x, y, w, h, fill, extra = '') => `<rect x="${round4(x)}" y="${round4(y)}" width="${round4(w)}" height="${round4(h)}" fill="${fill}" ${extra}/>`;
const G = (id, stops, x2 = 0, y2 = 1) => `<linearGradient id="${id}" x1="0" y1="0" x2="${x2}" y2="${y2}">${stops.map(([o, c, a]) => `<stop offset="${o}" stop-color="${c}"${a == null ? '' : ` stop-opacity="${a}"`}/>`).join('')}</linearGradient>`;
const RG = (id, stops) => `<radialGradient id="${id}">${stops.map(([o, c, a]) => `<stop offset="${o}" stop-color="${c}"${a == null ? '' : ` stop-opacity="${a}"`}/>`).join('')}</radialGradient>`;
/** A soft drop shadow: a few translucent copies, each larger. */
const shadow = (x, y, w, h, r = 6, s = 1) => [14, 9, 5, 2].map((d) => R(x - d * s * 0.5, y + d * s * 0.6, w + d * s, h + d * s * 0.6, '#1a1206', `rx="${r + d * s * 0.5}" opacity=".055"`)).join('');

/** Border collie, sitting, seen from the side; (x, y) = ground under the front paws, s = height. */
function dogArt(x, y, s) {
  const p = (d, fill, extra = '') => `<path d="${d}" fill="${fill}" ${extra}/>`;
  return `<g transform="translate(${round4(x)} ${round4(y)}) scale(${round4(s / 100)})">`
    + '<ellipse cx="-14" cy="1" rx="44" ry="5" fill="#5b4020" opacity=".28"/>'
    + p('M-46 -4 C-66 -2 -74 -12 -70 -22 C-66 -13 -56 -12 -44 -14 Z', '#201c1d')                                      // tail
    + p('M-72 -22 C-75 -16 -73 -10 -68 -7 C-68 -13 -69 -18 -70 -22 Z', '#f6f1ea')                                      // its white tip
    + p('M-50 -2 C-58 -26 -40 -50 -20 -60 C-10 -66 4 -62 6 -50 C9 -36 8 -16 6 -1 L-4 -1 C-6 -10 -8 -16 -12 -18 C-14 -10 -20 -3 -26 -1 Z', '#262223') // body
    + p('M-3 -58 C8 -56 11 -44 9 -32 C8 -22 7 -10 8 -1 L-4 -1 C-5 -18 -8 -40 -3 -58 Z', '#f6f1ea')                    // chest and front leg
    + p('M-46 -1 C-52 -18 -36 -28 -24 -20 C-14 -13 -16 -2 -22 -1 Z', '#312b2c')                                        // thigh
    + p('M-34 -1 C-32 -7 -20 -7 -12 -1 Z', '#f6f1ea') + p('M-5 -1 C-3 -6 8 -6 12 -1 Z', '#fffaf3')                     // paws
    + p('M-18 -62 C-22 -80 -8 -94 6 -90 C14 -88 18 -80 20 -76 C27 -75 33 -73 33 -69 C33 -64 24 -61 16 -61 C10 -54 -10 -52 -18 -62 Z', '#262223') // head
    + p('M10 -88 C14 -84 17 -78 20 -76 C27 -75 33 -73 33 -69 C33 -64 24 -61 16 -61 C12 -66 9 -78 10 -88 Z', '#f6f1ea') // blaze and muzzle
    + '<ellipse cx="32" cy="-71.5" rx="3" ry="2.4" fill="#151213"/><circle cx="8.5" cy="-77" r="2.1" fill="#120e0e"/><circle cx="9.2" cy="-77.7" r=".7" fill="#fff"/>'
    + p('M-8 -88 C-18 -98 -24 -92 -22 -78 C-20 -68 -12 -68 -8 -76 Z', '#171415')                                       // ear
    + p('M17 -62 C22 -62 24 -57 21 -54 C18 -54 16 -57 17 -62 Z', '#e9808a')                                            // tongue
    + p('M-17 -62 C-10 -55 6 -54 13 -60 L12 -56 C4 -50 -10 -51 -18 -58 Z', '#d8453a')                                  // collar
    + '</g>';
}

const pine = (x, y, s, c) => `<path d="M${x} ${y - s} L${x + s * 0.22} ${y - s * 0.55} H${x + s * 0.12} L${x + s * 0.32} ${y - s * 0.2} H${x + s * 0.16} L${x + s * 0.38} ${y} H${x - s * 0.38} L${x - s * 0.16} ${y - s * 0.2} H${x - s * 0.32} L${x - s * 0.12} ${y - s * 0.55} H${x - s * 0.22} Z" fill="${c}"/>`;
const cloud = (x, y, s, o = 0.85) => `<g fill="#fff" opacity="${o}"><ellipse cx="${x}" cy="${y}" rx="${s}" ry="${s * 0.22}"/><ellipse cx="${x - s * 0.3}" cy="${y - s * 0.16}" rx="${s * 0.38}" ry="${s * 0.24}"/><ellipse cx="${x + s * 0.2}" cy="${y - s * 0.24}" rx="${s * 0.46}" ry="${s * 0.32}"/></g>`;

function sceneArt(scene, vw, vh) {
  const all = (fill) => R(0, 0, vw, vh, fill);
  switch (scene) {
    case 'beach-dog': case 'beach': case 'beach-fetch': {
      const h = vh * 0.46;                                       // horizon
      const fetch = scene === 'beach-fetch';
      return `<defs>${G('s', fetch ? [[0, '#5da9e0'], [1, '#d8eefa']] : [[0, '#6fb4e6'], [0.65, '#c8e5f5'], [1, '#fdeccb']])}${G('w', [[0, '#2f86b4'], [0.7, '#59b3c8'], [1, '#a5dcd8']])}${G('b', [[0, '#d9bd88'], [0.25, '#ecd6a8'], [1, '#d6b57c']])}${RG('u', [[0, '#fffbe6', 1], [0.25, '#fff3c4', 0.85], [1, '#fff3c4', 0]])}</defs>`
        + all('url(#s)') + `<circle cx="${vw * 0.8}" cy="${vh * 0.17}" r="${vh * 0.26}" fill="url(#u)"/>` + cloud(vw * 0.24, vh * 0.17, vh * 0.17, 0.8) + cloud(vw * 0.55, vh * 0.29, vh * 0.1, 0.55)
        + R(0, h, vw, vh * 0.24, 'url(#w)')
        + `<path d="M${vw * 0.68} ${h} C${vw * 0.76} ${h - vh * 0.05} ${vw * 0.86} ${h - vh * 0.075} ${vw} ${h - vh * 0.09} V${h} Z" fill="#7f9c8d"/>`
        + `<g stroke="#fff" stroke-linecap="round" fill="none" opacity=".5" stroke-width="${vh * 0.004}">${[[0.1, 0.5, 0.1], [0.34, 0.53, 0.07], [0.58, 0.505, 0.12], [0.82, 0.54, 0.09], [0.2, 0.565, 0.09], [0.66, 0.57, 0.1]].map(([x, y, l]) => `<path d="M${vw * x} ${vh * y} h${vw * l}"/>`).join('')}</g>`
        + `<path d="M0 ${vh * 0.64} Q${vw * 0.22} ${vh * 0.595} ${vw * 0.48} ${vh * 0.645} T${vw} ${vh * 0.625} V${vh} H0 Z" fill="#fff" opacity=".85"/>`
        + `<path d="M0 ${vh * 0.655} Q${vw * 0.22} ${vh * 0.612} ${vw * 0.48} ${vh * 0.662} T${vw} ${vh * 0.642} V${vh} H0 Z" fill="#b99b68"/>`
        + `<path d="M0 ${vh * 0.7} Q${vw * 0.26} ${vh * 0.65} ${vw * 0.52} ${vh * 0.7} T${vw} ${vh * 0.69} V${vh} H0 Z" fill="url(#b)"/>`
        + `<g fill="#a98a55" opacity=".35">${[[0.12, 0.86], [0.17, 0.89], [0.22, 0.865], [0.27, 0.9], [0.72, 0.93], [0.88, 0.82], [0.93, 0.9]].map(([x, y]) => `<ellipse cx="${vw * x}" cy="${vh * y}" rx="${vh * 0.012}" ry="${vh * 0.005}"/>`).join('')}</g>`
        + (scene === 'beach' ? '' : dogArt(vw * (fetch ? 0.4 : 0.5), vh * (fetch ? 0.9 : 0.89), vh * (fetch ? 0.44 : 0.5))
          + `<ellipse cx="${vw * 0.73}" cy="${vh * 0.872}" rx="${vh * 0.032}" ry="${vh * 0.008}" fill="#7a5f33" opacity=".35"/><circle cx="${vw * 0.725}" cy="${vh * 0.848}" r="${vh * 0.026}" fill="#d5ea3c"/><path d="M${vw * 0.725 - vh * 0.022} ${vh * 0.838} q${vh * 0.02} ${vh * 0.012} ${vh * 0.044} ${vh * 0.004}" stroke="#fff" stroke-width="${vh * 0.005}" fill="none"/>`);
    }
    case 'sunset':
      return `<defs>${G('s', [[0, '#2c2352'], [0.32, '#8d3f77'], [0.62, '#f0825a'], [1, '#ffd58a']])}${G('w', [[0, '#c96a5a'], [0.2, '#6d4168'], [1, '#1c1c3c']])}${RG('u', [[0, '#fff6d8', 1], [0.2, '#ffe2a0', 0.9], [1, '#ff9e5e', 0]])}</defs>`
        + R(0, 0, vw, vh * 0.61, 'url(#s)') + `<circle cx="${vw * 0.56}" cy="${vh * 0.56}" r="${vh * 0.34}" fill="url(#u)"/><circle cx="${vw * 0.56}" cy="${vh * 0.55}" r="${vh * 0.075}" fill="#fff4cf"/>`
        + `<g fill="#ffb27a" opacity=".45"><path d="M0 ${vh * 0.24} q${vw * 0.2} -${vh * 0.03} ${vw * 0.42} 0 q-${vw * 0.2} ${vh * 0.028} -${vw * 0.42} 0"/><path d="M${vw * 0.5} ${vh * 0.17} q${vw * 0.24} -${vh * 0.028} ${vw * 0.5} ${vh * 0.004} q-${vw * 0.26} ${vh * 0.025} -${vw * 0.5} -${vh * 0.004}"/><path d="M${vw * 0.16} ${vh * 0.37} q${vw * 0.16} -${vh * 0.022} ${vw * 0.34} 0 q-${vw * 0.16} ${vh * 0.02} -${vw * 0.34} 0"/></g>`
        + R(0, vh * 0.6, vw, vh * 0.4, 'url(#w)')
        + `<g fill="#ffdca0">${[[0.12, 0.62, 0.8], [0.1, 0.655, 0.6], [0.13, 0.69, 0.5], [0.085, 0.73, 0.42], [0.11, 0.775, 0.34], [0.07, 0.82, 0.26], [0.09, 0.87, 0.18]].map(([w, y, o]) => `<rect x="${vw * (0.56 - w / 2)}" y="${vh * y}" width="${vw * w}" height="${vh * 0.011}" rx="${vh * 0.005}" opacity="${o}"/>`).join('')}</g>`
        + `<path d="M0 ${vh * 0.42} C${vw * 0.07} ${vh * 0.42} ${vw * 0.1} ${vh * 0.5} ${vw * 0.17} ${vh * 0.52} C${vw * 0.24} ${vh * 0.54} ${vw * 0.26} ${vh * 0.6} ${vw * 0.31} ${vh * 0.605} H0 Z" fill="#241a3a"/><path d="M${vw * 0.055} ${vh * 0.425} l${vw * 0.006} -${vh * 0.12} h${vw * 0.018} l${vw * 0.006} ${vh * 0.14} Z" fill="#1b132e"/><circle cx="${vw * 0.07}" cy="${vh * 0.295}" r="${vh * 0.012}" fill="#ffe9a8"/>`
        + `<g stroke="#2a1b3f" stroke-width="${vh * 0.006}" fill="none" stroke-linecap="round"><path d="M${vw * 0.72} ${vh * 0.3} q${vw * 0.014} -${vh * 0.018} ${vw * 0.026} 0 q${vw * 0.014} -${vh * 0.018} ${vw * 0.026} 0"/><path d="M${vw * 0.8} ${vh * 0.24} q${vw * 0.01} -${vh * 0.013} ${vw * 0.019} 0 q${vw * 0.01} -${vh * 0.013} ${vw * 0.019} 0"/></g>`;
    case 'mountain':
      return `<defs>${G('s', [[0, '#6eaedb'], [1, '#f1f3ea']])}${G('m', [[0, '#5d7387'], [1, '#8fa5b0']])}${G('f', [[0, '#41586a'], [1, '#5f7a7f']])}${G('w', [[0, '#8fb6c1'], [0.5, '#4a8199'], [1, '#2c5a72']])}</defs>`
        + all('url(#s)') + cloud(vw * 0.18, vh * 0.16, vh * 0.13, 0.75) + cloud(vw * 0.86, vh * 0.12, vh * 0.12, 0.6)
        + `<path d="M0 ${vh * 0.5} L${vw * 0.14} ${vh * 0.36} L${vw * 0.24} ${vh * 0.43} L${vw * 0.4} ${vh * 0.27} L${vw * 0.56} ${vh * 0.44} L${vw * 0.8} ${vh * 0.3} L${vw} ${vh * 0.45} V${vh * 0.62} H0 Z" fill="#a9bfcb"/>`
        + `<path d="M${vw * 0.02} ${vh * 0.62} L${vw * 0.34} ${vh * 0.24} L${vw * 0.5} ${vh * 0.45} L${vw * 0.66} ${vh * 0.14} L${vw * 1.02} ${vh * 0.62} Z" fill="url(#m)"/>`
        + `<path d="M${vw * 0.66} ${vh * 0.14} L${vw * 0.768} ${vh * 0.285} L${vw * 0.735} ${vh * 0.275} L${vw * 0.71} ${vh * 0.325} L${vw * 0.675} ${vh * 0.262} L${vw * 0.645} ${vh * 0.31} L${vw * 0.608} ${vh * 0.24} Z M${vw * 0.34} ${vh * 0.24} L${vw * 0.415} ${vh * 0.338} L${vw * 0.375} ${vh * 0.322} L${vw * 0.35} ${vh * 0.365} L${vw * 0.32} ${vh * 0.315} L${vw * 0.285} ${vh * 0.305} Z" fill="#fbfdff"/>`
        + `<path d="M${vw * 0.66} ${vh * 0.14} L${vw * 1.02} ${vh * 0.62} H${vw * 0.74} L${vw * 0.7} ${vh * 0.4} Z" fill="#2f4558" opacity=".22"/>`
        + `<path d="M0 ${vh * 0.54} Q${vw * 0.2} ${vh * 0.5} ${vw * 0.36} ${vh * 0.59} T${vw} ${vh * 0.55} V${vh * 0.64} H0 Z" fill="url(#f)"/>`
        + R(0, vh * 0.62, vw, vh * 0.38, 'url(#w)')
        + `<path d="M${vw * 0.36} ${vh * 0.62} L${vw * 0.66} ${vh * 0.88} L${vw * 0.96} ${vh * 0.62} Z" fill="#35566b" opacity=".35"/><g stroke="#e4f2f4" stroke-width="${vh * 0.004}" opacity=".45" stroke-linecap="round">${[[0.3, 0.68, 0.18], [0.55, 0.72, 0.24], [0.2, 0.77, 0.14], [0.62, 0.8, 0.16], [0.4, 0.85, 0.2]].map(([x, y, l]) => `<path d="M${vw * x} ${vh * y} h${vw * l}"/>`).join('')}</g>`
        + `<path d="M0 ${vh} V${vh * 0.8} Q${vw * 0.14} ${vh * 0.82} ${vw * 0.27} ${vh * 0.93} T${vw * 0.46} ${vh} Z" fill="#37543a"/>`
        + [[0.03, 0.86, 0.34], [0.1, 0.88, 0.42], [0.17, 0.92, 0.3], [0.235, 0.96, 0.22]].map(([x, y, s]) => pine(vw * x, vh * y, vh * s, '#24402f')).join('')
        + [[0.93, 1.02, 0.36], [0.985, 1.04, 0.5]].map(([x, y, s]) => pine(vw * x, vh * y, vh * s, '#1f382a')).join('');
    case 'workshop':
      return `<defs>${G('b', [[0, '#3c4650'], [1, '#222a31']])}${G('t', [[0, '#8a6440'], [1, '#5f422a']])}</defs>` + all('url(#b)')
        + `<g fill="#515d68">${[0.08, 0.16, 0.24, 0.8, 0.88].map((x, i) => R(vw * x, vh * 0.1, vw * 0.014, vh * (0.2 + (i % 3) * 0.05), '#6b7884', `rx="${vw * 0.005}"`)).join('')}</g>`
        + R(0, vh * 0.86, vw, vh * 0.14, 'url(#t)')
        + [0.33, 0.67].map((x) => `<g fill="none"><circle cx="${vw * x}" cy="${vh * 0.62}" r="${vh * 0.235}" stroke="#14181c" stroke-width="${vh * 0.026}"/><circle cx="${vw * x}" cy="${vh * 0.62}" r="${vh * 0.215}" stroke="#b9c3cc" stroke-width="${vh * 0.007}"/><g stroke="#aab4bd" stroke-width="${vh * 0.0022}" opacity=".7">${Array.from({ length: 12 }, (_, i) => { const a = i * Math.PI / 6; return `<path d="M${round4(vw * x)} ${round4(vh * 0.62)} l${round4(Math.cos(a) * vh * 0.21)} ${round4(Math.sin(a) * vh * 0.21)}"/>`; }).join('')}</g><circle cx="${vw * x}" cy="${vh * 0.62}" r="${vh * 0.022}" fill="#dfe5ea"/></g>`).join('')
        + `<g fill="none" stroke="#e8623f" stroke-width="${vh * 0.026}" stroke-linejoin="round" stroke-linecap="round"><path d="M${vw * 0.33} ${vh * 0.62} L${vw * 0.43} ${vh * 0.34} L${vw * 0.49} ${vh * 0.62} Z M${vw * 0.43} ${vh * 0.34} L${vw * 0.625} ${vh * 0.34} L${vw * 0.49} ${vh * 0.62} M${vw * 0.61} ${vh * 0.25} L${vw * 0.67} ${vh * 0.62}"/></g>`
        + `<g stroke="#1a1e22" stroke-width="${vh * 0.024}" stroke-linecap="round" fill="none"><path d="M${vw * 0.395} ${vh * 0.265} h${vw * 0.06}"/><path d="M${vw * 0.6} ${vh * 0.25} h${vw * 0.05} q${vw * 0.02} ${vh * 0.05} -${vw * 0.012} ${vh * 0.06}"/></g><path d="M${vw * 0.43} ${vh * 0.34} l-${vw * 0.006} -${vh * 0.07}" stroke="#c9d1d8" stroke-width="${vh * 0.014}"/>`
        + `<circle cx="${vw * 0.49}" cy="${vh * 0.62}" r="${vh * 0.052}" fill="none" stroke="#d6a640" stroke-width="${vh * 0.012}"/><path d="M${vw * 0.33} ${vh * 0.597} L${vw * 0.49} ${vh * 0.567} M${vw * 0.33} ${vh * 0.643} L${vw * 0.49} ${vh * 0.673}" stroke="#d6a640" stroke-width="${vh * 0.007}"/>`;
    case 'screen-video': {
      const card = (x, y, w, h) => R(vw * x, vh * y, vw * w, vh * h, '#1f2833', `rx="${vh * 0.018}" stroke="#2f3b49" stroke-width="1"`);
      const bars = [0.3, 0.42, 0.36, 0.55, 0.5, 0.66, 0.72, 0.84, 0.95, 1];
      return `<defs>${G('b', [[0, '#141b24'], [1, '#0d1218']])}${G('c', [[0, '#5aa9ff'], [1, '#2b6fd0']])}</defs>` + all('url(#b)')
        + R(0, 0, vw * 0.16, vh, '#18202a') + `<circle cx="${vw * 0.04}" cy="${vh * 0.085}" r="${vh * 0.022}" fill="#5aa9ff"/>` + R(vw * 0.062, vh * 0.073, vw * 0.066, vh * 0.024, '#5a6878', 'rx="4"')
        + [0.18, 0.25, 0.32, 0.39, 0.46].map((y, i) => (i === 1 ? R(vw * 0.014, vh * (y - 0.018), vw * 0.132, vh * 0.056, '#26384d', `rx="${vh * 0.012}"`) : '') + R(vw * 0.028, vh * y, vh * 0.02, vh * 0.02, i === 1 ? '#5aa9ff' : '#46525f', 'rx="3"') + R(vw * 0.05, vh * (y + 0.002), vw * (0.06 + (i % 3) * 0.012), vh * 0.016, i === 1 ? '#c5dcf5' : '#46525f', 'rx="3"')).join('')
        + card(0.19, 0.2, 0.24, 0.17) + card(0.455, 0.2, 0.24, 0.17) + card(0.72, 0.2, 0.24, 0.17)
        + [[0.19, '#3dd68c'], [0.455, '#5aa9ff'], [0.72, '#ffb340']].map(([x, c]) => R(vw * (x + 0.018), vh * 0.232, vw * 0.07, vh * 0.014, '#5a6878', 'rx="3"') + R(vw * (x + 0.018), vh * 0.268, vw * 0.1, vh * 0.036, '#dbe5ef', 'rx="4"') + R(vw * (x + 0.018), vh * 0.33, vw * 0.2, vh * 0.012, '#2f3b49', 'rx="3"') + R(vw * (x + 0.018), vh * 0.33, vw * (x > 0.7 ? 0.19 : 0.12), vh * 0.012, c, 'rx="3"')).join('')
        + card(0.19, 0.58, 0.77, 0.34) + bars.map((b, i) => R(vw * (0.215 + i * 0.0735), vh * (0.89 - 0.27 * b), vw * 0.05, vh * 0.27 * b, i > 7 ? '#ff7a6b' : 'url(#c)', 'rx="4"')).join('');
    }
    default:
      return all('#c9c2b6');
  }
}

const wood = (vw, vh, a, b, line) => `<defs>${G('wd', [[0, a], [1, b]], 1, 1)}</defs>` + R(0, 0, vw, vh, 'url(#wd)')
  + Array.from({ length: 7 }, (_, i) => `<path d="M0 ${vh * (0.07 + i * 0.145)} C${vw * 0.3} ${vh * (0.055 + i * 0.147)} ${vw * 0.65} ${vh * (0.09 + i * 0.143)} ${vw} ${vh * (0.068 + i * 0.146)}" stroke="${line}" stroke-width="2.5" fill="none" opacity=".38"/>`).join('');

/** Paper / card / sign / board under drawn OCR lines. */
function surfaceArt(f, vw, vh) {
  const boxes = (f.segs.ocr || []).map((s) => s.box).filter(Boolean);
  const x0 = Math.min(...boxes.map((b) => b[0])) * vw, y0 = Math.min(...boxes.map((b) => b[1])) * vh;
  const x1 = Math.max(...boxes.map((b) => b[0] + b[2])) * vw, y1 = Math.max(...boxes.map((b) => b[1] + b[3])) * vh;
  const sheet = (l, t, r, b, fill, rx = 4, extra = '') => shadow(x0 - l, y0 - t, x1 - x0 + l + r, y1 - y0 + t + b, rx) + R(x0 - l, y0 - t, x1 - x0 + l + r, y1 - y0 + t + b, fill, `rx="${rx}" ${extra}`);
  switch (f.scene) {
    case 'card':
      return `<defs>${G('fr', [[0, '#eef1f3'], [0.5, '#dfe4e8'], [1, '#c9d0d6']], 1, 0.35)}${G('ph', [[0, '#8ec5ea'], [0.55, '#e8d9b0'], [1, '#d9bf8a']])}</defs>` + R(0, 0, vw, vh, 'url(#fr)')
        + R(0, vh * 0.945, vw, 3, '#a9b1b8') + R(0, vh * 0.95, vw, vh * 0.05, '#d3d9de')
        + R(28, vh * 0.3, 22, vh * 0.46, '#b8c0c7', 'rx="11"') + R(32, vh * 0.3, 7, vh * 0.46, '#f4f6f8', 'rx="3.5"')
        + `<g transform="rotate(4 ${vw * 0.83} 90)">${shadow(vw * 0.755, 34, 150, 178, 3)}${R(vw * 0.755, 34, 150, 178, '#fff', 'rx="3"')}${R(vw * 0.755 + 11, 45, 128, 124, 'url(#ph)')}<path d="M${vw * 0.755 + 11} 140 q40 -22 70 -4 t58 -8 v41 h-128 Z" fill="#7aa06c"/></g><circle cx="${vw * 0.832}" cy="40" r="15" fill="#2f7d5b"/><circle cx="${vw * 0.828}" cy="35" r="5" fill="#8fd0b3"/>`
        + sheet(62, 58, 90, 56, '#fffdf4', 5) + R(x0 - 62, y0 - 58, x1 - x0 + 152, 14, '#e4b43c', 'rx="5"')
        + `<circle cx="${(x0 + x1) / 2 + 20}" cy="${y0 - 54}" r="21" fill="#7b1f1f" opacity=".25"/><circle cx="${(x0 + x1) / 2 + 17}" cy="${y0 - 58}" r="20" fill="#d9453d"/><circle cx="${(x0 + x1) / 2 + 11}" cy="${y0 - 65}" r="6" fill="#f59a92"/>`
        + `<g fill="none" stroke="#2b6fb5" stroke-width="7" stroke-linecap="round"><path d="M${x1 + 18} ${y0 + 34} a34 34 0 0 1 48 0"/><path d="M${x1 + 30} ${y0 + 47} a17 17 0 0 1 24 0"/></g><circle cx="${x1 + 42}" cy="${y0 + 60}" r="6" fill="#2b6fb5"/>`;
    case 'menu':
      return wood(vw, vh, '#7a5236', '#4e321f', '#2f1c10') + `<circle cx="${vw * 0.9}" cy="${vh * 0.1}" r="150" fill="#1a1206" opacity=".22"/><circle cx="${vw * 0.89}" cy="${vh * 0.09}" r="146" fill="#f3f0ea"/><circle cx="${vw * 0.89}" cy="${vh * 0.09}" r="98" fill="#e4dfd5"/>`
        + sheet(90, 120, 110, 190, '#f8f1e2', 6) + R(x0 - 70, y0 - 100, x1 - x0 + 160, y1 - y0 + 250, 'none', 'rx="3" stroke="#b08a52" stroke-width="2.5"')
        + `<path d="M${(x0 + x1) / 2 - 80} ${y0 - 52} q80 -26 160 0" stroke="#b08a52" stroke-width="3" fill="none"/><g fill="#5c86a3"><path d="M${(x0 + x1) / 2 - 70} ${y1 + 74} q60 -44 118 0 l30 -20 v40 l-30 -20 q-58 44 -118 0 Z"/></g><circle cx="${(x0 + x1) / 2 - 46}" cy="${y1 + 70}" r="4" fill="#f8f1e2"/>`;
    case 'sign':
      return `<defs>${G('cw', [[0, '#8b9197'], [1, '#5b6168']])}</defs>` + R(0, 0, vw, vh, 'url(#cw)') + `<g stroke="#4c5258" stroke-width="3" opacity=".5"><path d="M0 ${vh * 0.2} H${vw} M0 ${vh * 0.82} H${vw} M${vw * 0.12} 0 V${vh}"/></g>` + R(0, vh * 0.9, vw, vh * 0.1, '#3d4247') + R(0, vh * 0.885, vw, vh * 0.02, '#e8c23a')
        + sheet(200, 56, 60, 56, '#f5c52f', 18) + R(x0 - 188, y0 - 44, x1 - x0 + 236, y1 - y0 + 88, 'none', 'rx="12" stroke="#1c1c1c" stroke-width="5"')
        + R(x0 - 160, y0 + 6, 118, 118, '#1c1c1c', 'rx="14"') + `<text x="${x0 - 101}" y="${y0 + 101}" font-family="${esc(FONT)}" font-size="104" font-weight="700" fill="#f5c52f" text-anchor="middle">P</text>`;
    case 'whiteboard':
      return `<defs>${G('wa', [[0, '#d9d4cb'], [1, '#c3bdb2']])}${G('wb', [[0, '#ffffff'], [1, '#eef1f4']], 1, 1)}</defs>` + R(0, 0, vw, vh, 'url(#wa)') + shadow(52, 46, vw - 104, vh - 130, 10, 1.6)
        + R(52, 46, vw - 104, vh - 130, '#a5abb2', 'rx="10"') + R(66, 60, vw - 132, vh - 158, 'url(#wb)', 'rx="4"') + R(vw * 0.3, vh - 92, vw * 0.4, 16, '#8b9198', 'rx="4"')
        + R(vw * 0.36, vh - 104, 74, 12, '#1f4fa3', 'rx="5"') + R(vw * 0.46, vh - 104, 74, 12, '#c8372d', 'rx="5"') + R(vw * 0.56, vh - 104, 74, 12, '#2a8a4a', 'rx="5"')
        + [[0.76, 0.17, '#ffe27a', -3], [0.8, 0.36, '#ffb3c1', 2], [0.75, 0.55, '#b7e4c7', -1]].map(([x, y, c, a]) => `<g transform="rotate(${a} ${vw * x + 60} ${vh * y + 55})">${shadow(vw * x, vh * y, 122, 112, 2, 0.6)}${R(vw * x, vh * y, 122, 112, c)}<path d="M${vw * x + 16} ${vh * y + 34} h84 M${vw * x + 16} ${vh * y + 56} h70 M${vw * x + 16} ${vh * y + 78} h50" stroke="#5a5348" stroke-width="4" opacity=".55" stroke-linecap="round"/></g>`).join('')
        + `<path d="M${x0} ${y0 + 78} q90 -9 190 0" stroke="#c8372d" stroke-width="5" fill="none" stroke-linecap="round"/>`;
    case 'receipt':
      return wood(vw, vh, '#c39a6d', '#96704a', '#6b4a2b')
        + `<circle cx="${vw * 0.13}" cy="${vh * 0.83}" r="150" fill="#1a1206" opacity=".2"/><circle cx="${vw * 0.12}" cy="${vh * 0.82}" r="146" fill="#f4f2ee"/><circle cx="${vw * 0.12}" cy="${vh * 0.82}" r="92" fill="#e3ded6"/><circle cx="${vw * 0.12}" cy="${vh * 0.82}" r="80" fill="#6f4527"/><circle cx="${vw * 0.12}" cy="${vh * 0.82}" r="58" fill="#c89a6c"/><path d="M${vw * 0.12} ${vh * 0.82 + 34} c-44 -30 -34 -62 -12 -58 q10 2 12 14 q2 -12 12 -14 c22 -4 32 28 -12 58" fill="#f3e3cd"/>`
        + `<g transform="rotate(1.2 ${vw / 2} ${vh / 2})">` + shadow(x0 - 64, y0 - 84, x1 - x0 + 128, y1 - y0 + 250, 2, 1.4)
        + `<path d="M${x0 - 64} ${y0 - 84} H${x1 + 64} V${y1 + 166} ${Array.from({ length: 16 }, () => `l-${round4((x1 - x0 + 128) / 32)} -12 l-${round4((x1 - x0 + 128) / 32)} 12`).join(' ')} Z" fill="#fdfcf9"/></g>`
        + `<g fill="#2b2b2b">${Array.from({ length: 34 }, (_, i) => R(x0 + 20 + i * ((x1 - x0 - 40) / 34), y1 + 60, ((i * 7) % 5) + 3, 62, '#2b2b2b')).join('')}</g>`;
    case 'poster':
      return `<defs>${G('p', [[0, '#12243d'], [0.55, '#244f70'], [0.78, '#d98a5a'], [1, '#f0b36f']])}${G('bm', [[0, '#ffe9a6', 0.75], [1, '#ffe9a6', 0]], 1, 0)}${G('sea', [[0, '#16324a'], [1, '#0a1622']])}</defs>` + R(0, 0, vw, vh * 0.56, 'url(#p)')
        + `<g fill="#fff" opacity=".8">${[[0.08, 0.08], [0.2, 0.16], [0.31, 0.06], [0.42, 0.13], [0.15, 0.27], [0.86, 0.07], [0.52, 0.05], [0.93, 0.2]].map(([x, y], i) => `<circle cx="${vw * x}" cy="${vh * y}" r="${2 + (i % 3)}"/>`).join('')}</g>`
        + `<path d="M${vw * 0.67} ${vh * 0.165} L${vw} ${vh * 0.03} V${vh * 0.27} Z" fill="url(#bm)"/><path d="M${vw * 0.67} ${vh * 0.165} L${vw * 0.05} ${vh * 0.1} V${vh * 0.3} Z" fill="#ffe9a6" opacity=".13"/>`
        + R(0, vh * 0.53, vw, vh * 0.47, 'url(#sea)') + `<path d="M${vw * 0.5} ${vh * 0.55} C${vw * 0.55} ${vh * 0.47} ${vw * 0.78} ${vh * 0.46} ${vw * 0.86} ${vh * 0.55} Z" fill="#0c1a28"/>`
        + `<path d="M${vw * 0.638} ${vh * 0.49} L${vw * 0.65} ${vh * 0.2} H${vw * 0.69} L${vw * 0.702} ${vh * 0.49} Z" fill="#f4efe3"/><path d="M${vw * 0.6455} ${vh * 0.31} h${vw * 0.049} l${vw * 0.0025} ${vh * 0.06} h-${vw * 0.054} Z" fill="#d8453a"/>` + R(vw * 0.644, vh * 0.185, vw * 0.052, vh * 0.018, '#1a2430') + R(vw * 0.655, vh * 0.135, vw * 0.03, vh * 0.05, '#ffe9a6') + `<path d="M${vw * 0.648} ${vh * 0.137} L${vw * 0.67} ${vh * 0.1} L${vw * 0.692} ${vh * 0.137} Z" fill="#d8453a"/>`
        + `<g stroke="#f0b36f" stroke-linecap="round" opacity=".4" stroke-width="4"><path d="M${vw * 0.12} ${vh * 0.565} h130 M${vw * 0.34} ${vh * 0.55} h90 M${vw * 0.82} ${vh * 0.575} h110"/></g>`;
    case 'pass':
    case 'recipe':
    case 'console':
    case 'screen':
    default: {
      const bar = vh * 0.075;
      const chrome = R(0, 0, vw, vh, '#f3f4f7') + R(0, 0, vw, bar, '#e6e7ec') + R(0, bar, vw, 1.5, '#d5d6dc')
        + ['#ff5f57', '#febc2e', '#28c840'].map((c, i) => `<circle cx="${22 + i * 21}" cy="${bar / 2}" r="6.5" fill="${c}"/>`).join('') + R(vw * 0.3, bar * 0.22, vw * 0.4, bar * 0.56, '#fff', 'rx="7"') + R(vw * 0.43, bar * 0.44, vw * 0.14, bar * 0.12, '#b9bbc4', 'rx="3"');
      if (f.scene === 'pass') {
        return chrome + `<defs>${G('sky', [[0, '#1f5fbf'], [1, '#3f9be0']], 1, 0)}</defs>` + shadow(60, 84, vw - 120, vh - 130, 18, 1.4) + R(60, 84, vw - 120, vh - 130, '#fff', 'rx="18"')
          + `<path d="M60 ${y0 + 66} V102 a18 18 0 0 1 18 -18 H${vw - 78} a18 18 0 0 1 18 18 V${y0 + 66} Z" fill="url(#sky)"/><path d="M${vw - 190} ${y0 + 22} l70 -26 q16 -3 12 8 l-52 34 -6 26 -10 2 -2 -22 -18 4 -8 12 -7 1 4 -20 -10 -16 7 -2 14 8 Z" fill="#fff"/>`
          + `<path d="M${vw * 0.7} ${y0 + 84} V${vh - 60}" stroke="#c9ccd4" stroke-width="3" stroke-dasharray="3 10" stroke-linecap="round"/>`
          + `<g transform="translate(${vw * 0.745} ${y0 + 108})">${Array.from({ length: 121 }, (_, i) => ((i * 37 + (i >> 2) * 11) % 7 < 3 || i % 11 < 3 && i < 33) ? R((i % 11) * 15, Math.floor(i / 11) * 15, 14.5, 14.5, '#1d1d1f') : '').join('')}</g>`;
      }
      if (f.scene === 'recipe') {
        return chrome + `<defs>${G('cake', [[0, '#f7d978'], [1, '#e3a83c']])}${G('pl', [[0, '#e8f0ea'], [1, '#c6d8ca']])}</defs>` + R(vw * 0.58, bar + 1, vw * 0.42, vh - bar, 'url(#pl)')
          + `<ellipse cx="${vw * 0.79}" cy="${vh * 0.72}" rx="172" ry="50" fill="#1a1206" opacity=".14"/><ellipse cx="${vw * 0.79}" cy="${vh * 0.7}" rx="168" ry="46" fill="#fff"/><path d="M${vw * 0.67} ${vh * 0.5} v84 a120 34 0 0 0 240 0 v-84 Z" fill="url(#cake)"/><ellipse cx="${vw * 0.79}" cy="${vh * 0.5}" rx="120" ry="34" fill="#fff6dc"/><path d="M${vw * 0.67} ${vh * 0.5} q14 46 34 8 q18 44 40 14 q22 40 46 6 q24 34 46 -2 q24 30 40 -10 q22 12 34 -16 a120 34 0 0 1 -240 0" fill="#fff6dc"/>`
          + [[-52, -4], [6, 8], [56, -6]].map(([dx, dy]) => `<ellipse cx="${vw * 0.79 + dx}" cy="${vh * 0.495 + dy}" rx="25" ry="11" fill="#f4cf3a"/><ellipse cx="${vw * 0.79 + dx}" cy="${vh * 0.495 + dy}" rx="18" ry="7.5" fill="#fdee9a"/>`).join('');
      }
      return chrome + R(0, bar + 1, vw * 0.045, vh, '#232a36') + [0.18, 0.27, 0.36, 0.45].map((y, i) => R(vw * 0.0135, vh * y, vw * 0.018, vw * 0.018, i === 1 ? '#5aa9ff' : '#5b6676', 'rx="4"')).join('')
        + R(vw * 0.073, y0 - 26, vw * 0.9, y1 - y0 + 60, '#fff', 'rx="12" stroke="#e0e2e8"') + R(vw * 0.073, boxes[1][1] * vh - 9, vw * 0.9, boxes[1][3] * vh + 16, '#fdeceb') + R(vw * 0.073, boxes[1][1] * vh - 9, 6, boxes[1][3] * vh + 16, '#d3362c')
        + R(vw * 0.073, vh * 0.87, vw * 0.9, 12, '#e8eaf0', 'rx="6"') + R(vw * 0.073, vh * 0.87, vw * 0.88, 12, '#d3362c', 'rx="6"') + R(vw * 0.835, y1 - 34, 116, 40, '#0b67dc', 'rx="9"') + R(vw * 0.86, y1 - 19, 66, 9, '#fff', 'rx="4"');
    }
  }
}

const STYLES = { card: { fill: '#22303c', head: '#22303c' }, menu: { fill: '#3b2a1a', font: SERIF }, sign: { fill: '#161616', weight: 700 }, whiteboard: { fill: '#1f4fa3', font: HAND },
  receipt: { fill: '#333', font: MONO }, poster: { fill: '#f7f1e3', weight: 600 }, screen: { fill: '#1d1d1f' }, console: { fill: '#1d1d1f' }, pass: { fill: '#24303f', head: '#ffffff', weight: 500 }, recipe: { fill: '#2c3a30' } };

function imageArt(f, w, h) {
  const vw = 1000, vh = 1000 * (f.height && f.width ? f.height / f.width : 0.75);
  if (!f.segs.ocr) return svgUrl(sceneArt(f.scene, vw, vh), vw, vh, w, h);
  const st = STYLES[f.scene] || STYLES.screen;
  const lines = f.text.ocr.split('\n');
  const body = surfaceArt(f, vw, vh) + f.segs.ocr.map((s, i) => textAt(lines[i], s.box, vw, vh, { ...st, weight: i === 0 ? 700 : st.weight || 400,
    fill: f.scene === 'console' && /error|failed/i.test(lines[i]) ? '#c4221a' : i === 0 && st.head ? st.head : st.fill })).join('');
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

const PAGE_TINTS = ['#0b57d0', '#0e8a72', '#c2410c', '#7a5af8', '#b4530a'];
/** Grey "body text" bars, so a sample page looks like a page. */
const greek = (x, y, w, rows, seed) => Array.from({ length: rows }, (_, i) => R(x, y + i * 30, w * (i % 5 === 4 ? 0.55 : 0.9 + (((seed + i) * 37) % 10) / 100), 9, '#e4e5ea', 'rx="4"')).join('');

function pageArt(f, page, w, h) {
  const tint = PAGE_TINTS[f.id % PAGE_TINTS.length];
  if (f.kind === 'presentation') {
    const vw = 1600, vh = 900;
    const sl = (f.text.content.split('\n\n')[page - 1] || '').split('\n');
    const cover = page === 1;
    const body = `<defs>${G('sl', [[0, '#123a7a'], [1, '#3d8bff']], 1, 1)}</defs>` + R(0, 0, vw, vh, cover ? 'url(#sl)' : '#fff')
      + (cover ? `<circle cx="1390" cy="180" r="420" fill="#fff" opacity=".07"/><circle cx="1500" cy="760" r="300" fill="#fff" opacity=".07"/>` + R(112, 300, 96, 10, '#ffd36b', 'rx="5"')
        : R(0, 0, 28, vh, 'url(#sl)') + [0.35, 0.5, 0.62, 0.8, 1].map((b, i) => R(1080 + i * 84, 700 - 380 * b, 56, 380 * b, i === 4 ? '#0b67dc' : '#cfe0fb', 'rx="8"')).join(''))
      + `<text x="110" y="${cover ? 440 : 210}" font-family="${esc(FONT)}" font-size="${cover ? 104 : 72}" font-weight="700" fill="${cover ? '#fff' : '#1d1d1f'}">${esc(sl[0] || '')}</text>`
      + (cover ? `<text x="112" y="530" font-family="${esc(FONT)}" font-size="42" fill="#d6e6ff">Harbour Studio</text>` : '')
      + sl.slice(1).map((l, i) => `<circle cx="126" cy="${336 + i * 96}" r="8" fill="#0b67dc"/><text x="160" y="${352 + i * 96}" font-family="${esc(FONT)}" font-size="46" fill="#3a3a3c">${esc(l)}</text>`).join('')
      + `<text x="${vw - 80}" y="${vh - 60}" font-family="${esc(FONT)}" font-size="28" fill="${cover ? '#d6e6ff' : '#8e8e93'}" text-anchor="end">${page}</text>`;
    return svgUrl(body, vw, vh, w, h);
  }
  const vw = 1000, vh = 1414;
  if (f.segs.ocr && f.kind === 'pdf' && !f.text.content) {
    // scanned page: lines drawn at their OCR boxes
    const lines = f.text.ocr.split('\n');
    const segs = f.segs.ocr.map((s, i) => ({ ...s, line: lines[i] })).filter((s) => s.page === page);
    const yEnd = Math.max(...segs.map((s) => (s.box[1] + s.box[3]) * vh), 200);
    const body = `<defs>${G('sc', [[0, '#f6f2e9'], [0.9, '#efeadd'], [1, '#d9d2c1']], 1, 0.2)}</defs>` + R(0, 0, vw, vh, 'url(#sc)')
      + segs.map((s, i) => textAt(s.line, s.box, vw, vh, { fill: '#2a2a2a', font: SERIF, weight: i === 0 && page === 1 ? 700 : 400 })).join('')
      + `<g opacity=".8">${greek(120, yEnd + 60, 760, 14, f.id).replaceAll('#e4e5ea', '#d3ccbb')}</g>`
      + (page === (f.pages || 1) ? `<path d="M600 1210 c30 -70 60 -70 52 -8 c-6 40 40 -60 62 -40 c18 18 -10 44 22 30 c30 -14 50 -42 78 -30" stroke="#1d3c8f" stroke-width="5" fill="none" stroke-linecap="round"/><path d="M580 1240 h300" stroke="#8a8270" stroke-width="2"/>` : '');
    return svgUrl(body, vw, vh, w, h);
  }
  const pages = f.text.content.split('\n\n');
  const txt = (f.pages ? pages[page - 1] : f.text.content) || '';
  const mono = f.kind === 'code' || f.kind === 'spreadsheet';
  const lines = pageLines(txt, mono ? 60 : 48).slice(0, 26);
  const head = page === 1 && !mono;
  const top = head ? 210 : 150;
  const body = R(0, 0, vw, vh, '#fff') + (head ? R(0, 0, vw, 16, tint) + R(vw - 158, 62, 68, 68, tint, 'rx="16"') + `<circle cx="${vw - 124}" cy="96" r="16" fill="#fff"/>` + `<path d="M90 ${top + 28} H${vw - 90}" stroke="${tint}" stroke-width="3" opacity=".5"/>` : '')
    + lines.map((l, i) => `<text x="90" y="${top + (i ? 44 : 0) + i * 50}" font-family="${esc(mono ? MONO : FONT)}" font-size="${i === 0 && !mono ? 42 : 31}" font-weight="${i === 0 ? 700 : 400}" fill="${i === 0 ? '#1d1d1f' : '#3a3a3c'}" xml:space="preserve">${esc(l.replace(/\t/g, '    '))}</text>`).join('')
    + (mono ? '' : greek(90, top + 60 + lines.length * 50, 820, Math.max(0, Math.min(22, Math.floor((1230 - top - lines.length * 50) / 30))), f.id))
    + `<text x="${vw - 90}" y="${vh - 60}" font-family="${esc(FONT)}" font-size="24" fill="#8e8e93" text-anchor="end">${page}</text>`;
  return svgUrl(body, vw, vh, w, h);
}

function frameArt(f, t, w, h) {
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
    const px = x * vw - 24, py = y * vh - 14, pw = bw * vw + 48, ph = bh * vh + 28;
    body += shadow(px, py, pw, ph, 12, 1.2) + R(px, py, pw, ph, err ? '#6b1f1b' : '#12304a', `rx="12" stroke="${err ? '#ff7a6b' : '#5aa9ff'}" stroke-width="1.5"`)
      + textAt(line, s.box, vw, vh, { fill: err ? '#ffd9d3' : '#e6f3ff', weight: 600 });
  }
  return svgUrl(body, vw, vh, w, h);
}

// =====================================================================================================================
export class DemoEngine {
  constructor(opts = {}) {
    this.opts = { now: Math.floor(Date.now() / 1000), rankCap: 2000, ...opts };
    this.kind = 'web';
    this.demo = true;
    this.listeners = new Map();
    this.channels = new Map();
    this.seq = 0;
    this.closed = false;
    this.state = this._initialState();
    this.info = null;
    this.capabilities = null;
  }

  _initialState() {
    const o = this.opts;
    const files = buildLibrary(o.now);
    const roots = [{ id: 1, kind: 'handle', name: 'Sample files', path: null, state: 'ok', fileCount: files.length, lastScanAt: o.now - 300,
      snapshotAt: null, removable: false, volumeName: null, attention: null, settings: { exclude: [], namesOnly: [] } }];
    const tagNames = [...new Set(files.flatMap((f) => f.tags))];
    return {
      roots, files, tags: tagNames.map((name, i) => ({ id: i + 1, name })),
      saved: [{ id: 1, name: 'Tax receipts', query: 'tag:receipts tag:"tax 2026"', pinned: true, createdAt: o.now - 20 * DAY },
        { id: 2, name: 'Work recordings', query: 'tag:work has:speech', pinned: true, createdAt: o.now - 9 * DAY },
        { id: 3, name: 'About the flat', query: 'lease', pinned: true, createdAt: o.now - 30 * DAY }],
      settings: { ...DEFAULT_SETTINGS, 'ui.firstRunAt': o.now - 3600 },
      models: clone(MODELS), notices: [], batches: [], trash: [], plans: new Map(), paused: false, dismissed: {},
    };
  }

  _err(code, message, details) { return new SiftError(code, message || code, details || {}); }

  async _enter(method) {
    if (this.closed) throw this._err(ERR.CANCELLED, 'engine closed');
    if (DEMO_UNSUPPORTED.includes(method)) throw this._err(ERR.UNSUPPORTED, 'Not available in the preview with sample files');
  }

  _previewOnly(what) {
    const n = { id: 'demo-' + (++this.seq), level: 'info', code: 'demo', message: `${what} is turned off in the sample library. Choose “Use my own files” at the top to work with your own.`, at: this.opts.now };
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
      revealInFileManager: false, openWithDefaultApp: false, openWith: false, openWithList: false, quickLook: false, ocrImages: true, imageLabels: true, videoText: true,
      transcribeAudio: true, pdfPageRender: true, frameExtraction: true, threads: false, webgpu: false, offline: false,
      serviceWorker: false, jobsSurviveReload: true, privacyNetLog: false, exportIndex: false, autoBackupFile: false,
      semanticSearch: this.state.settings['search.meaning'] !== false, imageSearch: true,
    };
  }

  async engineInfo() {
    await this._enter('engineInfo');
    return { engine: 'web', demo: true, version: '2.0', commit: 'sample-files', examples: [...DEMO_QUERIES], capabilities: this._caps(), limits: { maxFiles: 200000, rankCap: this.opts.rankCap } };
  }

  _queue() {
    const n = this.state.files.length;
    const lane = (done) => ({ queued: 0, running: 0, done, failed: 0, blocked: 0, ratePerMin: null, etaSec: null });
    const count = (fn) => this.state.files.filter(fn).length;
    return {
      paused: this.state.paused, pauseReason: this.state.paused ? 'user' : null, pausedUntil: null, throttled: false,
      lanes: { light: lane(n), heavy: lane(count((f) => f.text.ocr || f.text.transcript)) },
      stages: { text: lane(n), ocr: lane(count((f) => f.text.ocr)), speech: lane(count((f) => f.text.transcript)), video: lane(count((f) => f.frames)), labels: lane(count((f) => f.labels.length)), embed: lane(n) },
      coverage: { files: n, text: count((f) => f.text.content), ocr: count((f) => f.text.ocr), speech: count((f) => f.text.transcript),
        video: count((f) => f.frames), labels: count((f) => f.labels.length), embed: n },
      failed: 0, failedByReason: {}, blockedByReason: {},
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
  // state.scans[rootId] = {summary, preview} stands in for a scan of a real code folder (tests/web/ui/skips.spec.mjs)
  async rootSkipSummary(rootId, opts = {}) {
    await this._enter('rootSkipSummary');
    const r = this._root(rootId);
    const files = this.state.files.filter((f) => f.rootId === r.id);
    const zero = { files: 0, folders: 0, uncounted: 0 };
    const tops = this._topFolders(files);
    return { rootId: r.id, scannedAt: r.lastScanAt || null, respectGitignore: (r.settings || {}).respectGitignore !== false,
      included: { files: files.length, namesOnly: 0 }, skipped: zero, byReason: [], topSkipped: [],
      topIncluded: tops.map((t) => ({ rel: t.rel, files: t.files, exclude: t.exclude })), projects: this._projects(files), ...clone(((this.state.scans || {})[r.id] || {}).summary || {}) };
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

  /** The sample code folders, as the scan of a real library would list them (contract.js CodeProject). */
  _projects(files) {
    return Object.entries(SAMPLE_PROJECTS).map(([root, [kind, branch]]) => {
      const inside = files.filter((f) => f.relPath.startsWith(`${root}/`));
      return { root, name: root.slice(root.lastIndexOf('/') + 1), kind, kinds: [kind], branch, parent: null, files: inside.length, langs: [...new Set(inside.map((f) => f.lang).filter(Boolean))].slice(0, 3) };
    }).filter((p) => p.files).sort((a, b) => b.files - a.files || (a.root < b.root ? -1 : 1));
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

  // ------------------------------------------------------------------ folders (demo-folders.js; new ones live in this tab only)
  _dirs() { return (this.state.dirs ||= []); }
  async browseFolder(rootId, rel) { await this._enter('browseFolder'); return folders.browse(this.state.files, this._root(rootId), rel, this._dirs()); }
  async folderFiles(rootId, rel, opts) { await this._enter('folderFiles'); return folders.page(this.state.files, this._root(rootId), rel, opts, (f) => this._hit(f, null, 0)); }
  async suggestDestinations(ids, opts) { await this._enter('suggestDestinations'); return folders.suggest(this.state.files, this.state.roots, ids, opts); }

  _planNewFolder(req) {
    const rel = folders.relArg(req.dest && req.dest.rel);
    const root = this._root(req.dest && req.dest.rootId);
    const want = cleanFolderName(req.name);
    if (!want) throw this._err(ERR.BAD_REQUEST, 'Please give the folder a name.');
    const v = folders.browse(this.state.files, root, rel, this._dirs());
    if (!v.exists) throw this._err(ERR.NOT_FOUND, 'That folder isn\u2019t there now.', { rootId: root.id });
    const here = this.state.files.filter((f) => f.relPath.slice(0, Math.max(0, f.relPath.lastIndexOf('/'))) === rel).map((f) => f.name);
    const name = freeFolderName(want, new Set([...v.folders.map((f) => f.name), ...here].map(nameKey)));
    const dst = rel ? `${rel}/${name}` : name;
    return this._plan('newFolder', [{ seq: 1, id: null, kind: 'newFolder', src: rel ? `${rel}/${want}` : want, dst, displaySrc: want, displayDst: dst,
      status: name === want ? 'ok' : 'renamed' }], [{ dir: dst, make: true }], { title: `New folder \u201c${name}\u201d` });
  }

  async createFolder(rootId, rel, name) {
    await this._enter('createFolder');
    const p = this._planNewFolder({ dest: { rootId, rel }, name });
    const { batchId } = await this.applyPlan(p.planId, p.planHash);
    const made = p.items[0].dst;
    if (!this._dirs().includes(made)) await new Promise((done) => { const off = this.on('batch', (b) => { if (b.batchId === batchId && b.state === 'done') { off(); done(); } }); });
    return { batchId, rootId, rel: made, name: made.slice(made.lastIndexOf('/') + 1) };
  }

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
    const rows = [];
    const rest = [];                     // files the filters allow, without all the words
    for (const f of this._allowed(p)) {
      const r = this._evalFile(f, p, typing);
      if (r) rows.push({ f, ...r }); else rest.push(f);
    }
    if (opts.extra) rows.push(...this._related(p, rest, rows.length));
    return { p, rows };
  }

  _allowed(p) {
    const missing = p.filters.some((x) => x.key === 'is' && fold(x.value) === 'missing');
    return this.state.files.filter((f) => (missing || f.status !== 'missing') && p.filters.every((x) => this._filterOk(f, x)));
  }

  /** The stand-in for meaning and photo search: files whose words cover the search only through RELATED words. */
  _related(p, files, found) {
    if (p.excluded.length || !p.terms.length || p.terms.some((t) => t.cols || t.quoted || t.prefix || t.phrase)) return [];
    const words = p.plain.filter((w) => !STOP.has(w) && !FILLER.has(w));
    if (!words.length || (words.length < 2 && found)) return [];
    const groups = words.map((w) => RELATED.find((g) => g.includes(w)) || [w]);
    if (groups.every((g) => g.length === 1)) return [];
    const wordsOf = (t) => new Set(fold(t).split(/[^\p{L}\p{N}]+/u));
    const covers = (set) => groups.filter((g) => g.some((w) => set.has(w))).length;
    const out = [];
    const meaning = this.state.settings['search.meaning'] !== false;
    for (const f of files) {
      if (f.labels.length && covers(wordsOf(f.labels.map((l) => l.label).join(' '))) === groups.length) {
        out.push({ f, score: 0.02, reasons: [{ kind: 'looks', snippetHtml: esc(words.join(' ')), col: 'image', charStart: 0 }] });
        continue;
      }
      if (!meaning || f.kind === 'code' || covers(wordsOf([f.smartTitle, f.text.content, f.text.ocr, f.text.transcript].join(' '))) !== groups.length) continue;
      // the passage that says it best, title first
      let best = null;
      for (const col of ['content', 'ocr', 'transcript']) {
        let at = 0;
        for (const line of f.text[col].split(col === 'transcript' ? /(?<=[.!?]) / : '\n')) {
          const n = covers(wordsOf(line));
          if (n && (!best || n > best.n)) best = { n, col, charStart: at, line };
          at += cps(line).length + 1;
        }
      }
      if (best) out.push({ f, score: 0.01, reasons: [{ kind: 'meaning', snippetHtml: esc(best.line), col: best.col, charStart: best.charStart }] });
    }
    return out.sort((a, b) => b.score - a.score || Boolean(a.f.dupOf) - Boolean(b.f.dupOf) || b.f.favorite - a.f.favorite || b.f.date - a.f.date)
      .map((x, i) => ({ ...x, score: x.score - i / 1e4 })).slice(0, 5);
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
    if (!SORT_VALUES.includes(o.sort)) throw this._err(ERR.BAD_REQUEST, `sort is one of ${SORT_VALUES.join(', ')}`);
    return this._superseding('search', o.channel, () => {
      const t0 = Date.now();
      const typing = o.mode === 'typing';
      let { p, rows } = this._run(q, { ...o, extra: !typing });
      let tier = 'ranked';
      const textLen = cps(String(q || '').trim()).length;
      if (typing && !p.filters.length && textLen > 0 && textLen < 3) tier = 'names';
      if (rows.length > this.opts.rankCap) tier = 'recent';
      const didYouMean = !rows.length && p.plain.length && !o.noCorrect ? this._didYouMean(q, p) : null;
      const files = this._allowed(p);
      const oneWord = (term, f) => this._evalFile(f, { ...p, terms: [term], excluded: [] }, false);
      const missing = rows.length ? [] : p.terms.filter((t) => !t.phrase && !STOP.has(t.words[0]) && !this.state.files.some((f) => oneWord(t, f))).map((t) => t.words[0]);
      if (!rows.length && !typing && !didYouMean && p.terms.length > 1 && !p.excluded.length) {
        // nothing has all the words: files with any of them, those with the most first
        const some = p.terms.filter((t) => !STOP.has(t.words[0]) && !FILLER.has(t.words[0]));
        rows = files.map((f) => {
          const hit = some.filter((t) => oneWord(t, f));
          return hit.length ? { f, ...this._evalFile(f, { ...p, terms: hit, excluded: [] }, false), n: hit.length } : null;
        }).filter(Boolean).map((x) => ({ ...x, score: x.n * 100 + x.score }));
        if (rows.length) tier = 'closest';
      }
      let list = tier === 'names' ? rows.filter((r) => r.reasons.some((x) => x.kind === 'filename' || x.kind === 'title')) : rows;
      const byDate = (a, b) => b.f.date - a.f.date || b.f.id - a.f.id;
      const byName = (a, b) => (a.f.name.toLowerCase() < b.f.name.toLowerCase() ? -1 : a.f.name.toLowerCase() > b.f.name.toLowerCase() ? 1 : a.f.id - b.f.id);
      const chosen = { newest: byDate, largest: (a, b) => b.f.size - a.f.size || b.f.id - a.f.id, name: byName }[o.sort];
      list = [...list].sort(chosen || (tier === 'recent' || !p.terms.length ? byDate : (a, b) => b.score - a.score || byDate(a, b)));
      const page = list.slice(o.offset, o.offset + o.limit);
      return {
        q, total: list.length, tier, hits: page.map((r) => this._hit(r.f, r.reasons, r.score)), offset: o.offset, limit: o.limit,
        chips: p.chips, scope: p.scope, warnings: p.warnings, terms: p.plain.filter((w) => !STOP.has(w)), corrected: null, didYouMean, missing,
        pending: { text: 0, ocr: 0, speech: 0, video: 0 }, tookMs: Date.now() - t0,
      };
    });
  }

  async facets(q, opts = {}) {
    const o = { channel: 'main', ...(opts || {}) };
    return this._superseding('facets', o.channel, () => {
      const { p, rows } = this._run(q, { extra: true });
      const count = (keyFn) => {
        const m = new Map();
        for (const r of rows) for (const k of [].concat(keyFn(r.f)).filter(Boolean)) m.set(k, (m.get(k) || 0) + 1);
        return [...m.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
      };
      const kinds = count((f) => f.group).map(kindFacet);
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
      saved: this.state.saved.filter((s) => s.pinned).map(({ id, name, query, createdAt }) => {
        const rows = this._run(query, { extra: true }).rows;
        const since = Number(this.state.settings['saved.seenAt'][String(id)] ?? createdAt) || 0;
        return { id, name, query, count: rows.length, newCount: rows.filter((r) => r.f.firstSeen > since).length };
      }),
      kinds: Object.keys(GROUP_LABELS).map((g) => [g, files.filter((f) => f.group === g).length]).filter(([, n]) => n > 0).map(kindFacet),
      langs: [...files.reduce((m, f) => (f.lang ? m.set(f.lang, (m.get(f.lang) || 0) + 1) : m), new Map())].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 12).map(([v, n]) => ({ value: v, label: LANGS[v] || v, count: n, raw: `lang:${v}` })),
      added: [...files].sort((a, b) => b.firstSeen - a.firstSeen || b.id - a.id).slice(0, 12).map((f) => this._hit(f, null, 0)),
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
        const m = { kind: fld.kind, snippetHtml: snippet(fld.text, g, 120), col: fld.col, charStart: r[0], _p: prio[fld.col], _n: g.length };
        const seg = segOf(r[0]);
        if (seg) for (const k of ['t', 'page', 'box']) if (seg[k] !== undefined) m[k] = seg[k];
        if (f.kind === 'code') m.line = cps(fld.text).slice(0, r[0]).filter((ch) => ch === '\n').length + 1;
        out.push(m);
      }
    }
    // the place that has most of the words first
    out.sort((a, b) => a._p - b._p || b._n - a._n || a.charStart - b.charStart);
    for (const m of out) { delete m._p; delete m._n; }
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
    stages.embed = 'done';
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
    if (f.kind === 'video') return frameArt(f, f.frames ? f.frames[0][0] : 0, w, h);
    if (f.kind === 'pdf' || f.kind === 'presentation') return pageArt(f, 1, w, h);
    return null;
  }
  async mediaUrl(id) { const f = this._get(id); return f.kind === 'image' || f.kind === 'design' ? this._art(f, 1600) : null; }
  async mediaBytes() { return null; }                    // sample files have no bytes
  async thumbnailUrl(id, opts = {}) {
    const f = this._get(id);
    if (!THUMB_KINDS.includes(f.kind) || f.error) return null;
    const want = Number(opts && opts.size) || 256;
    const s = THUMB_SIZES.find((x) => x >= want) || THUMB_SIZES[THUMB_SIZES.length - 1];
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
  async openWithApps() { await this._enter('openWithApps'); }
  async appIcons() { await this._enter('appIcons'); }
  async openWith() { await this._enter('openWith'); }
  async openWithRules() { await this._enter('openWithRules'); }
  async forgetOpenWith() { await this._enter('forgetOpenWith'); }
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
  async listSaved() { await this._enter('listSaved'); return this.state.saved.map(({ id, name, query, pinned }) => ({ id, name, query, pinned })); }
  async saveSearch(name, query) {
    await this._enter('saveSearch');
    if (this.state.saved.some((s) => fold(s.name) === fold(name))) throw this._err(ERR.CONFLICT, 'A saved search with this name exists', { reason: 'name_exists', name });
    const id = Math.max(0, ...this.state.saved.map((s) => s.id)) + 1;
    this.state.saved.push({ id, name, query, pinned: true, createdAt: Math.floor(Date.now() / 1000) });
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
    return { id: f.id, current: f.name, suggested: `${d} ${stem.charAt(0).toUpperCase()}${stem.slice(1)}.${f.ext}`, reason: why };
  }
  async suggestNames(ids) { await this._enter('suggestNames'); return ids.map((id) => this._suggest(id)); }

  _place(f) { return { path: f.path, name: f.name, relPath: f.relPath, folder: f.folder, junkName: f.junkName }; }

  /** Where a file sits after its path becomes `path` (always inside the sample folder). */
  _placeAt(path, junkName) {
    return { path, name: path.split('/').pop(), relPath: path.replace(/^\/Sample files\//, ''), folder: path.slice(0, path.lastIndexOf('/')), junkName };
  }

  _dedupeIds(req) {
    const groups = new Map();
    for (const f of this.state.files) { const k = f.dupOf || f.id; if (f.dupOf || this.state.files.some((x) => x.dupOf === f.id)) groups.set(k, [...(groups.get(k) || []), f]); }
    const keepId = req.keepId == null ? null : Number(req.keepId);
    const pick = { newest: (a, b) => b.date - a.date, notDownloads: (a, b) => /\/Downloads\//.test(a.path) - /\/Downloads\//.test(b.path) || a.date - b.date }[req.strategy] || ((a, b) => a.date - b.date);
    return [...groups.values()].filter((g) => g.length > 1 && (keepId == null || g.some((f) => f.id === keepId)))
      .flatMap((g) => { const keep = g.find((f) => f.id === keepId) || [...g].sort(pick)[0]; return g.filter((f) => f !== keep).map((f) => ({ id: f.id, keep: keep.id })); });
  }

  async planOrganize(req = {}) {
    await this._enter('planOrganize');
    const op = req.op || 'rename';
    if (!['rename', 'move', 'trash', 'dedupe', 'undo', 'newFolder', 'sort'].includes(op)) throw this._err(ERR.BAD_REQUEST, 'bad op', { op });
    if (op === 'undo') return this._planUndo(req.batchId);
    if (op === 'newFolder') return this._planNewFolder(req);
    const sorted = new Map(op === 'sort' ? folders.sortMoves(this.state.files, this.state.roots, req, this.state.settings['organize.rules'], Date.now() / 1000).map((m) => [m.id, m]) : []);
    const names = new Map(Array.isArray(req.items) ? req.items.map((i) => [Number(i.id), i.newName]) : Object.entries(req.names || {}).map(([k, v]) => [Number(k), v]));
    const keepOf = new Map(op === 'dedupe' ? this._dedupeIds(req).map((x) => [x.id, x.keep]) : []);
    const ids = op === 'sort' ? [...sorted.keys()] : op === 'dedupe' ? [...keepOf.keys()] : op === 'rename' && Array.isArray(req.items) ? req.items.map((i) => i.id) : (req.ids || []);
    if (op === 'move' && !(req.dest && (req.dest.path != null || req.dest.rel != null || typeof req.dest === 'string'))) throw this._err(ERR.BAD_REQUEST, 'move needs a destination');
    const taken = new Set(this.state.files.map((f) => fold(f.path)));
    const items = [], changes = [];
    for (const id of ids) {
      const f = this._get(id);
      const item = { seq: items.length + 1, id: f.id, kind: op === 'dedupe' ? 'trash' : op === 'sort' ? 'move' : op, src: f.path, dst: null, displaySrc: f.relPath, displayDst: null, status: 'ok' };
      const auto = sorted.get(f.id);
      if (auto) item.rule = auto.rule;
      if (op === 'rename' || op === 'move' || auto) {
        let folder = f.folder, name = f.name;
        if (op === 'rename') {
          name = String(names.get(f.id) ?? (this._suggest(id).suggested || f.name)).normalize('NFC').trim().replace(/[/:\\]/g, '-');
          if (!name || name.startsWith('.')) { Object.assign(item, { status: 'skip', reason: 'Not a usable name' }); items.push(item); continue; }
          if (!/\.[^.]+$/.test(name)) name += `.${f.ext}`;
        } else {
          const dest = auto || req.dest;
          const template = auto ? auto.template : req.template;
          const rel = String(dest.rel ?? dest.path ?? dest).replace(/^\/+|\/+$/g, '').replace(/^Sample files(?:\/|$)/, '');
          const d = new Date(f.date * 1000);
          const sub = template ? template.replace('{yyyy}', d.getFullYear()).replace('{mm}', String(d.getMonth() + 1).padStart(2, '0')) : '';
          folder = ['/Sample files', rel, sub].filter(Boolean).join('/');
        }
        let dst = `${folder}/${name}`;
        if (dst === f.path) { Object.assign(item, { status: 'skip', reason: op === 'rename' ? 'The name stays the same' : 'Already there' }); items.push(item); continue; }
        taken.delete(fold(f.path));
        const [, stem, ext] = /^(.*?)(\.[^.]*)?$/.exec(name);
        for (let n = 2; taken.has(fold(dst)); n++) { dst = `${folder}/${stem} (${n})${ext || ''}`; item.status = 'renamed'; }
        taken.add(fold(dst));
        Object.assign(item, { dst, displayDst: dst.replace(/^\/Sample files\//, '') });
        changes.push({ id: f.id, to: this._placeAt(dst, op === 'rename' ? false : f.junkName) });
      } else {
        if (op === 'dedupe') item.note = 'tags and star move to the kept file';
        changes.push({ id: f.id, to: null, keep: keepOf.get(f.id) });
      }
      items.push(item);
    }
    return this._plan(op, items, changes);
  }

  _plan(op, items, changes, extra = {}) {
    const live = items.filter((i) => i.status !== 'skip');
    const n = live.length;
    const bytes = live.reduce((s, i) => s + ((this._any(i.id) || {}).size || 0), 0);
    const planId = 'P' + String(++this.seq).padStart(25, '0');
    const verb = { rename: 'Rename', move: 'Move', trash: 'Move to Trash:', dedupe: 'Remove duplicates:', undo: 'Put back', sort: 'Sort' }[op];
    const plan = { planId, planHash: 'demo' + this.seq, op, title: extra.title || `${verb} ${n} sample file${n === 1 ? '' : 's'}`, items,
      totals: { count: n, bytes, skipped: items.length - n },
      warnings: op === 'undo' ? [] : [{ code: 'demo', message: 'Sample library: only this list changes, nothing on your computer.' }],
      expiresAt: Math.floor(Date.now() / 1000) + 900 };
    this.state.plans.set(planId, { plan, changes, ...extra });
    return clone(plan);
  }

  /** A file of the library or of the (in-memory) Trash. */
  _any(id) { return this.state.files.find((f) => f.id === Number(id)) || this.state.trash.find((f) => f.id === Number(id)) || null; }

  _planUndo(batchId) {
    const b = this.state.batches.find((x) => x.id === batchId);
    if (!b) throw this._err(ERR.NOT_FOUND, 'no such batch', { batchId });
    const items = [], changes = [];
    for (const c of b.canUndo ? [...b._done].reverse() : []) {
      if (c.dir) {
        const used = c.make && (this.state.files.some((f) => f.relPath.startsWith(`${c.dir}/`)) || this._dirs().some((d) => d.startsWith(`${c.dir}/`)));
        items.push({ seq: items.length + 1, id: null, kind: c.make ? 'removeFolder' : 'newFolder', src: c.dir, dst: c.make ? null : c.dir, displaySrc: c.dir,
          displayDst: c.make ? null : c.dir, status: used ? 'skip' : 'ok', ...(used ? { reason: 'not empty' } : {}) });
        if (!used) changes.push({ dir: c.dir, make: !c.make });
        continue;
      }
      const f = this._any(c.id);
      if (!f) continue;
      const here = this.state.files.includes(f);
      items.push({ seq: items.length + 1, id: f.id, kind: !here ? 'restore' : c.from ? (c.from.folder === f.folder ? 'rename' : 'move') : 'trash', src: f.path,
        dst: c.from ? c.from.path : null, displaySrc: here ? f.relPath : `_Sift Trash/${f.name}`, displayDst: c.from ? c.from.relPath : null, status: 'ok' });
      changes.push({ id: f.id, to: c.from });
    }
    return this._plan('undo', items, changes, { undoOf: batchId });
  }

  /** Put a file where `to` says (null = the Trash) and return the step for the batch. */
  _step(change) {
    if (change.dir) {
      this.state.dirs = this._dirs().filter((d) => d !== change.dir);
      if (change.make) this.state.dirs.push(change.dir);
      return { dir: change.dir, make: change.make };
    }
    const f = this._any(change.id);
    if (!f) return null;
    const from = this.state.files.includes(f) ? this._place(f) : null;
    if (change.to) {
      Object.assign(f, change.to);
      if (!from) { this.state.trash = this.state.trash.filter((x) => x !== f); this.state.files = [...this.state.files, f].sort((a, b) => a.id - b.id); }
    } else {
      this.state.files = this.state.files.filter((x) => x !== f);
      this.state.trash.push(f);
      const keep = change.keep && this._any(change.keep);
      if (keep) { keep.tags = [...new Set([...keep.tags, ...f.tags])]; keep.favorite = keep.favorite || f.favorite; }
    }
    return { id: f.id, from };
  }

  async applyPlan(planId, planHash) {
    await this._enter('applyPlan');
    const rec = this.state.plans.get(planId);
    if (!rec || rec.plan.planHash !== planHash) throw this._err(ERR.PLAN_STALE, 'The preview is out of date', { planId });
    this.state.plans.delete(planId);
    const { plan, changes, undoOf = null } = rec;
    const batchId = 'B' + String(++this.seq).padStart(25, '0');
    const total = changes.length;
    const now = Math.floor(Date.now() / 1000);
    const batch = { id: batchId, op: plan.op, state: 'applying', title: plan.title, createdAt: now, appliedAt: now,
      counts: { total, done: 0, skipped: 0, failed: 0 }, undoOf, undoneBy: null, canUndo: false, _done: [] };
    this.state.batches.unshift(batch);
    let done = 0;
    const step = () => {
      if (done < total) {
        const s = this._step(changes[done++]);
        if (s) batch._done.push(s);
        batch.counts.done = done;
        this.emit('batch', { batchId, state: 'applying', done, total, failed: 0 });
        setTimeout(step, 40);
      } else {
        batch.state = 'done';
        batch.canUndo = total > 0;
        const src = undoOf && this.state.batches.find((x) => x.id === undoOf);
        if (src) Object.assign(src, { state: 'undone', undoneBy: batchId, canUndo: false });
        this._vocabCache = null;
        this.emit('batch', { batchId, state: 'done', done, total, failed: 0 });
        this._library(changes.map((c) => c.id).filter((id) => id != null));
      }
    };
    setTimeout(step, 40);
    return { batchId };
  }

  async listBatches(opts = {}) {
    await this._enter('listBatches');
    return this.state.batches.slice(0, (opts && opts.limit) || 50).map(({ _done, ...b }) => clone(b));
  }

  async recoverBatch(batchId, action) {
    await this._enter('recoverBatch');
    const b = this.state.batches.find((x) => x.id === batchId);
    if (!b) throw this._err(ERR.NOT_FOUND, 'no such batch', { batchId });
    if (!['undo', 'finish', 'leave'].includes(action)) throw this._err(ERR.BAD_REQUEST, 'bad action', { action });
    if (action !== 'undo') { if (action === 'leave') b.state = 'abandoned'; return null; }
    // undo: put the sample list back right away, then hand the UI an empty, already-done plan
    for (const c of [...b._done].reverse()) this._step(c.dir ? { dir: c.dir, make: !c.make } : { id: c.id, to: c.from });
    Object.assign(b, { _done: [], canUndo: false, state: 'undone' });
    this._vocabCache = null;
    this._library(this.state.files.map((f) => f.id));
    return this._plan('undo', [], []);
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

const kindFacet = ([v, n]) => ({ value: v, label: GROUP_LABELS[v] || v, count: n, raw: `type:${v}` });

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
