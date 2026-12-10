import { h } from './dom.js';

let sequence = 0;
let active = null;

const localDay = (now = new Date()) => `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
const defaultStorage = () => { try { return globalThis.localStorage || null; } catch { return null; } };

function skippedToday(key, storage) {
  try { return Boolean(key) && storage?.getItem(key) === localDay(); } catch { return false; }
}

function ask(message, { title = 'Please confirm', accept = 'Continue', input = false, skipToday = null, storage = defaultStorage() } = {}) {
  if (active) return Promise.resolve(input ? null : false);
  const opener = document.activeElement;
  const focusKey = opener?.dataset?.focusKey;
  const id = `hive-confirm-${++sequence}`;
  return new Promise(resolve => {
    const dialog = h('dialog', { class: 'hive-dialog hive-confirm', 'aria-labelledby': `${id}-title`, 'aria-describedby': `${id}-message` });
    const field = input ? h('textarea', { 'aria-labelledby': `${id}-message` }) : null;
    const skip = skipToday ? h('input', { type: 'checkbox' }) : null;
    const finish = value => { dialog.returnValue = value; dialog.close(); };
    const cancel = h('button', { type: 'button', class: 'hive-quiet-btn', onclick: () => finish('cancel') }, 'Cancel');
    const submit = h('button', { type: 'button', class: 'hive-btn', onclick: () => finish('accept') }, accept);
    const controls = [field, skip, cancel, submit].filter(Boolean);
    dialog.append(
      h('div', { class: 'hive-dialog-head' }, h('h2', { id: `${id}-title` }, title)),
      h('div', { class: 'hive-dialog-body' }, h('p', { id: `${id}-message`, class: 'hive-dialog-lead' }, message), field,
        skip ? h('label', { class: 'hive-check' }, skip, ' Don’t ask again today') : null),
      h('div', { class: 'hive-dialog-foot' }, cancel, submit),
    );
    dialog.addEventListener('cancel', e => { e.preventDefault(); e.stopPropagation(); finish('cancel'); });
    dialog.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish('cancel'); }
      if (e.key !== 'Tab') return;
      e.preventDefault();
      const i = controls.indexOf(document.activeElement);
      controls[(i + (e.shiftKey ? -1 : 1) + controls.length) % controls.length].focus();
    });
    dialog.addEventListener('close', () => {
      active = null;
      dialog.remove();
      const target = opener?.isConnected ? opener : focusKey ? [...document.querySelectorAll('[data-focus-key]')].find(el => el.dataset.focusKey === focusKey) : null;
      target?.focus();
      if (skip?.checked && dialog.returnValue === 'accept') try { storage?.setItem(skipToday, localDay()); } catch { }
      resolve(dialog.returnValue === 'accept' ? (input ? field.value : true) : (input ? null : false));
    });
    active = dialog;
    document.body.append(dialog);
    dialog.showModal();
    (field || cancel).focus();
  });
}

export const confirmHive = (message, options = {}) => skippedToday(options.skipToday, options.storage ?? defaultStorage()) ? Promise.resolve(true) : ask(message, options);
export const promptHive = (message, options) => ask(message, { title: 'Add a note', accept: 'Save', ...options, input: true });

export function disposeConfirm() { active?.close(); }
