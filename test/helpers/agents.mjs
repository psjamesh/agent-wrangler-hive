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
