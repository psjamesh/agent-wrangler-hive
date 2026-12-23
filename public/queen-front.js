// Queen model policy: queens run on an approved model family at medium or
// high effort. Entries match model ids by family name, so new versions of an
// approved family match without editing the list.

export const QUEEN_MODELS_SETTING = 'queenModels';
export const DEFAULT_QUEEN_MODELS = Object.freeze(['opus', 'sol']);
export const PREMIUM_QUEEN_MODELS = Object.freeze(['fable', 'astra']);
export const QUEEN_EFFORTS = Object.freeze(['medium', 'high']);

const tokens = (text) => String(text ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// The approved list from the saved setting: names separated by commas or new
// lines. A blank or missing setting is the default list.
export function queenModelList(setting) {
  const raw = Array.isArray(setting) ? setting : typeof setting === 'string' ? setting.split(/[,\n]/) : [];
  const list = [...new Set(raw.map((s) => String(s ?? '').trim().toLowerCase()).filter((s) => tokens(s).length))];
  return list.length ? list : [...DEFAULT_QUEEN_MODELS];
}

// Whether a model id belongs to a listed family: every word of the entry
// appears in the id, in order and next to each other, ignoring case and
// punctuation. "opus" matches claude-opus-5-5 but not opusplan.
export function modelMatches(id, list) {
  const have = tokens(id);
  return (list || []).some((entry) => {
    const want = tokens(entry);
    if (!want.length) return false;
    for (let i = 0; i + want.length <= have.length; i += 1) {
      if (want.every((w, j) => have[i + j] === w)) return true;
    }
    return false;
  });
}

const agentEntry = (agents, agentId) => (Array.isArray(agents) ? agents : []).find((a) => a.id === agentId) || null;

function modelEfforts(agent, model) {
  return (model?.efforts ?? agent?.efforts ?? []).map((e) => (typeof e === 'string' ? e : e.value));
}

// The model a queen of this agent defaults to: the agent's first catalog
// model for the earliest approved entry it offers, at medium effort when it
// offers it.
export function queenDefault(list, agents, agentId) {
  const agent = agentEntry(agents, agentId);
  const models = agent?.models || [];
  let model = null;
  for (const entry of queenModelList(list)) {
    model = models.find((m) => modelMatches(m.value, [entry]) || modelMatches(m.resolved, [entry]));
    if (model) break;
  }
  if (!model) return null;
  const efforts = modelEfforts(agent, model);
  return { model: model.value, effort: QUEEN_EFFORTS.find((e) => efforts.includes(e)) || '' };
}

// Fills a missing model with the default, and a missing effort with the
// default's when the model is the default's. A chosen model is kept.
export function withQueenDefault(list, agents, agentId, { model, effort } = {}) {
  const chosenModel = typeof model === 'string' ? model.trim() : '';
  const chosenEffort = typeof effort === 'string' ? effort.trim() : '';
  const def = queenDefault(list, agents, agentId);
  if (!def) return { model: chosenModel, effort: chosenEffort };
  const finalModel = chosenModel || def.model;
  return { model: finalModel, effort: chosenEffort || (finalModel === def.model ? def.effort : '') };
}

const text = (v) => (typeof v === 'string' ? v.trim() : '');

// The ids a queen's model goes by: the model observed in its transcript when
// there is one, else its launch model and what the catalog resolves it to.
function sessionModel(session, agent) {
  const models = agent?.models || [];
  const observed = text(session.currentModel);
  if (observed && observed !== '<synthetic>') {
    const ids = [observed, observed.replace(/-\d{8}$/, '')];
    const entry = models.find((m) => ids.includes(m.resolved) || ids.includes(m.value));
    return { ids: [observed], shown: observed, entry };
  }
  const recorded = text(session.model);
  const entry = recorded ? models.find((m) => m.value === recorded) : null;
  const resolved = text(entry?.resolved);
  const isDefault = recorded.toLowerCase() === 'default';
  if (!recorded || (isDefault && !resolved)) return { ids: [], shown: '', entry: null };
  return { ids: [isDefault ? '' : recorded, resolved].filter(Boolean), shown: resolved || recorded, entry };
}

// How a queen's model rates: recommended, premium or not-recommended, with a
// sentence saying why. Null only without a session.
export function queenRating(session, agents, list) {
  if (!session) return null;
  const approved = queenModelList(list);
  const agent = agentEntry(agents, session.agent || 'claude');
  const { ids, shown, entry } = sessionModel(session, agent);
  const advice = `Queens should run an approved model (${approved.join(', ')}) at medium or high effort.`;
  if (!ids.length) {
    return { state: 'not-recommended', reason: 'unknown-model', marker: 'not recommended', text: `This queen is not recommended, because Hive can't tell which model it is running. ${advice}` };
  }
  const effort = text(session.effort) || text(entry?.autoEffort);
  const setting = `${shown}${effort ? ` at ${effort} effort` : ''}`;
  const isApproved = ids.some((id) => modelMatches(id, approved));
  if (isApproved && QUEEN_EFFORTS.includes(effort)) {
    return { state: 'recommended', reason: '', marker: 'recommended', text: `This queen runs ${setting}: recommended.`, model: shown, effort };
  }
  if (ids.some((id) => modelMatches(id, PREMIUM_QUEEN_MODELS))) {
    return { state: 'premium', reason: '', marker: 'premium', text: `This queen runs ${setting}, a premium model for exceptional work only. ${advice}`, model: shown, effort };
  }
  const notRecommended = (reason, why) => ({ state: 'not-recommended', reason, marker: 'not recommended', text: `This queen runs ${setting}: not recommended, because ${why}. ${advice}`, model: shown, effort });
  if (!isApproved) return notRecommended('not-approved', `${shown} is not on the approved queen models list`);
  if (!effort) return notRecommended('unknown-effort', 'Hive can\'t tell which effort it was launched at');
  return notRecommended('effort', `it was launched at ${effort} effort`);
}
