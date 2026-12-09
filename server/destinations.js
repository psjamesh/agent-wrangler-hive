import { HiveError } from './ops.js';
import { hiveLink } from '../public/deep-links.js';

// Every post to the conversation names where it goes: reply_to, thread_id or
// an explicit new_topic. A post without one is refused with candidate topics.
const CANDIDATES = 8;
const TITLE_MAX = 120;
const REASON_MAX = 500;
const DISTINCT_MAX = 8;
const THREAD_ID = /^thr_[0-9a-f]{12}$/;

export function newTopicArg(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new HiveError('new_topic needs a title and a reason.');
  const title = typeof value.title === 'string' ? value.title.trim() : '';
  const reason = typeof value.reason === 'string' ? value.reason.trim() : '';
  if (!title || title.length > TITLE_MAX) throw new HiveError(`new_topic.title must be nonempty text of at most ${TITLE_MAX} characters.`);
  if (!reason || reason.length > REASON_MAX) throw new HiveError(`new_topic.reason must say in at most ${REASON_MAX} characters why this subject needs its own topic.`);
  const raw = value.distinct_from;
  if (raw === undefined || raw === null) return { title, reason };
  const ids = Array.isArray(raw) ? raw : [raw];
  if (!ids.length || ids.length > DISTINCT_MAX || ids.some(id => typeof id !== 'string' || !THREAD_ID.test(id))) throw new HiveError(`new_topic.distinct_from must be a topic id (thr_…) or a list of at most ${DISTINCT_MAX}.`);
  return { title, reason, distinctFrom: [...new Set(ids)] };
}

export function requireSingleDestination({ replyTo, threadId, newTopic, threadTitle }) {
  if (newTopic && (replyTo || threadId)) throw new HiveError('new_topic starts a topic; it cannot be combined with reply_to or thread_id.');
  if (newTopic && threadTitle) throw new HiveError('Use new_topic.title instead of thread_title.');
}

const ancestry = (beads, beadId) => {
  const out = [];
  const seen = new Set();
  for (let id = beadId; id && beads?.[id] && !seen.has(id); id = beads[id].parentId) { seen.add(id); out.push(id); }
  return out;
};

// Topics the caller can see, best first: the cell's recorded originating
// topic, topics anchored to the cell or its parents, topics with human
// messages awaiting an answer, then the most recent. Never a choice.
export function candidateTopics(visibleDoc, cellId, { beads, beadIds = [], originThreadId = null, limit = CANDIDATES } = {}) {
  const threads = visibleDoc.threads?.[cellId] || {};
  const messages = visibleDoc.conversation?.[cellId] || [];
  const chain = new Map();
  for (const beadId of beadIds.filter(Boolean)) ancestry(beads, beadId).forEach((id, depth) => { if (!chain.has(id) || chain.get(id) > depth) chain.set(id, depth); });
  const awaiting = new Map();
  for (const m of messages) {
    if (m.author !== 'human' || !m.response?.required || m.response.answers?.length || m.response.withdrawn || m.response.closed) continue;
    if (!awaiting.has(m.threadId)) awaiting.set(m.threadId, []);
    awaiting.get(m.threadId).push(m.id);
  }
  const rank = t => t.id === originThreadId ? 0 : chain.has(t.beadId) ? 1 + chain.get(t.beadId) / 100 : awaiting.has(t.id) ? 2 : 3;
  return Object.values(threads)
    .filter(t => t && typeof t === 'object' && t.id && (t.origin !== 'schedule' || awaiting.has(t.id)))
    .sort((a, b) => rank(a) - rank(b) || (b.lastAt || 0) - (a.lastAt || 0) || (a.id < b.id ? -1 : 1))
    .slice(0, limit)
    .map(t => ({
      thread_id: t.id,
      title: t.title,
      anchor: t.beadId || null,
      link: hiveLink(cellId, t.id),
      ...(t.id === originThreadId ? { origin: true } : {}),
      ...(awaiting.has(t.id) ? { awaiting_reply: awaiting.get(t.id).slice(-5) } : {}),
    }));
}

const describe = c => `${c.thread_id} "${c.title}"${c.anchor ? ` (anchor ${c.anchor})` : ''}${c.origin ? ' [origin of this work]' : ''}${c.awaiting_reply ? ` [awaiting answer: ${c.awaiting_reply.join(', ')}]` : ''}`;

export function refuseMissingDestination(candidates) {
  const list = candidates.length ? ` Candidate topics: ${candidates.map(describe).join('; ')}.` : ' No existing topics are visible to you.';
  throw new HiveError(`No destination given. Pass reply_to to answer a message, thread_id to continue a topic, or new_topic {title, reason} for an independent subject.${list}`);
}

export function originThreadFor(doc, cellId, beadIds) {
  for (const id of beadIds) {
    const o = doc.originTopics?.[id];
    if (o?.cellId === cellId && o.threadId) return o.threadId;
  }
  return null;
}

export const sessionBeadIds = (doc, cellId, sessionId) => (doc.bindings?.[cellId] || []).filter(b => b.active && b.sessionId === sessionId && b.beadId).map(b => b.beadId);

// Near-duplicate new topics. A title is compared with the visible topics a
// subject could already live in: those anchored to the cell, its ancestors,
// any cell in its cluster, or no cell. A topic counts as open while its anchor
// cell is not closed. Titles are short, so the measure is Jaccard similarity
// of content words (hyphens split words, stopwords dropped, plural s trimmed), at least 0.65 with
// two or more shared words, or the same words outright.
const TITLE_SIMILARITY = 0.65;
const TITLE_MIN_SHARED = 2;
const STOPWORDS = new Set('a an and are as at be but by can do does for from has have how i if in into is it its me my no not of on or our should so that the their them then there these this to us was we what when where which who why will with you your'.split(' '));
export function titleWords(title) {
  const words = String(title || '').toLowerCase().replace(/…/g, ' ').match(/[\p{L}\p{N}_#]+/gu) || [];
  return new Set(words.filter(w => !STOPWORDS.has(w)).map(w => w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}

export function titleSimilarity(a, b) {
  const x = titleWords(a), y = titleWords(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  if (shared === x.size && shared === y.size) return 1;
  return shared < TITLE_MIN_SHARED ? 0 : shared / (x.size + y.size - shared);
}

const clusterOf = (beads, id) => ancestry(beads, id).find(b => beads[b]?.kind === 'workstream') || null;

export function duplicateTopics(visibleDoc, cellId, title, { beads = {}, beadIds = [] } = {}) {
  const ids = beadIds.filter(Boolean);
  const chain = new Set(ids.flatMap(id => ancestry(beads, id)));
  const clusters = new Set(ids.map(id => clusterOf(beads, id)).filter(Boolean));
  const near = anchor => !anchor || chain.has(anchor) || (clusters.size > 0 && clusters.has(clusterOf(beads, anchor)));
  return Object.values(visibleDoc.threads?.[cellId] || {})
    .filter(t => t && typeof t === 'object' && t.id && t.title && t.origin !== 'schedule' && beads[t.beadId]?.status !== 'closed' && near(t.beadId))
    .map(t => ({ t, score: titleSimilarity(title, t.title) }))
    .filter(x => x.score >= TITLE_SIMILARITY)
    .sort((a, b) => b.score - a.score || (b.t.lastAt || 0) - (a.t.lastAt || 0) || (a.t.id < b.t.id ? -1 : 1))
    .map(({ t }) => ({ thread_id: t.id, title: t.title, anchor: t.beadId || null }));
}

// A refusal names at most DISTINCT_MAX matches, best first. distinct_from
// overrides it by naming every listed match; matches beyond the list never
// block, so the override stays possible however many topics match.
export function refuseDuplicateTopic(visibleDoc, cellId, newTopic, context) {
  if (!newTopic) return;
  const known = new Set(Object.keys(visibleDoc.threads?.[cellId] || {}));
  const unknown = (newTopic.distinctFrom || []).filter(id => !known.has(id));
  if (unknown.length) throw new HiveError(`new_topic.distinct_from names unknown topics: ${unknown.join(', ')}.`);
  const named = new Set(newTopic.distinctFrom || []);
  const listed = duplicateTopics(visibleDoc, cellId, newTopic.title, context).slice(0, DISTINCT_MAX);
  if (!listed.length || (named.size && listed.every(m => named.has(m.thread_id)))) return;
  const list = listed.map(m => `${m.thread_id} "${m.title}"${m.anchor ? ` (anchor ${m.anchor})` : ''}`).join('; ');
  throw new HiveError(`new_topic "${newTopic.title}" looks like an open topic: ${list}. Pass thread_id to continue ${listed.length === 1 ? 'it' : 'the matching topic'} instead. If this really is a different subject, retry with new_topic.distinct_from set to ${listed.length === 1 ? 'that thread_id' : 'every thread_id listed here'} and a reason saying how it differs.`, 'duplicate-topic');
}
