/**
 * The editable blocks of an HTML knowledge-base page, numbered and hashed
 * exactly as cws-core numbers and checks them for save-page-html-edits
 * (`kb.page_html_edit`).
 *
 * cws-core finds blocks on the stored source with its Go package kbhtmledit
 * (FindBlocks), on top of the golang.org/x/net/html tokenizer, and refuses an
 * edit whose block number or text hash does not match its own reading of the
 * base revision (409 KB_PAGE_EDIT_BLOCK_MISMATCH). cws-core has no endpoint
 * that hands an API caller that list (the edit view that carries it is a
 * document for the web app's sandboxed frame), so this module is a port of
 * both: the tokenizer's byte-level rules (tags, attributes, comments,
 * doctype, raw text and script data, character references with the same
 * entity table, html-entities.js) and FindBlocks' block rules. Its test
 * pins its output to Go-generated golden data.
 *
 * Fails safe: a block this port reads differently from cws-core gets a
 * number or hash the server does not accept, and the save is refused with
 * nothing written. The one case the hash cannot catch is a numbering
 * difference that lands on another block with exactly the same text (e.g.
 * two "Yes" table cells); the golden tests (test/fixtures/
 * kb-html-blocks.golden.json, generated with cws-core's own code) keep the
 * numbering identical.
 *
 * A block (cws-core's rules): an element p, h1-h6, li, dt, dd, td, th,
 * caption, figcaption, blockquote, button, label, legend, summary or div
 * whose content, as written in the source, is only text and the inline
 * elements b, strong, i, em, u, s, a, span, br, code, sub, sup, mark, small,
 * wbr (comments allowed), with an explicit end tag and some text, not inside
 * script, style, template, svg, math, canvas, iframe, video, audio, object,
 * embed, noscript, select, textarea, head, title (and xmp, plaintext,
 * noembed, noframes). Blocks never nest; they are numbered from 1 in source
 * order. A block's hash is the FNV-1a 32-bit hash (8 lower-case hex digits)
 * of the UTF-8 bytes of its text: textContent with each run of ASCII
 * whitespace collapsed to one space and trimmed (no-break spaces kept).
 */

import { HTML_ENTITIES, LONGEST_ENTITY_WITHOUT_SEMICOLON } from './html-entities.js';

// ---------------------------------------------------------------------------
// Text and hash
// ---------------------------------------------------------------------------

// Each run of ASCII whitespace (tab, LF, FF, CR, space) becomes one space;
// both ends are trimmed. Not String.prototype.trim: that also strips U+00A0.
export function normalizeText(s) {
  return String(s).replace(/[\t\n\f\r ]+/g, ' ').replace(/^ | $/g, '');
}

// FNV-1a 32 of the UTF-8 bytes, as 8 lower-case hex digits.
export function textHash(text) {
  let h = 0x811c9dc5;
  for (const byte of Buffer.from(String(text), 'utf8')) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

// ---------------------------------------------------------------------------
// Character references (golang.org/x/net/html escape.go, unescape with
// attribute=false: text content)
// ---------------------------------------------------------------------------

const WINDOWS_1252 = [
  0x20AC, 0x0081, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021,
  0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008D, 0x017D, 0x008F,
  0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
  0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x009D, 0x017E, 0x0178,
];

const isDigit = c => c >= 0x30 && c <= 0x39;
const isAlpha = c => (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a);

// The reference at b[p] ('&'): [decoded text, length consumed].
function unescapeEntity(b, p) {
  const n = b.length - p;
  if (n <= 1) return ['&', 1];
  let i = 1;
  if (b.charCodeAt(p + 1) === 0x23 /* # */) {
    if (n <= 2) return ['&', 1];
    i++;
    let c = b.charCodeAt(p + i);
    let hex = false;
    if (c === 0x78 || c === 0x58) { hex = true; i++; }
    const i0 = i;
    let x = 0;
    while (i < n) {
      c = b.charCodeAt(p + i);
      let d;
      if (hex) {
        if (isDigit(c)) d = c - 0x30;
        else if (c >= 0x61 && c <= 0x66) d = c - 0x61 + 10;
        else if (c >= 0x41 && c <= 0x46) d = c - 0x41 + 10;
        else break;
      } else if (isDigit(c)) {
        d = c - 0x30;
      } else {
        break;
      }
      if (x <= 0x10FFFF) x = (hex ? 16 : 10) * x + d;
      i++;
    }
    if (i === i0) return ['&', 1];
    if (i < n && b.charCodeAt(p + i) === 0x3b) i++;
    if (x >= 0x80 && x <= 0x9F) x = WINDOWS_1252[x - 0x80];
    else if (x === 0 || (x >= 0xD800 && x <= 0xDFFF) || x > 0x10FFFF) x = 0xFFFD;
    return [String.fromCodePoint(x), i];
  }
  while (i < n) {
    const c = b.charCodeAt(p + i);
    i++;
    if (isAlpha(c) || isDigit(c)) continue;
    if (c !== 0x3b) i--;
    break;
  }
  const name = b.slice(p + 1, p + i);
  if (name !== '') {
    const whole = HTML_ENTITIES[name];
    if (whole !== undefined) return [whole, i];
    // A legacy reference without ';' at the start of a longer name.
    for (let j = Math.min(name.length - 1, LONGEST_ENTITY_WITHOUT_SEMICOLON); j > 1; j--) {
      const prefix = HTML_ENTITIES[name.slice(0, j)];
      if (prefix !== undefined) return [prefix, j + 1];
    }
  }
  return ['&', 1];
}

export function unescapeText(b) {
  let src = b.indexOf('&');
  if (src === -1) return b;
  let out = b.slice(0, src);
  while (src < b.length) {
    const amp = b.indexOf('&', src);
    if (amp === -1) { out += b.slice(src); break; }
    out += b.slice(src, amp);
    const [text, used] = unescapeEntity(b, amp);
    out += text;
    src = amp + used;
  }
  return out;
}

// "\r\n" and a lone "\r" become "\n" (the tokenizer's convertNewlines).
const convertNewlines = s => s.replace(/\r\n?/g, '\n');

const asciiLower = s => s.replace(/[A-Z]+/g, m => m.toLowerCase());

// ---------------------------------------------------------------------------
// Tokenizer: golang.org/x/net/html token.go, kept function for function so
// every token (and so every byte offset) falls where Go's does. AllowCDATA is
// off (CDATA is a bogus comment), as in cws-core. Offsets are UTF-16 indexes
// of the JS string; every delimiter is ASCII, so tokens split where they
// split in the UTF-8 bytes.
// ---------------------------------------------------------------------------

export const TOKEN = Object.freeze({ ERROR: 0, TEXT: 1, START: 2, END: 3, SELF_CLOSING: 4, COMMENT: 5, DOCTYPE: 6 });

const LT = 0x3c, GT = 0x3e, SLASH = 0x2f, BANG = 0x21, QMARK = 0x3f, DASH = 0x2d, EQ = 0x3d;
const isSpace = c => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c;

const RAW_TEXT_TAGS = new Set(['iframe', 'noembed', 'noframes', 'noscript', 'plaintext', 'script', 'style', 'textarea', 'title', 'xmp']);

class Tokenizer {
  constructor(s) {
    this.s = s;
    this.n = s.length;
    this.rawStart = 0;
    this.rawEnd = 0;
    this.dataStart = 0;
    this.dataEnd = 0;
    this.eof = false;
    this.rawTag = '';
    this.textIsRaw = false;
    this.convertNUL = false;
    this.attrs = [];
    this.attrNames = new Set();
    this.keyStart = 0; this.keyEnd = 0; this.valStart = 0; this.valEnd = 0;
    this.tt = TOKEN.ERROR;
  }

  readByte() {
    if (this.rawEnd >= this.n) { this.eof = true; return -1; }
    return this.s.charCodeAt(this.rawEnd++);
  }

  skipWhiteSpace() {
    if (this.eof) return;
    for (;;) {
      const c = this.readByte();
      if (this.eof) return;
      if (!isSpace(c)) { this.rawEnd--; return; }
    }
  }

  readRawOrRCDATA() {
    if (this.rawTag === 'script') {
      this.readScript();
      this.textIsRaw = true;
      this.rawTag = '';
      return;
    }
    for (;;) {
      let c = this.readByte();
      if (this.eof) break;
      if (c !== LT) continue;
      c = this.readByte();
      if (this.eof) break;
      if (c !== SLASH) { this.rawEnd--; continue; }
      if (this.readRawEndTag() || this.eof) break;
    }
    this.dataEnd = this.rawEnd;
    this.textIsRaw = this.rawTag !== 'textarea' && this.rawTag !== 'title';
    this.rawTag = '';
  }

  // After "</": is this the end tag of rawTag? If so, back up to reconsume it.
  readRawEndTag() {
    for (let i = 0; i < this.rawTag.length; i++) {
      const c = this.readByte();
      if (this.eof) return false;
      const t = this.rawTag.charCodeAt(i);
      if (c !== t && c !== t - 0x20) { this.rawEnd--; return false; }
    }
    const c = this.readByte();
    if (this.eof) return false;
    if (isSpace(c) || c === SLASH || c === GT) {
      this.rawEnd -= 3 + this.rawTag.length;
      return true;
    }
    this.rawEnd--;
    return false;
  }

  // Script data up to "</script", with the escaped / double-escaped states.
  readScript() {
    this.scriptStates();
    this.dataEnd = this.rawEnd;
  }

  scriptStates() {
    let state = 'data';
    let c;
    for (;;) {
      switch (state) {
        case 'data':
          c = this.readByte(); if (this.eof) return;
          if (c === LT) state = 'lt';
          break;
        case 'lt':
          c = this.readByte(); if (this.eof) return;
          if (c === SLASH) state = 'endTagOpen';
          else if (c === BANG) state = 'escapeStart';
          else { this.rawEnd--; state = 'data'; }
          break;
        case 'endTagOpen':
          if (this.readRawEndTag() || this.eof) return;
          state = 'data';
          break;
        case 'escapeStart':
          c = this.readByte(); if (this.eof) return;
          if (c === DASH) state = 'escapeStartDash';
          else { this.rawEnd--; state = 'data'; }
          break;
        case 'escapeStartDash':
          c = this.readByte(); if (this.eof) return;
          if (c === DASH) state = 'escapedDashDash';
          else { this.rawEnd--; state = 'data'; }
          break;
        case 'escaped':
          c = this.readByte(); if (this.eof) return;
          if (c === DASH) state = 'escapedDash';
          else if (c === LT) state = 'escapedLt';
          break;
        case 'escapedDash':
          c = this.readByte(); if (this.eof) return;
          if (c === DASH) state = 'escapedDashDash';
          else if (c === LT) state = 'escapedLt';
          else state = 'escaped';
          break;
        case 'escapedDashDash':
          c = this.readByte(); if (this.eof) return;
          if (c === DASH) state = 'escapedDashDash';
          else if (c === LT) state = 'escapedLt';
          else if (c === GT) state = 'data';
          else state = 'escaped';
          break;
        case 'escapedLt':
          c = this.readByte(); if (this.eof) return;
          if (c === SLASH) state = 'escapedEndTagOpen';
          else if (isAlpha(c)) state = 'doubleEscapeStart';
          else { this.rawEnd--; state = 'data'; }
          break;
        case 'escapedEndTagOpen':
          if (this.readRawEndTag() || this.eof) return;
          state = 'escaped';
          break;
        case 'doubleEscapeStart': {
          this.rawEnd--;
          let matched = true;
          for (let i = 0; i < 6; i++) {
            c = this.readByte(); if (this.eof) return;
            if (c !== 'script'.charCodeAt(i) && c !== 'SCRIPT'.charCodeAt(i)) { this.rawEnd--; matched = false; break; }
          }
          if (!matched) { state = 'escaped'; break; }
          c = this.readByte(); if (this.eof) return;
          if (isSpace(c) || c === SLASH || c === GT) state = 'doubleEscaped';
          else { this.rawEnd--; state = 'escaped'; }
          break;
        }
        case 'doubleEscaped':
          c = this.readByte(); if (this.eof) return;
          if (c === DASH) state = 'doubleEscapedDash';
          else if (c === LT) state = 'doubleEscapedLt';
          break;
        case 'doubleEscapedDash':
          c = this.readByte(); if (this.eof) return;
          if (c === DASH) state = 'doubleEscapedDashDash';
          else if (c === LT) state = 'doubleEscapedLt';
          else state = 'doubleEscaped';
          break;
        case 'doubleEscapedDashDash':
          c = this.readByte(); if (this.eof) return;
          if (c === DASH) state = 'doubleEscapedDashDash';
          else if (c === LT) state = 'doubleEscapedLt';
          else if (c === GT) state = 'data';
          else state = 'doubleEscaped';
          break;
        case 'doubleEscapedLt':
          c = this.readByte(); if (this.eof) return;
          if (c === SLASH) state = 'doubleEscapeEnd';
          else { this.rawEnd--; state = 'doubleEscaped'; }
          break;
        case 'doubleEscapeEnd':
          if (this.readRawEndTag()) { this.rawEnd += '</script>'.length; state = 'escaped'; break; }
          if (this.eof) return;
          state = 'doubleEscaped';
          break;
        default:
          throw new Error(`script state ${state}`);
      }
    }
  }

  // After "<!--".
  readComment() {
    let dashCount = 0;
    let beginning = true;
    for (;;) {
      let c = this.readByte();
      if (this.eof) return;
      if (c === DASH) { dashCount++; continue; }
      if (c === GT) {
        if (dashCount >= 2 || beginning) return;
      } else if (c === BANG && dashCount >= 2) {
        c = this.readByte();
        if (this.eof) return;
        if (c === GT) return;
        if (c === DASH) { dashCount = 1; beginning = false; continue; }
      }
      dashCount = 0;
      beginning = false;
    }
  }

  readUntilCloseAngle() {
    for (;;) {
      const c = this.readByte();
      if (this.eof || c === GT) return;
    }
  }

  // After "<!": a comment, a doctype or a bogus comment.
  readMarkupDeclaration() {
    this.dataStart = this.rawEnd;
    const c = [0, 0];
    for (let i = 0; i < 2; i++) {
      c[i] = this.readByte();
      if (this.eof) return TOKEN.COMMENT;
    }
    if (c[0] === DASH && c[1] === DASH) {
      this.readComment();
      return TOKEN.COMMENT;
    }
    this.rawEnd -= 2;
    if (this.readDoctype()) return TOKEN.DOCTYPE;
    this.readUntilCloseAngle();
    return TOKEN.COMMENT;
  }

  readDoctype() {
    const word = 'DOCTYPE';
    for (let i = 0; i < word.length; i++) {
      const c = this.readByte();
      if (this.eof) {
        // Go backs up and clears the EOF to read the fragment again.
        this.rawEnd = this.dataStart;
        this.eof = false;
        return false;
      }
      const w = word.charCodeAt(i);
      if (c !== w && c !== w + 0x20) {
        this.rawEnd = this.dataStart;
        return false;
      }
    }
    this.skipWhiteSpace();
    if (this.eof) return true;
    this.readUntilCloseAngle();
    return true;
  }

  // After "<" + a letter.
  readStartTag() {
    this.readTag(true);
    if (this.eof) return TOKEN.ERROR;
    const name = asciiLower(this.s.slice(this.dataStart, this.dataEnd));
    if (RAW_TEXT_TAGS.has(name)) this.rawTag = name;
    const last = this.attrs[this.attrs.length - 1];
    if (this.s.charCodeAt(this.rawEnd - 2) === SLASH && (!last || this.rawEnd - 2 !== last[3] - 1)) {
      return TOKEN.SELF_CLOSING;
    }
    return TOKEN.START;
  }

  readTag(saveAttr) {
    this.attrs = [];
    this.attrNames.clear();
    this.readTagName();
    this.skipWhiteSpace();
    if (this.eof) return;
    for (;;) {
      const c = this.readByte();
      if (this.eof || c === GT) break;
      this.rawEnd--;
      this.readTagAttrKey();
      this.readTagAttrVal();
      const key = asciiLower(this.s.slice(this.keyStart, this.keyEnd));
      if (saveAttr && this.keyStart !== this.keyEnd && !this.attrNames.has(key)) {
        this.attrs.push([this.keyStart, this.keyEnd, this.valStart, this.valEnd]);
        this.attrNames.add(key);
      }
      this.skipWhiteSpace();
      if (this.eof) break;
    }
  }

  readTagName() {
    this.dataStart = this.rawEnd - 1;
    for (;;) {
      const c = this.readByte();
      if (this.eof) { this.dataEnd = this.rawEnd; return; }
      if (isSpace(c)) { this.dataEnd = this.rawEnd - 1; return; }
      if (c === SLASH || c === GT) { this.rawEnd--; this.dataEnd = this.rawEnd; return; }
    }
  }

  readTagAttrKey() {
    this.keyStart = this.rawEnd;
    for (;;) {
      const c = this.readByte();
      if (this.eof) { this.keyEnd = this.rawEnd; return; }
      if (c === EQ && this.keyStart + 1 === this.rawEnd) continue;
      if (c === EQ || isSpace(c) || c === SLASH || c === GT) {
        this.rawEnd--;
        this.keyEnd = this.rawEnd;
        return;
      }
    }
  }

  readTagAttrVal() {
    this.valStart = this.rawEnd;
    this.valEnd = this.rawEnd;
    this.skipWhiteSpace();
    if (this.eof) return;
    let c = this.readByte();
    if (this.eof) return;
    if (c === SLASH) return;
    if (c !== EQ) { this.rawEnd--; return; }
    this.skipWhiteSpace();
    if (this.eof) return;
    const quote = this.readByte();
    if (this.eof) return;
    if (quote === GT) { this.rawEnd--; return; }
    if (quote === 0x27 || quote === 0x22) {
      this.valStart = this.rawEnd;
      for (;;) {
        c = this.readByte();
        if (this.eof) { this.valEnd = this.rawEnd; return; }
        if (c === quote) { this.valEnd = this.rawEnd - 1; return; }
      }
    }
    this.valStart = this.rawEnd - 1;
    for (;;) {
      c = this.readByte();
      if (this.eof) { this.valEnd = this.rawEnd; return; }
      if (isSpace(c)) { this.valEnd = this.rawEnd - 1; return; }
      if (c === GT) { this.rawEnd--; this.valEnd = this.rawEnd; return; }
    }
  }

  next() {
    this.rawStart = this.rawEnd;
    this.dataStart = this.rawEnd;
    this.dataEnd = this.rawEnd;
    if (this.eof) return (this.tt = TOKEN.ERROR);
    if (this.rawTag !== '') {
      if (this.rawTag === 'plaintext') {
        while (!this.eof) this.readByte();
        this.dataEnd = this.rawEnd;
        this.textIsRaw = true;
      } else {
        this.readRawOrRCDATA();
      }
      if (this.dataEnd > this.dataStart) {
        this.convertNUL = true;
        return (this.tt = TOKEN.TEXT);
      }
    }
    this.textIsRaw = false;
    this.convertNUL = false;
    for (;;) {
      let c = this.readByte();
      if (this.eof) break;
      if (c !== LT) continue;
      c = this.readByte();
      if (this.eof) break;
      let type;
      if (isAlpha(c)) type = TOKEN.START;
      else if (c === SLASH) type = TOKEN.END;
      else if (c === BANG || c === QMARK) type = TOKEN.COMMENT;
      else { this.rawEnd--; continue; }
      // Text before the tag comes first; the tag is read on the next call.
      const x = this.rawEnd - 2;
      if (this.rawStart < x) {
        this.rawEnd = x;
        this.dataEnd = x;
        return (this.tt = TOKEN.TEXT);
      }
      if (type === TOKEN.START) return (this.tt = this.readStartTag());
      if (type === TOKEN.END) {
        c = this.readByte();
        if (this.eof) break;
        if (c === GT) return (this.tt = TOKEN.COMMENT); // "</>"
        if (isAlpha(c)) {
          this.readTag(false);
          return (this.tt = this.eof ? TOKEN.ERROR : TOKEN.END);
        }
        this.rawEnd--;
        this.readUntilCloseAngle();
        return (this.tt = TOKEN.COMMENT);
      }
      if (c === BANG) return (this.tt = this.readMarkupDeclaration());
      this.rawEnd--;
      this.readUntilCloseAngle();
      return (this.tt = TOKEN.COMMENT);
    }
    if (this.rawStart < this.rawEnd) {
      this.dataEnd = this.rawEnd;
      return (this.tt = TOKEN.TEXT);
    }
    return (this.tt = TOKEN.ERROR);
  }

  // The text of a text token: newlines converted, NUL replaced in raw text,
  // character references decoded unless the text is raw (script, style, ...).
  text() {
    let s = convertNewlines(this.s.slice(this.dataStart, this.dataEnd));
    if (this.convertNUL) s = s.replaceAll('\0', '�');
    return this.textIsRaw ? s : unescapeText(s);
  }

  // The lower-cased name of a tag token.
  tagName() {
    return asciiLower(this.s.slice(this.dataStart, this.dataEnd).replaceAll('\0', '�'));
  }
}

// Every token of src: [{type, start, end, name?, text?}] (for tests).
export function tokenize(src) {
  const z = new Tokenizer(String(src));
  const out = [];
  for (;;) {
    const type = z.next();
    if (type === TOKEN.ERROR) return out;
    const token = { type, start: z.rawStart, end: z.rawEnd };
    if (type === TOKEN.TEXT) token.text = z.text();
    if (type === TOKEN.START || type === TOKEN.END || type === TOKEN.SELF_CLOSING) token.name = z.tagName();
    out.push(token);
  }
}

// ---------------------------------------------------------------------------
// Blocks (cws-core internal/domain/kbhtmledit FindBlocks)
// ---------------------------------------------------------------------------

const BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'dt', 'dd', 'td', 'th', 'caption',
  'figcaption', 'blockquote', 'button', 'label', 'legend', 'summary', 'div']);
const INLINE_TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 's', 'a', 'span', 'br', 'code', 'sub', 'sup', 'mark', 'small', 'wbr']);
const VOID_INLINE = new Set(['br', 'wbr']);
const SKIP_TAGS = new Set(['script', 'style', 'template', 'svg', 'math', 'canvas', 'iframe', 'video', 'audio', 'object',
  'embed', 'noscript', 'select', 'textarea', 'head', 'title', 'xmp', 'plaintext', 'noembed', 'noframes']);
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

/**
 * The editable blocks of an HTML source, in source order:
 * [{block, tag, hash, text, inner}] where `inner` is the block's content as
 * written in the source (between its start and end tags). A source the
 * tokenizer cannot read to its end (a tag cut off at the end) has none, as
 * in cws-core.
 */
export function findBlocks(source) {
  const src = String(source);
  const z = new Tokenizer(src);
  const blocks = [];
  const stack = [];
  const skip = new Map();
  let skipN = 0;
  let off = 0;
  const spoil = () => { for (const f of stack) f.ok = false; };
  for (;;) {
    const tt = z.next();
    if (tt === TOKEN.ERROR) break;
    const start = z.rawStart;
    off = z.rawEnd;
    if (tt === TOKEN.TEXT) {
      if (skipN === 0 && stack.length > 0) stack[stack.length - 1].text += z.text();
    } else if (tt === TOKEN.START || tt === TOKEN.SELF_CLOSING) {
      const tag = z.tagName();
      const selfClosing = tt === TOKEN.SELF_CLOSING;
      if (SKIP_TAGS.has(tag)) {
        spoil();
        if (!selfClosing && !VOID_TAGS.has(tag)) {
          skip.set(tag, (skip.get(tag) ?? 0) + 1);
          skipN++;
        }
      } else if (skipN > 0) {
        // Hidden inside a skipped element.
      } else if (INLINE_TAGS.has(tag)) {
        if (stack.length === 0 || VOID_INLINE.has(tag)) continue;
        const top = stack[stack.length - 1];
        if (selfClosing) top.ok = false; // <span/> opens a span: its extent is unclear
        else top.inline.push(tag);
      } else if (BLOCK_TAGS.has(tag) && !selfClosing) {
        spoil();
        stack.push({ tag, start, innerStart: z.rawEnd, ok: true, inline: [], text: '' });
      } else {
        spoil();
      }
    } else if (tt === TOKEN.END) {
      const tag = z.tagName();
      if ((skip.get(tag) ?? 0) > 0) {
        skip.set(tag, skip.get(tag) - 1);
        skipN--;
        continue;
      }
      if (skipN > 0 || stack.length === 0) continue;
      const top = stack[stack.length - 1];
      if (top.inline.length > 0 && top.inline[top.inline.length - 1] === tag) {
        top.inline.pop();
        continue;
      }
      if (tag === top.tag) {
        stack.pop();
        if (!top.ok || top.inline.length > 0) continue;
        const text = normalizeText(top.text);
        if (text === '') continue;
        blocks.push({ tag, hash: textHash(text), text, inner: src.slice(top.innerStart, start), start: top.start });
        continue;
      }
      // Another end tag inside a candidate: none of the open candidates is a
      // block. Pop down to a candidate it closes.
      spoil();
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].tag === tag) { stack.length = i; break; }
      }
    }
    // Comments and doctypes change nothing.
  }
  if (off !== src.length) return [];
  blocks.sort((a, b) => a.start - b.start);
  return blocks.map((b, i) => ({ block: i + 1, tag: b.tag, hash: b.hash, text: b.text, inner: b.inner }));
}
