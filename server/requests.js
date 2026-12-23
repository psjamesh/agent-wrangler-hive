import { notifyMissedInput, answerAwaitingQueen, queenFollowUps } from './missed-input.js';
import { needsHuman, requestSubjectText, hasRewrite } from '../public/request-state.js';
import { requestQuestions, questionRewrites, questionAnswers, sameAnswers, answerLines, questionLines } from './request-questions.js';
import { isCurrent, runtimeKey } from './lifetime.js';
import { prRepository } from './pr-labels.js';
import { sessionReference } from './session-links.js';
import { requestOptions, requireOptionsForChoices } from './request-options.js';
import { adoptAttachments, removeAttachments, removeAttachmentBatch, attachmentLines, withPaths } from './attachments.js';
import { pruneConversation, audienceConversationDoc, preserveRequestAudience, preservePublicSequence, holdRequestDiscussion } from './conversation.js';
import { isHumanRequest, maySeeRequest } from './request-visibility.js';
import { newId } from './metadata-store.js';
import { participation, requireBeadAccess } from './access.js';
import { isSessionId } from './bead-model.js';
import { HiveError } from './ops.js';
import { STORE_PROMPT_STATES } from './beads.js';
import { safeDeliver } from './sessions.js';
import { withinGrace, humanAckGrace } from './background-delivery.js';
import { hiveLink } from '../public/deep-links.js';
import { livePlan } from '../public/reorganise-plan.js';
import { noteNewTopic } from './thread-drift.js';
import { candidateTopics, refuseMissingDestination, newTopicArg, originThreadFor, refuseDuplicateTopic, requireSingleDestination, sessionBeadIds } from './destinations.js';
export { needsHuman, awaitingPickup, unsettledForHuman } from '../public/request-state.js';

export const OPEN_PER_SESSION = 20;
const OPEN_TOTAL = 1000;
const HISTORY_CAP = 500;
const deliveries = new WeakMap();
const subjectPasses = new WeakMap();
const values = rt => Object.values(rt.metadata.read().requests || {});
export const isSystem = r => Boolean(r?.system && typeof r.system.kind === 'string');
const needsRewrite = r => r.state === 'open' && r.audience === 'human' && hasRewrite(r.forwarded) && r.forwarded.contentRevision !== r.contentRevision;
const fail = (message, code = 'invalid') => { throw new HiveError(message, code); };
const bounded = (v, name, max, required = false) => {
  if (v === undefined && !required) return '';
  if (typeof v !== 'string' || (required && !v.trim()) || v.length > max) fail(`${name} must be ${required ? 'nonempty ' : ''}text of at most ${max} characters.`);
  return v.trim();
};
function subjectPin(value) {
  if (value === undefined) return undefined;
  if (!value || !['pr', 'document'].includes(value.kind)) fail('subject_pin needs kind pr or document.');
  const revision = bounded(value.revision, 'subject_pin.revision', 200, true);
  if (value.kind === 'document' && value.path !== undefined) {
    if (value.url !== undefined) fail('subject_pin needs either a document path or URL, not both.');
    return { kind: value.kind, path: bounded(value.path, 'subject_pin.path', 2000, true), revision };
  }
  if (value.path !== undefined) fail('subject_pin.path is only supported for documents.');
  const url = bounded(value.url, 'subject_pin.url', 2000, true);
  let parsed;
  try { parsed = new URL(url); } catch { fail('subject_pin.url must be an HTTP(S) URL.'); }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) fail('subject_pin.url must be an HTTP(S) URL without credentials.');
  if (value.kind === 'pr' && (!prRepository(url) || !/^[a-f0-9]{40}$/i.test(revision))) fail('subject_pin for a PR needs its canonical GitHub URL and full head SHA.');
  return { kind: value.kind, url, revision: value.kind === 'pr' ? revision.toLowerCase() : revision };
}
function ready(rt) {
  rt.metadata.lifetime?.assertCurrent();
  if (rt.metadata.error) fail(rt.metadata.error, 'metadata-unavailable');
}
function session(host, id) {
  try { return host.sessions.get(id); }
  catch { fail('Hive could not establish session availability.', 'metadata-unavailable'); }
}
function caller(rt, host, id) {
  ready(rt);
  if (!isSessionId(id)) fail('This request has no session identity.', 'access');
  const s = session(host, id);
  if (!s || s.archived) fail('Missing or archived sessions cannot use native requests.', 'access');
  return s;
}
function member(rt, host, id, cellId) {
  caller(rt, host, id);
  try { host.tasks.forSession(id); }
  catch { fail('Hive membership is unavailable.', 'metadata-unavailable'); }
  const mine = participation(rt, host, id);
  const p = cellId ? mine.find(p => p.cell.id === cellId) : mine.length === 1 ? mine[0] : null;
  if (!p && mine.length > 1 && !cellId) fail(`Several Hives are available (${mine.map(p => p.cell.id).join(', ')}); pass hive_id.`, 'access');
  if (!p) fail('This session is not in that active Hive. Use the standard request_human_input tool if available. Ask your launcher or queen to check your task assignment or binding.', 'access');
  return { ...p, sessionId: id, cells: mine };
}
function get(rt, id) {
  ready(rt);
  if (typeof id !== 'string' || !/^hreq_[0-9a-f]{12}$/.test(id)) fail('Unknown or unavailable Hive request.');
  const r = rt.metadata.read().requests?.[id];
  if (!r || r.id !== id) fail('Unknown or unavailable Hive request.');
  return r;
}
const link = r => hiveLink(r.cellId, r.threadId, r.messageId);
const fileLines = (rt, cellId, messageId, list) => attachmentLines(rt, cellId, messageId, list).map(line => `${line}\n`).join('');
const readable = (rt, r) => ({
  ...r,
  ...(r.attachments?.length ? { attachments: withPaths(rt, r.cellId, r.messageId, r.attachments) } : {}),
  ...(r.answer?.attachments?.length ? { answer: { ...r.answer, attachments: withPaths(rt, r.cellId, r.answer.attachmentId, r.answer.attachments) } } : {}),
  link: link(r),
});
const requesterStep = r => r.state === 'open' ? `${r.audience === 'queen' ? `Queued with queen ${r.queenSessionId}; the human has not been asked.` : 'The human has been asked.'} ${r.blocking ? 'End this turn and recover the answer with hive_list_my_requests or its delivery notice.' : 'Continue independent work and recover with hive_list_my_requests.'}` : 'Recover the attributed answer or resolution with hive_list_my_requests.';
const present = r => ({ ...r, link: link(r), next_step: requesterStep(r) });
const CHANNELS = ['delivery', 'queenNotification', 'resolutionDelivery', 'subjectNotification', 'storeReadyNotice'];
const channelLabels = { delivery: 'Answer delivery', queenNotification: 'Queen notification', resolutionDelivery: 'Resolution notice', subjectNotification: 'Subject change notice', storeReadyNotice: 'Store-ready notice' };
const channel = c => ({
  state: c.state, ...(c.error ? { error: c.error } : {}), attempts: c.attempts?.length || 0,
  ...(c.attempts?.length && c.state !== 'delivered' ? { latest_attempt: c.attempts.at(-1) } : {}), ...(c.episode ? { episode: c.episode } : {}),
});
const seededOnly = (r, f) => f === 'queenNotification' && r[f].state === 'pending' && !r[f].attempts?.length && !(r.state === 'open' && r.audience === 'queen');
function deliveryWarnings(r) {
  return CHANNELS.filter(f => ['uncertain', 'failed'].includes(r[f]?.state)).map(f => r[f].state === 'uncertain'
    ? `${channelLabels[f]} could not be confirmed${r[f].error ? `: ${r[f].error}` : ''}. Check its receipt before retrying; never resend blindly.`
    : `${channelLabels[f]} failed${r[f].error ? `: ${r[f].error}` : ''}. The record stays readable in Hive.`);
}
function queenStep(r) {
  if (r.state === 'answered') {
    const s = r.delivery?.state;
    if (s === 'delivered') return 'Answer saved and delivered to the requester.';
    if (s === 'failed') return 'Answer saved but not delivered; the requester can recover it with hive_list_my_requests. Do not answer again.';
    if (s === 'uncertain') return 'Answer saved; delivery could not be confirmed. Check with hive_read_request before doing anything else. Do not answer again.';
    return 'Answer saved; delivery to the requester is in progress. Do not answer again.';
  }
  if (r.state === 'resolved') return 'This request is closed. Read it with hive_read_request if you need its resolution.';
  if (r.audience === 'human') return needsRewrite(r) ? 'Forwarded, but the requester has revised it since; refresh the rewrite with hive_forward_request and these revisions.' : 'Forwarded to the human; their answer goes to the requester. No further action is needed unless they ask.';
  return 'Still queued with you. Answer it with hive_answer_request or forward it with hive_forward_request, using these revisions.';
}
function answerReceipt(rt, r, callerId) {
  const a = r.answer;
  if (!a) return undefined;
  if (a.sessionId && a.sessionId === callerId) return {
    author: a.author, sessionId: a.sessionId, at: a.at, optionId: a.optionId, contentRevision: a.contentRevision, inputRevision: a.inputRevision, inputRouteRevision: a.inputRouteRevision,
    ...(a.answers ? { answers: a.answers.map(x => ({ questionId: x.questionId, optionId: x.optionId })) } : {}),
  };
  const { subjectPin, ...full } = readable(rt, r).answer;
  return full;
}
export function requestReceipt(rt, r, callerId, { row = false } = {}) {
  const warnings = [...(r.warning ? [r.warning] : []), ...deliveryWarnings(r), ...(needsRewrite(r) ? ['The human-facing rewrite describes an earlier version of this request.'] : [])];
  const answer = answerReceipt(rt, r, callerId);
  return {
    ...(row ? {} : { schema: 'hive-request-receipt/1' }),
    id: r.id, ...(row ? { title: r.title } : { cellId: r.cellId }), beadId: r.beadId, threadId: r.threadId, messageId: r.messageId, link: link(r),
    kind: r.kind, state: r.state, audience: r.audience, ...(r.routeReason ? { routeReason: r.routeReason } : {}), blocking: r.blocking,
    revision: r.revision, routeRevision: r.routeRevision, contentRevision: r.contentRevision,
    queenSessionId: r.queenSessionId, requesterSessionId: r.requesterSessionId,
    ...(r.expiresAt ? { expiresAt: r.expiresAt } : {}),
    ...(r.options?.length ? { option_ids: r.options.map(o => o.id) } : {}),
    ...(r.questions?.length ? { questions: r.questions.map(q => ({ id: q.id, option_ids: (q.options || []).map(o => o.id) })) } : {}),
    ...(r.attachments?.length ? { attachments: r.attachments.length } : {}),
    ...(r.forwarded ? { forwarded: { by: r.forwarded.by, at: r.forwarded.at, contentRevision: r.forwarded.contentRevision } } : {}),
    ...(r.subjectPin ? { subjectPin: r.answer?.subjectPin || r.subjectPin, ...(r.subjectObservation ? { subjectObservation: r.subjectObservation } : {}) } : {}),
    ...(answer ? { answer } : {}),
    ...(r.resolution ? { resolution: r.resolution } : {}),
    ...Object.fromEntries(CHANNELS.filter(f => r[f] && !seededOnly(r, f)).map(f => [f, channel(r[f])])),
    ...(warnings.length ? { warnings } : {}),
    ...(r.store_notice ? { store_notice: r.store_notice } : {}),
    ...(row ? {} : { next_step: callerId === r.requesterSessionId ? requesterStep(r) : queenStep(r) }),
  };
}
function prune(d) {
  const followUps = new Map();
  const awaiting = r => {
    const cell = d.cells?.[r.cellId];
    if (!cell) return false;
    if (!followUps.has(cell.id)) followUps.set(cell.id, queenFollowUps(d, cell.id));
    return answerAwaitingQueen(d, cell, r, followUps.get(cell.id));
  };
  const closed = Object.values(d.requests).filter(r => r.state === 'resolved' || (r.state === 'answered' && r.delivery?.state === 'delivered' && !awaiting(r))).sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
  for (const r of closed.slice(HISTORY_CAP)) {
    preserveRequestAudience(d, r);
    delete d.requests[r.id];
  }
}
function update(rt, id, fn) {
  let out;
  rt.metadata.mutate(d => {
    const r = d.requests[id];
    fn(r, d);
    r.updatedAt = Date.now();
    r.revision++;
    prune(d);
    out = structuredClone(r);
  });
  rt.changed();
  return out;
}
function expected(r, args, allowUndeliveredAnswer = false) {
  if (r.state !== 'open' && !(allowUndeliveredAnswer && r.state === 'answered' && r.delivery?.state !== 'delivered')) fail('This request is already answered or closed.', 'conflict');
  if (args.revision !== r.revision || args.route_revision !== r.routeRevision) fail('The request or route changed; review its current revision before submitting.', 'conflict');
}
function queenRoute(host, cell) {
  if (!cell?.queenSessionId) return null;
  const q = session(host, cell.queenSessionId);
  return q && !q.archived ? cell.queenSessionId : null;
}
export function reconcileRequests(rt, host, { now = Date.now(), startup = false, requestId = null } = {}) {
  ready(rt);
  for (const r of requestId ? [get(rt, requestId)] : values(rt)) {
    if (r.state === 'open' && !isSystem(r)) {
      let requester;
      try { requester = session(host, r.requesterSessionId); } catch { continue; }
      if (!requester || requester.archived) {
        update(rt, r.id, x => { x.state = 'resolved'; x.closedAt = now; x.resolution = { reason: requester ? 'requester-archived' : 'requester-missing', by: 'hive', at: now }; });
        continue;
      }
    }
    if (r.state === 'open' && r.expiresAt && r.expiresAt <= now) {
      update(rt, r.id, x => { x.state = 'resolved'; x.closedAt = now; x.resolution = { reason: 'expired', by: 'hive', at: now }; x.resolutionDelivery = { state: 'pending', attempts: [] }; });
      continue;
    }
    if (r.state === 'open' && r.audience === 'queen') {
      const cell = rt.metadata.cell(r.cellId);
      if (!cell || cell.snapshot || !cell.enabled) {
        if (r.warning !== 'Hive is unavailable; queen routing is paused') update(rt, r.id, x => { x.warning = 'Hive is unavailable; queen routing is paused'; });
      } else {
        let target;
        try { target = queenRoute(host, cell); } catch { continue; }
        if (target !== r.queenSessionId || (cell.queenGeneration || 0) !== r.queenGeneration) update(rt, r.id, x => {
          x.queenSessionId = target; x.queenGeneration = cell.queenGeneration || 0; x.routeRevision++;
          x.audience = target ? 'queen' : 'human'; x.routeReason = target ? null : 'no-queen';
          x.warning = target ? null : 'No queen in this hive'; x.queenNotification = { state: 'pending', attempts: [] };
        });
      }
    }
    if (startup) for (const field of ['delivery', 'queenNotification', 'resolutionDelivery', 'subjectNotification']) {
      const current = get(rt, r.id);
      if (current[field]?.state === 'pending' && current[field].attempts?.length) update(rt, r.id, x => { x[field].state = 'uncertain'; x[field].error = 'Interrupted delivery; check receipt before retrying.'; });
    }
  }
}
export async function createRequest(rt, host, id, args) {
  let actor = member(rt, host, id, args.cell_id);
  reconcileRequests(rt, host);
  const title = bounded(args.title, 'title', 200, true), body = bounded(args.body, 'body', 20000, true);
  const kind = args.kind || 'question';
  if (!['question', 'decision', 'approval', 'manual-action'].includes(kind)) fail('Unknown request kind.');
  const options = requestOptions(args.options, host.schema.z);
  const questions = requestQuestions(args.questions, host.schema.z);
  if (questions.length && options.length) fail('Put choices inside each question; a request with questions has no top-level options.');
  if (args.allow_free_text !== undefined && typeof args.allow_free_text !== 'boolean') fail('allow_free_text must be a boolean.');
  const key = bounded(args.dedupe_key, 'dedupe_key', 120);
  const old = key && values(rt).find(r => r.cellId === actor.cell.id && r.requesterSessionId === id && r.dedupeKey === key && r.state === 'open');
  const pin = subjectPin(args.subject_pin);
  if ((pin || old?.subjectPin) && (args.kind || old?.kind || kind) !== 'approval') fail('subject_pin is only supported for approval requests.');
  if (questions.length && (args.kind || old?.kind || kind) === 'approval') fail('Approvals ask one question. Send kind approval without questions.');
  if (old && pin && JSON.stringify(pin) !== JSON.stringify(old.subjectPin)) fail('A subject pin cannot change in a dedupe update. Use a new request.');
  const visible = audienceConversationDoc(rt.metadata.read(), actor.cell.id, actor);
  const topics = visible.threads[actor.cell.id] || {};
  const replyTo = bounded(args.reply_to, 'reply_to', 80);
  const target = replyTo ? visible.conversation[actor.cell.id]?.find(m => m.id === replyTo) : null;
  if (replyTo && !target) fail('Unknown or unavailable message in this hive.');
  if (target && args.thread_id && args.thread_id !== target.threadId) fail('reply_to belongs to another topic; thread_id must match its topic.');
  const threadId = target?.threadId || args.thread_id;
  const newTopic = newTopicArg(args.new_topic);
  requireSingleDestination({ replyTo, threadId: args.thread_id, newTopic });
  let topic = threadId ? topics[threadId] : null;
  if (threadId && (!topic || topic.id !== threadId || !/^thr_[0-9a-f]{12}$/.test(threadId))) fail('Unknown topic in this hive.');
  const sessionLink = sessionReference(host, args) || old?.sessionLink;
  if (!questions.length) requireOptionsForChoices({ kind: args.kind || old?.kind || 'question', body }, options);
  if (old) {
    if (args.attachments !== undefined) {
      const submitted = Array.isArray(args.attachments) && args.attachments.map(a => ({ file: a?.file, alt: a?.alt ?? a?.file }));
      const retained = (old.attachments || []).map(a => ({ file: a.original || a.file, alt: a.alt }));
      if (JSON.stringify(submitted) !== JSON.stringify(retained)) fail('Dedupe updates retain their images. Use a new request to change attachments.');
    }
    if ((args.bead_id && args.bead_id !== old.beadId) || (threadId && threadId !== old.threadId) || (replyTo && replyTo !== old.replyTo) || newTopic) fail('A dedupe update cannot move request context.');
    const nextKind = args.kind || old.kind;
    const expiresAt = args.expires_at === undefined ? old.expiresAt : args.expires_at;
    if (expiresAt && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) fail('expires_at must be a future timestamp in milliseconds.');
    if (JSON.stringify(sessionLink) === JSON.stringify(old.sessionLink) && title === old.title && body === old.body && nextKind === old.kind && (args.blocking === undefined || args.blocking === old.blocking) && expiresAt === old.expiresAt && JSON.stringify(options) === JSON.stringify(old.options || []) && JSON.stringify(questions) === JSON.stringify(old.questions || [])) return present(old);
    update(rt, old.id, x => {
      if (sessionLink) x.sessionLink = sessionLink;
      x.title = title; x.body = body; x.kind = nextKind; x.expiresAt = expiresAt; x.options = options; x.allowFreeText = true;
      if (questions.length) x.questions = questions; else delete x.questions;
      if (args.blocking !== undefined) x.blocking = args.blocking === true;
      x.contentRevision++;
      if (x.audience === 'queen' || needsRewrite(x)) x.queenNotification = { state: 'pending', attempts: [] };
    });
    await notifyQueen(rt, host, old.id);
    return present(get(rt, old.id));
  }
  const open = values(rt).filter(r => r.state === 'open' || (r.state === 'answered' && r.delivery?.state !== 'delivered'));
  if (open.filter(r => r.requesterSessionId === id).length >= OPEN_PER_SESSION || open.length >= OPEN_TOTAL) fail('Native request limit reached. Settle existing requests before creating more.', 'refused');
  if (args.expires_at !== undefined && (!Number.isSafeInteger(args.expires_at) || args.expires_at <= Date.now())) fail('expires_at must be a future timestamp in milliseconds.');
  let bead = null;
  if (args.bead_id) {
    const access = requireBeadAccess(rt, actor, args.bead_id);
    if (access.cell.id !== actor.cell.id) fail('The cell belongs to another hive.');
    bead = access.bead;
  }
  if (newTopic) refuseDuplicateTopic(visible, actor.cell.id, newTopic, { beads: rt.snapshots?.graph?.beads, beadIds: [bead?.id, ...sessionBeadIds(rt.metadata.read(), actor.cell.id, id)] });
  if (!threadId && !replyTo && !newTopic) {
    const doc = rt.metadata.read(), beadIds = [bead?.id, ...sessionBeadIds(doc, actor.cell.id, id)].filter(Boolean);
    refuseMissingDestination(candidateTopics(visible, actor.cell.id, { beads: rt.snapshots?.graph?.beads, beadIds, originThreadId: originThreadFor(doc, actor.cell.id, beadIds) }));
  }
  const at = Date.now(), rid = newId('hreq'), mid = newId('msg'), tid = topic?.id || newId('thr');
  const kept = args.attachments === undefined ? [] : await adoptAttachments(rt, actor.cell.id, mid, args.attachments, { sessionId: actor.sessionId });
  let r, removed = [];
  try {
    actor = member(rt, host, id, actor.cell.id);
    const q = queenRoute(host, actor.cell);
    const storeOutage = storeNeedsHuman(rt) ? { state: rt.beads.status.state, since: rt.beads.status.since || null } : null;
    if (key && values(rt).some(r => r.cellId === actor.cell.id && r.requesterSessionId === id && r.dedupeKey === key && r.state === 'open')) fail('A request with this dedupe key was created while reading images. Retry the request.', 'conflict');
    const active = values(rt).filter(r => r.state === 'open' || (r.state === 'answered' && r.delivery?.state !== 'delivered'));
    if (active.filter(r => r.requesterSessionId === id).length >= OPEN_PER_SESSION || active.length >= OPEN_TOTAL) fail('Native request limit reached. Settle existing requests before creating more.', 'refused');
    if (args.bead_id) requireBeadAccess(rt, actor, args.bead_id);
    const visibleNow = audienceConversationDoc(rt.metadata.read(), actor.cell.id, actor);
    if (topic && !visibleNow.threads[actor.cell.id]?.[topic.id]) fail('The request topic is no longer available.', 'conflict');
    if (replyTo && !visibleNow.conversation[actor.cell.id]?.some(m => m.id === replyTo)) fail('The request target is no longer available.', 'conflict');
    r = {
      attachments: kept,
      ...(pin ? { subjectPin: pin } : {}),
      id: rid, cellId: actor.cell.id, requesterSessionId: id, ...(sessionLink ? { sessionLink } : {}), title, body, kind, options, ...(questions.length ? { questions } : {}), allowFreeText: true, blocking: args.blocking === true, dedupeKey: key || null,
      beadId: bead?.id || topic?.beadId || target?.beadId || null, ...(replyTo ? { replyTo } : {}), threadId: tid, messageId: mid, createdAt: at, updatedAt: at, expiresAt: args.expires_at || null,
      ...(storeOutage ? { storeOutage } : {}),
      state: 'open', audience: !q || q === id ? 'human' : 'queen', routeReason: q ? null : 'no-queen', warning: q ? null : 'No queen in this hive',
      queenSessionId: q, queenGeneration: actor.cell.queenGeneration || 0, routeRevision: 1, contentRevision: 1, revision: 1, answer: null,
      queenNotification: { state: 'pending', attempts: [] }, delivery: null,
    };
    rt.metadata.mutate(d => {
      if (newTopic) refuseDuplicateTopic(audienceConversationDoc(d, actor.cell.id, actor), actor.cell.id, newTopic, { beads: rt.snapshots?.graph?.beads, beadIds: [bead?.id, ...sessionBeadIds(d, actor.cell.id, id)] });
      d.requests[rid] = r;
      d.threads[r.cellId] ||= {};
      const t = topic ? d.threads[r.cellId][tid] : (d.threads[r.cellId][tid] = { id: tid, cellId: r.cellId, title: newTopic?.title || title, titleBy: id, beadId: r.beadId, createdAt: at, createdBy: id, count: 0, origin: 'request', requestId: rid, ...(newTopic ? { reason: newTopic.reason } : {}), ...(newTopic?.distinctFrom ? { distinctFrom: newTopic.distinctFrom } : {}) });
      preservePublicSequence(d, r.cellId, t);
      t.hasRequests = true;
      t.count++; t.lastAt = at; t.lastMessageId = mid;
      const message = { id: mid, attachments: kept, cellId: r.cellId, author: 'session', role: actor.role, sessionId: id, requestId: rid, text: title, at, threadId: tid, beadId: r.beadId, context: r.beadId ? { beadId: r.beadId, title: bead?.title || null } : null, n: t.count, ...(replyTo ? { replyTo } : {}) };
      if (actor.role === 'queen' && target?.author === 'human') {
        const human = d.conversation[r.cellId].find(m => m.id === replyTo);
        human.response ||= { required: true, answers: [] };
        human.response.answers.push({ messageId: mid, sessionId: id, at });
        if (!human.acknowledgedAt) {
          human.acknowledgedAt = at;
          human.acknowledgedBy = id;
        }
        message.answers = [replyTo];
        const inbox = (d.inbox[r.cellId] ||= { enabledAt: at });
        inbox.rev = (Number.isInteger(inbox.rev) ? inbox.rev : 0) + 1;
      }
      (d.conversation[r.cellId] ||= []).push(message);
      if (!topic) noteNewTopic(d, r.cellId, { thread: t, beadId: r.beadId, messageId: mid, sessionId: id, explicit: Boolean(newTopic) });
      prune(d);
      removed = pruneConversation(d, r.cellId);
    });
  } catch (error) {
    await removeAttachments(rt, actor.cell.id, mid);
    throw error;
  }
  rt.changed();
  await removeAttachmentBatch(rt, r.cellId, removed);
  ready(rt);
  if (r.audience === 'queen') await notifyQueen(rt, host, rid);
  await reconcileRequestSubjects(rt, host);
  const out = present(rt.metadata.read().requests?.[rid] || r);
  return r.storeOutage ? { ...out, store_notice: STORE_NOTICE } : out;
}
async function send(rt, host, id, field, target, body) {
  if (!deliveries.has(runtimeKey(rt))) deliveries.set(runtimeKey(rt), new Set());
  const active = deliveries.get(runtimeKey(rt)), key = `${id}:${field}`;
  if (active.has(key)) fail('A delivery is already in progress.', 'busy');
  active.add(key);
  try { return await sendOnce(rt, host, id, field, target, body); }
  finally { active.delete(key); }
}
async function sendOnce(rt, host, id, field, target, body) {
  const r = get(rt, id), routeRevision = r.routeRevision;
  const prior = r[field];
  if (prior?.state === 'delivered') return r;
  const attemptId = newId('attempt');
  update(rt, id, x => { x[field] = { ...x[field], state: 'pending', attempts: [...(x[field]?.attempts || []), { id: attemptId, at: Date.now(), sessionId: target }].slice(-10) }; });
  const outcome = await safeDeliver(host, target, body, rt);
  if (field === 'subjectNotification' && !rt.metadata.read().requests?.[id]) return r;
  ready(rt);
  if ((field !== 'subjectNotification' && get(rt, id).routeRevision !== routeRevision) || get(rt, id)[field]?.attempts?.at(-1)?.id !== attemptId) return get(rt, id);
  const saved = update(rt, id, x => { x[field] = { ...x[field], ...outcome }; });
  if (outcome.state === 'delivered') void notifyMissedInput(rt, host, target, { confirmedDelivery: true });
  return saved;
}
export async function notifyQueen(rt, host, id) {
  reconcileRequests(rt, host, { requestId: id });
  const r = get(rt, id);
  const stale = needsRewrite(r);
  if (r.state !== 'open' || (r.audience !== 'queen' && !stale) || r.queenNotification.state !== 'pending' || r.queenNotification.attempts.length) return r;
  const target = stale ? queenRoute(host, rt.metadata.cell(r.cellId)) : r.queenSessionId;
  if (!target) return r;
  return send(rt, host, id, 'queenNotification', target, `[Hive request ${r.id}] ${stale ? 'Your rewrite describes an earlier version. The worker revised this request; refresh its plain-language title and body with hive_forward_request.\n' : ''}${r.title}\n${r.body}${(r.options || []).map(o => `\n- ${o.id}: ${o.label}${o.description ? ` — ${o.description}` : ''}`).join('')}${r.questions?.length ? `\n${r.questions.length} questions:\n${questionLines(r.questions)}` : ''}\n${fileLines(rt, r.cellId, r.messageId, r.attachments)}${r.subjectPin ? `${requestSubjectText(r)}\nSubject: ${r.subjectPin.url || r.subjectPin.path}\n` : ''}${link(r)}\nRead it with hive_read_request ${r.id} for its current revisions. ${stale ? 'Refresh this same id with hive_forward_request and its current revisions.' : `Answer within your authority with hive_answer_request${r.questions?.length ? ' (answers: one entry per question)' : ''} or forward this same id with hive_forward_request${r.questions?.length ? ', rewriting each question with questions' : ''}; do not create a second standard request.`}`);
}
function queenRequest(rt, host, callerId, args, allowRewriteRefresh = false) {
  caller(rt, host, callerId);
  reconcileRequests(rt, host);
  const r = get(rt, args.request_id), actor = member(rt, host, callerId, r.cellId);
  const refresh = allowRewriteRefresh && needsRewrite(r);
  if (actor.role !== 'queen' || (!refresh && (r.audience !== 'queen' || r.queenSessionId !== callerId || (actor.cell.queenGeneration || 0) !== r.queenGeneration))) fail('Only the current queen may answer or forward its queen-stage request.', 'access');
  expected(r, args);
  return r;
}
function forwardDestination(rt, r, args) {
  const replyTo = bounded(args.reply_to, 'reply_to', 80) || null;
  const threadArg = bounded(args.thread_id, 'thread_id', 80) || null;
  if (!replyTo && !threadArg) return null;
  if (r.audience !== 'queen' || r.forwarded) fail('A request keeps its destination once the human has seen it.', 'conflict');
  const doc = rt.metadata.read(), visible = audienceConversationDoc(doc, r.cellId);
  const target = replyTo ? visible.conversation[r.cellId]?.find(m => m.id === replyTo) : null;
  if (replyTo && !target) fail('The destination message is unknown or not visible to the human.');
  if (target && threadArg && threadArg !== target.threadId) fail('reply_to belongs to another topic; thread_id must match its topic.');
  const threadId = target?.threadId || threadArg;
  if (!/^thr_[0-9a-f]{12}$/.test(threadId) || visible.threads[r.cellId]?.[threadId]?.id !== threadId) fail('The destination topic is unknown or not visible to the human.');
  return { threadId, replyTo };
}
function moveRequest(d, x, to, by) {
  const list = d.conversation[x.cellId] || [], threads = d.threads[x.cellId] || {};
  const m = list.find(m => m.id === x.messageId);
  const from = { threadId: x.threadId, replyTo: x.replyTo || null };
  if (!m || (from.threadId === to.threadId && from.replyTo === to.replyTo)) return;
  const t = threads[to.threadId];
  if (t?.id !== to.threadId || (to.replyTo && !list.some(m => m.id === to.replyTo && m.threadId === to.threadId))) fail('The destination changed before forwarding. Read hive_context and retry.', 'conflict');
  holdRequestDiscussion(d, x.cellId, x);
  preservePublicSequence(d, x.cellId, t);
  t.hasRequests = true;
  t.count = (t.count || 0) + 1; m.n = t.count;
  if (!t.lastMessageId || m.at >= (t.lastAt || 0)) { t.lastAt = m.at; t.lastMessageId = m.id; }
  m.threadId = to.threadId; x.threadId = to.threadId;
  if (to.replyTo) { m.replyTo = to.replyTo; x.replyTo = to.replyTo; } else { delete m.replyTo; delete x.replyTo; }
  const old = threads[from.threadId], rest = list.filter(m => m.threadId === from.threadId);
  if (old && !rest.length && old.origin === 'request' && old.requestId === x.id) delete threads[from.threadId];
  else if (old?.lastMessageId === m.id) { old.lastMessageId = rest.at(-1)?.id || null; old.lastAt = rest.at(-1)?.at || old.createdAt; }
  x.destinationHistory = [...(x.destinationHistory || []), { from, to: { threadId: to.threadId, replyTo: to.replyTo }, by, at: Date.now(), revision: x.revision, routeRevision: x.routeRevision }];
}
export async function forwardRequest(rt, host, id, args) {
  const note = bounded(args.recommendation, 'recommendation', 4000);
  const title = args.title === undefined ? undefined : bounded(args.title, 'title', 200, true);
  const body = args.body === undefined ? undefined : bounded(args.body, 'body', 20000, true);
  const asked = (args.thread_id || args.reply_to) ? { threadId: args.thread_id || null, replyTo: args.reply_to || null } : null;
  const previous = get(rt, args.request_id);
  const rewrites = questionRewrites(args.questions, previous.questions);
  if (previous.state === 'open' && previous.audience === 'human' && previous.forwarded?.by === id && previous.forwarded.fromRevision === args.revision && previous.forwarded.fromRouteRevision === args.route_revision && previous.forwarded.recommendation === note && previous.forwarded.title === title && previous.forwarded.body === body && JSON.stringify(previous.forwarded.questions) === JSON.stringify(rewrites) && JSON.stringify(previous.forwarded.destination || null) === JSON.stringify(asked)) {
    const actor = member(rt, host, id, previous.cellId);
    if (actor.role === 'queen' && (actor.cell.queenGeneration || 0) === previous.queenGeneration) return previous;
  }
  if (asked && (previous.audience !== 'queen' || previous.forwarded)) fail('A request keeps its destination once the human has seen it.', 'conflict');
  const r = queenRequest(rt, host, id, args, title !== undefined || body !== undefined || rewrites !== undefined);
  const destination = forwardDestination(rt, r, args);
  return update(rt, r.id, (x, d) => {
    if (destination) moveRequest(d, x, destination, id);
    x.audience = 'human'; x.queenSessionId = id; x.queenGeneration = rt.metadata.cell(r.cellId).queenGeneration || 0; x.requesterSessionLink = { sessionId: x.requesterSessionId, label: 'Open requester session' }; x.routeRevision++; x.forwarded = { by: id, at: Date.now(), recommendation: note, contentRevision: r.contentRevision, ...(title === undefined ? {} : { title }), ...(body === undefined ? {} : { body }), ...(rewrites === undefined ? {} : { questions: rewrites }), ...(asked ? { destination: asked } : {}), fromRevision: r.revision, fromRouteRevision: r.routeRevision };
  });
}
function answerFields(r, args) {
  if (r.questions?.length) {
    if ((args.option_id ?? '') !== '' || (args.text ?? '') !== '') fail('This request has several questions. Answer each one in answers, not with option_id or text.');
    return { optionId: null, text: null, answers: questionAnswers(r, args.answers) };
  }
  if (args.answers !== undefined) fail('answers is only for requests with several questions.');
  const optionId = args.option_id === undefined || args.option_id === null || args.option_id === '' ? null : args.option_id;
  if (optionId !== null && (typeof optionId !== 'string' || !(r.options || []).some(o => o.id === optionId))) fail('Choose one of this request’s options.');
  const text = bounded(args.text, 'answer', (r.options?.length || optionId) ? 4000 : 20000) || null;
  if (!optionId && !text) fail(r.options?.length ? 'Choose an option or write an answer.' : 'The answer needs some text.');
  return { optionId, text };
}
const sameAnswer = (r, args) => {
  if (r.questions?.length) {
    try { return sameAnswers(r.answer?.answers, questionAnswers(r, args.answers)); } catch { return false; }
  }
  return (r.answer?.text || null) === (args.text?.trim() || null) && (r.answer?.optionId || null) === (args.option_id || null);
};
async function answer(rt, host, r, args, author, sessionId = null, { background = false } = {}) {
  const fields = answerFields(r, args);
  const files = author === 'human' && Array.isArray(args.images) ? args.images : [];
  const attachmentId = files.length ? newId('msg') : null;
  const kept = attachmentId ? await adoptAttachments(rt, r.cellId, attachmentId, files, { client: true }) : [];
  let saved;
  try {
    saved = update(rt, r.id, (x, d) => {
      if (kept.length && (x.state !== 'open' || x.revision !== r.revision || x.routeRevision !== r.routeRevision)) fail('This request changed while its files were saved. Review the current request and answer again.', 'conflict');
      if (x.system?.kind === 'reorganise' && ['a', 'b'].includes(fields.optionId)) {
        const { headId, roundId } = x.system;
        const round = d.reorganise?.[x.cellId]?.[headId]?.rounds?.at(-1);
        if (round?.id !== roundId || round.requestId !== x.id || round.state !== 'ready' || round.handled) fail('This comparison has changed. Open the current map to review it.', 'conflict');
        if (!rt.snapshots.hierarchyCurrent) fail('Hive is still reading the current layout. Try again shortly.', 'stale');
        const checked = livePlan(rt.snapshots.graph.beads, round.base, round.proposals[fields.optionId.toUpperCase()]);
        if (!checked.ok) fail(`This proposal no longer fits: ${checked.errors.join(' ')}`, 'stale');
      }
      x.state = 'answered'; x.closedAt = Date.now(); x.receipt = args.receipt || null;
      x.answer = { ...fields, author, sessionId, at: Date.now(), contentRevision: x.contentRevision, inputRevision: r.revision, inputRouteRevision: r.routeRevision, ...(kept.length ? { attachmentId, attachments: kept } : {}) };
      if (x.subjectPin) x.answer.subjectPin = structuredClone(x.subjectPin);
      x.delivery = { state: 'pending', attempts: [] };
    });
  } catch (error) {
    if (kept.length) await removeAttachments(rt, r.cellId, attachmentId);
    throw error;
  }
  const finish = async () => {
    const delivered = await deliverAnswer(rt, host, saved);
    await reconcileRequestSubjects(rt, host);
    return delivered;
  };
  if (!background) {
    const delivered = await finish();
    return rt.metadata.read().requests?.[r.id] || delivered;
  }
  const sent = await withinGrace(rt, finish, { label: `answer delivery for ${r.id}`, graceMs: humanAckGrace(rt) });
  return rt.metadata.read().requests?.[r.id] || (sent.pending ? saved : sent.value);
}
async function deliverAnswer(rt, host, r) {
  if (isSystem(r)) return update(rt, r.id, x => { x.delivery = { state: 'delivered', by: 'hive', attempts: [] }; });
  const target = session(host, r.requesterSessionId);
  if (!target || target.archived) return update(rt, r.id, x => { x.delivery.state = 'failed'; x.delivery.error = 'Requester is missing or archived. The answer remains available in Hive.'; });
  return send(rt, host, r.id, 'delivery', r.requesterSessionId, `[Hive request ${r.id}: answered by ${r.answer.author}] ${r.title}\n${r.answer.answers ? answerLines(r, r.answer.answers) : r.answer.optionId ? `Choice: ${(r.options || []).find(o => o.id === r.answer.optionId)?.label || r.answer.optionId} (${r.answer.optionId})${r.answer.text ? `\nNote: ${r.answer.text}` : ''}` : r.answer.text}\n${fileLines(rt, r.cellId, r.answer.attachmentId, r.answer.attachments)}${r.subjectPin ? `${requestSubjectText(r)}\nSubject: ${r.subjectPin.url || r.subjectPin.path}\n` : ''}${link(r)}\nThis is an attributed ${r.answer.author} answer.${r.answer.answers?.some(a => !a.optionId && !a.text) ? ' Skipped questions were not answered; ask again later only if you still need them.' : ''}`);
}
export async function answerRequest(rt, host, id, args) {
  const previous = get(rt, args.request_id);
  if (previous.state === 'answered' && previous.answer?.author === 'queen' && previous.answer.sessionId === id && previous.answer.inputRevision === args.revision && previous.answer.inputRouteRevision === args.route_revision && sameAnswer(previous, args)) {
    const actor = member(rt, host, id, previous.cellId);
    if (actor.role === 'queen' && (actor.cell.queenGeneration || 0) === previous.queenGeneration) return previous;
  }
  return answer(rt, host, queenRequest(rt, host, id, args), args, 'queen', id);
}
function humanGet(rt, host, id) {
  ready(rt); reconcileRequests(rt, host);
  const r = get(rt, id);
  if (!maySeeRequest(r)) fail('Unknown or unavailable Hive request.');
  return r;
}
function humanRequest(rt, host, args) {
  const r = humanGet(rt, host, args.request_id);
  expected(r, args);
  return r;
}
export async function humanAnswer(rt, host, args) {
  bounded(args.receipt, 'receipt', 80, true);
  const r = humanGet(rt, host, args.request_id);
  if (r.receipt === args.receipt && r.answer?.author === 'human' && sameAnswer(r, args) && r.answer.inputRevision === args.revision && r.answer.inputRouteRevision === args.route_revision) return r;
  return answer(rt, host, humanRequest(rt, host, args), args, 'human', null, { background: true });
}
export async function dismissRequest(rt, host, args) {
  bounded(args.receipt, 'receipt', 80, true);
  const old = humanGet(rt, host, args.request_id);
  if (old.receipt === args.receipt && old.resolution?.reason === 'dismissed') return old;
  expected(old, args, true);
  const resolved = update(rt, old.id, x => {
    x.state = 'resolved'; x.closedAt = Date.now(); x.receipt = args.receipt;
    x.resolution = { reason: 'dismissed', by: 'human', at: Date.now() };
    if (!x.answer) x.resolutionDelivery = { state: 'pending', attempts: [] };
  });
  return resolved.answer ? resolved : latest(rt, old.id, await withinGrace(rt, () => notifyResolution(rt, host, old.id), { label: `resolution notice for ${old.id}`, graceMs: humanAckGrace(rt) }));
}
export function listMine(rt, host, id, cellId) {
  caller(rt, host, id); reconcileRequests(rt, host);
  return values(rt).filter(r => r.requesterSessionId === id && (!cellId || r.cellId === cellId)).sort((a, b) => b.createdAt - a.createdAt).slice(0, HISTORY_CAP + OPEN_PER_SESSION).map(r => readable(rt, r));
}
export function readRequest(rt, host, id, args) {
  caller(rt, host, id); reconcileRequests(rt, host);
  const r = get(rt, args.request_id);
  if (r.requesterSessionId !== id && participation(rt, host, id).find(p => p.cell.id === r.cellId)?.role !== 'queen') fail('Unknown or unavailable Hive request.');
  const warnings = deliveryWarnings(r);
  return { request: readable(rt, r), ...(warnings.length ? { warnings } : {}), next_step: id === r.requesterSessionId ? requesterStep(r) : queenStep(r) };
}
export async function withdrawRequest(rt, host, id, args) {
  caller(rt, host, id);
  const r = get(rt, args.request_id);
  if (r.requesterSessionId !== id) fail('Only the original requester can withdraw its own request.', 'access');
  if (r.state === 'resolved') return r;
  const reason = bounded(args.reason, 'reason', 2000);
  return update(rt, r.id, x => { x.state = 'resolved'; x.closedAt = Date.now(); x.resolution = { reason: 'withdrawn', by: id, note: reason, at: Date.now() }; });
}
export async function retryDelivery(rt, host, args) {
  const r = humanGet(rt, host, args.request_id);
  if (r.state !== 'answered' || !r.answer || args.revision !== r.revision || args.route_revision !== r.routeRevision) fail('Review the current answered request before retrying.', 'conflict');
  if (r.delivery.state === 'delivered') return r;
  if (['uncertain', 'pending'].includes(r.delivery.state) && !args.confirm_uncertain) fail('Check receipt first; explicitly confirm retry of an uncertain delivery.', 'uncertain');
  return latest(rt, r.id, await withinGrace(rt, () => deliverAnswer(rt, host, r), { label: `answer delivery for ${r.id}` }));
}
function latest(rt, id, sent) {
  return sent.pending ? structuredClone(get(rt, id)) : sent.value;
}
const unsettledChannel = c => Boolean(c) && c.state !== 'delivered';
const unsettledRequest = r => r.state === 'open'
  || (r.state === 'answered' && r.delivery?.state !== 'delivered')
  || (r.state === 'resolved' && unsettledChannel(r.resolutionDelivery))
  || (r.state !== 'resolved' && unsettledChannel(r.subjectNotification));

export function requestContext(rt, actor, { bead_id, compact = false } = {}) {
  const all = values(rt).filter(r => r.cellId === actor.cell.id && (!bead_id || r.beadId === bead_id || rt.metadata.read().threads?.[actor.cell.id]?.[r.threadId]?.beadId === bead_id));
  const queued = actor.role === 'queen' ? all.filter(r => r.state === 'open' && (r.audience === 'queen' || needsRewrite(r))) : [];
  const changed = all.filter(r => r.state !== 'resolved' && r.subjectPin && r.subjectObservation && r.subjectObservation.revision !== r.subjectPin.revision);
  if (compact) {
    const doc = rt.metadata.read(), followUps = queenFollowUps(doc, actor.cell.id);
    const awaiting = all.filter(r => actor.role === 'queen' && answerAwaitingQueen(doc, actor.cell, r, followUps));
    const row = r => requestReceipt(rt, r, actor.sessionId, { row: true });
    const mine = all.filter(r => r.requesterSessionId === actor.sessionId);
    const keptMine = mine.filter(unsettledRequest);
    const others = all.filter(r => !queued.includes(r) && r.requesterSessionId !== actor.sessionId);
    const keptOthers = others.filter(unsettledRequest);
    return {
      my_requests: keptMine.map(row), my_requests_omitted: mine.length - keptMine.length,
      ...(actor.role === 'queen' ? {
        input_requests: queued.map(r => readable(rt, r)), input_requests_total: queued.length,
        recent_input_requests: keptOthers.map(row), recent_input_requests_omitted: others.length - keptOthers.length,
        answers_awaiting_action: awaiting.map(r => ({ request_id: r.id, title: r.title, bead_id: r.beadId, thread_id: r.threadId, answered_at: r.answer.at, ...(r.answer.optionId ? { option_id: r.answer.optionId } : {}), link: link(r) })),
        approval_subject_changes: changed.map(r => ({ request_id: r.id, bead_id: r.beadId, subject_pin: r.answer?.subjectPin || r.subjectPin, current: r.subjectObservation, notification: r.subjectNotification && channel(r.subjectNotification), text: requestSubjectText(r), link: link(r) })),
        approval_subject_changes_total: changed.length,
      } : {}),
    };
  }
  return {
    my_requests: all.filter(r => r.requesterSessionId === actor.sessionId).slice(-50).map(r => readable(rt, r)),
    ...(actor.role === 'queen' ? {
      input_requests: queued.slice(0, 50).map(r => readable(rt, r)), input_requests_total: queued.length,
      recent_input_requests: all.filter(r => !queued.includes(r)).slice(-50).map(r => readable(rt, r)),
      approval_subject_changes: changed.slice(-50).map(r => ({ request_id: r.id, bead_id: r.beadId, subject_pin: r.answer?.subjectPin || r.subjectPin, current: r.subjectObservation, notification: r.subjectNotification, text: requestSubjectText(r), link: link(r) })),
      approval_subject_changes_total: changed.length,
    } : {}),
  };
}

const storeNeedsHuman = rt => STORE_PROMPT_STATES.has(rt.beads?.status?.state);
const STORE_NOTICE = 'Hive\'s Beads store needs the human. It is shared by every hive, and the human already has one board notice for it. If this request is about the store, withdraw it now with hive_withdraw_request; Hive resumes by itself once the store is ready.';
export async function notifyStoreReady(rt, host, id) {
  const r = get(rt, id);
  if (!r.storeOutage || r.state !== 'open' || rt.beads?.status?.state !== 'ready' || r.storeReadyNotice?.attempts?.length) return r;
  const target = session(host, r.requesterSessionId);
  if (!target || target.archived) return update(rt, id, x => { x.storeReadyNotice = { state: 'failed', attempts: [], error: 'Requester unavailable.' }; });
  return send(rt, host, id, 'storeReadyNotice', r.requesterSessionId, `[Hive request ${r.id}] ${r.title}\nYou raised this while Hive's Beads store needed the human. The store is ready again and its board notice is gone. If this request was about the store, withdraw it with hive_withdraw_request; otherwise leave it open.\n${link(r)}`);
}
export async function notifyStoreReadyAll(rt, host) {
  for (const r of values(rt)) {
    if (!r.storeOutage || r.state !== 'open') continue;
    try { await notifyStoreReady(rt, host, r.id); } catch (err) { rt.log?.(`hive: store-ready notice for ${r.id} failed: ${err.message}`); }
  }
}
export async function notifyResolution(rt, host, id) {
  const r = get(rt, id);
  if (r.state !== 'resolved' || r.resolutionDelivery?.state !== 'pending' || r.resolutionDelivery.attempts.length) return r;
  if (isSystem(r)) return update(rt, id, x => { x.resolutionDelivery = { state: 'delivered', by: 'hive', attempts: [] }; });
  const target = session(host, r.requesterSessionId);
  if (!target || target.archived) return update(rt, id, x => { x.resolutionDelivery.state = 'failed'; x.resolutionDelivery.error = 'Requester unavailable; recover the resolution in Hive.'; });
  return send(rt, host, id, 'resolutionDelivery', r.requesterSessionId, `[Hive request ${r.id}: ${r.resolution.reason}] ${r.title}\nClosed without an answer; no approval was given.\n${link(r)}`);
}

function observeSubject(rt, r, revision, at) {
  const previous = r.subjectObservation;
  if (previous?.at >= at || (previous?.revision || r.subjectPin.revision) === revision) return;
  update(rt, r.id, x => {
    x.subjectObservation = { revision, at };
    delete x.subjectNotification;
  });
}

export async function observeRequestSubject(rt, host, id, args) {
  const r = get(rt, args.request_id);
  const actor = member(rt, host, id, r.cellId);
  if (id !== r.requesterSessionId && actor.role !== 'queen') fail('Only the requester or current queen may report a subject revision.', 'access');
  if (r.subjectPin?.kind !== 'document') fail('Explicit revision reports require a document subject pin. PR heads come from core observations.');
  const revision = bounded(args.revision, 'revision', 200, true);
  if (r.subjectObservation?.revision !== revision) observeSubject(rt, r, revision, Math.max(Date.now(), (r.subjectObservation?.at || 0) + 1));
  const saved = rt.metadata.read().requests?.[r.id] || r;
  await reconcileRequestSubjects(rt, host);
  return present(rt.metadata.read().requests?.[r.id] || saved);
}

async function subjectPass(rt, host) {
  if (!isCurrent(rt, host) || rt.metadata.error) return;
  for (const initial of values(rt)) {
    if (!isCurrent(rt, host)) return;
    try {
      let r = rt.metadata.read().requests?.[initial.id];
      if (!r) continue;
      const cell = rt.metadata.cell(r.cellId);
      if (!r.subjectPin || !cell?.enabled || cell.snapshot || r.state === 'resolved') continue;
      if (r.subjectPin.kind === 'pr') {
        let observed;
        try { observed = host.links?.prObservation?.(r.subjectPin.url); } catch {}
        const at = typeof observed?.fetchedAt === 'number' ? observed.fetchedAt : Date.parse(observed?.fetchedAt) || 0;
        if (observed?.url === r.subjectPin.url && !observed.lastError && at > 0 && Date.now() - at <= 180000 && at <= Date.now()
          && /^[a-f0-9]{40}$/i.test(observed.headSha || '')) {
          observeSubject(rt, r, observed.headSha.toLowerCase(), at);
          r = get(rt, r.id);
        }
      }
      const pin = r.answer?.subjectPin || r.subjectPin;
      if (!r.subjectObservation || r.subjectObservation.revision === pin.revision) continue;
      const target = queenRoute(host, cell);
      if (!target) continue;
      const episode = r.subjectObservation.revision;
      if (r.subjectNotification?.episode !== episode || r.subjectNotification?.sessionId !== target) r = update(rt, r.id, x => {
        x.subjectNotification = { episode, sessionId: target, state: 'pending', attempts: [] };
      });
      if (r.subjectNotification.state !== 'pending' || r.subjectNotification.attempts.length) continue;
      await send(rt, host, r.id, 'subjectNotification', target, `[Hive approval subject changed: ${r.id}] ${r.title}\n${requestSubjectText(r)}\nSubject: ${pin.url || pin.path}\n${link(r)}\nThe answer and its pinned subject are retained. This notice adds no approval gate. Read it with hive_read_request ${r.id} to reconcile the change.`);
    } catch (err) {
      if (!isCurrent(rt, host)) return;
      if (!rt.metadata.read().requests?.[initial.id]) continue;
      throw err;
    }
  }
}

export function reconcileRequestSubjects(rt, host = rt.host) {
  const key = runtimeKey(rt);
  const active = subjectPasses.get(key);
  if (active) { active.again = true; return active.promise; }
  const entry = { again: true };
  entry.promise = (async () => {
    while (entry.again) {
      entry.again = false;
      await subjectPass(rt, host);
    }
  })().catch(err => rt.log?.(`hive: approval subject reconciliation failed: ${err.message}`)).finally(() => subjectPasses.delete(key));
  subjectPasses.set(key, entry);
  return entry.promise;
}

export function startRequestSubjects(rt, host) {
  const reconcile = () => reconcileRequestSubjects(rt, host);
  const stop = host.events?.on('pr:observation', reconcile);
  void reconcile();
  return () => stop?.();
}

// A request Hive itself puts to the human, for a choice a map action is
// waiting on. It has no requester session: Hive acts on its answer or its
// resolution (see reorganise.js), so nothing is delivered to anyone.
export function createSystemRequest(rt, { cellId, beadId = null, threadId = null, topicTitle, title, body, options, expiresAt = null, system }) {
  ready(rt);
  const cell = rt.metadata.cell(cellId);
  if (!cell) fail('Unknown hive.');
  if (!system?.kind) fail('A system request needs a kind.');
  const cleanTitle = bounded(title, 'title', 200, true), cleanBody = bounded(body, 'body', 20000, true);
  const cleanOptions = (options || []).map(o => ({ id: o.id, label: bounded(o.label, 'option label', 80, true), ...(o.description ? { description: bounded(o.description, 'option description', 300) } : {}) }));
  if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) fail('expires_at must be a future timestamp in milliseconds.');
  const at = Date.now(), rid = newId('hreq'), mid = newId('msg');
  let r;
  rt.metadata.mutate(d => {
    d.threads[cellId] ||= {};
    const existing = threadId ? d.threads[cellId][threadId] : null;
    const tid = existing ? threadId : newId('thr');
    const bead = beadId ? rt.snapshots?.graph?.beads?.[beadId] : null;
    r = {
      id: rid, cellId, requesterSessionId: null, system: structuredClone(system), title: cleanTitle, body: cleanBody, kind: 'decision', options: cleanOptions, attachments: [],
      allowFreeText: true, blocking: false, dedupeKey: null, beadId, threadId: tid, messageId: mid, createdAt: at, updatedAt: at, expiresAt,
      state: 'open', audience: 'human', routeReason: null, warning: null, queenSessionId: null, queenGeneration: cell.queenGeneration || 0,
      routeRevision: 1, contentRevision: 1, revision: 1, answer: null, queenNotification: { state: 'delivered', by: 'hive', attempts: [] }, delivery: null,
    };
    d.requests[rid] = r;
    const t = existing || (d.threads[cellId][tid] = { id: tid, cellId, title: bounded(topicTitle || cleanTitle, 'topic title', 120, true), titleBy: 'hive', beadId, createdAt: at, createdBy: 'hive', count: 0, origin: 'request', requestId: rid });
    preservePublicSequence(d, cellId, t);
    t.hasRequests = true;
    t.count++; t.lastAt = at; t.lastMessageId = mid;
    (d.conversation[cellId] ||= []).push({ id: mid, attachments: [], cellId, author: 'session', role: 'hive', sessionId: null, requestId: rid, text: cleanTitle, at, threadId: tid, beadId, context: beadId ? { beadId, title: bead?.title || null } : null, n: t.count });
    prune(d);
  });
  rt.changed();
  return structuredClone(r);
}

// Settles an open system request from the map: answered with the choice made
// there, or resolved without one. Returns null when it was no longer open, so
// whichever of the map and the request card acts first wins.
export function settleSystemInDoc(d, id, { optionId = null, text = null, reason = null } = {}, now = Date.now()) {
  const x = d.requests?.[id];
  if (!x || !isSystem(x) || x.state !== 'open') return false;
  x.closedAt = now;
  if (optionId || text) {
    x.state = 'answered';
    x.answer = { optionId, text: text || null, author: 'human', via: 'map', sessionId: null, at: now, contentRevision: x.contentRevision, inputRevision: x.revision, inputRouteRevision: x.routeRevision };
    x.delivery = { state: 'delivered', by: 'hive', attempts: [] };
  } else {
    x.state = 'resolved';
    x.resolution = { reason: reason || 'withdrawn', by: 'hive', at: now };
    x.resolutionDelivery = { state: 'delivered', by: 'hive', attempts: [] };
  }
  x.updatedAt = now;
  x.revision++;
  return true;
}

export function settleSystemRequest(rt, id, options = {}) {
  ready(rt);
  const r = rt.metadata.read().requests?.[id];
  if (!r || !isSystem(r) || r.state !== 'open') return null;
  let out = null;
  rt.metadata.mutate(d => {
    if (!settleSystemInDoc(d, id, options)) return;
    out = structuredClone(d.requests[id]);
    prune(d);
  });
  rt.changed();
  return out;
}
