// Queen model policy from the host's measured model front. No model names
// are stored: an agent's ratings are the front rows the host measures for it,
// Terra excluded.

// How far below the agent's best measured quality a queen may run before it
// is flagged, in Wrangler-bench points. 25 keeps the strongest model family at
// medium effort unflagged while flagging the smaller families; the PR that
// introduced it gives the figures.
export const QUEEN_QUALITY_MARGIN = 25;

// The least quality a queen default may have, and below which a rated queen
// is flagged. It matches Hive's Balanced reviewer floor.
export const QUEEN_MIN_QUALITY = 55;

const TERRA = /terra/i;

export const isTerra = (text) => TERRA.test(text || '');

const agentEntry = (agents, agentId) => (Array.isArray(agents) ? agents : []).find((a) => a.id === agentId) || null;

function modelEfforts(agent, model) {
  return model?.efforts ?? (agent?.efforts || []).map((e) => (typeof e === 'string' ? e : e.value));
}

// An agent's measured settings, or null when the host gave none.
export function agentRatings(ratings, agentId) {
  const rows = ratings?.agents?.[agentId];
  return Array.isArray(rows) ? rows.filter((r) => r && Number.isFinite(r.quality) && !isTerra(r.model)) : null;
}

export function bestRating(rows) {
  return [...(rows || [])].sort((a, b) => b.quality - a.quality || a.usd - b.usd || a.minutes - b.minutes)[0] || null;
}

// The quality a queen needs not to be flagged, given its agent's best.
export function queenBar(best) {
  return Math.max(best.quality - QUEEN_QUALITY_MARGIN, QUEEN_MIN_QUALITY);
}

// The setting a queen of this agent defaults to: the cheapest measured
// setting the catalog offers that would not be flagged.
export function queenDefault(ratings, agents, agentId) {
  const rows = agentRatings(ratings, agentId);
  const best = bestRating(rows);
  if (!best) return null;
  const agent = agentEntry(agents, agentId);
  const offered = (r) => {
    const model = agent?.models?.find((m) => m.value === r.model);
    if (!model || isTerra(model.resolved)) return false;
    const efforts = modelEfforts(agent, model);
    return efforts.length ? efforts.includes(r.effort) : !r.effort;
  };
  const pick = rows.filter((r) => r.quality >= queenBar(best) && offered(r))
    .sort((a, b) => a.usd - b.usd || b.quality - a.quality || a.minutes - b.minutes)[0];
  return pick ? { model: pick.model, effort: pick.effort || '', quality: pick.quality } : null;
}

// Fills a missing model with the default, and a missing effort with the
// default's when the model is the default's. A chosen model is kept.
export function withQueenDefault(ratings, agents, agentId, { model, effort } = {}) {
  const chosenModel = typeof model === 'string' ? model.trim() : '';
  const chosenEffort = typeof effort === 'string' ? effort.trim() : '';
  const def = queenDefault(ratings, agents, agentId);
  if (!def) return { model: chosenModel, effort: chosenEffort };
  const finalModel = chosenModel || def.model;
  return { model: finalModel, effort: chosenEffort || (finalModel === def.model ? def.effort : '') };
}

// The catalog value a queen runs: the observed full id, with or without a
// trailing date stamp, mapped through the catalog (the launch value first
// when it resolves to it), else the launch value.
function sessionSetting(session, agent) {
  const recorded = typeof session.model === 'string' && session.model.trim() && session.model.trim().toLowerCase() !== 'default' ? session.model.trim() : '';
  const observed = typeof session.currentModel === 'string' ? session.currentModel.trim() : '';
  const models = agent?.models || [];
  let model = recorded;
  if (observed) {
    const ids = [observed, observed.replace(/-\d{8}$/, '')];
    const same = models.find((m) => m.value === recorded && ids.includes(m.resolved));
    model = same ? same.value : models.find((m) => ids.includes(m.resolved) || ids.includes(m.value))?.value || '';
  }
  const entry = models.find((m) => m.value === model);
  const effort = (typeof session.effort === 'string' && session.effort.trim()) || entry?.autoEffort || '';
  return { model, effort, shown: observed || recorded };
}

// How a queen's setting rates against its agent's best. `state` is strong,
// weak, unrated or unknown; null when the host measures nothing for the agent.
export function queenRating(session, ratings, agents) {
  if (!session) return null;
  const agentId = session.agent || 'claude';
  const rows = agentRatings(ratings, agentId);
  const best = bestRating(rows);
  if (!best) return null;
  const label = agentEntry(agents, agentId)?.label || agentId;
  const bar = queenBar(best);
  const advice = `Queens should run on a strong setting: ${label}'s best measured is ${best.quality} (Wrangler-bench).`;
  const { model, effort, shown } = sessionSetting(session, agentEntry(agents, agentId));
  if (!shown) return { state: 'unknown', best: best.quality, marker: 'model unknown', text: `This queen's model is unknown (launched on Default). ${advice}` };
  const own = rows.filter((r) => r.model === model);
  const exact = own.find((r) => (r.effort || '') === effort);
  const ceiling = own.length ? Math.max(...own.map((r) => r.quality)) : null;
  const quality = exact ? exact.quality : null;
  const setting = `${shown}${effort ? ` at ${effort} effort` : ''}`;
  if (quality !== null && quality >= bar) return { state: 'strong', quality, best: best.quality, marker: '', text: '' };
  const weak = (q, prefix) => {
    const against = q < QUEEN_MIN_QUALITY && best.quality - q <= QUEEN_QUALITY_MARGIN ? `below the queen minimum of ${QUEEN_MIN_QUALITY}` : `against ${best.quality}`;
    return { state: 'weak', quality: q, best: best.quality, marker: `rated ${prefix}${q} ${against.startsWith('below') ? `< ${QUEEN_MIN_QUALITY}` : `vs ${best.quality}`}`, text: `This queen runs ${setting}, rated ${prefix}${q} ${against}. ${advice}` };
  };
  if (quality !== null) return weak(quality, '');
  if (ceiling !== null && ceiling < bar) return { ...weak(ceiling, 'at most '), atMost: true };
  return { state: 'unrated', best: best.quality, marker: 'not rated', text: `This queen runs ${setting}, which the host has not rated.` };
}
