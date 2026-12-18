export function testAgents() {
  return [
    { id: 'claude', available: true, efforts: [{ value: 'medium' }, { value: 'high' }], models: [{ value: 'opus', default: true, resolved: 'claude-opus-fixed' }, { value: 'sonnet', resolved: 'claude-sonnet-fixed' }] },
    { id: 'codex', available: true, efforts: [{ value: 'medium' }, { value: 'high' }], models: [{ value: 'gpt-6.1-sol', default: true, resolved: 'gpt-6.1-sol' }, { value: 'weak', resolved: 'weak' }] },
  ];
}

const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];

export const queenAgents = () => [
  { id: 'claude', label: 'Claude', available: true, efforts: efforts.map((value) => ({ value })), models: [
    { value: 'fable', resolved: 'claude-fable-5-2', efforts, autoEffort: 'high' },
    { value: 'opus', resolved: 'claude-opus-5-5', efforts, autoEffort: 'high' },
    { value: 'opusplan', resolved: null, efforts },
    { value: 'sonnet', resolved: 'claude-sonnet-5-5', efforts, autoEffort: 'medium' },
    { value: 'haiku', resolved: 'claude-haiku-5-5', efforts },
  ] },
  { id: 'codex', label: 'Codex', available: true, efforts: efforts.map((value) => ({ value })), models: [
    { value: 'gpt-6.1-sol', resolved: 'gpt-6.1-sol', efforts },
    { value: 'gpt-6-luna', resolved: 'gpt-6-luna', efforts },
    { value: 'gpt-6.1-terra', resolved: 'gpt-6.1-terra', efforts },
  ] },
  { id: 'gemini', label: 'Gemini', available: true, efforts: [], models: [{ value: 'gemini-pro', resolved: 'gemini-pro' }] },
];

const row = (agent, model, effort, quality, usd) => ({ agent, model, effort, quality, usd, minutes: 30, onCurve: true });

export const queenFrontRows = () => [
  row('claude', 'haiku', 'high', 24, 0.25),
  row('claude', 'sonnet', 'medium', 28, 1.05),
  row('claude', 'sonnet', 'high', 42, 2.27),
  row('claude', 'opus', 'low', 37, 1.58),
  row('claude', 'opus', 'medium', 55, 3.6),
  row('claude', 'opus', 'high', 62, 4.76),
  row('claude', 'opus', 'xhigh', 71, 9.01),
  row('claude', 'fable', 'high', 75, 17.29),
  row('claude', 'fable', 'xhigh', 78, 32.73),
  row('codex', 'gpt-6-luna', 'high', 15, 0.15),
  row('codex', 'gpt-6.1-terra', 'max', 90, 2.03),
];

// A host front over fixed rows: candidate restrictions apply as the host's do,
// and every row is treated as measured.
export function fakeFront(rows = queenFrontRows(), calls = []) {
  return async (options = {}) => {
    calls.push(options);
    const front = rows.filter((r) => (!options.agents || options.agents.includes(r.agent)) && !(options.excludeModels || []).includes(r.model) && (!options.agent || r.agent === options.agent));
    return { read: '2026-12-14', credit: 'test', units: {}, front };
  };
}

// Ratings as the server publishes them in the graph.
export function queenRatingsFor(rows = queenFrontRows()) {
  const agents = {};
  for (const r of rows) if (!/terra/i.test(r.model)) (agents[r.agent] ||= []).push(r);
  return { read: '2026-12-14', agents };
}
