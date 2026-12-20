// mail.js (P08; lifted from docs/spikes/web-formats) - .eml and .mbox -> text.  MIME parsing is postal-mime (vendor/postal-mime.js, 91 KB, MIT-0, made for workers):
// nested multiparts, base64 / quoted-printable, RFC 2047 encoded-words and charsets are easy to get subtly wrong by hand.
// HTML-only bodies go through html.js, so mail markup can never execute.  mbox files are scanned with Blob.slice()
// in 4 MiB windows, so a multi-GB mailbox never has to be in memory; the number of messages and bytes is capped.
import PostalMime from '../../../../vendor/postal-mime.js';
import { htmlToText } from './html.js';

const addr = (a) => (a ? [a.name, a.address].filter(Boolean).join(' ') : '');
const addrs = (l) => (l || []).map((a) => (a.group ? a.group.map(addr).join(', ') : addr(a))).filter(Boolean).join(', ');

async function parseOne(bytes) {
  const m = await PostalMime.parse(bytes, { attachmentEncoding: 'arraybuffer' });
  const body = m.text && m.text.trim() ? m.text : m.html ? htmlToText(m.html).text : '';
  const atts = (m.attachments || []).map((a) => a.filename).filter(Boolean);
  const head = [`Subject: ${m.subject || ''}`, `From: ${addr(m.from)}`, `To: ${addrs(m.to)}`, m.cc?.length ? `Cc: ${addrs(m.cc)}` : '', m.date ? `Date: ${m.date}` : '', atts.length ? `Attachments: ${atts.join(', ')}` : ''].filter(Boolean).join('\n');
  return { text: head + '\n\n' + body.replace(/\r\n/g, '\n').trim(), subject: m.subject || null, from: addr(m.from), to: addrs(m.to), date: m.date || null, attachments: atts, messageId: m.messageId || null };
}

/** @param {Uint8Array} bytes a whole .eml (caller caps the size) */
export async function extractEml(bytes) {
  const m = await parseOne(bytes);
  return { text: m.text, title: m.subject, meta: { from: m.from, to: m.to, date: m.date, attachments: m.attachments, messageId: m.messageId } };
}

/** @param {Blob} blob  mbox: messages separated by lines that start with "From " */
export async function extractMbox(blob, { maxMessages = 2000, maxBytes = 256 << 20, maxMessageBytes = 16 << 20, maxText = 8 << 20, deadline = Infinity } = {}) {
  const WINDOW = 4 << 20;
  const out = [], subjects = [];
  let carry = new Uint8Array(0), pos = 0, count = 0, textLen = 0, truncated = false;
  const isFromLine = (b, i) => b[i] === 70 && b[i + 1] === 114 && b[i + 2] === 111 && b[i + 3] === 109 && b[i + 4] === 32;   // "From "
  const handle = async (msg) => {
    if (msg.length < 12) return;
    let start = 0; while (start < msg.length && msg[start] !== 10) start++;                       // drop the "From sender date" separator line
    let body = msg.subarray(start + 1, Math.min(msg.length, start + 1 + maxMessageBytes));
    try { const m = await parseOne(body); count++; if (m.subject) subjects.push(m.subject); const t = m.text.replace(/^>From /gm, 'From '); out.push(t); textLen += t.length; } catch { /* skip an unparsable message */ }
  };
  while (pos < blob.size && pos < maxBytes && count < maxMessages && textLen < maxText && performance.now() < deadline) {
    const chunk = new Uint8Array(await blob.slice(pos, pos + WINDOW).arrayBuffer());
    pos += chunk.length;
    const buf = new Uint8Array(carry.length + chunk.length); buf.set(carry); buf.set(chunk, carry.length);
    let msgStart = 0;
    for (let i = Math.max(1, carry.length - 5); i + 5 <= buf.length; i++) {
      if (buf[i - 1] === 10 && isFromLine(buf, i)) { await handle(buf.subarray(msgStart, i)); msgStart = i; if (count >= maxMessages || textLen >= maxText) break; }
    }
    carry = buf.slice(msgStart);
    if (carry.length > maxMessageBytes * 2) carry = carry.slice(0, maxMessageBytes);              // a single absurdly large message
  }
  if (pos >= blob.size && count < maxMessages && textLen < maxText) await handle(carry); else truncated = true;
  return { text: out.join('\n\n-----\n\n'), title: subjects[0] ? `${subjects[0]}${count > 1 ? ` (+${count - 1} more)` : ''}` : null, meta: { messages: count, subjects: subjects.slice(0, 100) }, truncated };
}
