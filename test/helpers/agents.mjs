export function testAgents() {
  return [
    { id: 'claude', available: true, efforts: [{ value: 'medium' }, { value: 'high' }], models: [{ value: 'opus', default: true, resolved: 'claude-opus-fixed' }, { value: 'sonnet', resolved: 'claude-sonnet-fixed' }] },
    { id: 'codex', available: true, efforts: [{ value: 'medium' }, { value: 'high' }], models: [{ value: 'gpt-6.1-sol', default: true, resolved: 'gpt-6.1-sol' }, { value: 'weak', resolved: 'weak' }] },
  ];
}

export const queenTierAgents = () => [
  { id: 'claude', available: true, efforts: [{ value: 'medium' }, { value: 'high' }, { value: 'xhigh' }], models: [{ value: 'opus', resolved: 'claude-opus-5-5', efforts: ['medium', 'high', 'xhigh'] }, { value: 'sonnet', resolved: 'claude-sonnet-5-5', efforts: ['medium', 'high'] }, { value: 'haiku', resolved: 'claude-haiku-5-5', efforts: [] }] },
  { id: 'codex', available: true, efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }], models: [{ value: 'gpt-6.1-sol', resolved: 'gpt-6.1-sol', efforts: ['low', 'medium', 'high', 'xhigh'] }, { value: 'gpt-6-luna', resolved: 'gpt-6-luna', efforts: ['low', 'medium'] }] },
  { id: 'gemini', available: true, efforts: [], models: [{ value: 'gemini-pro', resolved: 'gemini-pro' }] },
];
