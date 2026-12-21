import { hiveLink, openHiveLink } from './deep-links.js';
import { requestHiveTitle } from './model.js';
import { withHiveName } from './request-state.js';

export const TIMEOUT_TEXT = 'No reply from the server yet. The action may still complete; check before repeating it.';

const ACTIONS = {
  'hive-send': ['Sending your message', 'Your message was sent'],
  'hive-deliver': ['Sending your message to the queen', 'Your message was sent to the queen'],
  'hive-ack': ['Saving your reaction', 'Your reaction was saved'],
  'hive-withdraw': ['Withdrawing your message', 'Your message was withdrawn'],
  'hive-thread-rename': ['Renaming the topic', 'The topic was renamed'],
  'hive-request-answer': ['Saving your answer', 'Your answer was saved'],
  'hive-request-dismiss': ['Dismissing the request', 'The request was dismissed'],
  'hive-request-retry': ['Retrying the answer delivery', 'The answer delivery was retried'],
  'hive-bead-rename': ['Renaming the cell', 'The cell was renamed'],
  'hive-bead-reparent': ['Moving the cell', 'The cell was moved'],
  'hive-bead-release': ['Releasing the cell', 'The cell was released'],
  'hive-bead-pickup': ['Changing the cell\'s pickup', 'The cell\'s pickup was changed'],
  'hive-bead-proposed': ['Changing whether the cell is proposed', 'The cell was updated'],
  'hive-bead-suggest-completion': ['Suggesting the cell is done', 'Your suggestion was sent'],
  'hive-cell-create': ['Creating the hive', 'The hive was created'],
  'hive-cell-rename': ['Renaming the hive', 'The hive was renamed'],
  'hive-cell-goal': ['Saving the hive goal', 'The hive goal was saved'],
  'hive-cell-instructions': ['Saving the queen instructions', 'The queen instructions were saved'],
  'hive-cell-enable': ['Turning the hive on', 'The hive is on'],
  'hive-cell-disable': ['Turning the hive off', 'The hive is off'],
  'hive-cell-retire': ['Retiring the hive', 'The hive was retired'],
  'hive-cell-reopen': ['Reopening the hive', 'The hive was reopened'],
  'hive-queen-launch': ['Launching the queen', 'The queen was launched'],
  'hive-queen-brief': ['Briefing the queen', 'The queen was briefed'],
  'hive-ws-complete': ['Completing the cluster', 'The cluster was completed'],
  'hive-ws-archive': ['Archiving the cluster', 'The cluster was archived'],
  'hive-ws-reopen': ['Reopening the cluster', 'The cluster was reopened'],
  'hive-reorg-start': ['Asking for reorganisation proposals', 'Proposals are being drafted'],
  'hive-reorg-revise': ['Asking for revised proposals', 'Revised proposals are being drafted'],
  'hive-reorg-cancel': ['Keeping the original', 'The cluster was left as it was'],
  'hive-reorg-apply': ['Reorganising the cluster', 'The cluster was reorganised'],
  'hive-routine': ['Saving the schedule', 'The schedule was saved'],
  'hive-worker-profile': ['Saving the worker settings', 'The worker settings were saved'],
};

export function pendingLabel(action) {
  const words = ACTIONS[action];
  return words ? { doing: words[0], done: words[1] } : null;
}

// The board graph keeps requests that need the human in full and every
// other request as its marks.
function findRequest(hive, id) {
  for (const cell of Object.values(hive?.cells || {})) if (cell.requests?.[id] || cell.requestMarks?.[id]) return cell.requests?.[id] || cell.requestMarks[id];
  return null;
}


export function pendingLink(ids = {}, hive = null) {
  const cellId = ids.cellId || null;
  const requestId = ids.request_id || ids['request.request_id'];
  if (requestId) {
    const r = findRequest(hive, requestId);
    if (r) return { href: hiveLink(r.cellId, r.threadId, r.messageId), label: 'Open request' };
  }
  if (!cellId) return null;
  if (ids.threadId) return { href: hiveLink(cellId, ids.threadId), label: 'Open topic' };
  const message = ids.messageId && hive?.cells?.[cellId]?.messages?.find(m => m.id === ids.messageId);
  if (message?.threadId) return { href: hiveLink(cellId, message.threadId, message.id), label: 'Open message' };
  if (ids.beadId) return { href: hiveLink(cellId, null, null, { beadId: ids.beadId }), label: 'Open cell' };
  return { href: hiveLink(cellId), label: 'Open hive' };
}

const REQUEST_ACTIONS = new Set(['hive-request-answer', 'hive-request-dismiss', 'hive-request-retry']);
// Actions whose success shows where the human acted: the request card or the
// topic. Withdrawing their still-open pending card is confirmation enough.
const SHOWN_IN_PLACE = new Set([...REQUEST_ACTIONS, 'hive-send']);

// What the graph shows once a request action has happened: an answer or
// dismissal closes the request, and a retry starts a new delivery attempt or
// settles one that had already started when the card appeared.
function requestMark(r) {
  return r ? `${r.state}:${r.delivery?.attempts?.at(-1)?.id || ''}:${r.delivery?.state || ''}` : null;
}

// A Hive action the server has not answered within the client's wait gets
// one card that names it and links to where its result shows. The card is
// withdrawn when the late reply arrives, or when the graph already shows a
// request action done. The outcome is then shown once: as a toast, except
// for a success shown in place whose card was still open.
export function createPendingActions(getApi, { toast, getHive = () => null, getGraph = () => null, open = href => openHiveLink(globalThis.window, href) } = {}) {
  const cards = new Map();
  const cardId = requestId => `pending:${requestId}`;
  return {
    timedOut(requestId, metadata) {
      const words = pendingLabel(metadata?.action);
      if (!words) return false;
      const api = getApi();
      const link = pendingLink(metadata.ids, getHive());
      const title = `${words.doing} is taking longer than usual`;
      const requestRef = REQUEST_ACTIONS.has(metadata.action) ? metadata.ids?.request_id || null : null;
      const hiveName = requestRef ? requestHiveTitle(getGraph(), findRequest(getHive(), requestRef), getHive()) : null;
      const message = `Hive has not replied yet. It may still finish, so check${link ? ' it' : ''} before trying again. This closes when Hive replies.`;
      const body = hiveName ? withHiveName(hiveName, message, 400) : message;
      const entry = { action: metadata.action, words, link, card: false, request: requestRef ? { id: requestRef, action: metadata.action, mark: requestMark(findRequest(getHive(), requestRef)) } : null };
      if (typeof api?.ui?.notify === 'function') {
        try {
          entry.card = true;
          Promise.resolve(api.ui.notify({ id: cardId(requestId), title, body, actions: link ? [{ id: 'open', label: link.label, primary: true }] : [] })).then(action => {
            if (cards.get(requestId) === entry) entry.card = false;
            if (action === 'open' && link) open(link.href);
          }).catch(() => {});
        } catch {
          entry.card = false;
        }
      }
      if (!entry.card && !toast(`${title}. ${message}`, { severity: 'warning', ...(link ? { actions: [{ label: link.label, onClick: () => open(link.href) }] } : {}) })) return false;
      cards.set(requestId, entry);
      return true;
    },
    observe(hive) {
      for (const [requestId, entry] of cards) {
        if (!entry.request) continue;
        const r = findRequest(hive, entry.request.id);
        if (!r) continue;
        const { action, mark } = entry.request;
        const done = action === 'hive-request-answer' ? r.state !== 'open' && r.answer?.author === 'human'
          : action === 'hive-request-dismiss' ? r.resolution?.reason === 'dismissed'
            : requestMark(r) !== mark;
        if (done) this.settled(requestId, { ok: true });
      }
    },
    settled(requestId, frame) {
      const entry = cards.get(requestId);
      if (!entry) return false;
      cards.delete(requestId);
      const inPlace = entry.card && SHOWN_IN_PLACE.has(entry.action);
      if (entry.card) getApi()?.ui?.withdraw?.(cardId(requestId));
      const actions = entry.link ? [{ label: entry.link.label, onClick: () => open(entry.link.href) }] : undefined;
      if (frame?.ok && frame.delivery?.state === 'failed') toast(`Saved, but not delivered: ${String(frame.delivery.error || 'delivery failed').replace(/\.$/, '')}.`, { severity: 'error', ...(actions ? { actions } : {}) });
      else if (frame?.ok && frame.ackSettled === false) toast('Sent. The message you replied to changed since you saw it, so it was not marked answered.', { severity: 'warning', ...(actions ? { actions } : {}) });
      else if (frame?.ok) { if (!inPlace) toast(`${entry.words.done}.`, { severity: 'success', ...(actions ? { actions } : {}) }); }
      else toast(`${entry.words.doing} failed: ${frame?.error || 'The action failed.'}`, { severity: 'error', ...(actions ? { actions } : {}) });
      return true;
    },
    dispose() {
      const api = getApi();
      for (const [requestId, entry] of cards) if (entry.card) api?.ui?.withdraw?.(cardId(requestId));
      cards.clear();
    },
  };
}
