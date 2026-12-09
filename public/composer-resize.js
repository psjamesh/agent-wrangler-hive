import { h } from './dom.js';

export const COMPOSER_HEIGHT_KEY = 'hive:composer-height';
const STEP = 20;

export function composerBounds(viewport) {
  const min = 72;
  return { min, max: Math.max(min, Math.round(viewport * 0.6)) };
}

const viewport = () => globalThis.innerHeight || 800;
const clamp = (value, { min, max }) => Math.round(Math.max(min, Math.min(max, value)));

export function storedComposerHeight(storage = globalThis.localStorage) {
  try {
    const value = Number(storage?.getItem(COMPOSER_HEIGHT_KEY));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch { return null; }
}

export function applyComposerHeight(textarea, handle, storage) {
  const stored = storedComposerHeight(storage);
  const bounds = composerBounds(viewport());
  if (textarea.style) textarea.style.height = stored ? `${clamp(stored, bounds)}px` : '';
  handle.setAttribute('aria-valuemin', bounds.min);
  handle.setAttribute('aria-valuemax', bounds.max);
  if (stored) handle.setAttribute('aria-valuenow', clamp(stored, bounds));
}

export function composerResizeHandle(textarea, storage) {
  const handle = h('div', { class: 'hive-composer-resize', role: 'separator', 'aria-orientation': 'horizontal', 'aria-label': 'Resize message box', tabindex: '0', title: 'Drag or use the arrow keys to resize the message box' });
  const current = () => textarea.getBoundingClientRect().height;
  const resize = height => {
    const bounds = composerBounds(viewport());
    const next = clamp(height, bounds);
    textarea.style.height = `${next}px`;
    handle.setAttribute('aria-valuenow', next);
    try { (storage ?? globalThis.localStorage)?.setItem(COMPOSER_HEIGHT_KEY, String(next)); } catch {}
  };
  handle.addEventListener('focus', () => handle.setAttribute('aria-valuenow', Math.round(current())));
  handle.addEventListener('keydown', event => {
    const bounds = composerBounds(viewport());
    const height = { ArrowUp: current() + STEP, ArrowDown: current() - STEP, Home: bounds.min, End: bounds.max }[event.key];
    if (height === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    resize(height);
  });
  let drag = null;
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    handle.focus({ preventScroll: true });
    drag = { id: event.pointerId, y: event.clientY, height: current() };
    handle.dataset.dragging = '';
    handle.setPointerCapture?.(event.pointerId);
  });
  handle.addEventListener('pointermove', event => {
    if (drag?.id === event.pointerId) resize(drag.height + drag.y - event.clientY);
  });
  const finish = event => {
    if (drag?.id !== event.pointerId) return;
    drag = null;
    delete handle.dataset.dragging;
    if (event.type !== 'lostpointercapture' && handle.hasPointerCapture?.(event.pointerId)) handle.releasePointerCapture(event.pointerId);
  };
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) handle.addEventListener(type, finish);
  applyComposerHeight(textarea, handle, storage);
  return handle;
}
