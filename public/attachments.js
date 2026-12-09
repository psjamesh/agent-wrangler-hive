import { h } from './dom.js';
import { imageSources, sourceToFrame, imageMimeOf, imageLimitOf } from './clipboard-images.js';
import { ACCEPT, TYPES_TEXT, MAX_FILES, MAX_IMAGE_BYTES, MAX_FILE_BYTES, MAX_MESSAGE_BYTES, fileMimeOf, fileToFrame, formatSize, isImageMime, isHeicMime, isTextMime, bytesOf } from './attachment-kinds.js';

const drafts = new WeakMap();
function draft(ui, key) {
  if (!drafts.has(ui)) drafts.set(ui, new Map());
  const all = drafts.get(ui);
  if (!all.has(key)) all.set(key, { items: [], seq: 0, error: '', change: () => {} });
  return all.get(key);
}
export const imageDraft = (ui, key) => {
  const d = draft(ui, key);
  return {
    busy: () => d.items.some((i) => !i.frame),
    frames: () => d.items.map((i) => ({ ...i.frame, alt: i.alt })),
    snapshot: () => [...d.items],
    clear: (sent) => { d.items = d.items.filter((i) => !sent.includes(i)); d.change(); },
  };
};
export function imageComposer({ ui, key, textarea, root, onChange, disabled = false }) {
  const d = draft(ui, key);
  const tray = h('ul', { class: 'hive-image-tray', 'aria-label': 'Attached files' });
  const error = h('p', { role: 'alert', class: 'hive-image-error' });
  const picker = h('input', { type: 'file', accept: ACCEPT, multiple: true, hidden: true });
  const attach = h('button', { type: 'button', class: 'hive-link-btn', disabled, onclick: () => picker.click() }, 'Attach files');
  const panel = h('div', { class: 'hive-image-panel' }, tray, h('div', { class: 'hive-image-hint' }, attach, ' or paste / drop images or files', picker), error);
  const render = () => {
    tray.replaceChildren();
    for (const item of d.items) {
      const remove = h('button', { type: 'button', disabled, 'aria-label': `Remove ${item.alt}`, onclick: () => { d.items = d.items.filter((i) => i !== item); render(); } }, '×');
      if (item.kind === 'file') {
        tray.append(h('li', { class: 'hive-file-item' }, h('span', { class: 'hive-file-chip' }, h('span', { class: 'hive-file-name' }, item.name), ` · ${formatSize(item.size)}`, item.frame ? null : ' · Staging…'), remove));
        continue;
      }
      const img = !item.frame ? h('span', { role: 'status' }, 'Staging…')
        : isHeicMime(item.frame.mime) ? h('span', { class: 'hive-file-chip' }, 'HEIC · converted to JPEG on send')
        : h('img', { src: `data:${item.frame.mime};base64,${item.frame.dataBase64}`, alt: item.alt });
      const alt = h('input', { type: 'text', maxlength: '500', value: item.alt, 'aria-label': 'Image description', 'data-focus-key': `image-description:${key}:${item.id}`, disabled });
      alt.addEventListener('input', () => { item.alt = alt.value; });
      tray.append(h('li', {}, img, alt, remove));
    }
    error.textContent = d.error;
    error.hidden = !d.error;
    tray.hidden = !d.items.length;
    attach.disabled = disabled || d.items.length >= MAX_FILES;
    onChange();
  };
  d.change = render;
  const take = (dt) => {
    if (disabled) return;
    const sources = imageSources(dt);
    const chosen = sources.slice(0, Math.max(0, MAX_FILES - d.items.length));
    const errors = chosen.length < sources.length ? [`A message holds at most ${MAX_FILES} files.`] : [];
    let total = d.items.reduce((n, i) => n + (i.size || 0), 0);
    for (const source of chosen) {
      const file = source.file, docMime = file && !imageMimeOf(file) ? fileMimeOf(file) : null;
      const label = file?.name || 'Pasted image';
      if (file && !imageMimeOf(file) && !docMime) { errors.push(`${label}: use ${TYPES_TEXT} files.`); continue; }
      const size = file?.size || 0, limit = docMime ? MAX_FILE_BYTES : file ? imageLimitOf(imageMimeOf(file)) : MAX_IMAGE_BYTES;
      if (size > limit) { errors.push(`${label}: ${docMime ? 'File' : 'Image'} is over ${limit / 1024 / 1024} MB.`); continue; }
      if (total + size > MAX_MESSAGE_BYTES) { errors.push(`${label}: a message holds at most 20 MB of files.`); continue; }
      total += size;
      const item = docMime ? { id: ++d.seq, kind: 'file', alt: label, name: label, size, frame: null } : { id: ++d.seq, alt: label, size, frame: null };
      d.items.push(item);
      (docMime ? fileToFrame(file) : sourceToFrame(source)).then((frame) => { item.frame = frame; }).catch((err) => { d.items = d.items.filter((i) => i !== item); d.error = `${item.alt}: ${err.message || 'Could not stage file.'}`; }).finally(() => d.change());
    }
    d.error = errors.join(' ');
    render();
  };
  textarea.onpaste = (e) => {
    const dt = e.clipboardData, sources = imageSources(dt);
    if (!sources.length) return;
    const text = dt?.getData?.('text/plain')?.trim() || '';
    if (text && !/^data:image\//i.test(text)) {
      const names = new Set(sources.map((s) => s.file?.name).filter(Boolean));
      if (!text.split(/[\r\n]+/).every((line) => names.has(line.trim()))) return;
    }
    e.preventDefault(); take(dt);
  };
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
  root.ondragover = (e) => { if (hasFiles(e)) { e.preventDefault(); root.classList.add('hive-image-drag'); } };
  root.ondragleave = () => root.classList.remove('hive-image-drag');
  root.ondrop = (e) => { root.classList.remove('hive-image-drag'); if (hasFiles(e)) { e.preventDefault(); take(e.dataTransfer); } };
  picker.addEventListener('change', () => { take({ files: picker.files }); picker.value = ''; });
  render();
  return panel;
}

const caches = new WeakMap();
const completed = new WeakMap();
const observers = new WeakMap();
const dialogs = new WeakMap();
export function disposeImages(ui) {
  drafts.delete(ui);
  caches.delete(ui);
  completed.delete(ui);
  observers.get(ui)?.observer.disconnect();
  observers.delete(ui);
  for (const dialog of dialogs.get(ui) || []) dialog.close();
  dialogs.delete(ui);
}
const isImage = (a) => !a.mime || isImageMime(a.mime);
const TEXT_PREVIEW_CHARS = 256 * 1024;
function themed(dialog) {
  const themeRoot = document.querySelector('.hive-root');
  if (themeRoot) { const style = getComputedStyle(themeRoot); dialog.style.background = style.getPropertyValue('--surface') || style.backgroundColor; dialog.style.color = style.getPropertyValue('--fg') || style.color; }
  for (const attr of ['data-theme', 'data-aw-theme']) if (themeRoot?.hasAttribute(attr)) dialog.setAttribute(attr, themeRoot.getAttribute(attr));
}
function restoreFocus(openerKey) {
  const opener = [...document.querySelectorAll('[data-focus-key]')].find((el) => el.dataset.focusKey === openerKey && el.isConnected);
  if (opener) opener.focus();
  else { const fallback = document.querySelector('.hive-composer-input') || document.querySelector('.hive-root'); if (fallback) { if (fallback.classList.contains('hive-root')) fallback.setAttribute('tabindex', '-1'); fallback.focus(); } }
}
function saveFile(a, bytes) {
  const blob = new Blob([bytes], { type: isTextMime(a.mime) ? 'text/plain;charset=utf-8' : 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const link = h('a', { href: url, download: a.file, hidden: true });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
function fileChips(m, cell, ui, ctx, files) {
  const fetchFile = (a, done) => ctx.send({ type: 'hive-image', cellId: cell.id, messageId: m.id, file: a.file, full: true }, { onReply: (frame) => done(frame.ok && typeof frame.dataBase64 === 'string' ? bytesOf(frame.dataBase64) : null), quiet: true });
  const preview = (a) => {
    const openerKey = `file:${cell.id}:${m.id}:${a.file}`;
    const dialog = h('dialog', { class: 'hive-image-zoom hive-file-preview', 'aria-label': `Preview ${a.alt || a.file}` });
    themed(dialog);
    const body = h('pre', { class: 'hive-file-text', tabindex: '0' });
    body.textContent = 'Loading file…';
    const note = h('p', { class: 'hive-muted', hidden: true });
    const close = h('button', { type: 'button', onclick: () => dialog.close(), 'aria-label': 'Close preview (Escape)' }, 'Close');
    dialog.append(h('div', { class: 'hive-image-controls' }, h('span', {}, a.alt || a.file), close), body, note);
    dialog.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); dialog.close(); } });
    dialog.addEventListener('cancel', (e) => { e.preventDefault(); e.stopPropagation(); dialog.close(); });
    if (!dialogs.has(ui)) dialogs.set(ui, new Set());
    dialogs.get(ui).add(dialog);
    dialog.addEventListener('close', () => { dialogs.get(ui)?.delete(dialog); dialog.remove(); restoreFocus(openerKey); });
    document.body.append(dialog); dialog.showModal(); close.focus();
    fetchFile(a, (bytes) => {
      if (!dialog.isConnected) return;
      if (!bytes) { body.textContent = 'File unavailable'; return; }
      const text = new TextDecoder('utf-8').decode(bytes);
      body.textContent = text.length > TEXT_PREVIEW_CHARS ? text.slice(0, TEXT_PREVIEW_CHARS) : text;
      if (text.length > TEXT_PREVIEW_CHARS) { note.textContent = 'Preview shows the start of the file. Download it to see everything.'; note.hidden = false; }
    });
  };
  const download = (a) => fetchFile(a, (bytes) => { if (bytes) saveFile(a, bytes); else ctx.notice?.(`${a.alt || a.file} is unavailable.`, { severity: 'error' }); });
  return files.map((a) => h('div', { class: 'hive-file-chip', role: 'group', 'aria-label': `File ${a.alt || a.file}` },
    h('span', { class: 'hive-file-name' }, a.alt || a.file),
    h('span', { class: 'hive-muted' }, [a.size !== undefined ? ` · ${formatSize(a.size)}` : '']),
    a.warning ? h('span', { class: 'hive-warning' }, ` · ${a.warning}`) : null,
    isTextMime(a.mime) ? h('button', { type: 'button', class: 'hive-link-btn', 'data-focus-key': `file:${cell.id}:${m.id}:${a.file}`, 'aria-label': `Open ${a.alt || a.file}`, onclick: () => preview(a) }, 'Open') : null,
    h('button', { type: 'button', class: 'hive-link-btn', 'aria-label': `Download ${a.alt || a.file}`, onclick: () => download(a) }, 'Download')));
}
export function messageImages(m, cell, ui, ctx) {
  if (!m.attachments?.length) return null;
  const images = m.attachments.filter(isImage), files = m.attachments.filter((a) => !isImage(a));
  if (!caches.has(ui)) caches.set(ui, new Map());
  const cache = caches.get(ui);
  if (!completed.has(ui)) completed.set(ui, new Set());
  const fetched = completed.get(ui);
  const get = (a, full, done, visible = false) => {
    const key = `${cell.id}/${m.id}/${a.file}/${full}`;
    const got = cache.get(key);
    if (got) { if (got.pending) got.pending.push(done); else done(got); return; }
    if (!visible && fetched.has(key)) { done({ missing: true }); return; }
    const entry = { pending: [done] };
    cache.set(key, entry);
    queueMicrotask(() => ctx.send({ type: 'hive-image', cellId: cell.id, messageId: m.id, file: a.file, full }, { onReply: (frame) => {
      const callbacks = entry.pending;
      const value = frame.ok && frame.dataBase64 ? { src: `data:${frame.mime};base64,${frame.dataBase64}` } : { missing: true };
      cache.set(key, value);
      fetched.add(key);
      let held = [...cache.values()].reduce((n, v) => n + (v.src?.length || 0), 0);
      for (const [oldKey, v] of cache) {
        if (held <= 40 * 1024 * 1024 && cache.size <= 160) break;
        if (v.pending || oldKey === key) continue;
        held -= v.src?.length || 0;
        cache.delete(oldKey);
      }
      for (const cb of callbacks) cb(value);
    }, quiet: true }));
  };
  const zoom = (index) => {
    const dialog = h('dialog', { class: 'hive-image-zoom', 'aria-label': 'Message images' });
    const openerKey = `image:${cell.id}:${m.id}:${images[index].file}`;
    themed(dialog);
    const stage = h('div', { class: 'hive-image-stage', 'aria-live': 'polite' });
    const close = h('button', { type: 'button', onclick: () => dialog.close(), 'aria-label': 'Close image (Escape)' }, 'Close');
    const prev = h('button', { type: 'button', onclick: () => show(index - 1), 'aria-label': 'Previous image' }, '←');
    const next = h('button', { type: 'button', onclick: () => show(index + 1), 'aria-label': 'Next image' }, '→');
    const label = h('span');
    function show(at) {
      index = Math.max(0, Math.min(images.length - 1, at));
      const current = index, a = images[index];
      prev.disabled = index === 0; next.disabled = index === images.length - 1;
      label.textContent = `${index + 1} of ${images.length} · ${a.alt || a.file}`;
      stage.textContent = 'Loading image…';
      get(a, true, (g) => { if (index === current && dialog.isConnected) stage.replaceChildren(g.src ? h('img', { src: g.src, alt: a.alt || a.file }) : h('span', {}, 'Image unavailable')); }, true);
    }
    dialog.append(stage, h('div', { class: 'hive-image-controls' }, prev, label, next, close));
    dialog.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); dialog.close(); return; } if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); show(index + (e.key === 'ArrowLeft' ? -1 : 1)); } });
    dialog.addEventListener('cancel', (e) => { e.preventDefault(); e.stopPropagation(); dialog.close(); });
    if (!dialogs.has(ui)) dialogs.set(ui, new Set());
    dialogs.get(ui).add(dialog);
    dialog.addEventListener('close', () => {
      dialogs.get(ui)?.delete(dialog); dialog.remove();
      restoreFocus(openerKey);
    });
    document.body.append(dialog); dialog.showModal(); show(index); close.focus();
  };
  return h('div', { class: 'hive-message-images' }, images.map((a, i) => {
    const button = h('button', { type: 'button', class: 'hive-image-thumb', 'data-focus-key': `image:${cell.id}:${m.id}:${a.file}`, 'aria-label': `Open ${a.alt || a.file}`, onclick: () => zoom(i) }, 'Image · open');
    const fill = (visible = false) => get(a, false, (got) => { if (got.src) button.replaceChildren(h('img', { src: got.src, alt: a.alt || a.file })); }, visible);
    if (typeof IntersectionObserver === 'function') {
      if (!observers.has(ui)) {
        const callbacks = new WeakMap(), targets = new Set();
        const observer = new IntersectionObserver((entries) => {
          for (const e of entries) if (e.isIntersecting && e.target.isConnected) callbacks.get(e.target)?.();
        }, { rootMargin: '160px' });
        observers.set(ui, { observer, callbacks, targets });
      }
      const watched = observers.get(ui);
      watched.callbacks.set(button, () => fill(true));
      watched.targets.add(button); watched.observer.observe(button);
      if (!watched.scheduled) {
        watched.scheduled = true;
        queueMicrotask(() => { watched.scheduled = false; for (const target of watched.targets) if (!target.isConnected) { watched.observer.unobserve(target); watched.targets.delete(target); } });
      }
    } else fill();
    return button;
  }), fileChips(m, cell, ui, ctx, files));
}
