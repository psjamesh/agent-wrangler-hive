import path from 'node:path';
import { HiveError } from './ops.js';
export const MAX_ATTACHMENTS = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_MESSAGE_BYTES = 20 * 1024 * 1024;
export const MAX_HEIC_BYTES = 15 * 1024 * 1024;
const HEIC_BRANDS = new Set(['heic', 'heix', 'mif1', 'msf1']);
const NOT_HEIC = new Set(['avif', 'avis']);
export function isHeic(bytes) {
  if (bytes.length < 16 || bytes.subarray(4, 8).toString('latin1') !== 'ftyp') return false;
  const size = bytes.readUInt32BE(0);
  if (size < 16 || size > bytes.length || size % 4) return false;
  const brands = [bytes.subarray(8, 12).toString('latin1')];
  for (let i = 16; i + 4 <= size; i += 4) brands.push(bytes.subarray(i, i + 4).toString('latin1'));
  return HEIC_BRANDS.has(brands[0]) && !brands.some((b) => NOT_HEIC.has(b));
}
const utf8 = new TextDecoder('utf-8', { fatal: true });
function text(bytes) {
  if (bytes.includes(0)) return { error: 'contains NUL bytes, so it is not a text file' };
  try { return { value: utf8.decode(bytes) }; } catch { return { error: 'is not valid UTF-8 text' }; }
}
const textCheck = (bytes) => { const t = text(bytes); return t.error ? { error: t.error } : {}; };
function jsonCheck(bytes) {
  const t = text(bytes);
  if (t.error) return t;
  try { JSON.parse(t.value); return {}; } catch { return { error: 'is not valid JSON' }; }
}
function jsonlCheck(bytes) {
  const t = text(bytes);
  if (t.error) return t;
  const lines = t.value.replace(/^﻿/, '').split(/\r?\n/);
  const bad = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    try { JSON.parse(lines[i]); } catch { bad.push(i + 1); }
  }
  return bad.length ? { warning: `${bad.length} line${bad.length === 1 ? ' is' : 's are'} not valid JSON (first: line ${bad[0]})` } : {};
}
const pdfCheck = (bytes) => bytes.subarray(0, 5).toString('latin1') === '%PDF-' ? {} : { error: 'does not start with the PDF signature (%PDF-)' };
const image = (mime, exts, magic) => ({ mime, exts, magic, image: true, max: MAX_IMAGE_BYTES });
const file = (mime, exts, check, label) => ({ mime, exts, check, label, image: false, max: MAX_FILE_BYTES });
export const KINDS = [
  image('image/png', ['.png'], [137, 80, 78, 71, 13, 10, 26, 10]),
  image('image/jpeg', ['.jpg', '.jpeg'], [255, 216, 255]),
  image('image/gif', ['.gif'], [71, 73, 70, 56]),
  image('image/webp', ['.webp'], [82, 73, 70, 70, null, null, null, null, 87, 69, 66, 80]),
  { mime: 'image/heic', mimes: ['image/heic', 'image/heif'], exts: ['.heic', '.heif'], match: isHeic, image: true, convert: true, max: MAX_HEIC_BYTES },
  file('text/plain', ['.txt', '.log'], textCheck, 'text'),
  file('text/markdown', ['.md'], textCheck, 'Markdown'),
  file('text/csv', ['.csv'], textCheck, 'CSV'),
  file('application/json', ['.json'], jsonCheck, 'JSON'),
  file('application/x-ndjson', ['.jsonl'], jsonlCheck, 'JSON Lines'),
  file('application/pdf', ['.pdf'], pdfCheck, 'PDF'),
];
export const TYPES_TEXT = 'PNG, JPEG, GIF, WebP, HEIC, .txt, .md, .log, .csv, .json, .jsonl or .pdf';
const BARE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const kindOf = (n) => typeof n === 'string' ? KINDS.find((k) => k.exts.includes(path.extname(n).toLowerCase())) || null : null;
export const attachmentName = (n) => typeof n === 'string' && BARE.test(n) && Boolean(kindOf(n));
export const imageName = (n) => attachmentName(n) && kindOf(n).image;
export const sniffImage = (bytes) => KINDS.find((k) => k.image && (k.match ? k.match(bytes) : k.magic.every((b, i) => b === null || bytes[i] === b))) || null;
export const safeId = (id) => { if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new HiveError('Invalid attachment owner.'); return id; };
const fail = (file, why) => { throw new HiveError(`${file}: ${why}`); };
const mb = (n) => `${n / 1024 / 1024} MB`;
export const maxBytesFor = (n) => kindOf(n)?.max ?? MAX_FILE_BYTES;
export function validate(file, bytes) {
  if (!attachmentName(file)) fail(String(file), `use a bare ${TYPES_TEXT} name (up to 100 characters), never a path`);
  const kind = kindOf(file);
  if (bytes.length > kind.max) fail(file, `${kind.image ? 'image' : 'file'} is over ${mb(kind.max)}`);
  if (kind.image) {
    const sniffed = sniffImage(bytes);
    if (!sniffed || !sniffed.exts.includes(path.extname(file).toLowerCase())) fail(file, kind.convert ? 'is not a HEIC/HEIF image (no ftyp box with a heic, heix, mif1 or msf1 brand)' : 'image magic bytes do not match its extension (PNG, JPEG, GIF, WebP or HEIC only)');
    return { kind: sniffed };
  }
  const got = kind.check(bytes);
  if (got.error) fail(file, `${kind.label} file ${got.error}`);
  return { kind, ...(got.warning ? { warning: got.warning } : {}) };
}
export function checkTotal(items) {
  const total = items.reduce((n, a) => n + a.bytes.length, 0);
  if (total > MAX_MESSAGE_BYTES) throw new HiveError(`Attachments total over ${mb(MAX_MESSAGE_BYTES)} for one message.`);
}
export function clientName(a, i, taken) {
  const claimed = KINDS.find((k) => k.mime === a?.mime || k.mimes?.includes(a?.mime));
  const raw = typeof a?.name === 'string' ? a.name : '';
  const target = raw ? kindOf(raw) : claimed?.image ? claimed : null;
  if (!target) return `file-${i + 1}.invalid`;
  if (target.image) return `image-${i + 1}${target.exts[0]}`;
  const ext = path.extname(raw).toLowerCase();
  let stem = raw.slice(0, raw.length - ext.length).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 80).replace(/[.]+$/, '');
  if (!stem) stem = `file-${i + 1}`;
  let name = `${stem}${ext}`;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${stem}-${n}${ext}`;
  taken.add(name.toLowerCase());
  return name;
}
export function decodeFrame(data, file) {
  const max = maxBytesFor(file);
  if (typeof data !== 'string' || data.length > Math.ceil(max / 3) * 4 || data.length % 4 !== 0) fail(file, `invalid file bytes or file is over ${mb(max)}`);
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  for (let i = 0; i < data.length - padding; i++) {
    const c = data.charCodeAt(i);
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47)) fail(file, 'invalid base64 file bytes');
  }
  return Buffer.from(data, 'base64');
}
export const decodeImageFrame = decodeFrame;
