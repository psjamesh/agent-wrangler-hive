// The strong model a queen should run on, per agent. `model` is the full id;
// a launch uses whichever catalog model offers it (Claude's `opus` alias
// resolves to claude-opus-5-5). `rank` orders an id against the tier: a
// newer or stronger family is never flagged. Agents absent here have no tier.
export const QUEEN_TIERS = {
  claude: { model: 'claude-opus-5-5', effort: 'high', rank: (id) => familyRank(/^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2})(?!\d))?/.exec(id), 1, 2, 3, ['haiku', 'sonnet', 'opus', 'fable']) },
  codex: { model: 'gpt-6.1-sol', effort: 'high', rank: (id) => familyRank(/^gpt-(\d+)(?:\.(\d+))?-([a-z]+)/.exec(id), 3, 1, 2, ['luna', 'terra', 'sol', 'astra']) },
};

function familyRank(m, family, major, minor, families) {
  const f = m ? families.indexOf(m[family]) : -1;
  return f < 0 ? null : [f, Number(m[major]), Number(m[minor] || 0)];
}

function atLeast(a, b) {
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

export function queenTier(agentId) {
  return Object.hasOwn(QUEEN_TIERS, agentId || '') ? QUEEN_TIERS[agentId] : null;
}

const agentEntry = (agents, agentId) => (Array.isArray(agents) ? agents : []).find((a) => a.id === agentId) || null;

const modelEfforts = (agent, model) => model?.efforts ?? (agent?.efforts || []).map((e) => (typeof e === 'string' ? e : e.value));

// The catalog model and effort a queen of this agent defaults to, or null
// when the agent has no tier or the host does not offer its model.
export function queenTierLaunch(agents, agentId) {
  const tier = queenTier(agentId);
  const agent = agentEntry(agents, agentId);
  if (!tier || !agent) return null;
  const models = agent.models || [];
  const model = models.find((m) => m.value === tier.model) || models.find((m) => m.resolved === tier.model);
  if (!model) return null;
  return { model: model.value, effort: modelEfforts(agent, model).includes(tier.effort) ? tier.effort : '' };
}

// Fills a missing model with the tier, and a missing effort with the tier's
// when the model is the tier's. Anything chosen is kept, including a weaker
// model.
export function withQueenTier(agents, agentId, { model, effort } = {}) {
  const tier = queenTierLaunch(agents, agentId);
  const chosenModel = typeof model === 'string' ? model.trim() : '';
  const chosenEffort = typeof effort === 'string' ? effort.trim() : '';
  if (!tier) return { model: chosenModel, effort: chosenEffort };
  const finalModel = chosenModel || tier.model;
  return { model: finalModel, effort: chosenEffort || (finalModel === tier.model ? tier.effort : '') };
}

// What a queen session runs on, judged against its agent's tier: the
// observed model first, then the recorded launch model through the catalog.
// `state` is strong, weak, unranked, unknown, or null when the agent has no
// tier.
export function queenModelStatus(session, agents) {
  if (!session) return null;
  const agentId = session.agent || 'claude';
  const tier = queenTier(agentId);
  if (!tier) return null;
  const recorded = typeof session.model === 'string' && session.model.trim() && session.model.trim().toLowerCase() !== 'default' ? session.model.trim() : '';
  const catalog = agentEntry(agents, agentId)?.models?.find((m) => m.value === recorded);
  const observed = typeof session.currentModel === 'string' && session.currentModel.trim() ? session.currentModel.trim() : '';
  const model = observed || (catalog ? catalog.resolved || '' : recorded);
  const shown = model || recorded;
  const expected = `Queens should be on a strong model: ${tier.model} at ${tier.effort} effort.`;
  if (!shown) return { state: 'unknown', model: '', tier, text: `This queen's model is unknown (launched on Default). ${expected}` };
  const rank = model ? tier.rank(model) : null;
  if (!rank && !observed && !Array.isArray(agents)) return null;
  const floor = tier.rank(tier.model);
  if (rank && atLeast(rank, floor)) return { state: 'strong', model, tier, text: '' };
  if (!rank) return { state: 'unranked', model: shown, tier, text: `This queen is on ${shown}, which Hive cannot rank against the strong tier. ${expected}` };
  return { state: 'weak', model: shown, tier, text: `This queen is on ${shown}. ${expected}` };
}
