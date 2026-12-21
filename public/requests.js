import { isHumanRequest as visibleToHuman, needsHuman, requestSubjectText, requestDisplay, isRecommended, recommendedLabel, questionCount, notificationExcerpt, withHiveName } from './request-state.js';
import { h, markdown, relativeTime, sessionReference, linkBeads } from './dom.js';
import { beadLinkOptions } from './bead-links.js';
import { messageImages, imageComposer, imageDraft } from './attachments.js';
import { hiveLink, openHiveLink } from './deep-links.js';
import { countdown } from './countdown.js';
export { needsHuman, withHiveName } from './request-state.js';

const forms = new WeakMap();
function formFor(ui, r) {
  if (!forms.has(ui)) forms.set(ui, new Map());
  const all = forms.get(ui);
  if (!all.has(r.id)) all.set(r.id, { signature: signature(r), pending: false });
  return all.get(r.id);
}
export function requestAuthor(graph, r) {
  const requester = (graph?.sessions || []).find(s => s.sessionId === r.requesterSessionId);
  return requester?.name || requester?.label || r.requesterSessionId || '';
}
const signature = r => `${r.contentRevision || 1}:${r.routeRevision}:${r.state}`;
function submitRequest(ui, r, ctx, type, extra = {}) {
  const form = formFor(ui, r), key = `request:${r.id}`;
  if (form.pending) return false;
  form.pending = true;
  const draftRev = ui.draftRev(key);
  const files = type === 'hive-request-answer' ? imageDraft(ui, key) : null;
  if (files?.busy()) { form.pending = false; ctx.notice('Wait for the attached files to finish staging.'); return false; }
  form.sending = { type, optionId: extra.option_id || null };
  form.waiting = null;
  form.error = null;
  form.retried = null;
  const sentFiles = files ? files.snapshot() : [];
  const images = files ? files.frames() : [];
  ctx.progress?.(SENDING[type]);
  if (type === 'hive-request-answer') ctx.optimistic?.answer(r, extra);
  else if (type === 'hive-request-dismiss') ctx.optimistic?.dismiss(r);
  const optimistic = type === 'hive-request-answer' || type === 'hive-request-dismiss' ? ctx.optimistic : null;
  const settle = (frame, late) => {
    form.pending = false;
    if (frame.timeout) {
      ctx.progress?.(WAITING[type]);
      form.waiting = form.sending;
      form.sending = null;
      ui.setForm(`request-update:${r.id}`, Date.now());
      return;
    }
    form.sending = null;
    form.waiting = null;
    if (frame.ok) {
      form.error = null;
      optimistic?.requestSaved(r.id);
      if (type === 'hive-request-answer') { ui.clearDraftIf(key, draftRev); files.clear(sentFiles); }
      if (extra.answers) { form.sent = extra.answers; for (const q of r.questions || []) ui.setDraftFor(questionKey(r, q), ''); clearSteps(ui, r); }
      if (type === 'hive-request-retry') form.retried = deliveryMark(r);
      ctx.progress?.(SAVED[type]);
      if (!late && ctx.confirmByToast) ctx.notice(SAVED[type], { severity: 'success' });
    } else {
      form.error = frame.error || 'Could not update request. Review its current state before retrying.';
      optimistic?.rollbackRequest(r.id);
      ctx.progress?.(null);
      ctx.notice(late ? `Not saved: ${form.error}` : form.error, { severity: 'error' });
      ctx.onError?.();
    }
    ui.setForm(`request-update:${r.id}`, Date.now());
  };
  ctx.send({ type, request_id: r.id, revision: r.revision, route_revision: r.routeRevision, receipt: form.receipt ||= `req-${Date.now()}-${Math.random().toString(36).slice(2)}`, ...(images.length ? { images } : {}), ...extra }, {
    onReply: frame => settle(frame, false),
    onLateReply: frame => settle(frame, true),
  });
  ui.setForm(`request-update:${r.id}`, Date.now());
  return true;
}
const SAVED = { 'hive-request-answer': 'Answer saved.', 'hive-request-dismiss': 'Request dismissed.', 'hive-request-retry': 'Delivery retried.' };
const SENDING = { 'hive-request-answer': 'Sending your answer…', 'hive-request-dismiss': 'Dismissing the request…', 'hive-request-retry': 'Sending the answer again…' };
const WAITING = { 'hive-request-answer': 'Hive has not replied yet. Your answer may still be saved; this card updates when Hive replies.', 'hive-request-dismiss': 'Hive has not replied yet. The request may still be dismissed; this card updates when Hive replies.', 'hive-request-retry': 'Hive has not replied yet. The answer may still be sent; this card updates when Hive replies.' };
function submitStatus(form) {
  if (form.sending) return h('p', { class: 'hive-muted hive-request-status', role: 'status', 'aria-live': 'polite' }, SENDING[form.sending.type]);
  if (form.waiting) return h('p', { class: 'hive-muted hive-request-status', role: 'status', 'aria-live': 'polite' }, WAITING[form.waiting.type]);
  if (form.error) return h('p', { class: 'hive-warning hive-request-status', role: 'alert' }, `Not saved: ${form.error} You can try again.`);
  return null;
}
function optimisticStatus(r, form) {
  const dismissed = r.state === 'resolved';
  const text = form.waiting ? WAITING[form.waiting.type]
    : r.optimistic === 'sending' ? (dismissed ? SENDING['hive-request-dismiss'] : 'Saving your answer…')
      : dismissed ? 'Request dismissed.' : 'Your answer is saved. Hive is delivering it to the requester.';
  return h('p', { class: 'hive-muted hive-request-status', role: 'status', 'aria-live': 'polite' }, text);
}
const DELIVERY_FRESH_MS = 60000;
const deliveryMark = r => `${r.delivery?.attempts?.at(-1)?.id || ''}:${r.delivery?.state || ''}`;
function deliveryNote(r, form) {
  if (form.retried != null && form.retried !== deliveryMark(r)) form.retried = null;
  if (form.retried != null) return h('p', { class: 'hive-muted hive-request-status', role: 'status', 'aria-live': 'polite' }, 'Sent again. Hive is delivering it to the requester.');
  const d = r.delivery || {};
  if (d.state === 'failed') return h('p', { class: 'hive-warning' }, 'The answer is saved but was not delivered. Send it again, or dismiss the request.');
  if (d.state === 'pending' && Date.now() - (d.attempts?.at(-1)?.at || 0) < DELIVERY_FRESH_MS) return h('p', { class: 'hive-muted', role: 'status' }, 'The answer is saved. Hive is delivering it to the requester.');
  return h('p', { class: 'hive-warning' }, 'The answer is saved. Check whether the requester received it before sending again.');
}
const questionKey = (r, q) => `request:${r.id}:q:${q.id}`;
const rerender = (ui, r) => ui.setForm(`request-update:${r.id}`, Date.now());
function dict(raw, ok) {
  const out = Object.create(null);
  if (raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw)) if (ok(v)) out[k] = v;
  return out;
}
function reconcileSteps(r, form) {
  for (const id of Object.keys(form.picks)) {
    const q = r.questions.find(q => q.id === id);
    if (!q?.options.some(o => o.id === form.picks[id])) delete form.picks[id];
  }
  for (const id of Object.keys(form.skipped)) if (!r.questions.some(q => q.id === id)) delete form.skipped[id];
}
function saveSteps(ui, r, form) {
  const drafted = r.questions.some(q => ui.draftFor(questionKey(r, q)).trim());
  const empty = !form.step && !drafted && !Object.keys(form.picks).length && !Object.keys(form.skipped).length && form.signature === signature(r);
  ui.setRequestSteps?.(r.id, empty ? null : { step: form.step, picks: form.picks, skipped: form.skipped, signature: form.signature });
}
function steps(ui, r) {
  const form = formFor(ui, r);
  if (!form.loaded) {
    form.loaded = true;
    const saved = ui.requestSteps?.(r.id);
    form.step = Number.isInteger(saved?.step) ? saved.step : 0;
    form.picks = dict(saved?.picks, v => typeof v === 'string');
    form.skipped = dict(saved?.skipped, v => v === true);
    if (typeof saved?.signature === 'string') form.signature = saved.signature;
    reconcileSteps(r, form);
  }
  form.step = Math.max(0, Math.min(Number.isInteger(form.step) ? form.step : 0, r.questions.length));
  return form;
}
function pruneSteps(ui, r) {
  const form = steps(ui, r);
  reconcileSteps(r, form);
  saveSteps(ui, r, form);
}
function clearSteps(ui, r) {
  const form = formFor(ui, r);
  form.loaded = false;
  ui.setRequestSteps?.(r.id, null);
}
function setSkipped(ui, r, q, skipped) {
  const form = steps(ui, r);
  if (skipped) form.skipped[q.id] = true; else delete form.skipped[q.id];
  saveSteps(ui, r, form);
}
export function questionAnswersFor(ui, r) {
  const form = steps(ui, r);
  return r.questions.map(q => {
    if (form.skipped[q.id]) return { question_id: q.id, option_id: null, text: null };
    const text = ui.draftFor(questionKey(r, q)).trim();
    return { question_id: q.id, option_id: form.picks[q.id] || null, text: text || null };
  });
}
function requestAnswerKey(ui, r) {
  if (!r.questions?.length) return `request:${r.id}`;
  const form = steps(ui, r);
  if (form.step >= r.questions.length) { form.step = r.questions.length - 1; saveSteps(ui, r, form); rerender(ui, r); }
  return questionKey(r, r.questions[form.step]);
}
export function appendRequestAnswer(ui, r, raw) {
  const key = requestAnswerKey(ui, r);
  const existing = ui.draftFor(key);
  ui.setDraftFor(key, existing ? `${existing}\n\n${raw}` : raw);
  if (r.questions?.length) setSkipped(ui, r, r.questions[steps(ui, r).step], false);
  return key;
}
function goTo(ui, r, step) {
  const form = steps(ui, r);
  form.step = Math.max(0, Math.min(step, r.questions.length));
  saveSteps(ui, r, form);
  rerender(ui, r);
  globalThis.requestAnimationFrame?.(() => globalThis.document?.querySelector(`[data-focus-key="${CSS.escape(`request-step:${r.id}:${form.step}`)}"]`)?.focus({ preventScroll: true }));
}
function answerSummary(q, a, own = 'Your answer') {
  const option = a.option_id ? q.options.find(o => o.id === a.option_id) : null;
  if (option) return [`Choice: ${recommendedLabel(option.label)}`, a.text ? `Note: ${a.text}` : null].filter(Boolean);
  return a.text ? [`${own}: ${a.text}`] : null;
}
function progress(r, form, answers) {
  const n = r.questions.length, summary = form.step >= n;
  return h('div', { class: 'hive-request-progress' },
    h('span', { class: 'hive-request-progress-text' }, summary ? `Review · ${questionCount(r)}` : `Question ${form.step + 1} of ${n}`),
    h('ol', { class: 'hive-request-dots', 'aria-hidden': 'true' }, [...r.questions.map((q, i) => {
      const a = answers[i], state = i === form.step ? 'is-current' : (a.option_id || a.text) ? 'is-answered' : form.skipped[q.id] ? 'is-skipped' : '';
      return h('li', { class: `hive-request-dot ${state}`.trim() });
    }), h('li', { class: `hive-request-dot is-summary${summary ? ' is-current' : ''}` })]));
}
function questionStep(r, display, { ui, ctx, busy, changed, md, inert, focusFallback }) {
  const form = steps(ui, r), q = r.questions[form.step], shown = display.questions[form.step], key = questionKey(r, q);
  const answers = questionAnswersFor(ui, r), last = form.step === r.questions.length - 1;
  const pick = o => { form.picks[q.id] = o.id; delete form.skipped[q.id]; goTo(ui, r, form.step + 1); };
  const textarea = h('textarea', { rows: 2, maxlength: 4000, disabled: busy, 'aria-label': `Answer: ${shown.title}`, 'data-focus-key': `request-answer:${r.id}`, dataset: focusFallback, value: ui.draftFor(key),
    oninput: e => { ui.setDraftFor(key, e.target.value); setSkipped(ui, r, q, false); },
    onkeydown: e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); if (!busy && !changed) goTo(ui, r, form.step + 1); } } });
  return h('section', { class: 'hive-request-step', 'aria-label': `Question ${form.step + 1} of ${r.questions.length}` },
    progress(r, form, answers),
    inert(h('h5', { class: 'hive-request-question', tabindex: -1, 'data-focus-key': `request-step:${r.id}:${form.step}` }, shown.title)),
    shown.body ? md(shown.body) : null,
    shown.rewritten ? h('details', { class: 'hive-request-original' }, h('summary', {}, 'Original question'), h('p', {}, q.title), q.body ? md(q.body) : null) : null,
    h('div', { class: 'hive-request-options', role: 'group', 'aria-label': `Options for ${shown.title}` }, q.options.map((o, i) => {
      const recommended = isRecommended(o.label), selected = form.picks[q.id] === o.id && !form.skipped[q.id];
      return h('button', { type: 'button', class: `hive-request-option${recommended ? ' is-recommended' : ''}${selected ? ' is-selected' : ''}`, 'aria-pressed': selected ? 'true' : 'false', disabled: busy || changed, 'data-focus-key': `request-option:${r.id}:${q.id}:${o.id}`, dataset: focusFallback, onclick: () => pick(o) },
        h('span', { class: 'hive-request-option-num', 'aria-hidden': 'true' }, selected ? '✓' : i + 1),
        h('span', { class: 'hive-request-option-text' },
          h('span', { class: 'hive-request-option-head' }, inert(h('span', { class: 'hive-request-option-label' }, recommendedLabel(o.label))), recommended ? h('span', { class: 'hive-request-badge' }, 'Recommended') : null),
          o.description ? inert(h('span', { class: 'hive-request-option-description' }, o.description)) : null));
    })),
    h('label', {}, form.picks[q.id] && !form.skipped[q.id] ? 'Add a note (optional)' : 'Or answer in your own words', textarea),
    form.skipped[q.id] ? h('p', { class: 'hive-muted' }, 'Skipped. Pick an option or write an answer to include it.') : null,
    h('div', { class: 'hive-request-actions hive-request-stepper' },
      h('button', { type: 'button', class: 'hive-btn', disabled: form.step === 0, 'data-focus-key': `request-back:${r.id}`, onclick: () => goTo(ui, r, form.step - 1) }, '‹ Back'),
      h('button', { type: 'button', class: 'hive-quiet-btn', disabled: busy || changed, 'data-focus-key': `request-skip:${r.id}`, onclick: () => { setSkipped(ui, r, q, true); goTo(ui, r, form.step + 1); } }, 'Skip question'),
      h('button', { type: 'button', class: 'hive-btn hive-btn-primary', 'data-focus-key': `request-next:${r.id}`, onclick: () => goTo(ui, r, form.step + 1) }, last ? 'Review answers ›' : 'Next ›')));
}
function summaryStep(r, display, { ui, ctx, busy, changed, submit, out, focusFallback }, sent = null) {
  const form = sent ? { step: r.questions.length, skipped: {} } : steps(ui, r), answers = sent || questionAnswersFor(ui, r);
  if (sent) busy = true;
  const any = answers.some(a => a.option_id || a.text);
  const send = () => submit('hive-request-answer', { answers: questionAnswersFor(ui, r) });
  const files = h('textarea', { hidden: true, 'aria-hidden': 'true', tabindex: -1, class: 'hive-request-paste-target' });
  return h('section', { class: 'hive-request-step is-summary', 'aria-label': 'Review your answers',
    onkeydown: e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); if (!busy && !changed && any) send(); } } },
    progress(r, form, answers),
    h('h5', { class: 'hive-request-question', tabindex: -1, 'data-focus-key': `request-step:${r.id}:${r.questions.length}` }, 'Review your answers'),
    h('ol', { class: 'hive-request-summary' }, r.questions.map((q, i) => {
      const lines = answerSummary(q, answers[i]);
      return h('li', {},
        h('div', { class: 'hive-request-summary-head' }, h('strong', {}, display.questions[i].title), h('button', { type: 'button', class: 'hive-link-btn', disabled: busy, 'data-focus-key': `request-edit:${r.id}:${q.id}`, 'aria-label': `Change answer to ${display.questions[i].title}`, onclick: () => goTo(ui, r, i) }, 'Change')),
        lines ? lines.map(line => h('p', {}, line)) : h('p', { class: 'hive-muted' }, 'Skipped'));
    })),
    files,
    imageComposer({ ui, key: `request:${r.id}`, textarea: files, root: out, onChange() {}, disabled: busy }),
    any ? null : h('p', { class: 'hive-warning' }, 'Answer at least one question, or dismiss the request.'),
    h('div', { class: 'hive-request-actions' },
      h('button', { type: 'button', class: 'hive-btn', disabled: !!sent, 'data-focus-key': `request-back:${r.id}`, onclick: () => goTo(ui, r, r.questions.length - 1) }, '‹ Back'),
      h('button', { type: 'button', class: 'hive-btn hive-btn-primary', disabled: busy || changed || !any, 'data-focus-key': `request-submit:${r.id}`, dataset: focusFallback, onclick: send }, sent ? 'Answers sent' : 'Submit answers'),
      h('button', { type: 'button', class: 'hive-quiet-btn', disabled: busy || changed, 'data-focus-key': `request-dismiss:${r.id}`, dataset: focusFallback, onclick: () => submit('hive-request-dismiss') }, 'Dismiss request')));
}
function answeredQuestions(r, display, linked) {
  return h('ol', { class: 'hive-request-summary' }, r.questions.map((q, i) => {
    const a = r.answer.answers.find(a => a.questionId === q.id) || {};
    const lines = answerSummary(q, { option_id: a.optionId, text: a.text }, 'Answer');
    return h('li', {}, linked(h('strong', {}, display.questions[i].title)), lines ? lines.map(line => h('p', {}, line)) : h('p', { class: 'hive-muted' }, 'Skipped'));
  }));
}
export function answerRequestOption(r, optionId, { ui, ctx }) {
  if (signature(r) !== formFor(ui, r).signature) { ctx.onError?.(); return false; }
  return submitRequest(ui, r, ctx, 'hive-request-answer', { option_id: optionId, text: ui.draftFor(`request:${r.id}`).trim() });
}
export function requestCard(r, { cell, graph, api, ui, ctx, links = null }) {
  if (!r) return h('div', { class: 'hive-muted' }, 'This request is no longer available.');
  if (!visibleToHuman(r)) return null;
  const sent = r.questions?.length && r.state === 'open' ? formFor(ui, r).sent : null;
  if (r.state !== 'open') delete forms.get(ui)?.get(r.id)?.sent;
  const form = r.questions?.length && !sent ? steps(ui, r) : formFor(ui, r), key = `request:${r.id}`, sig = signature(r);
  const changed = sig !== form.signature;
  const busy = form.pending || ctx.busy('hive-request-answer') || ctx.busy('hive-request-dismiss') || ctx.busy('hive-request-retry');
  const author = requestAuthor(graph, r);
  const display = requestDisplay(r);
  const beadLinks = links || beadLinkOptions({ hive: ctx?.hive, graph, cell, ui, ctx });
  const md = text => markdown(api, text, { sessions: graph?.sessions || [], ...beadLinks });
  const linked = el => beadLinks.cellId ? linkBeads(el, beadLinks) : el;
  const inert = el => beadLinks.cellId ? linkBeads(el, { ...beadLinks, inert: true }) : el;
  const requesterLink = r.requesterSessionId && r.requesterSessionId !== cell.queenSessionId
    ? r.requesterSessionLink || { sessionId: r.requesterSessionId, label: 'Open requester session' } : null;
  const sessionLinks = [r.sessionLink, requesterLink].filter((link, i, all) => link && all.findIndex(other => other?.sessionId === link.sessionId) === i);
  const focusFallback = { focusFallback: `request-card:${r.id}`, focusFinal: `request-list:${cell.id}` };
  const out = h('article', { class: 'hive-request', tabindex: -1, 'data-focus-key': `request-card:${r.id}`, dataset: { requestId: r.id, focusFinal: `request-list:${cell.id}` }, 'aria-label': `Request: ${display.title}` },
    linked(h('h4', {}, display.title)),
    h('p', { class: 'hive-muted' }, `${author} · ${relativeTime(r.createdAt)} · ${r.state === 'open' ? r.audience === 'queen' ? 'Worker request · Waiting for queen' : 'Needs you' : r.state}${display.questions ? ` · ${questionCount(r)}` : ''}`, r.state === 'open' && r.expiresAt ? [' · ', countdown(r.expiresAt)] : null),
    r.warning ? h('p', { class: 'hive-warning' }, r.warning) : null,
    r.subjectPin ? h('p', { class: r.subjectObservation?.revision && r.subjectObservation.revision !== r.subjectPin.revision ? 'hive-warning' : 'hive-muted' }, r.subjectPin.url ? h('a', { href: r.subjectPin.url, target: '_blank', rel: 'noopener noreferrer' }, requestSubjectText(r)) : `${r.subjectPin.path} · ${requestSubjectText(r)}`) : null,
    md(display.body),
    display.rewritten ? h('details', { class: 'hive-request-original' }, h('summary', {}, `Original request from ${author}`), linked(h('h4', {}, r.title)), r.forwarded.body ? md(r.body) : null) : null,
    messageImages({ id: r.messageId, attachments: r.attachments }, cell, ui, ctx),
    sessionLinks.length ? h('p', { class: 'hive-session-links' }, sessionLinks.map((link, i) => [i ? ' · ' : null, sessionReference(graph, link)])) : null,
    r.forwarded?.recommendation ? h('div', { class: 'hive-quote' }, 'Queen recommendation: ', md(r.forwarded.recommendation)) : null);
  if (r.audience === 'queen' && ['failed', 'uncertain'].includes(r.queenNotification?.state)) out.append(h('p', { class: 'hive-warning' }, `Queen notification ${r.queenNotification.state}: ${r.queenNotification.error || 'Check with the queen.'}`));
  if (r.answer) out.append(h('div', { class: 'hive-request-answer' }, h('strong', {}, r.answer.author === 'human' ? 'Human answer' : 'Queen answer'), r.answer.answers && display.questions ? answeredQuestions(r, display, linked) : null, r.answer.optionId ? linked(h('p', {}, `Choice: ${(r.options || []).find(o => o.id === r.answer.optionId)?.label || r.answer.optionId} (${r.answer.optionId})`)) : null, r.answer.text ? md(r.answer.optionId ? `Note: ${r.answer.text}` : r.answer.text) : null, r.answer.attachmentId ? messageImages({ id: r.answer.attachmentId, attachments: r.answer.attachments }, cell, ui, ctx) : null, h('p', { class: 'hive-muted' }, `Answer delivery: ${r.delivery?.state || 'pending'}`, r.delivery?.error ? ` — ${r.delivery.error}` : '')));
  if (r.resolution) out.append(h('p', { class: 'hive-muted' }, `Closed: ${r.resolution.reason} by ${r.resolution.by}`));
  const submit = (type, extra = {}) => submitRequest(ui, r, ctx, type, extra);
  if (r.state === 'open' && r.audience !== 'queen' && display.questions) {
    const parts = { ui, ctx, busy, changed, md, inert, submit, out, focusFallback };
    out.append(sent ? summaryStep(r, display, parts, sent) : steps(ui, r).step >= r.questions.length ? summaryStep(r, display, parts) : questionStep(r, display, parts));
    if (changed) out.append(h('p', { role: 'status', class: 'hive-warning' }, 'This request or route changed. Review the current questions; your answers are kept where they still apply.'), h('button', { type: 'button', class: 'hive-btn', onclick: () => { form.signature = sig; form.receipt = null; delete form.sent; pruneSteps(ui, r); rerender(ui, r); } }, 'Review current request'));
  } else if (r.state === 'open' && r.audience !== 'queen') {
    const options = r.options || [];
    const pending = formFor(ui, r).sending || formFor(ui, r).waiting;
    const chosen = pending?.type === 'hive-request-answer' ? pending.optionId : null;
    const sendText = () => { const text = ui.draftFor(key).trim(); if (text) submit('hive-request-answer', { text }); else ctx.notice('Write an answer first.'); };
    if (options.length) out.append(h('div', { class: 'hive-request-options', role: 'group', 'aria-label': 'Options' }, options.map((o, i) => h('button', { type: 'button', class: `hive-request-option${chosen === o.id ? ' is-selected' : ''}`, 'aria-pressed': chosen === o.id ? 'true' : 'false', disabled: busy || changed, 'data-focus-key': `request-option:${r.id}:${o.id}`, dataset: focusFallback, onclick: () => submit('hive-request-answer', { option_id: o.id, text: ui.draftFor(key).trim() }) }, h('span', { class: 'hive-request-option-num', 'aria-hidden': 'true' }, i + 1), h('span', { class: 'hive-request-option-text' }, inert(h('span', { class: 'hive-request-option-label' }, o.label)), o.description ? inert(h('span', { class: 'hive-request-option-description' }, o.description)) : null)))));
    const textarea = h('textarea', { rows: 3, maxlength: options.length ? 4000 : 20000, disabled: busy, onkeydown: e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); if (!busy && !changed) sendText(); } }, 'aria-label': `Answer request ${display.title}`, 'data-focus-key': `request-answer:${r.id}`, dataset: focusFallback, value: ui.draftFor(key), oninput: e => ui.setDraftFor(key, e.target.value) });
    out.append(h('label', {}, options.length ? 'Your answer, or a note with your choice' : 'Your answer', textarea));
    out.append(imageComposer({ ui, key, textarea, root: out, onChange() {}, disabled: busy }));
    if (changed) out.append(h('p', { role: 'status', class: 'hive-warning' }, 'This request or route changed. Review the current question; your draft is kept.'), h('button', { type: 'button', class: 'hive-btn', onclick: () => { form.signature = sig; form.receipt = null; ui.setForm(`request-update:${r.id}`, Date.now()); } }, 'Review current request'));
    out.append(h('div', { class: 'hive-request-actions' },
      h('button', { type: 'button', class: 'hive-btn hive-btn-primary', disabled: busy || changed, 'data-focus-key': `request-submit:${r.id}`, dataset: focusFallback, onclick: sendText }, formFor(ui, r).sending?.type === 'hive-request-answer' && !chosen ? 'Sending…' : options.length ? 'Send' : 'Answer request'),
      h('button', { type: 'button', class: 'hive-quiet-btn', disabled: busy || changed, 'data-focus-key': `request-dismiss:${r.id}`, dataset: focusFallback, onclick: () => submit('hive-request-dismiss') }, 'Dismiss request')));
  }
  const openStatus = r.state === 'open' && r.audience !== 'queen' ? submitStatus(formFor(ui, r)) : null;
  if (openStatus) out.append(openStatus);
  if (r.optimistic) {
    out.append(optimisticStatus(r, formFor(ui, r)));
    return out;
  }
  if (r.state === 'answered' && r.delivery?.state !== 'delivered') {
    out.append(deliveryNote(r, formFor(ui, r)),
      h('div', { class: 'hive-request-actions' },
        h('button', { type: 'button', class: 'hive-btn', disabled: busy, 'data-focus-key': `request-retry:${r.id}`, dataset: focusFallback, onclick: () => submit('hive-request-retry', { confirm_uncertain: true }) }, 'Send answer again'),
        h('button', { type: 'button', class: 'hive-quiet-btn', disabled: busy, 'data-focus-key': `request-dismiss:${r.id}`, dataset: focusFallback, onclick: () => submit('hive-request-dismiss') }, 'Dismiss')));
    const status = submitStatus(formFor(ui, r));
    if (status) out.append(status);
  }
  return out;
}
export function requestList({ cell, kind, scope = null, all = true, ...ctx }) {
  const items = Object.values(cell.requests || {}).filter(needsHuman).sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const list = h('ol', { class: 'hive-topics hive-request-list', tabindex: -1, 'data-focus-key': `request-list:${cell.id}`, 'aria-label': kind === 'needs' ? 'Needs you' : 'Worker requests waiting for queen' });
  const shown = items.filter(r => all || !scope || scope.has(r.beadId));
  for (const r of shown) list.append(h('li', {}, requestCard(r, { cell, ...ctx })));
  if (shown.length < items.length) list.append(h('li', {}, h('button', { type: 'button', class: 'hive-link-btn', onclick: () => ctx.ui.setAllTopics(cell.id, true) }, `Show all in this hive (${items.length - shown.length} more requests)`)));
  if (!shown.length) list.append(h('li', { class: 'hive-muted' }, 'No native requests waiting.'));
  return list;
}

export function requestNotificationText(r, { hive = null } = {}) {
  const display = requestDisplay(r);
  const detail = display.questions && r.state !== 'answered' ? `${questionCount(r)}: ${display.questions.map(q => q.title).join(' · ')}` : display.rewritten ? display.body : r.warning || 'Hive request needs you';
  return {
    title: notificationExcerpt(r.state === 'answered' ? 'Hive answer needs delivery repair' : display.title, 80),
    body: withHiveName(hive, detail, 120),
  };
}

export function createRequestNotifications(api, { read = () => null, write = () => {}, answer = null, open = url => openHiveLink(globalThis.window, url), hiveTitle = () => null } = {}) {
  let seeded = false;
  const shown = new Map(), seen = new Set(read() || []);
  const update = hive => {
    if (!hive || hive.metadataError) return;
    const current = new Map();
    for (const cell of Object.values(hive.cells || {})) for (const r of Object.values(cell.requests || {})) if (needsHuman(r)) {
      const episode = `${r.id}:${r.routeRevision}:${r.state === 'answered' ? `repair:${r.delivery?.attempts?.at(-1)?.id || r.revision}` : 'human'}`;
      current.set(episode, { r, cell });
    }
    for (const episode of shown.keys()) if (!current.has(episode)) { api.ui?.withdraw?.(`native:${episode}`); shown.delete(episode); }
    const enabled = api.settings?.()?.requestNotifications !== false;
    for (const [episode, { r, cell }] of current) {
      if (!seeded || !enabled) { seen.add(episode); continue; }
      const previous = shown.get(episode);
      if (seen.has(episode) && (!previous || previous.consumed || previous.revision === r.revision)) continue;
      if (previous) api.ui?.withdraw?.(`native:${episode}`);
      const token = { revision: r.revision };
      seen.add(episode); shown.set(episode, token);
      const options = r.state === 'open' && answer && r.options?.length <= 2 ? r.options || [] : [];
      const actions = [...options.map(o => ({ id: `option:${o.id}`, label: o.label, primary: /\(Recommended\)/i.test(o.label) })), { id: 'open', label: 'View request', primary: !options.length }];
      const text = requestNotificationText(r, { hive: hiveTitle(cell, hive) });
      try {
        Promise.resolve(api.ui?.notify?.({ id: `native:${episode}`, ...text, actions })).then(action => {
          if (shown.get(episode) !== token || token.consumed || api.settings?.()?.requestNotifications === false) return;
          token.consumed = true;
          if (action === 'open') open(hiveLink(r.cellId, r.threadId, r.state === 'answered' ? r.messageId : null));
          else if (typeof action === 'string' && action.startsWith('option:') && options.some(o => o.id === action.slice(7))) answer(r, action.slice(7));
        }).catch(() => {});
      } catch { shown.delete(episode); }
    }
    if (!enabled) for (const episode of shown.keys()) { api.ui?.withdraw?.(`native:${episode}`); shown.delete(episode); }
    seeded = true;
    write([...seen].slice(-2000));
  };
  // A request whose answer was rolled back needs the human again: its next
  // pass raises it afresh.
  update.forget = requestId => {
    for (const episode of [...seen]) if (episode.startsWith(`${requestId}:`)) seen.delete(episode);
  };
  return update;
}
