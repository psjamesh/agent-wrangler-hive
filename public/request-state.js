export const isHumanRequest = r => Boolean(r && (r.audience === 'human' || (r.audience === 'route-repair' && (r.forwarded || r.routeReason === 'no-queen'))));

const deliveryRepair = r => r.state === 'answered' && ['failed', 'uncertain'].includes(r.delivery?.state);

export function needsHuman(r) {
  return isHumanRequest(r) && (r.state === 'open' || deliveryRepair(r));
}

export function awaitingPickup(r) {
  return isHumanRequest(r) && r.state === 'answered' && !['delivered', 'failed', 'uncertain'].includes(r.delivery?.state);
}

export const unsettledForHuman = r => needsHuman(r) || awaitingPickup(r);

export function pickupTooltip(requests, queenOf) {
  const list = [...requests];
  const fromQueen = list.filter(r => r.requesterSessionId && [r.queenSessionId, queenOf(r)].includes(r.requesterSessionId)).length;
  const who = fromQueen === list.length ? 'the queen' : fromQueen ? 'the queen or the session that asked' : 'the session that asked';
  return `${list.length} answered: waiting for ${who} to pick up`;
}

export function requestSubjectText(r) {
  const pin = r.answer?.subjectPin || r.subjectPin;
  if (!pin) return '';
  const prefix = r.answer ? r.answer.author === 'human' ? 'Human answer was for' : 'Queen answer was for' : 'Requested version';
  const current = r.subjectObservation?.revision;
  return `${prefix} ${pin.revision}${current && current !== pin.revision ? `, now ${current}` : ''}`;
}

export const hasRewrite = f => Boolean(f?.title || f?.body || f?.questions?.length);
export const isRecommended = label => /\(recommended\)/i.test(label || '');
export const recommendedLabel = label => (label || '').replace(/\s*\(recommended\)\s*/i, ' ').trim();
export const questionCount = r => r?.questions?.length ? `${r.questions.length} questions` : '';

export function requestDisplay(r) {
  const rewritten = hasRewrite(r.forwarded) && r.forwarded.contentRevision === r.contentRevision;
  const out = { title: rewritten ? r.forwarded.title || r.title : r.title, body: rewritten ? r.forwarded.body || r.body : r.body, rewritten };
  if (r.questions?.length) out.questions = r.questions.map(q => {
    const w = rewritten ? r.forwarded.questions?.find(x => x.id === q.id) : null;
    return { ...q, title: w?.title || q.title, body: w?.body || q.body, rewritten: Boolean(w) };
  });
  return out;
}

export function notificationExcerpt(value, limit) {
  const text = String(value || '')
    .replace(/^\s*(`{3,}|~{3,}).*$/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:(?:#{1,6}\s+|>\s*|[-+*]\s+|\d+[.)]\s+)\s*)+/gm, '')
    .replace(/(`+|\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/(^|[\s(])([*_])(.+?)\2(?=$|[\s.,!?;)])/g, '$1$3')
    .replace(/\s+/g, ' ').trim();
  const characters = Array.from(text);
  if (characters.length <= limit) return text;
  const words = text.split(' '), excerpt = [];
  let length = 0;
  for (const word of words) {
    const next = length + (excerpt.length ? 1 : 0) + Array.from(word).length;
    if (next > limit - 1) break;
    excerpt.push(word);
    length = next;
  }
  return `${excerpt.length ? excerpt.join(' ') : characters.slice(0, limit - 1).join('')}…`;
}

export function withHiveName(hive, text, limit) {
  const name = notificationExcerpt(hive, 40);
  if (!name) return notificationExcerpt(text, limit);
  const prefix = `${name} · `;
  return `${prefix}${notificationExcerpt(text, Math.max(20, limit - Array.from(prefix).length))}`;
}
