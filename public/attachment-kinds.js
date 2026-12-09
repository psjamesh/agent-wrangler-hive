export const MAX_FILES = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_MESSAGE_BYTES = 20 * 1024 * 1024;
export const MAX_HEIC_BYTES = 15 * 1024 * 1024;
const FILE_MIME = { txt: 'text/plain', log: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', jsonl: 'application/x-ndjson', pdf: 'application/pdf' };
export const ACCEPT = '.png,.jpg,.jpeg,.gif,.webp,.heic,.heif,.txt,.md,.log,.csv,.json,.jsonl,.pdf,image/png,image/jpeg,image/gif,image/webp,image/heic,image/heif';
export const TYPES_TEXT = 'PNG, JPEG, GIF, WebP, HEIC, .txt, .md, .log, .csv, .json, .jsonl or .pdf';
const extension = (name) => typeof name === 'string' && name.includes('.') ? name.split('.').at(-1).toLowerCase() : '';
export const fileMimeOf = (file) => FILE_MIME[extension(file?.name)] || null;
export const isHeicMime = (mime) => mime === 'image/heic' || mime === 'image/heif';
export const isImageMime = (mime) => typeof mime === 'string' && mime.startsWith('image/');
export const isTextMime = (mime) => typeof mime === 'string' && (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/x-ndjson');
export function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
export function base64Of(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
export function bytesOf(dataBase64) {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
export async function fileToFrame(file) {
  const mime = fileMimeOf(file);
  if (!mime) throw new Error(`Use ${TYPES_TEXT} files.`);
  if (file.size > MAX_FILE_BYTES) throw new Error('File is over 10 MB.');
  return { mime, name: file.name, dataBase64: base64Of(new Uint8Array(await file.arrayBuffer())) };
}
