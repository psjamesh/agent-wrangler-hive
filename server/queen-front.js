import { isTerra } from '../public/queen-front.js';

const TIMEOUT_MS = 5000;

function withDeadline(promise, timeoutMs) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Model front timed out')), timeoutMs); }),
  ]).finally(() => clearTimeout(timer));
}

const rowsOf = (result) => (Array.isArray(result?.front) ? result.front : null);

const launchable = (agents) => (Array.isArray(agents) ? agents : []).filter((a) => a.available === true && !isTerra(a.id));

const terraValues = (agent) => (agent.models || []).filter((m) => isTerra(`${m.value} ${m.resolved || ''}`)).map((m) => m.value);

// Every measured setting of each available agent, Terra excluded: one front
// per model, so a setting another model of the same agent dominates is still
// rated. `{ read, agents: { [id]: rows } }`, or null without a host front.
export async function readQueenRatings(host, agents, { timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof host?.agents?.front !== 'function') return null;
  let read = null;
  const entries = await Promise.all(launchable(agents).map(async (agent) => {
    const models = (agent.models || []).filter((m) => !isTerra(`${m.value} ${m.resolved || ''}`));
    const per = await Promise.all(models.map(async (m) => {
      try {
        const result = await withDeadline(Promise.resolve().then(() => host.agents.front({ agents: [agent.id], excludeModels: (agent.models || []).map((o) => o.value).filter((v) => v !== m.value) })), timeoutMs);
        read ||= result?.read || null;
        return rowsOf(result);
      } catch {
        return null;
      }
    }));
    if (per.every((rows) => rows === null)) return [agent.id, null];
    const seen = new Map();
    for (const r of per.flatMap((rows) => rows || [])) if (r.agent === agent.id && !isTerra(r.model)) seen.set(`${r.model}\u0000${r.effort || ''}`, r);
    return [agent.id, [...seen.values()]];
  }));
  return { read, agents: Object.fromEntries(entries.filter(([, rows]) => rows !== null)) };
}

// The chosen agent's measured settings, for a launch default: one front over
// that agent with Terra excluded. Null when the host gives none.
export async function readAgentRatings(host, agents, agentId, { timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof host?.agents?.front !== 'function') return null;
  const agent = launchable(agents).find((a) => a.id === agentId);
  if (!agent) return null;
  try {
    const rows = rowsOf(await withDeadline(Promise.resolve().then(() => host.agents.front({ agents: [agentId], excludeModels: terraValues(agent) })), timeoutMs));
    return rows ? { agents: { [agentId]: rows.filter((r) => r.agent === agentId && !isTerra(r.model)) } } : null;
  } catch {
    return null;
  }
}
