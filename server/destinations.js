import { HiveError } from './ops.js';
import { hiveLink } from '../public/deep-links.js';

// Every post to the conversation names where it goes: reply_to, thread_id or
// an explicit new_topic. Phase 1 ('warn') still accepts a post without one and
// lists candidate topics; 'require' refuses it. A hive opts in through
// cell.threadDestinations; the default switches to 'require' in a later release.
export const DESTINATION_DEFAULT = 'warn';
export const DESTINATION_MODES = ['warn', 'require'];
const CANDIDATES = 8;
const TITLE_MAX = 120;
const REASON_MAX = 500;

export const destinationMode = cell => DESTINATION_MODES.includes(cell?.threadDestinations) ? cell.threadDestinations : DESTINATION_DEFAULT;

export function newTopicArg(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new HiveError('new_topic needs a title and a reason.');
  const title = typeof value.title === 'string' ? value.title.trim() : '';
  const reason = typeof value.reason === 'string' ? value.reason.trim() : '';
  if (!title || title.length > TITLE_MAX) throw new HiveError(`new_topic.title must be nonempty text of at most ${TITLE_MAX} characters.`);
  if (!reason || reason.length > REASON_MAX) throw new HiveError(`new_topic.reason must say in at most ${REASON_MAX} characters why this subject needs its own topic.`);
  return { title, reason };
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
    if (m.author !== 'human' || !m.response?.required || m.response.answers?.length || m.response.withdrawn) continue;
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

export function missingDestination(mode, candidates, { started }) {
  const list = candidates.length ? ` Candidate topics: ${candidates.map(describe).join('; ')}.` : ' No existing topics are visible to you.';
  const ask = 'Pass reply_to to answer a message, thread_id to continue a topic, or new_topic {title, reason} for an independent subject.';
  if (mode === 'require') throw new HiveError(`No destination given. ${ask}${list}`);
  return `No destination given. ${ask} ${started} A later release refuses posts without a destination.${list}`;
}

export function originThreadFor(doc, cellId, beadIds) {
  for (const id of beadIds) {
    const o = doc.originTopics?.[id];
    if (o?.cellId === cellId && o.threadId) return o.threadId;
  }
  return null;
}

export const sessionBeadIds = (doc, cellId, sessionId) => (doc.bindings?.[cellId] || []).filter(b => b.active && b.sessionId === sessionId && b.beadId).map(b => b.beadId);
