import { HiveError, beadIdArg, ensureWritable, refuseSnapshot, text, CATCHING_UP } from './ops.js';
import { newId } from './metadata-store.js';
import { createSystemRequest, settleSystemRequest } from './requests.js';
import { reorgScope, baseOf, planChanges, describeChanges, compareProposals } from '../public/reorganise-plan.js';
import { pickProposalModel, generateProposals } from './reorganise-model.js';
import { applyReorganisation } from './reorganise-apply.js';

// Reorganising a cluster from the map. Each cluster has at most one session:
// a bounded history of rounds, each a pair of proposals (A and B) made by a
// background model against the work as it was then. Making proposals writes
// nothing to Beads. When a pair is ready Hive asks the human to choose
// Original, A or B in a request that expires after COMPARISON_MS. The
// request and the map's switcher settle each other: whichever is answered
// first wins. An expired or dismissed request keeps the original; Hive never
// applies A or B on its own.

export const MAX_ROUNDS = 8;
export const COMPARISON_MS = 30 * 60000;
export const REQUEST_KIND = 'reorganise';
const FEEDBACK_MAX = 2000;
const SIDES = ['A', 'B'];
const OPTION_SIDE = { a: 'A', b: 'B' };
const running = new Map();
const timers = new Map();

function target(rt, { cellId, headId }, { write = true } = {}) {
  const cell = rt.metadata.cell(cellId);
  if (!cell) throw new HiveError('Unknown hive.');
  const id = beadIdArg(headId, 'headId');
  if (write) {
    ensureWritable(rt);
    refuseSnapshot(cell);
    if (cell.retired) throw new HiveError('This hive is retired. Reopen it to reorganise its work.', 'refused');
    if (!cell.enabled) throw new HiveError('This hive is off. Turn it on to reorganise its clusters.', 'refused');
  }
  if (!rt.snapshots.hierarchyCurrent) throw new HiveError(CATCHING_UP, 'stale');
  const beads = rt.snapshots.graph.beads;
  const head = beads[id];
  if (!head || id === cell.rootBeadId || head.kind !== 'workstream' || head.status === 'closed') throw new HiveError(`${id} is not an open cluster in this hive.`, 'stale');
  for (let at = head; at; at = beads[at.parentId]) {
    if (at.id === cell.rootBeadId) return { cell, id, beads };
  }
  throw new HiveError(`${id} is not a cluster in this hive.`, 'stale');
}

const sessionOf = (rt, cellId, headId) => rt.metadata.read().reorganise?.[cellId]?.[headId] || null;

function mutateSession(rt, cellId, headId, fn) {
  let out;
  rt.metadata.mutate((d) => {
    const s = d.reorganise?.[cellId]?.[headId];
    if (s) out = fn(s, d);
  });
  return out;
}

function dropSession(rt, cellId, headId) {
  let had = false;
  rt.metadata.mutate((d) => {
    if (!d.reorganise?.[cellId]?.[headId]) return;
    had = true;
    delete d.reorganise[cellId][headId];
    if (!Object.keys(d.reorganise[cellId]).length) delete d.reorganise[cellId];
  });
  return had;
}

function toModel(plan) {
  return { summary: plan.summary, clusters: plan.clusters.map((c) => ({ ...(c.id ? { id: c.id } : {}), title: c.title, rationale: c.rationale, cells: c.cells })), ungrouped: plan.ungrouped };
}

function wake(rt, at) {
  const key = `${at}`;
  if (timers.has(key)) return;
  const t = setTimeout(() => { timers.delete(key); rt.changed?.(); }, Math.max(0, at - Date.now()) + 1000);
  t.unref?.();
  timers.set(key, t);
}

function requestBody(beads, scope, proposals, expiresAt) {
  const side = (s) => {
    const p = proposals[s];
    const names = p.clusters.length ? p.clusters.map((c) => `${c.title} (${c.cells.length})`).join(', ') : 'no sub-clusters';
    return `**${s}:** ${p.summary} It ${describeChanges(planChanges(beads, scope, p))} Sub-clusters: ${names}.`;
  };
  return [
    `Hive drafted two ways to reorganise "${scope.title}" (${scope.cells.length} open cells). Compare them on the map with the Original / A / B switcher, or choose here.`,
    side('A'), side('B'),
    `How they differ: ${compareProposals(scope, proposals.A, proposals.B).join(' ')}`,
    `Write a comment without choosing to get a revised pair. If nothing is chosen by ${new Date(expiresAt).toISOString().slice(11, 16)} UTC, the cluster stays as it is.`,
  ].join('\n\n');
}

function askHuman(rt, cellId, headId, roundId) {
  const beads = rt.snapshots.graph.beads;
  const s = sessionOf(rt, cellId, headId);
  const round = s?.rounds?.find((r) => r.id === roundId);
  if (!round || round.state !== 'ready' || round.requestId) return;
  const scope = reorgScope(beads, headId);
  if (!scope) return;
  const expiresAt = Date.now() + COMPARISON_MS;
  const title = `Choose a reorganisation for ${scope.title}`.slice(0, 200);
  const req = createSystemRequest(rt, {
    cellId, beadId: headId, threadId: s.threadId || null, topicTitle: `Reorganise ${scope.title}`.slice(0, 120), title,
    body: requestBody(beads, scope, round.proposals, expiresAt),
    options: [
      { id: 'original', label: 'Keep the original', description: 'Change nothing.' },
      { id: 'a', label: 'Apply A', description: round.proposals.A.summary.slice(0, 300) },
      { id: 'b', label: 'Apply B', description: round.proposals.B.summary.slice(0, 300) },
    ],
    expiresAt, system: { kind: REQUEST_KIND, headId, roundId },
  });
  mutateSession(rt, cellId, headId, (sess) => {
    sess.threadId = req.threadId;
    const r = sess.rounds.find((x) => x.id === roundId);
    if (r) Object.assign(r, { requestId: req.id, expiresAt });
  });
  wake(rt, expiresAt);
}

function finishRound(rt, cellId, headId, roundId, patch) {
  try {
    rt.metadata.mutate((d) => {
      const r = d.reorganise?.[cellId]?.[headId]?.rounds?.find((x) => x.id === roundId);
      if (r && r.state === 'generating') Object.assign(r, patch, { finishedAt: Date.now() });
    });
    if (patch.state === 'ready') askHuman(rt, cellId, headId, roundId);
    rt.changed?.();
  } catch (err) {
    rt.log?.(`hive: recording reorganise round ${roundId} failed: ${err.message}`);
  }
}

function startRound(rt, host, { cell, id, beads }, { feedback = '', side = null, basedOn = null }) {
  const scope = reorgScope(beads, id);
  const previous = basedOn?.proposals ? { A: toModel(basedOn.proposals.A), B: toModel(basedOn.proposals.B) } : null;
  const round = {
    id: newId('round'), at: Date.now(), state: 'generating', base: baseOf(scope),
    feedback, side, basedOn: basedOn?.id || null, cellCount: scope.cells.length,
  };
  rt.metadata.mutate((d) => {
    d.reorganise ||= {};
    const heads = (d.reorganise[cell.id] ||= {});
    const s = (heads[id] ||= { headId: id, startedAt: Date.now(), rounds: [] });
    s.rounds.push(round);
    if (s.rounds.length > MAX_ROUNDS) s.rounds.splice(0, s.rounds.length - MAX_ROUNDS);
    delete s.error;
  });
  const job = (async () => {
    try {
      const choice = await pickProposalModel(host);
      const out = await generateProposals(host, { beads, scope, choice, previous, feedback, side });
      finishRound(rt, cell.id, id, round.id, { state: 'ready', proposals: out.proposals, model: { agent: choice.agent, model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}) }, attempts: out.attempts });
    } catch (err) {
      finishRound(rt, cell.id, id, round.id, { state: 'failed', error: String(err?.message || err).slice(0, 1000) });
    } finally {
      running.delete(round.id);
    }
  })();
  running.set(round.id, job);
  return { roundId: round.id, job };
}

// The round the open request belongs to, marked handled so the request card
// and the map never both act on it.
function takeOpenRound(rt, cellId, headId, how) {
  return mutateSession(rt, cellId, headId, (s) => {
    const r = s.rounds.at(-1);
    if (!r?.requestId || r.handled) return null;
    r.handled = { ...how, at: Date.now() };
    return { roundId: r.id, requestId: r.requestId };
  });
}

export function startReorganise(rt, host, { cellId, headId }) {
  const t = target(rt, { cellId, headId });
  const existing = sessionOf(rt, t.cell.id, t.id);
  if (existing?.rounds?.length) return { headId: t.id, resumed: true, roundId: existing.rounds.at(-1).id };
  const { roundId } = startRound(rt, host, t, {});
  return { headId: t.id, resumed: false, roundId };
}

export function reviseReorganise(rt, host, { cellId, headId, feedback, side, roundId }) {
  const t = target(rt, { cellId, headId });
  const s = sessionOf(rt, t.cell.id, t.id);
  if (!s?.rounds?.length) throw new HiveError('Start a reorganisation first.', 'stale');
  if (s.rounds.some((r) => r.state === 'generating')) throw new HiveError('Proposals are still being made. Wait for them first.', 'busy');
  const comment = (text(feedback, 'feedback', FEEDBACK_MAX) || '').trim();
  const base = roundId ? s.rounds.find((r) => r.id === roundId) : s.rounds.at(-1);
  if (!base) throw new HiveError('That round is no longer kept.', 'stale');
  if (base.state === 'failed') {
    const from = base.basedOn ? s.rounds.find((r) => r.id === base.basedOn) : null;
    return { headId: t.id, roundId: startRound(rt, host, t, { feedback: base.feedback || '', side: base.side, basedOn: from }).roundId };
  }
  if (!comment) throw new HiveError('Say what to change about these proposals.', 'invalid');
  const open = takeOpenRound(rt, t.cell.id, t.id, { action: 'revise', via: 'map' });
  if (open) settleSystemRequest(rt, open.requestId, { text: comment });
  const pick = SIDES.includes(side) ? side : null;
  return { headId: t.id, roundId: startRound(rt, host, t, { feedback: comment, side: pick, basedOn: base }).roundId };
}

export function cancelReorganise(rt, { cellId, headId }) {
  const cell = rt.metadata.cell(cellId);
  if (!cell) throw new HiveError('Unknown hive.');
  const id = beadIdArg(headId, 'headId');
  const open = takeOpenRound(rt, cell.id, id, { action: 'original', via: 'map' });
  if (open) settleSystemRequest(rt, open.requestId, { optionId: 'original' });
  return { headId: id, cancelled: dropSession(rt, cell.id, id) };
}

async function applyRound(rt, host, t, round, side, n) {
  const out = await applyReorganisation(rt, host, { cell: t.cell, headId: t.id, plan: round.proposals[side], base: round.base, label: `round ${n}, proposal ${side}` });
  dropSession(rt, t.cell.id, t.id);
  return out;
}

export async function applyReorganiseRound(rt, host, { cellId, headId, roundId, side }) {
  const t = target(rt, { cellId, headId });
  if (!SIDES.includes(side)) throw new HiveError('Choose proposal A or B.', 'invalid');
  const s = sessionOf(rt, t.cell.id, t.id);
  const round = s?.rounds?.find((r) => r.id === roundId);
  if (!round) throw new HiveError('That round is no longer kept. Nothing was changed.', 'stale');
  if (round.state !== 'ready' || !round.proposals?.[side]) throw new HiveError('Those proposals are not ready. Nothing was changed.', 'stale');
  const latest = s.rounds.at(-1);
  if (latest.requestId && latest.handled && latest.handled.via !== 'map') throw new HiveError('This comparison was already answered from its request. Nothing more was changed.', 'conflict');
  const open = takeOpenRound(rt, t.cell.id, t.id, { action: `apply-${side}`, via: 'map', roundId });
  if (open) settleSystemRequest(rt, open.requestId, latest.id === roundId ? { optionId: side.toLowerCase() } : { text: `Applied proposal ${side} from round ${s.rounds.indexOf(round) + 1} on the map.` });
  try {
    return { headId: t.id, ...(await applyRound(rt, host, t, round, side, s.rounds.indexOf(round) + 1)) };
  } catch (err) {
    mutateSession(rt, t.cell.id, t.id, (sess) => { sess.error = String(err?.message || err).slice(0, 1000); });
    throw err;
  }
}

// Acts on requests answered or closed outside the map. Runs with every
// projection, so an answer on the request card or an expiry takes effect at
// the next refresh.
export function reconcileReorganise(rt, host) {
  if (rt.metadata.error) return;
  const doc = rt.metadata.read();
  const now = Date.now();
  for (const [cellId, heads] of Object.entries(doc.reorganise || {})) {
    for (const [headId, s] of Object.entries(heads || {})) {
      for (const r of s.rounds || []) {
        if (r.state === 'generating' && !running.has(r.id)) {
          mutateSession(rt, cellId, headId, (sess) => {
            const x = sess.rounds.find((y) => y.id === r.id);
            if (x?.state === 'generating' && !running.has(x.id)) Object.assign(x, { state: 'failed', error: 'Interrupted when Hive restarted. Try again.', finishedAt: now });
          });
        }
      }
      const latest = s.rounds?.at(-1);
      if (!latest?.requestId || latest.handled) continue;
      const req = doc.requests?.[latest.requestId];
      if (req?.state === 'open') { wake(rt, req.expiresAt || now); continue; }
      const answer = req?.state === 'answered' ? req.answer : null;
      const side = OPTION_SIDE[answer?.optionId] || null;
      const action = !req || req.state === 'resolved' ? 'expired' : side ? `apply-${side}` : answer?.optionId === 'original' ? 'original' : answer?.text ? 'revise' : 'original';
      const taken = takeOpenRound(rt, cellId, headId, { action, via: req ? 'request' : 'missing', reason: req?.resolution?.reason || null });
      if (!taken) continue;
      if (action === 'expired' || action === 'original') {
        dropSession(rt, cellId, headId);
        continue;
      }
      let t;
      try {
        t = target(rt, { cellId, headId });
      } catch (err) {
        mutateSession(rt, cellId, headId, (sess) => { sess.error = String(err?.message || err).slice(0, 1000); });
        continue;
      }
      if (action === 'revise') {
        startRound(rt, host, t, { feedback: answer.text.slice(0, FEEDBACK_MAX), side: null, basedOn: latest });
        continue;
      }
      const n = s.rounds.length;
      applyRound(rt, host, t, latest, side, n).catch((err) => {
        try { mutateSession(rt, cellId, headId, (sess) => { sess.error = String(err?.message || err).slice(0, 1000); }); } catch { }
        rt.log?.(`hive: applying reorganisation of ${headId} from its request failed: ${err?.message || err}`);
        rt.changed?.();
      });
    }
  }
}

export function pendingRound(roundId) {
  return running.get(roundId) || null;
}

export function projectReorganise(doc, cellId) {
  const out = {};
  for (const [headId, s] of Object.entries(doc.reorganise?.[cellId] || {})) {
    out[headId] = {
      ...s,
      rounds: (s.rounds || []).map((r) => {
        const req = r.requestId ? doc.requests?.[r.requestId] : null;
        return { ...r, request: req ? { id: req.id, state: req.state, expiresAt: req.expiresAt, threadId: req.threadId, messageId: req.messageId, revision: req.revision, routeRevision: req.routeRevision } : null };
      }),
    };
  }
  return out;
}
